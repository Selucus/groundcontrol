import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHome } from "../paths.js";
import { NON_NODE_MARKERS } from "./nonnode.js";

export interface RootSuggestion {
  /** Absolute folder path. */
  path: string;
  /** How many of its subfolders look like projects. */
  projects: number;
  /** A few of their names, for display. */
  examples: string[];
}

/** Folders under ~ never worth walking. */
const SKIP = new Set(["Library", "Applications", "Pictures", "Movies", "Music", "Public", "node_modules", "Downloads", "extensions", "venv", "site-packages"]);

const exists = (p: string): Promise<boolean> =>
  fs.promises.access(p).then(
    () => true,
    () => false,
  );

/**
 * Something you'd develop: a git repo, a Python/Procfile app, or a package.json
 * with a dev/start script. Editor extensions and installed packages (package.json
 * without a dev script) don't count.
 */
async function isProject(dir: string): Promise<boolean> {
  if (await exists(path.join(dir, ".git"))) return true;
  for (const m of NON_NODE_MARKERS) if (await exists(path.join(dir, m))) return true;
  try {
    const pkg = JSON.parse(await fs.promises.readFile(path.join(dir, "package.json"), "utf8")) as {
      scripts?: Record<string, unknown>;
      engines?: Record<string, unknown>;
    };
    if (pkg.engines?.vscode) return false;
    return ["dev", "start", "serve", "develop"].some((k) => typeof pkg.scripts?.[k] === "string");
  } catch {
    return false;
  }
}

async function subdirs(dir: string): Promise<string[]> {
  try {
    return (await fs.promises.readdir(dir, { withFileTypes: true }))
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP.has(e.name) && e.name !== "node_modules")
      .map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
}

function within(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Resolve with `fallback` if `p` hasn't settled by `deadline` (the fs call keeps running). */
function byDeadline<T>(p: Promise<T>, deadline: number, fallback: T): Promise<T> {
  const left = deadline - Date.now();
  if (left <= 0) return Promise.resolve(fallback);
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((r) => (t = setTimeout(() => r(fallback), left)))]).finally(() => clearTimeout(t));
}

/**
 * Find folders under the home directory that hold several projects (each a
 * subfolder that is a git repo, a Python/Procfile app or a package.json with a
 * dev script) and aren't covered by an existing scan root. Walks at most
 * `depth` levels and never descends into a project.
 *
 * Async with a hard deadline: a single read can block for a long time on a macOS
 * privacy prompt or an iCloud placeholder, and that must not stall the daemon.
 */
export async function suggestScanRoots(
  existingRoots: string[],
  opts: { home?: string; depth?: number; min?: number; budgetMs?: number; scanDepth?: number } = {},
): Promise<RootSuggestion[]> {
  const home = opts.home ?? os.homedir();
  const depth = opts.depth ?? 4;
  const min = opts.min ?? 2;
  const deadline = Date.now() + (opts.budgetMs ?? 3000);
  const roots = await Promise.all(
    existingRoots.map(async (r) => {
      const abs = expandHome(r, home);
      return byDeadline(fs.promises.realpath(abs).catch(() => abs), deadline, abs);
    }),
  );
  const out: RootSuggestion[] = [];

  const walk = async (dir: string, level: number): Promise<void> => {
    if (Date.now() > deadline || level > depth) return;
    if (roots.some((r) => within(dir, r))) return;
    const kids = await byDeadline(subdirs(dir), deadline, []);
    const flags = await byDeadline(Promise.all(kids.map(isProject)), deadline, null);
    if (!flags) return;
    const projects = kids.filter((_, i) => flags[i]);
    if (level > 0 && projects.length >= min) {
      out.push({ path: dir, projects: projects.length, examples: projects.slice(0, 4).map((p) => path.basename(p)) });
    }
    // Keep going: ~/Documents may hold two projects and ~/Documents/archive/side twenty.
    for (const k of kids) if (!projects.includes(k)) await walk(k, level + 1);
  };
  await walk(home, 0);
  out.sort((a, b) => b.projects - a.projects);
  // Drop a suggestion when a bigger one above it would already reach its projects.
  const scanDepth = opts.scanDepth ?? 3;
  const kept: RootSuggestion[] = [];
  for (const s of out) {
    const covered = kept.some((k) => {
      if (k.projects <= s.projects || !within(s.path, k.path)) return false;
      return path.relative(k.path, s.path).split(path.sep).length + 1 <= scanDepth;
    });
    if (!covered) kept.push(s);
  }
  return kept;
}
