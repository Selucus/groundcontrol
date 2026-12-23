import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

/**
 * One `ps` snapshot of every process, shared by tree lookups and metrics so
 * that sampling 15 projects costs one process spawn, not 30.
 */
export interface ProcRow {
  pid: number;
  ppid: number;
  rss: number; // bytes
  cpuTime: number; // seconds of CPU used so far
  /** Approximate start time (epoch seconds), to tell a reused PID from the original. */
  start: number;
}

/** Parse ps cputime: "1:02.50" (macOS m:ss.cc), "01:02:03", "2-01:02:03" (Linux). */
export function parseCpuTime(s: string): number {
  let days = 0;
  let rest = s.trim();
  const dash = rest.indexOf("-");
  if (dash > 0) {
    days = Number(rest.slice(0, dash));
    rest = rest.slice(dash + 1);
  }
  const parts = rest.split(":").map(Number);
  let secs = 0;
  for (const p of parts) secs = secs * 60 + (Number.isFinite(p) ? p : 0);
  return days * 86400 + secs;
}

export function parsePs(out: string, nowSec = Date.now() / 1000): Map<number, ProcRow> {
  const map = new Map<number, ProcRow>();
  for (const line of out.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4) continue;
    const pid = Number(cols[0]);
    if (!Number.isFinite(pid)) continue;
    const etime = cols[4] ? parseCpuTime(cols[4]) : 0; // same [[dd-]hh:]mm:ss shape
    map.set(pid, {
      pid,
      ppid: Number(cols[1]),
      rss: Number(cols[2]) * 1024,
      cpuTime: parseCpuTime(cols[3]!),
      start: Math.round(nowSec - etime),
    });
  }
  return map;
}

/** True if `pid` is still the same process that was seen starting at `start`. */
export function sameProcess(rows: Map<number, ProcRow>, pid: number, start: number): boolean {
  const r = rows.get(pid);
  return !!r && Math.abs(r.start - start) <= 3;
}

let snap: { at: number; rows: Map<number, ProcRow> } | null = null;
let inflight: Promise<Map<number, ProcRow>> | null = null;

export async function snapshot(maxAgeMs = 1000): Promise<Map<number, ProcRow>> {
  if (snap && Date.now() - snap.at < maxAgeMs) return snap.rows;
  if (inflight) return inflight;
  inflight = exec("ps", ["-A", "-o", "pid=,ppid=,rss=,time=,etime="], { maxBuffer: 32 * 1024 * 1024, timeout: 10_000 })
    .then(({ stdout }) => {
      const rows = parsePs(stdout);
      snap = { at: Date.now(), rows };
      return rows;
    })
    .finally(() => (inflight = null));
  return inflight;
}

export function treeOf(rows: Map<number, ProcRow>, root: number): number[] {
  if (!rows.has(root)) return [];
  const kids = new Map<number, number[]>();
  for (const r of rows.values()) {
    let arr = kids.get(r.ppid);
    if (!arr) kids.set(r.ppid, (arr = []));
    arr.push(r.pid);
  }
  const out = [root];
  for (let i = 0; i < out.length; i++) for (const k of kids.get(out[i]!) ?? []) if (k !== out[i]) out.push(k);
  return out;
}

/** The pid and every descendant. Returns [pid] if the table can't be read. */
export async function processTree(pid: number, maxAgeMs = 1000): Promise<number[]> {
  try {
    const tree = treeOf(await snapshot(maxAgeMs), pid);
    return tree.length ? tree : isAlive(pid) ? [pid] : [];
  } catch {
    return isAlive(pid) ? [pid] : [];
  }
}

const lastCpu = new Map<number, { t: number; cpu: number }>();

/**
 * Summed CPU % (since the previous call for these pids) and RSS bytes over a
 * set of pids. Dead pids are ignored.
 */
export async function treeUsage(pids: number[]): Promise<{ cpu: number; mem: number }> {
  const rows = await snapshot(500);
  const now = Date.now();
  let mem = 0;
  let cpu = 0;
  for (const pid of pids) {
    const r = rows.get(pid);
    if (!r) continue;
    mem += r.rss;
    const prev = lastCpu.get(pid);
    if (prev && now > prev.t) cpu += Math.max(0, ((r.cpuTime - prev.cpu) / ((now - prev.t) / 1000)) * 100);
    lastCpu.set(pid, { t: now, cpu: r.cpuTime });
  }
  // Forget pids that disappeared.
  if (lastCpu.size > 5000) for (const pid of lastCpu.keys()) if (!rows.has(pid)) lastCpu.delete(pid);
  return { cpu, mem };
}

export function isAlive(pid: number): boolean {
  if (!pid || pid < 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function kill(pid: number, signal: NodeJS.Signals = "SIGKILL"): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** pid + full command line of every process (empty where ps is unavailable). */
export async function commandLines(): Promise<{ pid: number; command: string }[]> {
  try {
    const { stdout } = await exec("ps", ["-A", "-ww", "-o", "pid=,command="], { maxBuffer: 32 * 1024 * 1024, timeout: 10_000 });
    const out: { pid: number; command: string }[] = [];
    for (const line of stdout.split("\n")) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (m) out.push({ pid: Number(m[1]), command: m[2]! });
    }
    return out;
  } catch {
    return [];
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Exact start times (epoch seconds) of the given pids from `ps -o lstart=`, to tell a
 * process from a later one that reused its pid. Missing pids are absent from the map;
 * null means `ps` itself could not be run.
 */
export async function startTimes(pids: number[]): Promise<Map<number, number> | null> {
  const out = new Map<number, number>();
  const list = pids.filter((p) => Number.isInteger(p) && p > 0);
  if (!list.length) return out;
  let stdout = "";
  try {
    ({ stdout } = await exec("ps", ["-o", "pid=,lstart=", "-p", list.join(",")], {
      env: { ...process.env, LC_ALL: "C", LANG: "C" },
      timeout: 10_000,
    }));
  } catch (err) {
    // ps exits 1 when none of the pids exist.
    const e = err as { code?: unknown; stdout?: string };
    if (e.code !== 1) return null;
    stdout = e.stdout ?? "";
  }
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const t = Date.parse(m[2]!);
    if (Number.isFinite(t)) out.set(Number(m[1]), Math.round(t / 1000));
  }
  return out;
}

/** True while any process in process group `pgid` exists. */
export function groupAlive(pgid: number): boolean {
  if (!pgid || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
