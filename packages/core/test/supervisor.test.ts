/**
 * Ground Control's process supervisor against real processes: detached spawning, adoption by
 * a new instance (core restart), PID-reuse safety, group kill, restart backoff, log
 * tailing and rotation.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { isAlive } from "../src/proc.js";
import { Supervisor, rotateIfLarge, type ProcSpec, type SupervisorProcEvent } from "../src/supervisor.js";

const describeIf = process.platform === "win32" ? describe.skip : describe;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const roots: string[] = [];
const sups: Supervisor[] = [];

function tmp(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dds-")));
  roots.push(d);
  return d;
}

function sup(dir: string): Supervisor {
  const s = new Supervisor(path.join(dir, "sup"), { pollMs: 100 });
  sups.push(s);
  return s;
}

function spec(dir: string, name: string, script: string, extra: Partial<ProcSpec> = {}): ProcSpec {
  return {
    name,
    script: "/bin/sh",
    args: ["-c", script],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    out: path.join(dir, "logs", `${name}.out`),
    err: path.join(dir, "logs", `${name}.err`),
    combined: path.join(dir, "logs", `${name}.all`),
    ...extra,
  };
}

async function until(cond: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await sleep(25);
  }
}

/** Pids whose command line contains `marker`. */
function pidsWith(marker: string): number[] {
  const out = execFileSync("ps", ["-A", "-o", "pid=,command="], { encoding: "utf8" });
  return out
    .split("\n")
    .filter((l) => l.includes(marker) && !l.includes("ps -A"))
    .map((l) => Number(l.trim().split(/\s+/)[0]))
    .filter((p) => p !== process.pid);
}

afterEach(async () => {
  for (const s of sups.splice(0)) {
    if (!s.connected) await s.connect({ restartDead: false });
    for (const p of await s.list()) await s.delete(p.name);
    await s.disconnect();
  }
});

afterAll(() => {
  for (const d of roots) fs.rmSync(d, { recursive: true, force: true });
});

