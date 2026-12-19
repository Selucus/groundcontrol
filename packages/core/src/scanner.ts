import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { watch, type FSWatcher } from "chokidar";
import fg from "fast-glob";
import type { Logger } from "pino";
import { expandHome } from "./paths.js";
import {
  chooseScript,
  detectFramework,
  detectPackageManager,
  isMonorepoRoot,
  readPackageJson,
  preferredId,
  uniqueId,
  type PackageJson,
} from "./project/detect.js";
import type { Registry } from "./registry.js";
import { detectNonNode, NON_NODE_MARKERS, proxyTargetPorts, type DetectedApp } from "./project/nonnode.js";

const MISSING_PORT_GRACE_MS = 7 * 24 * 3600 * 1000;

interface Found {
  dir: string;
  pkg: PackageJson | null;
  monorepoRoot: boolean;
  /** Path of the enclosing monorepo root, if any. */
  parentDir: string | null;
  configured: boolean;
  /** Scan root it was found under (null for config-only projects outside the roots). */
  scanRoot: string | null;
  /** A non-npm dev server (Python web app, Rojo project…) found in this folder. */
  detected: DetectedApp | null;
}

export interface ScanResult {
  added: string[];
  missing: string[];
  restored: string[];
}

export interface ScannerEvents {
  scanned: [ScanResult];
}

/** Finds projects on disk (§6) and keeps the registry in sync. */
export class Scanner extends EventEmitter<ScannerEvents> {
  #running: Promise<ScanResult> | null = null;
  #again = false;
  #watcher: FSWatcher | null = null;
  #debounce: NodeJS.Timeout | null = null;
  #interval: NodeJS.Timeout | null = null;

  constructor(
    private readonly registry: Registry,
    private readonly log: Logger,
  ) {
    super();
  }

  /** Scan now; concurrent calls share one run and trigger one follow-up. */
  scan(): Promise<ScanResult> {
    if (this.#running) {
      this.#again = true;
      return this.#running;
    }
    this.#running = this.#scan()
      .catch((err) => {
        this.log.error({ err }, "scan failed");
        return { added: [], missing: [], restored: [] };
      })
      .finally(() => {
        this.#running = null;
        if (this.#again) {
          this.#again = false;
          void this.scan();
        }
      });
    return this.#running;
  }

  async #scan(): Promise<ScanResult> {
    const settings = this.registry.config.current.settings;
    const roots = [...new Set(settings.scanRoots.map((r) => realpath(expandHome(r))).filter((r): r is string => !!r))];
    const found = new Map<string, Found>();

    const consider = (dir: string, root: string | null, configured: boolean) => {
      const pkg = readPackageJson(dir);
      const nodeRunnable = chooseScript(pkg?.scripts) !== null;
      // Only look for other kinds of app when there's no npm dev script here.
      const detected = nodeRunnable ? null : detectNonNode(dir);
      if (!pkg && !detected && !configured) return; // e.g. a Python CLI or library: nothing to serve
      found.set(dir, { dir, pkg, monorepoRoot: pkg ? isMonorepoRoot(dir, pkg) : false, parentDir: null, configured, scanRoot: root, detected });
    };
    for (const root of roots) {
      const files = await fg(["**/package.json", ...NON_NODE_MARKERS.map((m) => `**/${m}`)], {
        cwd: root,
        deep: settings.scanDepth + 1,
        ignore: settings.ignore,
        onlyFiles: true,
        followSymbolicLinks: false,
        suppressErrors: true,
        absolute: true,
      });
      for (const dir of new Set(files.map((f) => realpath(path.dirname(f))))) {
        if (dir && !found.has(dir)) consider(dir, root, false);
      }
    }
    // Projects declared in config.yaml with an explicit path (may be outside scan roots).
    for (const c of this.registry.configPaths()) {
      const dir = realpath(c.path);
      if (!dir) continue;
      const existing = found.get(dir);
      if (existing) existing.configured = true;
      else consider(dir, roots.find((r) => dir.startsWith(`${r}${path.sep}`)) ?? null, true);
    }

