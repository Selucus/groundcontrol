/**
 * Integration tests against a real PM2 daemon in a private PM2_HOME (§17).
 * Set DEVDOCK_STOP_LOOPS=50 to run the acceptance-criterion stop loop in full.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env.PM2_HOME = fs.mkdtempSync("/tmp/ddi-");
const LOOPS = Number(process.env.DEVDOCK_STOP_LOOPS ?? 5);
const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(here, "../../../fixtures");
const log = pino({ level: process.env.DEBUG ? "debug" : "silent" });

type Mods = {
  Runtime: typeof import("../src/runtime.js").Runtime;
  Pm2Bridge: typeof import("../src/pm2.js").Pm2Bridge;
  LogService: typeof import("../src/logs.js").LogService;
  Registry: typeof import("../src/registry.js").Registry;
  ConfigStore: typeof import("../src/config/store.js").ConfigStore;
  openDb: typeof import("../src/db/index.js").openDb;
  platform: typeof import("../src/platform/index.js").platform;
};

let m: Mods;
let dir: string;
let runtime: InstanceType<Mods["Runtime"]>;
let registry: InstanceType<Mods["Registry"]>;
let bridge: InstanceType<Mods["Pm2Bridge"]>;
let logs: InstanceType<Mods["LogService"]>;
const BASE = 4700 + Math.floor(Math.random() * 200);
const FIXED = BASE + 250;

function listening(port: number): boolean {
  try {
    return execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" }).trim().length > 0;
  } catch {
    return false;
  }
}

function add(id: string): void {
  registry.insert({
    id,
    path: path.join(dir, id),
    name: id,
    parentId: null,
    framework: "unknown",
    packageManager: "npm",
    scripts: { dev: "node server.js" },
    status: "enabled",
    assignedPort: null,
    discoveredAt: Date.now(),
    lastSeenAt: Date.now(),
  });
}

const describeIf = process.platform === "win32" ? describe.skip : describe;

describeIf("runtime with real PM2", () => {
  beforeAll(async () => {
    m = {
      Runtime: (await import("../src/runtime.js")).Runtime,
      Pm2Bridge: (await import("../src/pm2.js")).Pm2Bridge,
      LogService: (await import("../src/logs.js")).LogService,
      Registry: (await import("../src/registry.js")).Registry,
      ConfigStore: (await import("../src/config/store.js")).ConfigStore,
      openDb: (await import("../src/db/index.js")).openDb,
      platform: (await import("../src/platform/index.js")).platform,
    };
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "devdock-int-")));
    fs.cpSync(FIXTURES, dir, { recursive: true });
    const cfg = path.join(dir, "config.yaml");
    fs.writeFileSync(
      cfg,
      `settings:\n  portRange: [${BASE}, ${BASE + 100}]\n  nodeVersionManager: none\nprojects:\n  port-ignorer:\n    env:\n      FIXED_PORT: "${FIXED}"\n  slow-starter:\n    env:\n      SLOW_MS: "3000"\n`,
    );
    const config = new m.ConfigStore(cfg);
    config.load();
    registry = new m.Registry(m.openDb(":memory:"), config);
    for (const id of ["simple-server", "child-spawner", "port-ignorer", "crasher", "slow-starter", "noisy-logger"]) add(id);
    bridge = new m.Pm2Bridge();
    logs = new m.LogService(path.join(dir, ".logs"));
    runtime = new m.Runtime(registry, bridge, logs, m.platform(), log, "/bin/sh");
    await runtime.init(process.env.PATH ?? "");
  }, 60_000);

  afterAll(async () => {
    try {
      for (const p of await bridge.list()) await bridge.delete(p.name);
      const pm2 = (await import("pm2")).default;
      await new Promise<void>((r) => pm2.killDaemon(() => r()));
      await runtime.shutdown();
    } catch {
      /* best effort */
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(process.env.PM2_HOME!, { recursive: true, force: true });
  }, 60_000);

  it("starts a server on its assigned port and stops it, freeing the port", async () => {
    const r = await runtime.start("simple-server", { waitUntilReady: true, timeoutSec: 30 });
    expect(r).toMatchObject({ ok: true });
    const s = runtime.state("simple-server");
    expect(s.status).toBe("running");
    expect(s.primaryPort).toBe(registry.get("simple-server")!.assignedPort);
    expect(logs.read("simple-server", 50).join("\n")).toContain("Local:");
    const port = s.primaryPort!;
    await runtime.stop("simple-server", "user");
    expect(listening(port)).toBe(false);
    expect(runtime.state("simple-server").status).toBe("stopped");
    expect(registry.runs("simple-server")[0]).toMatchObject({ stopReason: "user" });
  }, 60_000);

  it(`frees child-spawner's port within 6s, ${LOOPS} times in a row`, async () => {
    for (let i = 0; i < LOOPS; i++) {
      const r = await runtime.start("child-spawner", { waitUntilReady: true, timeoutSec: 30 });
      expect(r.ok, r.error).toBe(true);
      const port = runtime.state("child-spawner").primaryPort!;
      const t0 = Date.now();
      await runtime.stop("child-spawner", "user");
      const took = Date.now() - t0;
      expect(listening(port)).toBe(false);
      expect(took).toBeLessThan(6000);
    }
  }, 60_000 + LOOPS * 12_000);

  it("deduplicates concurrent starts (one process, one run)", async () => {
    const results = await Promise.all([
      runtime.start("simple-server", { waitUntilReady: true, timeoutSec: 30 }),
      runtime.start("simple-server", { waitUntilReady: true, timeoutSec: 30 }),
      runtime.start("simple-server", {}),
    ]);
    expect(results.every((r) => r.ok)).toBe(true);
    const procs = (await bridge.list()).filter((p) => p.name === "dd:simple-server");
    expect(procs).toHaveLength(1);
    expect(registry.runs("simple-server").filter((r) => r.stoppedAt === null)).toHaveLength(1);
    await runtime.stop("simple-server", "user");
  }, 60_000);

  it("a stop issued during a start wins: nothing is left running", async () => {
    const starting = runtime.start("simple-server", { waitUntilReady: true, timeoutSec: 30 });
    await new Promise((r) => setTimeout(r, 30));
    await runtime.stop("simple-server", "user");
    await starting;
    await new Promise((r) => setTimeout(r, 1500));
    expect(runtime.state("simple-server").status).toBe("stopped");
    expect((await bridge.list()).find((p) => p.name === "dd:simple-server")).toBeUndefined();
    expect(listening(registry.get("simple-server")!.assignedPort!)).toBe(false);
  }, 60_000);

  it("detects port drift when a server ignores its port", async () => {
    const r = await runtime.start("port-ignorer", { waitUntilReady: true, timeoutSec: 30 });
    expect(r.ok).toBe(true);
    const s = runtime.state("port-ignorer");
    expect(s.primaryPort).toBe(FIXED);
    expect(s.expectedPort).not.toBe(FIXED);
    await runtime.stop("port-ignorer", "user");
    expect(listening(FIXED)).toBe(false);
  }, 60_000);

  it("refuses to start when another process holds the port", async () => {
    const port = registry.ensurePort("simple-server", new Set());
    const server = net.createServer().listen(port, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    try {
      const r = await runtime.start("simple-server", { waitUntilReady: true });
      expect(r.ok).toBe(false);
      expect(r.conflict).toMatchObject({ port, pid: process.pid });
      expect(r.error).toMatch(new RegExp(`Port ${port} is in use`));
      // "Use another port this time"
      const r2 = await runtime.start("simple-server", { waitUntilReady: true, port: port + 50 });
      expect(r2.ok).toBe(true);
      expect(runtime.state("simple-server").primaryPort).toBe(port + 50);
      await runtime.stop("simple-server", "user");
    } finally {
      server.close();
    }
  }, 60_000);

  it("fails fast on a crash before ready, then marks the crash loop as crashed", async () => {
    const t0 = Date.now();
    const r = await runtime.start("crasher", { waitUntilReady: true, timeoutSec: 90 });
    expect(r.ok).toBe(false);
    expect(Date.now() - t0).toBeLessThan(15_000); // not after all of PM2's retries
    expect(r.error).toMatch(/exited with code 1 before becoming ready/);
    expect(r.logs?.join("\n")).toContain("fatal: something went wrong");
    // PM2 keeps retrying in the background; after max_restarts it's crashed.
    for (let i = 0; i < 120 && runtime.state("crasher").status !== "crashed"; i++) await new Promise((res) => setTimeout(res, 500));
    expect(runtime.state("crasher").status).toBe("crashed");
    expect(registry.events({ projectId: "crasher", types: ["crash"] })).toHaveLength(1);
    expect((await bridge.list()).find((p) => p.name === "dd:crasher")).toBeUndefined();
  }, 120_000);

  it("waits for slow starters", async () => {
    const t0 = Date.now();
    const r = await runtime.start("slow-starter", { waitUntilReady: true, timeoutSec: 30 });
    expect(r.ok).toBe(true);
    expect(Date.now() - t0).toBeGreaterThan(2500);
    await runtime.stop("slow-starter", "user");
  }, 60_000);

  it("remembers a user stop (so wake-on-request won't revive it) until the next start", async () => {
    expect((await runtime.start("simple-server", { waitUntilReady: true, timeoutSec: 30 })).ok).toBe(true);
    expect(runtime.stoppedByUser("simple-server")).toBe(false);
    await runtime.stop("simple-server", "user");
    expect(runtime.stoppedByUser("simple-server")).toBe(true);
    await runtime.start("simple-server", { waitUntilReady: true, timeoutSec: 30 });
    expect(runtime.stoppedByUser("simple-server")).toBe(false);
    await runtime.stop("simple-server", "idle");
    expect(runtime.stoppedByUser("simple-server")).toBe(false); // idle stops stay wakeable
  }, 60_000);

  it("flags a restart as pending when settings change during a run", async () => {
    expect((await runtime.start("simple-server", { waitUntilReady: true, timeoutSec: 30 })).ok).toBe(true);
    expect(runtime.restartPending(registry.resolved("simple-server")!)).toBe(false);
    registry.config.updateProject("simple-server", { env: { FOO: "1" } });
    expect(runtime.restartPending(registry.resolved("simple-server")!)).toBe(true);
    registry.config.updateProject("simple-server", { env: null });
    await runtime.stop("simple-server", "user");
  }, 60_000);

  it("adopts running servers after a core restart (reconciliation)", async () => {
    const r = await runtime.start("noisy-logger", { waitUntilReady: true, timeoutSec: 30 });
    expect(r.ok).toBe(true);
    const pid = runtime.state("noisy-logger").pid;
    const readyEvents = () => registry.events({ projectId: "noisy-logger", types: ["ready"] }).length;
    const before = readyEvents();
    // A fresh Runtime is what a restarted core would build.
    const fresh = new m.Runtime(registry, bridge, new m.LogService(path.join(dir, ".logs")), m.platform(), log, "/bin/sh");
    await fresh.reconcile();
    const s = fresh.state("noisy-logger");
    expect(s.pid).toBe(pid);
    expect(fresh.state("simple-server").status).toBe("stopped");
    const ready = await fresh.waitReady("noisy-logger", 20_000);
    expect(ready.ok).toBe(true);
    // Already ready before the restart: no second "ready in <whole uptime>" event.
    expect(readyEvents()).toBe(before);
    await fresh.stop("noisy-logger", "user");
    expect(runtime.state("noisy-logger").status).not.toBe("crashed");
  }, 60_000);
});
