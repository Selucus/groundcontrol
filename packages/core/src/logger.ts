import fs from "node:fs";
import path from "node:path";
import pino, { type Logger } from "pino";

export type { Logger };

export interface LoggerOptions {
  /** Log file path; defaults to stdout when omitted. */
  file?: string;
  level?: string;
  /** Flush every write (tests, and right before exit). */
  sync?: boolean;
}

/** Core's logger (§15): JSON lines to a file so `gctl doctor` and humans can read them. */
export function createLogger(opts: LoggerOptions = {}): Logger {
  const level = opts.level ?? process.env.GROUNDCONTROL_LOG_LEVEL ?? "info";
  if (!opts.file) return pino({ level, base: { name: "groundcontrol-core" } });
  fs.mkdirSync(path.dirname(opts.file), { recursive: true });
  const dest = pino.destination({ dest: opts.file, sync: opts.sync ?? false, mkdir: true });
  return pino({ level, base: { name: "groundcontrol-core" } }, dest);
}