    const runnable = (f: Found) => chooseScript(f.pkg?.scripts) !== null || f.detected !== null;
    // Nest a project under the closest enclosing monorepo root or project
    // (e.g. drone-world-model/studio-web under the drone-world-model backend).
    const containers = [...found.values()].filter((f) => f.monorepoRoot || runnable(f)).map((f) => f.dir);
    for (const f of found.values()) {
      let best: string | null = null;
      for (const r of containers) {
        if (r !== f.dir && f.dir.startsWith(`${r}${path.sep}`) && (!best || r.length > best.length)) best = r;
      }
      f.parentDir = best;
    }

    const keep = [...found.values()].filter((f) => {
      if (f.configured) return true;
      if (f.monorepoRoot) return true; // shown as a group header even without a dev script
      // §6: workspace packages need a dev script (libraries often have "start" for watch builds).
      if (f.parentDir && found.get(f.parentDir)?.monorepoRoot) return typeof f.pkg?.scripts?.dev === "string" || f.detected !== null;
      return runnable(f);
    });
    // Drop monorepo roots that ended up with no runnable children and no script of their own.
    const keepDirs = new Set(keep.map((f) => f.dir));
    const final = keep.filter(
      (f) =>
        !f.monorepoRoot ||
        runnable(f) ||
        f.configured ||
        keep.some((c) => c.parentDir === f.dir && keepDirs.has(c.dir)),
    );

    // How many runnable projects share each top-level folder (for naming generic packages).
    const topOf = (f: Found) => (f.scanRoot ? path.relative(f.scanRoot, f.dir).split(path.sep)[0] ?? "" : f.dir);
    const perTop = new Map<string, number>();
    for (const f of final) if (runnable(f) && !f.parentDir) perTop.set(`${f.scanRoot}|${topOf(f)}`, (perTop.get(`${f.scanRoot}|${topOf(f)}`) ?? 0) + 1);

    const now = Date.now();
    const result: ScanResult = { added: [], missing: [], restored: [] };
    const configIds = new Map(this.registry.configPaths().map((c) => [realpath(c.path) ?? c.path, c.id]));
    const dirToId = new Map<string, string>();

