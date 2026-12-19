import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface Listener {
  pid: number;
  command: string;
  /** "127.0.0.1", "::1", "*", "0.0.0.0", "::" … */
  address: string;
  port: number;
}

/**
 * Everything OS-specific lives behind this interface (§2, §18 notes):
 * port detection, cwd lookup, shell choice and privileged-port advice.
 */
export interface Platform {
  readonly name: "darwin" | "linux";
  listListeners(): Promise<Listener[]>;
  /** Number of ESTABLISHED TCP connections whose local or remote port is `port`, per owning pid. */
  establishedTo(port: number): Promise<{ pid: number; command: string }[]>;
  processCwd(pid: number): Promise<string | null>;
  processCommand(pid: number): Promise<string | null>;
  defaultShell(): string;
  lowPortAdvice(caddyPath: string): string | null;
}

/** Parse `lsof -nP -iTCP -sTCP:LISTEN -F pcn` output. */
export function parseLsof(out: string): Listener[] {
  const result: Listener[] = [];
  const seen = new Set<string>();
  let pid = 0;
  let command = "";
  for (const line of out.split("\n")) {
    if (!line) continue;
    const tag = line[0];
    const val = line.slice(1);
    if (tag === "p") pid = Number(val);
    else if (tag === "c") command = val;
    else if (tag === "n") {
      const m = /^(.*):(\d+)$/.exec(val.split("->")[0]!);
      if (!m) continue;
      let address = m[1]!;
      if (address.startsWith("[") && address.endsWith("]")) address = address.slice(1, -1);
      const port = Number(m[2]);
      const key = `${pid}|${address}|${port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ pid, command, address, port });
    }
  }
  return result;
}

/** Parse `ss -ltnpH` output. */
export function parseSs(out: string): Listener[] {
  const result: Listener[] = [];
  const seen = new Set<string>();
  for (const line of out.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5) continue;
    // State Recv-Q Send-Q Local Peer [Process]; with -H there's no header.
    const local = cols[3]!;
    const m = /^(.*):(\d+)$/.exec(local);
    if (!m) continue;
    let address = m[1]!;
    if (address.startsWith("[") && address.endsWith("]")) address = address.slice(1, -1);
    address = address.replace(/%.*$/, ""); // IPv6 zone id
    const port = Number(m[2]);
    const proc = cols.slice(5).join(" ");
    const users = [...proc.matchAll(/\("([^"]*)",pid=(\d+)/g)];
    if (users.length === 0) {
      const key = `0|${address}|${port}`;
      if (!seen.has(key)) {
        seen.add(key);
        result.push({ pid: 0, command: "", address, port });
      }
      continue;
    }
    for (const u of users) {
      const pid = Number(u[2]);
      const key = `${pid}|${address}|${port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ pid, command: u[1]!, address, port });
    }
  }
  return result;
}

async function run(cmd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await exec(cmd, args, { maxBuffer: 16 * 1024 * 1024, timeout: 10_000 });
    return stdout;
  } catch (err) {
    // lsof exits 1 when nothing matches; still return whatever it printed.
    const e = err as { stdout?: string; code?: number | string };
    if (typeof e.stdout === "string") return e.stdout;
    throw err;
  }
}

class Darwin implements Platform {
  readonly name = "darwin" as const;
  async listListeners(): Promise<Listener[]> {
    return parseLsof(await run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"]));
  }
  async establishedTo(port: number): Promise<{ pid: number; command: string }[]> {
    const out = await run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:ESTABLISHED", "-F", "pc"]);
    const res: { pid: number; command: string }[] = [];
    let pid = 0;
    for (const line of out.split("\n")) {
      if (line[0] === "p") pid = Number(line.slice(1));
      else if (line[0] === "c") res.push({ pid, command: line.slice(1) });
    }
    return res;
  }
  async processCwd(pid: number): Promise<string | null> {
    const out = await run("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-F", "n"]).catch(() => "");
    const line = out.split("\n").find((l) => l.startsWith("n"));
    return line ? line.slice(1) : null;
  }
  async processCommand(pid: number): Promise<string | null> {
    const out = await run("ps", ["-o", "command=", "-p", String(pid)]).catch(() => "");
    return out.trim() || null;
  }
  defaultShell(): string {
    return process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : "/bin/zsh";
  }
  lowPortAdvice(): string | null {
    return null;
  }
}

class Linux implements Platform {
  readonly name = "linux" as const;
  async listListeners(): Promise<Listener[]> {
    return parseSs(await run("ss", ["-ltnpH"]));
  }
  async establishedTo(port: number): Promise<{ pid: number; command: string }[]> {
    const out = await run("ss", ["-tnpH", "state", "established", `( sport = :${port} or dport = :${port} )`]);
    return [...out.matchAll(/\("([^"]*)",pid=(\d+)/g)].map((m) => ({ pid: Number(m[2]), command: m[1]! }));
  }
  async processCwd(pid: number): Promise<string | null> {
    try {
      return await fs.promises.readlink(`/proc/${pid}/cwd`);
    } catch {
      return null;
    }
  }
  async processCommand(pid: number): Promise<string | null> {
    try {
      return (await fs.promises.readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").join(" ").trim() || null;
    } catch {
      return null;
    }
  }
  defaultShell(): string {
    return process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : "/bin/bash";
  }
  lowPortAdvice(caddyPath: string): string {
    return `sudo setcap cap_net_bind_service=+ep ${caddyPath}`;
  }
}

let cached: Platform | undefined;
export function platform(): Platform {
  if (cached) return cached;
  if (process.platform === "darwin") cached = new Darwin();
  else if (process.platform === "linux") cached = new Linux();
  else throw new Error(`Ground Control does not support ${process.platform} yet`);
  return cached;
}
