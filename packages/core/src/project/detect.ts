import fs from "node:fs";
import path from "node:path";
import type { Framework, PackageManager } from "@groundcontrol/shared";

export interface PackageJson {
  name?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
  packageManager?: string;
  volta?: { node?: string };
  engines?: { node?: string };
}

export function readPackageJson(dir: string): PackageJson | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as unknown;
    return pkg && typeof pkg === "object" ? (pkg as PackageJson) : null;
  } catch {
    return null;
  }
}

/** Script priority from §6. */
export const SCRIPT_PRIORITY = ["dev", "start:dev", "serve", "start"] as const;

export function chooseScript(scripts: Record<string, string> | undefined, override?: string): string | null {
  if (override && scripts && override in scripts) return override;
  if (override && !scripts) return null;
  for (const s of SCRIPT_PRIORITY) if (scripts && typeof scripts[s] === "string") return s;
  return null;
}

/** Project ID rules (§4): slug of the package name without scope, else the folder name. */
export function slugify(raw: string): string {
  const unscoped = raw.replace(/^@[^/]+\//, "");
  const slug = unscoped
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "app";
}

/** Names that say what a package *is* rather than which project it belongs to. */
export const GENERIC_NAMES = new Set([
  "web", "app", "apps", "client", "frontend", "front-end", "front", "ui", "site", "website", "www", "webapp",
  "web-app", "server", "backend", "back-end", "api", "admin", "dashboard", "docs", "landing", "main", "core",
  "project", "my-app", "my-project", "vite-project", "react-app", "my-react-app", "next-app", "nextjs", "svelte-app",
  "sveltekit", "vue-project", "nuxt-app", "astro", "starter", "template", "demo", "test", "example", "playground",
  "mobile", "desktop", "extension", "monorepo", "root", "workspace", "packages", "src", "dev", "local", "service",
  "services", "worker", "portal", "studio", "console", "home", "public", "static",
]);

export const isGeneric = (slug: string): boolean => GENERIC_NAMES.has(slug) || /^(app|web|site|project)-?\d+$/.test(slug);

export interface NameContext {
  dir: string;
  pkg: PackageJson | null;
  /** The scan root this project was found under, if any (folders above it never name projects). */
  scanRoot?: string | null;
  /** Monorepo root this package belongs to. */
  monorepo?: { dir: string; id: string } | null;
  /** True when this is the only runnable project inside its top-level folder. */
  soleInTopFolder?: boolean;
}

/**
 * A human-sensible ID (§4, with context). Distinctive package names are kept
 * ("mixlab"). Generic ones ("web", "app", "api"…) borrow the nearest meaningful
 * folder: applicant-insights/web → "applicant-insights" (or
 * "applicant-insights-web" when the folder holds several projects). Workspace
 * packages are prefixed with their monorepo: @groundcontrol/tray → "groundcontrol-tray".
 */
export function preferredId(ctx: NameContext): string {
  const raw = ctx.pkg?.name?.trim() ?? "";
  const scope = /^@([^/]+)\//.exec(raw)?.[1];
  const pkgSlug = raw ? slugify(raw) : "";
  const folder = slugify(path.basename(ctx.dir));
  // The best standalone word for this package.
  let leaf = pkgSlug && !isGeneric(pkgSlug) ? pkgSlug : !isGeneric(folder) ? folder : pkgSlug || folder;

  if (ctx.monorepo && ctx.monorepo.dir !== ctx.dir) {
    const prefix = scope ? slugify(scope) : ctx.monorepo.id;
    if (scope || isGeneric(leaf)) return leaf === prefix || leaf.startsWith(`${prefix}-`) ? leaf : `${prefix}-${leaf}`;
    return leaf;
  }
  if (!isGeneric(leaf)) return leaf;

  // Generic: find the nearest non-generic folder above, staying inside the scan root.
  let d = path.dirname(ctx.dir);
  let context: string | null = null;
  while (d && d !== path.dirname(d) && (!ctx.scanRoot || (d !== ctx.scanRoot && d.startsWith(ctx.scanRoot)))) {
    const name = slugify(path.basename(d));
    if (!isGeneric(name)) {
      context = name;
      break;
    }
    d = path.dirname(d);
  }
  if (!context) return leaf;
  if (ctx.soleInTopFolder) return context;
  return leaf === context ? leaf : `${context}-${leaf}`;
}

/** IDs that would collide with Ground Control's own hostnames (groundcontrol.localhost is the dashboard). */
// "devdock" (the earlier name) stays reserved so an old bookmark never lands on a project.
export const RESERVED_IDS = new Set(["groundcontrol", "devdock"]);

export function baseId(dir: string, pkg: PackageJson | null): string {
  return slugify(pkg?.name?.trim() || path.basename(dir));
}

/**
 * Pick a unique ID from a preferred one. On a clash, prefix the parent folder
 * ("work-api"), then fall back to a numeric suffix.
 */
export function uniqueId(
  dir: string,
  pkg: PackageJson | null,
  taken: (id: string) => boolean,
  /** For monorepo packages: the root project's id reads better than "packages". */
  parentHint?: string,
  preferred?: string,
): string {
  const base = preferred ?? baseId(dir, pkg);
  const isTaken = (id: string) => RESERVED_IDS.has(id) || taken(id);
  if (!isTaken(base)) return base;
  // The folder name is usually the next most recognisable choice.
  const folder = slugify(path.basename(dir));
  if (folder !== base && !isGeneric(folder) && !isTaken(folder)) return folder;
  const parent = parentHint ?? slugify(path.basename(path.dirname(dir)));
  const withParent = base.startsWith(`${parent}-`) ? base : `${parent}-${base}`;
  if (!isTaken(withParent)) return withParent;
  for (let i = 2; ; i++) if (!isTaken(`${withParent}-${i}`)) return `${withParent}-${i}`;
}

const LOCKFILES: [string, PackageManager][] = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lockb", "bun"],
  ["bun.lock", "bun"],
  ["package-lock.json", "npm"],
];