    // Parents first so children can reference them.
    final.sort((a, b) => a.dir.length - b.dir.length);
    for (const f of final) {
      const existing = this.registry.byPath(f.dir);
      const scripts = f.pkg?.scripts ?? {};
      const script = chooseScript(scripts, this.registry.config.current.projects[existing?.id ?? ""]?.script);
      const d = f.detected;
      const proxyPorts = f.pkg ? proxyTargetPorts(f.dir) : [];
      const remote = gitRemote(f.dir);
      const prevHints = existing?.hints ?? {};
      const meta = {
        name: f.pkg?.name?.trim() || d?.name || path.basename(f.dir),
        framework: d?.framework ?? detectFramework(f.pkg, script),
        packageManager: d?.packageManager ?? detectPackageManager(f.dir, f.parentDir ?? undefined),
        scripts,
        parentId: f.parentDir ? (dirToId.get(f.parentDir) ?? null) : null,
        lastSeenAt: now,
        detectedCommand: d?.command ?? null,
        hints: {
          ...(prevHints.preferredPort ? { preferredPort: prevHints.preferredPort } : {}),
          ...(d?.source ? { source: d.source } : {}),
          ...(d?.healthPath ? { healthPath: d.healthPath } : {}),
          ...(d?.installCommand ? { installCommand: d.installCommand } : {}),
          ...(proxyPorts.length ? { proxyPorts } : {}),
          ...(remote ? { gitRemote: remote } : {}),
        },
      };
      if (existing) {
        dirToId.set(f.dir, existing.id);
        const patch: Parameters<Registry["update"]>[1] = { ...meta };
        if (existing.status === "missing") {
          patch.status = existing.prevStatus ?? "discovered";
          patch.prevStatus = null;
          result.restored.push(existing.id);
        }
        this.registry.update(existing.id, patch);
        continue;
      }

      // Relink: a missing project whose folder moved (§15). The package name alone isn't
      // enough (generic names like "web" or "app" would hijack an unrelated project's id,
      // port and settings); the folder name or the git remote must match too.
      const relink = f.pkg?.name
        ? this.registry
            .list()
            .find(
              (r) =>
                r.status === "missing" &&
                r.name === f.pkg!.name &&
                !fs.existsSync(r.path) &&
                (path.basename(r.path) === path.basename(f.dir) || (!!remote && r.hints.gitRemote === remote)),
            )
        : undefined;
      if (relink) {
        dirToId.set(f.dir, relink.id);
        this.registry.update(relink.id, { ...meta, path: f.dir, status: relink.prevStatus ?? "discovered", prevStatus: null });
        this.registry.addEvent("relinked", relink.id, { from: relink.path, to: f.dir });
        result.restored.push(relink.id);
        continue;
      }

      const cfgId = configIds.get(f.dir);
      const preferred = preferredId({
        dir: f.dir,
        pkg: f.pkg && !d ? f.pkg : null,
        scanRoot: f.scanRoot,
        monorepo: f.parentDir && meta.parentId ? { dir: f.parentDir, id: meta.parentId } : null,
        soleInTopFolder: (perTop.get(`${f.scanRoot}|${topOf(f)}`) ?? 0) <= 1,
      });
      const id =
        cfgId && !this.registry.get(cfgId)
          ? cfgId
          : uniqueId(f.dir, f.pkg && !d ? f.pkg : null, (x) => this.#idTaken(x, f.dir), meta.parentId ?? undefined, preferred);
      dirToId.set(f.dir, id);
      const cfg = this.registry.config.current.projects[id];
      this.registry.insert({
        id,
        path: f.dir,
        ...meta,
        // Projects named in config.yaml are explicitly wanted; everything else goes to the inbox.
        // Monorepo roots with nothing to run are just group headers: no inbox entry needed.
        status: cfg?.hidden ? "hidden" : f.configured || (f.monorepoRoot && !runnable(f)) ? "enabled" : "discovered",
        assignedPort: null,
        discoveredAt: now,
      });
      result.added.push(id);
    }

    // A frontend whose dev proxy targets a port wants its backend there: the closest
    // enclosing (or same-folder) non-npm project gets that port on first allocation.
    for (const f of final) {
      const fid = dirToId.get(f.dir);
      const ports = fid ? (this.registry.get(fid)?.hints.proxyPorts ?? []) : [];
      if (!ports.length) continue;
      const top = topOf(f);
      const backend = final
        .filter((b) => b.detected && b !== f && (f.dir.startsWith(`${b.dir}${path.sep}`) || (b.scanRoot === f.scanRoot && topOf(b) === top)))
        .sort((a, b) => b.dir.length - a.dir.length)[0];
      const bid = backend ? dirToId.get(backend.dir) : undefined;
      const brow = bid ? this.registry.get(bid) : null;
      if (brow && !brow.hints.preferredPort) this.registry.update(brow.id, { hints: { ...brow.hints, preferredPort: ports[0]! } });
    }

    // Anything in the registry we didn't see this time is missing if its folder is gone.
    const seen = new Set(dirToId.values());
    for (const row of this.registry.list()) {
      if (seen.has(row.id)) continue;
      const gone = !["package.json", ...NON_NODE_MARKERS].some((m) => fs.existsSync(path.join(row.path, m)));
      if (gone && row.status !== "missing") {
        this.registry.update(row.id, { status: "missing", prevStatus: row.status });
        this.registry.addEvent("missing", row.id, { path: row.path });
        result.missing.push(row.id);
      } else if (row.status === "missing" && row.assignedPort && now - (row.lastSeenAt ?? 0) > MISSING_PORT_GRACE_MS) {
        // Release the port after 7 days.
        this.registry.db.prepare("UPDATE projects SET assigned_port = NULL WHERE id = ?").run(row.id);
      }
    }

    if (result.added.length || result.missing.length || result.restored.length) {
      this.log.info(result, "scan finished");
      this.registry.addEvent("discovery", null, { ...result });
    }
    this.emit("scanned", result);
    return result;
  }