describeIf("supervisor", () => {
  it("keeps processes running across a supervisor restart; the new instance adopts them and streams their logs", async () => {
    const dir = tmp();
    const a = sup(dir);
    await a.connect();
    await a.start(spec(dir, "gc:ticker", 'i=0; while true; do i=$((i+1)); echo "tick $i"; echo "warn $i" >&2; sleep 0.1; done'));
    const pid = (await a.describe("gc:ticker"))!.pid;
    const seen: string[] = [];
    a.on("log", (e) => seen.push(e.data));
    await until(() => seen.join("").includes("tick 3"));
    await a.disconnect(); // core goes away

    await sleep(500); // output while no core is watching
    expect(isAlive(pid)).toBe(true);

    const b = sup(dir);
    const got: { stream: string; data: string }[] = [];
    b.on("log", (e) => got.push(e));
    await b.connect();
    const p = await b.describe("gc:ticker");
    expect(p).toMatchObject({ pid, status: "online" });
    // Catches up on what was written while nobody watched, then keeps streaming.
    await until(() => got.some((g) => g.stream === "err") && got.length > 3);
    const text = got.map((g) => g.data).join("");
    const nums = [...text.matchAll(/tick (\d+)/g)].map((m) => Number(m[1]));
    expect(Math.min(...nums)).toBeLessThanOrEqual(5); // nothing lost in the gap
    const combined = fs.readFileSync(path.join(dir, "logs", "gc:ticker.all"), "utf8");
    expect(combined).toContain("tick 4");
    expect(combined).toContain("warn 4");

    await b.delete("gc:ticker");
    expect(isAlive(pid)).toBe(false);
  }, 20_000);

  it("never adopts or signals a process that reused a recorded pid", async () => {
    const dir = tmp();
    // An unrelated long-running process (not ours).
    const other = spawn("/bin/sleep", ["30"], { detached: true, stdio: "ignore" });
    other.unref();
    const otherPid = other.pid!;
    try {
      const supDir = path.join(dir, "sup");
      fs.mkdirSync(supDir, { recursive: true });
      // A table that claims gc:ghost is that pid, but started an hour earlier.
      const s0 = spec(dir, "gc:ghost", "sleep 30", { autorestart: false });
      const rec = {
        spec: { ...s0 },
        pid: otherPid,
        startSec: Math.round(Date.now() / 1000) - 3600,
        status: "online",
        restarts: 0,
        unstable: 0,
        backoff: 0,
        uptimeAt: Date.now() - 3600_000,
        exitCode: null,
        offsets: { out: 0, err: 0 },
      };
      fs.writeFileSync(path.join(supDir, "procs.json"), JSON.stringify({ version: 1, procs: [rec] }));
      const s = sup(dir);
      const events: SupervisorProcEvent[] = [];
      s.on("proc", (e) => events.push(e));
      await s.connect();
      expect(await s.describe("gc:ghost")).toMatchObject({ status: "stopped", pid: 0, exitCode: null });
      expect(events.map((e) => e.event)).toContain("exit");
      await s.delete("gc:ghost");
      await sleep(200);
      expect(isAlive(otherPid)).toBe(true);
    } finally {
      process.kill(otherPid, "SIGKILL");
    }
  });

  it("does not respawn a live adopted process when start times are briefly skewed (sleep/wake)", async () => {
    const dir = tmp();
    const a = sup(dir);
    await a.connect();
    await a.start(spec(dir, "gc:steady", "sleep 60"));
    const pid = (await a.describe("gc:steady"))!.pid;
    await a.disconnect();

    let skew = false;
    const real = (await import("../src/proc.js")).startTimes;
    const skewed = async (pids: number[]) => {
      const m = await real(pids);
      if (m && skew) for (const [p, t] of m) m.set(p, t + 3600);
      return m;
    };
    const b = new Supervisor(path.join(dir, "sup"), { pollMs: 20, startTimes: skewed, reuseConfirmMs: 60_000 });
    sups.push(b);
    const events: SupervisorProcEvent[] = [];
    b.on("proc", (e) => events.push(e));
    await b.connect();
    expect(await b.describe("gc:steady")).toMatchObject({ pid, status: "online" });
    skew = true;
    await sleep(2500); // several verification rounds (every 30 polls)
    expect(events.filter((e) => e.event === "exit")).toEqual([]);
    expect(await b.describe("gc:steady")).toMatchObject({ pid, status: "online", restarts: 0 });
    skew = false;
  }, 15_000);

  it("still treats a persistently mismatched live pid as reused", async () => {
    const dir = tmp();
    const a = sup(dir);
    await a.connect();
    await a.start(spec(dir, "gc:reused", "sleep 60", { autorestart: false }));
    const pid = (await a.describe("gc:reused"))!.pid;
    await a.disconnect();

    let skew = false;
    const real = (await import("../src/proc.js")).startTimes;
    const skewed = async (pids: number[]) => {
      const m = await real(pids);
      if (m && skew) for (const [p, t] of m) m.set(p, t + 3600);
      return m;
    };
    const b = new Supervisor(path.join(dir, "sup"), { pollMs: 20, startTimes: skewed, reuseConfirmMs: 200 });
    sups.push(b);
    await b.connect();
    skew = true;
    await until(async () => (await b.describe("gc:reused"))?.status === "stopped", 8000);
    // Never signalled: it no longer looks like ours.
    expect(isAlive(pid)).toBe(true);
    process.kill(pid, "SIGKILL");
  }, 15_000);

  it("kills the whole group, children that left it, and escalates to SIGKILL", async () => {
    const dir = tmp();
    const s = sup(dir);
    await s.connect();
    const marker = `ddmark${process.pid}x${Date.now()}`;
    // The leader ignores SIGTERM; one child stays in the group, one escapes into its own session.
    const script = `
      trap '' TERM
      sleep 300 &
      node -e "require('child_process').spawn('sleep',['301'],{detached:true,stdio:'ignore'}).unref(); setInterval(()=>{},1000)" ${marker} &
      while true; do sleep 1; done`;
    await s.start(spec(dir, "gc:stubborn", script, { killTimeoutMs: 800 }));
    const pid = (await s.describe("gc:stubborn"))!.pid;
    const sleep301 = () => execFileSync("ps", ["-A", "-o", "command="], { encoding: "utf8" }).split("\n").some((l) => l.trim() === "sleep 301");
    // Wait for the whole tree, including the escaped grandchild, before killing it (slow CI runners).
    await until(() => pidsWith(marker).length > 0 && sleep301(), 10_000);
    const t0 = Date.now();
    await s.delete("gc:stubborn");
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(700); // waited for the grace period
    expect(took).toBeLessThan(6000);
    expect(isAlive(pid)).toBe(false);
    let group = true;
    try {
      process.kill(-pid, 0);
    } catch {
      group = false;
    }
    expect(group).toBe(false);
    await until(() => pidsWith(marker).length === 0, 5000);
    // The escaped `sleep 301` (child of the marker node process) is gone too.
    await until(() => !sleep301(), 5000);
    expect(await s.list()).toHaveLength(0);
  }, 30_000);

  it("restarts with exponential backoff and gives up after maxRestarts quick exits", async () => {
    const dir = tmp();
    const s = sup(dir);
    await s.connect();
    const events: (SupervisorProcEvent & { t: number })[] = [];
    s.on("proc", (e) => events.push({ ...e, t: Date.now() }));
    await s.start(spec(dir, "gc:crash", "echo boom; exit 3", { restartDelayMs: 300, maxRestarts: 3 }));
    await until(async () => (await s.describe("gc:crash"))?.status === "errored", 8000);
    const exits = events.filter((e) => e.event === "exit");
    const onlines = events.filter((e) => e.event === "online");
    expect(exits).toHaveLength(4); // 1 start + 3 restarts
    expect(exits.every((e) => e.exitCode === 3)).toBe(true);
    expect(onlines).toHaveLength(4);
    // Gaps between an exit and the next start grow: ~300, ~450, ~675ms. Spawn time adds
    // jitter on busy CI runners, so each step only has to grow by half what it should.
    const gaps = exits.slice(0, 3).map((e, i) => onlines[i + 1]!.t - e.t);
    expect(gaps[0]).toBeGreaterThanOrEqual(280);
    expect(gaps[1]).toBeGreaterThan(gaps[0]! + 75);
    expect(gaps[2]).toBeGreaterThan(gaps[1]! + 110);
    const p = await s.describe("gc:crash");
    expect(p).toMatchObject({ restarts: 3, exitCode: 3, pid: 0 });
  }, 15_000);

  it("notices an adopted process exiting, with its exit code (jobs)", async () => {
    const dir = tmp();
    const a = sup(dir);
    await a.connect();
    await a.start(spec(dir, "gcjob:install:x", "sleep 1; echo done; exit 7", { autorestart: false }));
    await a.disconnect();
    const b = sup(dir);
    const events: SupervisorProcEvent[] = [];
    b.on("proc", (e) => events.push(e));
    await b.connect();
    expect((await b.describe("gcjob:install:x"))?.status).toBe("online");
    await until(() => events.some((e) => e.event === "exit"), 5000);
    expect(events.find((e) => e.event === "exit")).toMatchObject({ exitCode: 7 });
    expect(await b.describe("gcjob:install:x")).toMatchObject({ status: "stopped", exitCode: 7 });
  }, 15_000);

  it("restarts a server that crashed while core was down", async () => {
    const dir = tmp();
    const a = sup(dir);
    await a.connect();
    await a.start(spec(dir, "gc:srv", "while true; do sleep 1; done", { env: { PATH: process.env.PATH ?? "", PORT: "4567" } }));
    const pid1 = (await a.describe("gc:srv"))!.pid;
    await a.disconnect();
    // Its last words, written while no core is watching, then it dies.
    fs.appendFileSync(path.join(dir, "logs", "gc:srv.err"), "fatal: out of cheese\n");
    process.kill(-pid1, "SIGKILL");
    await until(() => !isAlive(pid1));

    const b = sup(dir);
    const events: SupervisorProcEvent[] = [];
    b.on("proc", (e) => events.push(e));
    await b.connect();
    const p = await b.describe("gc:srv");
    expect(p).toMatchObject({ status: "online", restarts: 1, envPort: 4567 });
    expect(p!.pid).not.toBe(pid1);
    expect(isAlive(p!.pid)).toBe(true);
    expect(events.map((e) => e.event)).toEqual(["exit", "online"]);
    expect(fs.readFileSync(path.join(dir, "logs", "gc:srv.all"), "utf8")).toContain("fatal: out of cheese");
  }, 15_000);

  it("rotates large logs (copy-truncate) and keeps streaming after rotation", async () => {
    const dir = tmp();
    const s = new Supervisor(path.join(dir, "sup"), { pollMs: 50, rotateBytes: 4000 });
    sups.push(s);
    await s.connect();
    let text = "";
    s.on("log", (e) => (text += e.data));
    await s.start(spec(dir, "gc:chatty", 'i=0; while true; do i=$((i+1)); echo "line $i padding-padding-padding-padding"; sleep 0.01; done'));
    const out = path.join(dir, "logs", "gc:chatty.out");
    await until(() => fs.existsSync(`${out}.1`), 10_000);
    await until(() => fs.existsSync(`${out}.2`), 10_000);
    expect(fs.statSync(out).size).toBeLessThan(8000);
    const before = text.length;
    await until(() => text.length > before + 500, 3000);
    // Line numbers keep increasing across rotations (the tail followed the truncation).
    const nums = [...text.matchAll(/line (\d+)/g)].map((m) => Number(m[1]));
    expect(nums.at(-1)!).toBeGreaterThan(nums[0]! + 100);
    expect(fs.existsSync(`${out}.3`)).toBe(false); // keeps 2
  }, 30_000);

  it("restarts a process whose tree exceeds its memory limit", async () => {
    const dir = tmp();
    const s = sup(dir);
    await s.connect();
    const events: SupervisorProcEvent[] = [];
    s.on("proc", (e) => events.push(e));
    await s.start(spec(dir, "gc:fat", "while true; do sleep 1; done", { maxMemoryBytes: 1024, restartDelayMs: 50 }));
    await until(() => events.some((e) => e.event === "exit" && e.reason === "memory"), 5000);
    await until(() => events.filter((e) => e.event === "online").length >= 2, 5000);
  }, 15_000);

  it("rotateIfLarge leaves small files alone", () => {
    const dir = tmp();
    const f = path.join(dir, "x.log");
    fs.writeFileSync(f, "small");
    expect(rotateIfLarge(f, 100)).toBe(false);
    fs.writeFileSync(f, "y".repeat(200));
    expect(rotateIfLarge(f, 100)).toBe(true);
    expect(fs.readFileSync(`${f}.1`, "utf8")).toHaveLength(200);
    expect(fs.statSync(f).size).toBe(0);
  });
});
