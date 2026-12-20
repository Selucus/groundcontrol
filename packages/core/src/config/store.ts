import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { ConfigSchema, type Config } from "@groundcontrol/shared";
import { watch, type FSWatcher } from "chokidar";
import type { Logger } from "pino";
import { applyProjectPatch, applyRename, parseConfig, type ConfigError, type ProjectPatch } from "./parse.js";

export interface ConfigStoreEvents {
  /** A new valid config was loaded. */
  change: [config: Config];
  /** The file on disk is invalid; `current` still holds the last good config. */
  invalid: [errors: ConfigError[]];
}

/**
 * Owns config.yaml: loads it, keeps the last good config when the file becomes
 * invalid (§4), watches it for edits, and writes project overrides back.
 */
export class ConfigStore extends EventEmitter<ConfigStoreEvents> {
  #current: Config = ConfigSchema.parse({});
  #errors: ConfigError[] = [];
  #watcher: FSWatcher | undefined;
  #poll: NodeJS.Timeout | undefined;
  #stamp = "";
  #lastText: string | undefined;

  constructor(
    readonly file: string,
    private readonly log?: Logger,
  ) {
    super();
  }

  /** The last valid config (defaults if the file has never been valid). */
  get current(): Config {
    return this.#current;
  }

  /** Errors from the most recent load; empty when the file is valid. */
  get errors(): ConfigError[] {
    return this.#errors;
  }

  /** Read the file. A missing file means "all defaults". */
  load(): { ok: boolean; errors: ConfigError[] } {
    let text: string;
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      text = "";
    }
    if (text === this.#lastText) return { ok: this.#errors.length === 0, errors: this.#errors };
    this.#lastText = text;

    const result = parseConfig(text);
    if (result.ok) {
      this.#current = result.config;
      this.#errors = [];
      this.log?.info({ file: this.file }, "config loaded");
      this.emit("change", result.config);
      return { ok: true, errors: [] };
    }
    this.#errors = result.errors;
    this.log?.warn({ file: this.file, errors: result.errors }, "config invalid; keeping last good config");
    this.emit("invalid", result.errors);
    return { ok: false, errors: result.errors };
  }

  /** Reload on every change to the file. Resolves once the watcher is ready. */
  async watch(): Promise<void> {
    if (this.#watcher) return;
    // Watch the directory, not the file: editors (and our own writes) replace
    // the file atomically, which would detach a watcher bound to the old inode.
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const w = watch(dir, {
      ignoreInitial: true,
      depth: 0,
      ignored: (p: string) => p !== dir && path.resolve(p) !== path.resolve(this.file),
      awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 25 },
    });
    this.#watcher = w;
    const reload = (): void => {
      try {
        this.load();
      } catch (err) {
        this.log?.error({ err }, "failed to reload config");
      }
    };
    w.on("add", reload).on("change", reload).on("unlink", reload);
    // File-system events can be coalesced or dropped (FSEvents under load); a cheap
    // mtime/size check every 2s guarantees edits are picked up regardless.
    const stamp = () => {
      try {
        const st = fs.statSync(this.file);
        return `${st.mtimeMs}:${st.size}`;
      } catch {
        return "missing";
      }
    };
    this.#stamp = stamp();
    this.#poll = setInterval(() => {
      const now = stamp();
      if (now !== this.#stamp) {
        this.#stamp = now;
        reload();
      }
    }, 2000);
    this.#poll.unref();
    await new Promise<void>((resolve) => w.once("ready", () => resolve()));
  }

  async close(): Promise<void> {
    if (this.#poll) clearInterval(this.#poll);
    this.#poll = undefined;
    await this.#watcher?.close();
    this.#watcher = undefined;
  }

  /**
   * Update `projects.<id>` in config.yaml (used by PATCH /projects/:id).
   * Comments and formatting are preserved. Refuses to write an invalid result.
   */
  updateProject(id: string, patch: ProjectPatch): { ok: true; config: Config } | { ok: false; errors: ConfigError[] } {
    return this.mutate((text) => applyProjectPatch(text, id, patch));
  }

  /** Apply a text transform to config.yaml; refuses to write an invalid result. */
  mutate(
    fn: (text: string) => { ok: true; text: string; config: Config } | { ok: false; errors: ConfigError[] },
  ): { ok: true; config: Config } | { ok: false; errors: ConfigError[] } {
    let text = "";
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const result = fn(text);
    if (!result.ok) return result;

    writeFileAtomic(this.file, result.text);
    this.#lastText = result.text;
    this.#current = result.config;
    this.#errors = [];
    this.emit("change", result.config);
    return { ok: true, config: result.config };
  }
}

export function renameInConfig(
  store: ConfigStore,
  from: string,
  to: string,
): { ok: true; config: Config } | { ok: false; errors: ConfigError[] } {
  return store.mutate((text) => applyRename(text, from, to));
}

function writeFileAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}
