/**
 * Lifecycle races and limits, against a scripted fake supervisor (no processes), plus the
 * log buffer, proxy port helpers and wake-route policy.
 */
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/config/store.js";
import { applyRemoveProject } from "../src/config/parse.js";
import { openDb } from "../src/db/index.js";
import { LogService } from "../src/logs.js";
import { platform } from "../src/platform/index.js";
import type { Supervisor, SupervisedProc } from "../src/supervisor.js";
import { CADDY_PROC_NAME, ProxyManager, portFree, portFromBindError } from "../src/proxy.js";
import { isAlive } from "../src/proc.js";
import { Registry } from "../src/registry.js";
import { MAX_RESTARTS, Runtime } from "../src/runtime.js";

const log = pino({ level: "silent" });
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

class FakeSupervisor extends EventEmitter {
  procs = new Map<string, SupervisedProc>();
  calls: string[] = [];
  connected = true;
  async connect() {}
  async disconnect() {}
  async start(o: { name: string }) {
    this.calls.push(`start ${o.name}`);
    this.procs.set(o.name, {
      name: o.name,
      pid: 0,
      status: "online",
      restarts: 0,
      unstableRestarts: 0,
      uptimeAt: Date.now(),
      cwd: null,
      exitCode: null,
      envPort: null,
    });
  }
  async delete(name: string) {
    this.calls.push(`delete ${name}`);
    this.procs.delete(name);
  }
  async list() {
    return [...this.procs.values()];
  }
  async describe(name: string) {
    return this.procs.get(name) ?? null;
  }
  async dump() {}
  exit(name: string, code = 1) {
    this.emit("proc", { name, event: "exit", exitCode: code, at: Date.now() });
  }
  online(name: string) {
    this.emit("proc", { name, event: "online", exitCode: null, at: Date.now() });
  }
}

describe("runtime lifecycle (fake supervisor)", () => {
  let dir: string;
  let registry: Registry;
  let fake: FakeSupervisor;
  let runtime: Runtime;

  const add = (id: string) =>
    registry.insert({
      id,
      path: path.join(dir, id),
      name: id,
      parentId: null,
      framework: "unknown",
      packageManager: "none",
      scripts: {},
      status: "enabled",
      assignedPort: null,
      discoveredAt: 1,
      lastSeenAt: 1,
      detectedCommand: "sleep 1000",
    });

  beforeAll(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "groundcontrol-rel-")));
    for (const id of ["loop", "racer", "app", "db", "adopt", "inst"]) fs.mkdirSync(path.join(dir, id));
    const cfg = path.join(dir, "config.yaml");
    const base = 5200 + Math.floor(Math.random() * 300);
    fs.writeFileSync(cfg, `settings:\n  portRange: [${base}, ${base + 50}]\nprojects:\n  app:\n    dependsOn: [db]\n`);
    const config = new ConfigStore(cfg);
    config.load();
    registry = new Registry(openDb(":memory:"), config);
    for (const id of ["loop", "racer", "app", "db", "adopt", "inst"]) add(id);
    fake = new FakeSupervisor();
    runtime = new Runtime(registry, fake as unknown as Supervisor, new LogService(path.join(dir, ".logs")), platform(), log, "/bin/sh");
    await runtime.init(process.env.PATH ?? "");
  }, 30_000);
  afterAll(async () => {
    await runtime.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("gives up on a slow crash-looper that the supervisor would restart forever", async () => {
    expect((await runtime.start("loop")).ok).toBe(true);
    await tick(10);
    // Each attempt "ran" long enough that the supervisor's minUptime never trips maxRestarts.
    runtime.state("loop").readyAt = Date.now();
    for (let i = 0; i < MAX_RESTARTS; i++) {
      fake.exit("gc:loop");
      await tick(5);
      fake.online("gc:loop");
      await tick(5);
    }
    expect(runtime.state("loop").status).not.toBe("crashed");
    fake.exit("gc:loop");
    for (let i = 0; i < 100 && runtime.state("loop").status !== "crashed"; i++) await tick(20);
    expect(runtime.state("loop").status).toBe("crashed");
    expect(fake.procs.has("gc:loop")).toBe(false);
    expect(registry.events({ projectId: "loop", types: ["crash"] })).toHaveLength(1);
  });

  it("a start clicked while a crash is being recorded waits for it instead of being killed by it", async () => {
    expect((await runtime.start("racer")).ok).toBe(true);
    await tick(10);
    for (let i = 0; i <= MAX_RESTARTS; i++) fake.exit("gc:racer");
    await tick(0);
    // The UI shows "crashing" as crashed and offers Start.
    const r = await runtime.start("racer");
    expect(r.ok).toBe(true);
    expect(runtime.state("racer").status).toBe("starting");
    expect(fake.procs.has("gc:racer")).toBe(true);
    const calls = fake.calls.filter((c) => c.endsWith("gc:racer"));
    expect(calls.at(-1)).toBe("start gc:racer");
    await runtime.stop("racer", "user");
  });

  it("a stop isn't stuck behind a start that's waiting on a dependency", async () => {
    const starting = runtime.start("app", { timeoutSec: 4 });
    await tick(200);
    expect(fake.procs.has("gc:db")).toBe(true); // the dependency is up, never becomes ready
    const t0 = Date.now();
    await runtime.stop("app", "user");
    expect(Date.now() - t0).toBeLessThan(2000);
    const r = await starting;
    expect(r.ok).toBe(false);
    expect(fake.procs.has("gc:app")).toBe(false);
    await runtime.stop("db", "user");
  }, 20_000);

  it("cleans up install jobs that finished while core was down, and keeps tracking running ones", async () => {
    await fake.start({ name: "gcjob:install:inst" });
    fake.procs.get("gcjob:install:inst")!.status = "stopped";
    fake.procs.get("gcjob:install:inst")!.exitCode = 0;
    await runtime.reconcile();
    expect(fake.procs.has("gcjob:install:inst")).toBe(false);
    expect(registry.events({ projectId: "inst", types: ["install_done"] })).toHaveLength(1);

    await fake.start({ name: "gcjob:install:inst" });
    await runtime.reconcile();
    expect(runtime.state("inst").installing).toBe(true);
    fake.exit("gcjob:install:inst", 0);
    for (let i = 0; i < 50 && runtime.state("inst").installing; i++) await tick(10);
    expect(runtime.state("inst").installing).toBe(false);
    expect(registry.events({ projectId: "inst", types: ["install_done"] })).toHaveLength(2);
  });
});

