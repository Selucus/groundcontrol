import { EventEmitter } from "node:events";
import pm2 from "pm2";

export interface Pm2Proc {
  name: string;
  pmId: number;
  pid: number;
  /** online | stopping | stopped | launching | errored | one-launch-status | waiting restart */
  status: string;
  restarts: number;
  unstableRestarts: number;
  uptimeAt: number | null;
  cwd: string | null;
  exitCode: number | null;
  /** PORT from the process's environment (what Devdock started it with). */
  envPort: number | null;
}

export interface Pm2LogEvent {
  name: string;
  stream: "out" | "err";
  data: string;
  at: number;
}

export interface Pm2ProcEvent {
  name: string;
  event: string;
  exitCode: number | null;
  at: number;
}

export interface Pm2Events {
  log: [Pm2LogEvent];
  proc: [Pm2ProcEvent];
  disconnected: [];
}

type Bus = { on: (ev: string, cb: (d: unknown) => void) => void; close?: () => void };
type Cb<T> = (err: Error | null, v: T) => void;
/** Promisify a PM2 call, failing after `ms` so a wedged daemon can't hang the API. */
const p = <T>(fn: (cb: Cb<T>) => void, ms = 20_000): Promise<T> =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`PM2 did not respond within ${ms / 1000}s`)), ms);
    fn((err, v) => {
      clearTimeout(t);
      if (err) reject(err);
      else resolve(v);
    });
  });

function isNotFound(err: unknown): boolean {
  return /not found|process or namespace/i.test(String((err as Error)?.message ?? err));
}

/**
 * Thin promise wrapper over PM2's programmatic API (§5). PM2 owns process
 * lifecycles; this class only issues commands and relays the event bus.
 */
export class Pm2Bridge extends EventEmitter<Pm2Events> {
  /** The client socket is open (pm2.connect succeeded and we haven't closed it). */
  #open = false;
  /** Open and answering; false once a call shows the daemon is gone or wedged. */
  #connected = false;
  #bus: Bus | null = null;

  get connected(): boolean {
    return this.#connected;
  }

  async connect(): Promise<void> {
    if (this.#connected) return;
    if (this.#open) await this.disconnect(); // half-dead client: start over
    await p<void>((cb) => pm2.connect((err) => cb(err ?? null, undefined)));
    this.#open = true;
    this.#connected = true;
    await this.#launchBus();
  }

  async disconnect(): Promise<void> {
    if (this.#open) {
      try {
        this.#bus?.close?.();
      } catch {
        /* ignore */
      }
      try {
        pm2.disconnect();
      } catch {
        /* already closed */
      }
      this.#bus = null;
      this.#open = false;
    }
    this.#markDown();
  }

  #markDown(): void {
    if (!this.#connected) return;
    this.#connected = false;
    this.emit("disconnected");
  }

  async #launchBus(): Promise<void> {
    const bus = await p<unknown>((cb) => pm2.launchBus((err, b) => cb(err ?? null, b)));
    const b = bus as Bus;
    this.#bus = b;
    const onLog = (stream: "out" | "err") => (d: unknown) => {
      const data = d as { process?: { name?: string }; data?: string; at?: number };
      if (!data.process?.name || typeof data.data !== "string") return;
      this.emit("log", { name: data.process.name, stream, data: data.data, at: data.at ?? Date.now() });
    };
    b.on("log:out", onLog("out"));
    b.on("log:err", onLog("err"));
    b.on("process:event", (d) => {
      const data = d as { event?: string; process?: { name?: string; exit_code?: number }; at?: number };
      if (!data.process?.name || !data.event) return;
      this.emit("proc", {
        name: data.process.name,
        event: data.event,
        exitCode: typeof data.process.exit_code === "number" ? data.process.exit_code : null,
        at: data.at ?? Date.now(),
      });
    });
  }

  start(opts: pm2.StartOptions & Record<string, unknown>): Promise<void> {
    return p<void>((cb) => pm2.start(opts, (err) => cb(err ?? null, undefined)));
  }

  /** Stop and remove a process. Missing processes are not an error. */
  async delete(name: string): Promise<void> {
    try {
      await p<void>((cb) => pm2.delete(name, (err) => cb(err ?? null, undefined)));
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  async restart(name: string): Promise<void> {
    await p<void>((cb) => pm2.restart(name, (err) => cb(err ?? null, undefined)));
  }

  async list(): Promise<Pm2Proc[]> {
    let list: pm2.ProcessDescription[];
    try {
      list = await p<pm2.ProcessDescription[]>((cb) => pm2.list((err, l) => cb(err ?? null, l)));
    } catch (err) {
      // Health reports PM2 as down until the runtime's next tick reconnects.
      if (/did not respond|ECONNREFUSED|ENOENT|EPIPE|ECONNRESET|socket|not connected/i.test(String((err as Error)?.message ?? err))) this.#markDown();
      throw err;
    }
    return list.map((d) => {
      const env = (d.pm2_env ?? {}) as Record<string, unknown>;
      return {
        name: d.name ?? "",
        pmId: d.pm_id ?? -1,
        pid: d.pid ?? 0,
        status: String(env.status ?? "unknown"),
        restarts: Number(env.restart_time ?? 0),
        unstableRestarts: Number(env.unstable_restarts ?? 0),
        uptimeAt: typeof env.pm_uptime === "number" ? env.pm_uptime : null,
        cwd: typeof env.pm_cwd === "string" ? env.pm_cwd : null,
        exitCode: typeof env.exit_code === "number" ? env.exit_code : null,
        envPort: (() => {
          const e = (env.env ?? env) as Record<string, unknown>;
          const n = Number(e.PORT);
          return Number.isInteger(n) && n > 0 ? n : null;
        })(),
      };
    });
  }

  async describe(name: string): Promise<Pm2Proc | null> {
    return (await this.list()).find((x) => x.name === name) ?? null;
  }

  /** `pm2 save`: persist the process list so `pm2 resurrect` restores it after reboot. */
  dump(): Promise<void> {
    return p<void>((cb) => pm2.dump((err) => cb(err ?? null, undefined)));
  }
}