  /**
   * An id is taken by a registry row, or by a config.yaml block that belongs to someone
   * else: one whose `path` is another folder, or one left behind by a forgotten project
   * (so a new project doesn't inherit its command/env). A block with no path and no
   * history is fine to use: it was written ahead of the scan, or the database was reset.
   */
  #idTaken(id: string, dir: string): boolean {
    if (this.registry.get(id)) return true;
    const block = this.registry.config.current.projects[id];
    if (!block) return false;
    if (block.path) return (realpath(expandHome(block.path)) ?? expandHome(block.path)) !== dir;
    return this.registry.events({ projectId: id, types: ["forgotten"], limit: 1 }).length > 0;
  }

  /** Rescan every 10 minutes and on file-system changes in the roots (§6). */
  #watchChain: Promise<void> = Promise.resolve();

  /** Serialized so overlapping config changes can't leak watchers/intervals. */
  startWatching(): Promise<void> {
    this.#watchChain = this.#watchChain.catch(() => undefined).then(() => this.#startWatching());
    return this.#watchChain;
  }

  async #startWatching(): Promise<void> {
    await this.stopWatching();
    const settings = this.registry.config.current.settings;
    const roots = settings.scanRoots.map((r) => expandHome(r)).filter((r) => fs.existsSync(r));
    this.#interval = setInterval(() => void this.scan(), 10 * 60 * 1000);
    if (!roots.length) return;
    const w = watch(roots, {
      ignoreInitial: true,
      depth: settings.scanDepth,
      ignored: (p: string) => /[/\\](node_modules|\.git|dist|\.next|\.nuxt|\.svelte-kit|build|coverage|\.turbo|\.cache)([/\\]|$)/.test(p),
      persistent: true,
    });
    this.#watcher = w;
    const trigger = (p: string) => {
      if (!(p.endsWith("package.json") || !path.extname(p))) return;
      if (this.#debounce) clearTimeout(this.#debounce);
      this.#debounce = setTimeout(() => void this.scan(), 2000);
    };
    w.on("add", trigger).on("unlink", trigger).on("addDir", trigger).on("unlinkDir", trigger).on("change", (p) => {
      if (p.endsWith("package.json")) trigger(p);
    });
    w.on("error", (err) => this.log.warn({ err }, "scan watcher error"));
  }

  async stopWatching(): Promise<void> {
    if (this.#interval) clearInterval(this.#interval);
    if (this.#debounce) clearTimeout(this.#debounce);
    await this.#watcher?.close();
    this.#watcher = null;
  }
}

/** The "origin" remote URL from .git/config, if this folder is a git checkout. */
export function gitRemote(dir: string): string | null {
  let text: string;
  try {
    const file = path.join(dir, ".git", "config");
    const st = fs.statSync(file);
    // Offloaded to iCloud (size but no blocks): reading would block until it downloads.
    if (st.size > 0 && st.blocks === 0) return null;
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const section = /\[remote "origin"\]([^[]*)/.exec(text)?.[1];
  const url = section ? /^\s*url\s*=\s*(.+?)\s*$/m.exec(section)?.[1] : undefined;
  // git@host:a/b.git and https://host/a/b are the same repository.
  return url ? url.replace(/\.git$/, "").replace(/^[a-z+]+:\/\/(?:[^@/]+@)?/i, "").replace(/^[^@/]+@([^:]+):/, "$1/").toLowerCase() : null;
}

function realpath(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}