/** Lockfile in the dir or (for workspace packages) any ancestor up to `stopAt`. */
export function detectPackageManager(dir: string, stopAt?: string): PackageManager {
  let d = dir;
  for (;;) {
    for (const [file, pm] of LOCKFILES) if (fs.existsSync(path.join(d, file))) return pm;
    const pkg = readPackageJson(d);
    const declared = pkg?.packageManager?.split("@")[0];
    if (declared === "pnpm" || declared === "yarn" || declared === "bun" || declared === "npm") return declared;
    if (stopAt === undefined || d === stopAt) break;
    const up = path.dirname(d);
    if (up === d || !up.startsWith(stopAt)) break;
    d = up;
  }
  return "npm";
}

export function isMonorepoRoot(dir: string, pkg: PackageJson | null): boolean {
  if (pkg?.workspaces) return true;
  return fs.existsSync(path.join(dir, "pnpm-workspace.yaml"));
}

export function detectFramework(pkg: PackageJson | null, script: string | null): Framework {
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  const has = (d: string) => d in deps;
  const cmd = (script && pkg?.scripts?.[script]) || "";
  if (has("next") && (!cmd || /\bnext\b/.test(cmd))) return "next";
  if (has("nuxt") || has("nuxi")) return "nuxt";
  if (has("astro")) return "astro";
  if (has("@sveltejs/kit")) return "sveltekit";
  if (has("@react-router/dev")) return "react-router";
  if (has("@remix-run/dev")) return /\bvite\b/.test(cmd) || has("vite") ? "remix" : "express";
  if (has("vite") && /\bvite\b/.test(cmd)) return "vite";
  if (has("next")) return "next";
  if (["express", "fastify", "hono", "koa", "@hono/node-server", "@nestjs/core"].some(has)) return "express";
  return "unknown";
}

/** Read .nvmrc / .node-version / package.json volta or engines, walking up to `stopAt`. */
export function nodeVersionRequest(dir: string, stopAt?: string): { version: string; source: string } | null {
  let d = dir;
  for (;;) {
    for (const f of [".nvmrc", ".node-version"]) {
      try {
        const v = fs.readFileSync(path.join(d, f), "utf8").trim().split(/\s/)[0];
        if (v) return { version: v, source: f };
      } catch {
        /* not there */
      }
    }
    const pkg = readPackageJson(d);
    if (pkg?.volta?.node) return { version: pkg.volta.node, source: "volta" };
    if (stopAt === undefined || d === stopAt) break;
    const up = path.dirname(d);
    if (up === d || !up.startsWith(stopAt)) break;
    d = up;
  }
  return null;
}

export function hasNodeModules(dir: string, stopAt?: string): boolean {
  let d = dir;
  for (;;) {
    if (fs.existsSync(path.join(d, "node_modules"))) return true;
    if (stopAt === undefined || d === stopAt) return false;
    const up = path.dirname(d);
    if (up === d || !up.startsWith(stopAt)) return false;
    d = up;
  }
}

/** Install needed for a project of any kind (npm deps without node_modules, uv project without .venv). */
export function projectNeedsInstall(p: { path: string; rootPath: string; hints: { installCommand?: string } }): boolean {
  const pkg = readPackageJson(p.path);
  if (pkg) return needsInstall(p.path, pkg, p.rootPath);
  if (p.hints.installCommand === "uv sync" || p.hints.installCommand === "poetry install") {
    return !fs.existsSync(path.join(p.path, ".venv")) && p.hints.installCommand === "uv sync";
  }
  return false;
}

/** Projects with no dependencies at all don't need an install. */
export function needsInstall(dir: string, pkg: PackageJson | null, stopAt?: string): boolean {
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  if (Object.keys(deps).length === 0) return false;
  return !hasNodeModules(dir, stopAt);
}