describe("log buffer", () => {
  it("shows a partial line after a quiet period and collapses \\r redraws", async () => {
    const logs = new LogService(fs.mkdtempSync(path.join(os.tmpdir(), "groundcontrol-logs-")));
    logs.ingest("p", "out", "Compiling…");
    expect(logs.recent("p")).toHaveLength(0);
    await tick(400);
    expect(logs.recent("p").map((l) => l.line)).toEqual(["Compiling…"]);

    let spinner = "";
    for (let i = 0; i < 2000; i++) spinner += `\r⠋ building ${i}%`;
    logs.ingest("p", "out", spinner);
    logs.ingest("p", "out", "\rdone\n");
    expect(logs.recent("p").map((l) => l.line)).toEqual(["Compiling…", "done"]);
    // A trailing \r followed by a newline in the next chunk still ends the same line.
    logs.ingest("p", "out", "ok\r");
    logs.ingest("p", "out", "\nnext\n");
    expect(logs.recent("p").map((l) => l.line).slice(-2)).toEqual(["ok", "next"]);
    await tick(300);
    expect(logs.recent("p")).toHaveLength(4);
  });
});

describe("proxy port helpers", () => {
  it("reads the port from Caddy bind errors", () => {
    expect(portFromBindError("loading new config: http app module: start: listening on :443: listen tcp :443: bind: address already in use")).toBe(443);
    expect(portFromBindError("listen tcp 0.0.0.0:8080: bind: permission denied")).toBe(8080);
    expect(portFromBindError("something else")).toBeNull();
  });

  it("probes whether a port is free", async () => {
    const net = await import("node:net");
    const srv = net.createServer();
    await new Promise<void>((r) => srv.listen({ port: 0, host: "::" }, () => r()));
    const port = (srv.address() as { port: number }).port;
    expect(await portFree(port)).toBe(false);
    await new Promise<void>((r) => srv.close(() => r()));
    expect(await portFree(port)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("kills Caddies started with our config that the supervisor doesn't own", async () => {
    const { spawn } = await import("node:child_process");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-stray-"));
    const configFile = path.join(dir, "caddy.json");
    const fake = path.join(dir, "caddy"); // looks like `caddy run --config <file>` to ps
    fs.writeFileSync(fake, "#!/bin/sh\ntrap 'exit 0' TERM\nsleep 30 &\nwait\n", { mode: 0o755 });
    const start = (cfg: string) => {
      const c = spawn(fake, ["run", "--config", cfg], { detached: true, stdio: "ignore" });
      c.unref();
      return c.pid!;
    };
    const ours = start(configFile);
    const stray = start(configFile);
    const other = start(path.join(dir, "elsewhere.json")); // another Ground Control (sandbox): leave it
    try {
      await new Promise((r) => setTimeout(r, 200));
      const sup = { describe: async (name: string) => (name === CADDY_PROC_NAME ? { pid: ours } : null) } as unknown as Supervisor;
      const pm = new ProxyManager(sup, pino({ level: "silent" }), configFile, () => ({}) as never);
      expect(await pm.killStrays()).toBe(1);
      expect(isAlive(stray)).toBe(false);
      expect(isAlive(ours)).toBe(true);
      expect(isAlive(other)).toBe(true);
    } finally {
      for (const p of [ours, stray, other]) {
        try {
          process.kill(-p, "SIGKILL"); // the group: sh and its sleep
        } catch {
          /* gone */
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("config block removal", () => {
  it("drops projects.<id>, keeping comments and other projects", () => {
    const text = "# mine\nprojects:\n  old:\n    command: evil\n  keep: # note\n    port: 4000\n";
    const r = applyRemoveProject(text, "old");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.config.projects.old).toBeUndefined();
    expect(r.config.projects.keep?.port).toBe(4000);
    expect(r.text).toContain("# mine");
    expect(r.text).toContain("# note");
    expect(r.text).not.toContain("evil");
  });
});
