import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHome, parseConfig, privateInstance, resolvePaths, stopAllRecorded, type GroundControlPaths } from "@groundcontrol/core/light";
import { confirm, interactive } from "./prompt.js";
import { serviceStatus, serviceUninstall } from "./service.js";
import { untrust } from "./setup.js";
import { bundled } from "./system.js";
import { c } from "./ui.js";

/**
 * `gctl uninstall`: stop everything Ground Control runs, remove its login service and the
 * command links it made, and (with --purge, or when you say yes) its HTTPS CA, config and
 * state. Never touches project folders.
 */

export const LINK_NAMES = ["groundcontrol", "gctl", "groundcontrol-mcp", "devdock", "devdock-mcp"];

export interface UninstallPlan {
  /** Symlinks into this install to delete. */
  links: string[];
  /** When a package manager owns the command links: the command that removes them. */
  packageManagerHint: string | null;
  /** Folders deleted on purge (config + state). */
  dirs: string[];
  /** Folders we refuse to delete because a scan root lives inside them. */
  keptDirs: string[];
  purge: boolean;
}

const within = (child: string, parent: string) => child === parent || child.startsWith(`${parent}${path.sep}`);

/** Symlinks named like our commands, in `dirs`, that resolve into `root`. */
export function ourLinks(dirs: string[], root: string, names: string[] = LINK_NAMES): string[] {
  const out: string[] = [];
  let realRoot = root;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    /* use as is */
  }
  for (const dir of [...new Set(dirs)]) {
    for (const name of names) {
      const link = path.join(dir, name);
      const st = fs.lstatSync(link, { throwIfNoEntry: false });
      if (!st?.isSymbolicLink()) continue;
      const dest = path.resolve(dir, fs.readlinkSync(link));
      let real = dest;
      try {
        real = fs.realpathSync(dest);
      } catch {
        /* dangling: judge by the link text */
      }
      if (within(dest, root) || within(real, realRoot)) out.push(link);
    }
  }
  return out;
}

export function planUninstall(opts: {
  purge: boolean;
  paths: Pick<GroundControlPaths, "configDir" | "stateDir">;
  scanRoots: string[];
  linkDirs: string[];
  root: string;
  packaged: boolean;
  privateInstance: boolean;
  home?: string;
}): UninstallPlan {
  const home = opts.home ?? os.homedir();
  // npm/Homebrew made the links and will remove them; a private instance shares the global ones.
  const links = opts.packaged || opts.privateInstance ? [] : ourLinks(opts.linkDirs, opts.root);
  const packageManagerHint = opts.packaged && !opts.privateInstance ? (/\/Cellar\//.test(opts.root) ? "brew uninstall groundcontrol" : "npm uninstall -g @selucus/groundcontrol") : null;
  const dirs: string[] = [];
  const keptDirs: string[] = [];
  if (opts.purge) {
    for (const d of [opts.paths.configDir, opts.paths.stateDir]) {
      if (!fs.existsSync(d)) continue;
      const roots = opts.scanRoots.map((r) => path.resolve(expandHome(r, home)));
      // Never delete home itself, an ancestor of it, or a folder holding projects we scan.
      if (within(home, d) || d === path.parse(d).root || roots.some((r) => within(r, d))) keptDirs.push(d);
      else dirs.push(d);
    }
  }
  return { links, packageManagerHint, dirs, keptDirs, purge: opts.purge };
}

function scanRootsFromConfig(paths: GroundControlPaths): string[] {
  try {
    const r = parseConfig(fs.readFileSync(paths.configFile, "utf8"));
    return r.ok ? r.config.settings.scanRoots : [];
  } catch {
    return [];
  }
}

const tilde = (p: string) => (p.startsWith(os.homedir()) ? `~${p.slice(os.homedir().length)}` : p);

export async function uninstall(opts: { purge?: boolean; yes?: boolean }): Promise<void> {
  const paths = resolvePaths();
  const b = bundled();
  const pathDirs = (process.env.PATH ?? "").split(":").filter(Boolean);
  const linkDirs = [...pathDirs, "/opt/homebrew/bin", "/usr/local/bin", path.join(os.homedir(), ".local/bin"), path.join(os.homedir(), "bin")];
  const svc = serviceStatus(paths);

  if (!opts.yes && interactive()) {
    console.log(`This stops every dev server Ground Control runs, the core and Caddy, and removes the ${svc.mode === "pidfile" ? "background process" : "login service"}.`);
    console.log(c.dim("Your project folders are not touched."));
    if (!(await confirm("Uninstall Ground Control?", true))) return;
  }
  const purge = opts.purge ?? (interactive() && !opts.yes ? await confirm(`Also delete settings, history, logs and the HTTPS certificate (${tilde(paths.configDir)}, ${tilde(paths.stateDir)})?`, false) : false);
  const plan = planUninstall({ purge, paths, scanRoots: scanRootsFromConfig(paths), linkDirs, root: b.root, packaged: b.packaged, privateInstance: privateInstance() });

  const done = (s: string) => console.log(`${c.green("✓")} ${s}`);
  const warn = (s: string) => console.log(`${c.yellow("!")} ${s}`);

  // Untrust first: on Linux `caddy untrust` needs Caddy's admin API, which stops below.
  if (plan.purge && fs.existsSync(path.join(paths.caddyDataDir, "pki", "authorities", "local", "root.crt"))) {
    try {
      await untrust({ quiet: true });
    } catch (err) {
      warn(`couldn't untrust the HTTPS certificate: ${(err as Error).message}`);
    }
  }

  const removedService = await serviceUninstall();
  done(removedService ? `removed the login service (${tilde(removedService)}) and stopped core` : svc.running ? "stopped core" : "core was not running");
  const stopped = await stopAllRecorded(paths.supervisorDir).catch(() => [] as string[]);
  const servers = stopped.filter((n) => !/caddy/i.test(n));
  done(stopped.length ? `stopped ${servers.length} dev server${servers.length === 1 ? "" : "s"}${stopped.length > servers.length ? " and Caddy" : ""}` : "no dev servers were running");

  for (const link of plan.links) {
    try {
      fs.unlinkSync(link);
      done(`removed ${link}`);
    } catch (err) {
      warn(`couldn't remove ${link}: ${(err as Error).message}`);
    }
  }

  for (const d of plan.dirs) {
    fs.rmSync(d, { recursive: true, force: true });
    done(`deleted ${tilde(d)}`);
  }
  for (const d of plan.keptDirs) warn(`kept ${tilde(d)}: it contains a folder you scan for projects`);
  if (!plan.purge) console.log(c.dim(`Kept your settings and history in ${tilde(paths.configDir)} and ${tilde(paths.stateDir)} (gctl uninstall --purge removes them).`));

  console.log(`\n${c.bold("Ground Control is uninstalled.")} Your project folders were not touched.`);
  if (plan.packageManagerHint) console.log(`To remove the commands too: ${c.cyan(plan.packageManagerHint)}`);
}
