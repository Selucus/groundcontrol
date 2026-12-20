import { stripAnsi } from "../../lib/ansi";

export type StreamFilter = "both" | "out" | "err";

export interface Entry {
  /** 0 when unknown (plain-text fallback). */
  ts: number;
  stream: "out" | "err";
  line: string;
}

export interface ViewOpts {
  stream: StreamFilter;
  /** Only set when "Only matching lines" is on. */
  filter: string;
  timestamps: boolean;
}

const ERR_PREFIX = "\x1b[31m▍\x1b[0m";

export function isVisible(e: Entry, o: ViewOpts): boolean {
  if (o.stream !== "both" && e.stream !== o.stream) return false;
  if (o.filter && !stripAnsi(e.line).toLowerCase().includes(o.filter.toLowerCase())) return false;
  return true;
}

function clock(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function formatEntry(e: Entry, o: ViewOpts): string {
  const prefix = e.stream === "err" && o.stream === "both" ? ERR_PREFIX : "";
  const time = o.timestamps ? `\x1b[2m${e.ts ? clock(e.ts) : "--:--:--"}\x1b[22m ` : "";
  return prefix + time + e.line;
}
