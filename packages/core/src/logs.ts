import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { LogLine } from "@groundcontrol/shared";
import { stripAnsi } from "./project/command.js";

const RING = 1000;
/** A partial line (no newline yet) shows up after this much quiet. */
const PARTIAL_FLUSH_MS = 250;

/**
 * What a terminal would show for a line redrawn with \r (spinners, progress bars):
 * the last non-empty frame. A trailing \r is kept so a following "\n" still ends it.
 */
function collapseCr(text: string): string {
  if (!text.includes("\r")) return text;
  const frames = text.split("\r");
  const last = frames.filter(Boolean).at(-1) ?? "";
  return text.endsWith("\r") ? `${last}\r` : last;
}

export interface LogFiles {
  out: string;
  err: string;
  combined: string;
}

export interface LogServiceEvents {
  /** Batched lines, flushed every 50ms with at most 500 lines (§15). */
  batch: [LogLine[]];
  line: [LogLine];
}

/**
 * Per-project log handling: an in-memory ring of recent lines for fast reads
 * and the wake page, the log files for history, and batched fan-out to WS.
 */
export class LogService extends EventEmitter<LogServiceEvents> {
  #rings = new Map<string, LogLine[]>();
  #partial = new Map<string, string>();
  #partialTimers = new Map<string, NodeJS.Timeout>();
  #pending: LogLine[] = [];
  #timer: NodeJS.Timeout | null = null;

  constructor(readonly logRoot: string) {
    super();
  }

  files(projectId: string): LogFiles {
    const dir = path.join(this.logRoot, projectId);
    return { out: path.join(dir, "out.log"), err: path.join(dir, "err.log"), combined: path.join(dir, "combined.log") };
  }

  ensureDir(projectId: string): LogFiles {
    const f = this.files(projectId);
    fs.mkdirSync(path.dirname(f.out), { recursive: true });
    return f;
  }

  /** Feed a raw chunk read from a process's log file. Chunks may hold several or partial lines. */
  ingest(projectId: string, stream: "out" | "err", chunk: string, ts = Date.now()): void {
    const key = `${projectId}\0${stream}`;
    const text = (this.#partial.get(key) ?? "") + chunk;
    const parts = text.split(/\r?\n/);
    const rest = collapseCr(parts.pop() ?? "");
    const pending = this.#partialTimers.get(key);
    if (pending) clearTimeout(pending);
    this.#partialTimers.delete(key);
    // Dev servers sometimes print a partial line ("Compiling…") and wait; show it after a
    // short quiet period rather than holding it until a newline that may never come.
    if (rest.length > 4096) parts.push(rest), this.#partial.delete(key);
    else if (rest.replace(/\r$/, "")) {
      this.#partial.set(key, rest);
      this.#partialTimers.set(
        key,
        setTimeout(() => {
          this.#partialTimers.delete(key);
          const line = (this.#partial.get(key) ?? "").replace(/\r$/, "");
          this.#partial.delete(key);
          if (line) this.#push({ projectId, stream, line, ts: Date.now() });
        }, PARTIAL_FLUSH_MS),
      );
    } else this.#partial.delete(key);
    for (const line of parts) {
      const shown = collapseCr(line).replace(/\r$/, "");
      if (shown || !line) this.#push({ projectId, stream, line: shown, ts });
    }
  }

  /** Add a synthetic line (e.g. "[groundcontrol] starting: pnpm run dev"). */
  note(projectId: string, line: string): void {
    this.#push({ projectId, stream: "out", line: `\x1b[2m[groundcontrol] ${line}\x1b[0m`, ts: Date.now() });
  }

  #push(l: LogLine): void {
    let ring = this.#rings.get(l.projectId);
    if (!ring) this.#rings.set(l.projectId, (ring = []));
    ring.push(l);
    // Trim in batches: splicing a 1000-line array on every line is costly at 1000 lines/s.
    if (ring.length > RING + RING / 4) ring.splice(0, ring.length - RING);
    this.emit("line", l);
    this.#pending.push(l);
    if (this.#pending.length >= 500) this.#flush();
    else if (!this.#timer) this.#timer = setTimeout(() => this.#flush(), 50);
  }

  #flush(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    while (this.#pending.length) this.emit("batch", this.#pending.splice(0, 500));
  }

  recent(projectId: string, n = 200, stream: "out" | "err" | "both" = "both", sinceMs?: number): LogLine[] {
    const ring = (this.#rings.get(projectId) ?? []).slice(-RING);
    return ring.filter((l) => (stream === "both" || l.stream === stream) && (!sinceMs || l.ts >= sinceMs)).slice(-n);
  }

  /** Recent lines from memory, topped up from the log files when memory is short. */
  read(projectId: string, n = 200, stream: "out" | "err" | "both" = "both", sinceMs?: number): string[] {
    const mem = this.recent(projectId, n, stream, sinceMs);
    if (mem.length >= n || sinceMs) return mem.map((l) => l.line);
    const f = this.files(projectId);
    const file = stream === "out" ? f.out : stream === "err" ? f.err : f.combined;
    const fromFile = tailFile(file, n);
    // Prefer the file (it survives core restarts) unless memory has more.
    return fromFile.length >= mem.length ? fromFile : mem.map((l) => l.line);
  }

  clear(projectId: string): void {
    this.#rings.delete(projectId);
    for (const stream of ["out", "err"]) {
      const key = `${projectId}\0${stream}`;
      const t = this.#partialTimers.get(key);
      if (t) clearTimeout(t);
      this.#partialTimers.delete(key);
      this.#partial.delete(key);
    }
  }
}

/** Last `n` lines of a file, reading at most ~1MB from the end. */
export function tailFile(file: string, n: number): string[] {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return [];
  }
  try {
    const size = fs.fstatSync(fd).size;
    const want = Math.min(size, Math.max(64 * 1024, n * 400), 1024 * 1024);
    const buf = Buffer.alloc(want);
    fs.readSync(fd, buf, 0, want, size - want);
    const lines = buf.toString("utf8").split(/\r?\n/);
    if (want < size) lines.shift(); // first line is probably partial
    if (lines.at(-1) === "") lines.pop();
    return lines.slice(-n);
  } finally {
    fs.closeSync(fd);
  }
}

/** Lines that look like errors: stderr, stack traces, common error markers. */
export const ERROR_RE =
  /\b(error|exception|fatal|failed|failure|unhandled|cannot find module|enoent|eaddrinuse|eacces|panic)\b|ERR!|✘|✖|\bat .+:\d+:\d+\)?$/i;

export const plain = (lines: string[]): string[] => lines.map(stripAnsi);
