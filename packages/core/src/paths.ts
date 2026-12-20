import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * The one name everything else derives from (service label, unit name, folders), so a
 * product rename is a one-line change.
 */
export const APP_ID = "groundcontrol";
/** launchd label (macOS LaunchAgent). */
export const SERVICE_LABEL = `dev.${APP_ID}.core`;
/** systemd --user unit (Linux). */
export const SERVICE_UNIT = `${APP_ID}.service`;

/**
 * The product's earlier name. Only `groundcontrol migrate-devdock` (and the hints that
 * point to it) use these, to find and move a Devdock-era install.
 */
export const LEGACY_APP_ID = "devdock";
export const LEGACY_SERVICE_LABEL = `dev.${LEGACY_APP_ID}.core`;
export const LEGACY_SERVICE_UNIT = `${LEGACY_APP_ID}-core.service`;

/** Expand a leading "~" to the user's home directory. */
export function expandHome(p: string, home: string = os.homedir()): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
}

export interface GroundControlPaths {
  configDir: string;
  configFile: string;
  stateDb: string;
  tokenFile: string;
  caddyDataDir: string;
  stateDir: string;
  logDir: string;
  coreLogFile: string;
  /** Core's stdout/stderr (crash output) when run by a service manager or `core start`. */
  coreOutFile: string;
  /** Written by the running core (pid), for `gctl core stop/status` in pidfile mode. */
  corePidFile: string;
  /** Ground Control's process supervisor: process table and Caddy's logs. */
  supervisorDir: string;
  accessLogFile: string;
  /** Where `gctl setup` puts a downloaded Caddy when none is installed (Linux, no Homebrew). */
  caddyBin: string;
}

/**
 * File locations (§4). Overridable with GROUNDCONTROL_CONFIG_DIR / GROUNDCONTROL_STATE_DIR
 * (used by tests and for running a second instance; the old DEVDOCK_CONFIG_DIR /
 * DEVDOCK_STATE_DIR are still read as deprecated fallbacks), then the XDG variables.
 */
export function resolvePaths(env: NodeJS.ProcessEnv = process.env): GroundControlPaths {
  return pathsFor(APP_ID, env.GROUNDCONTROL_CONFIG_DIR ?? env.DEVDOCK_CONFIG_DIR, env.GROUNDCONTROL_STATE_DIR ?? env.DEVDOCK_STATE_DIR, env);
}

/** Where a Devdock-era install kept its files (XDG-aware, no env overrides). */
export function legacyPaths(env: NodeJS.ProcessEnv = process.env): GroundControlPaths {
  return pathsFor(LEGACY_APP_ID, undefined, undefined, env);
}

/** Is a private instance requested (sandbox, tests)? Includes the deprecated DEVDOCK_* names. */
export function privateInstance(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.GROUNDCONTROL_STATE_DIR || env.GROUNDCONTROL_CONFIG_DIR || env.DEVDOCK_STATE_DIR || env.DEVDOCK_CONFIG_DIR);
}

function pathsFor(appId: string, configOverride: string | undefined, stateOverride: string | undefined, env: NodeJS.ProcessEnv): GroundControlPaths {
  const home = env.HOME ?? os.homedir();
  const configDir = configOverride ?? path.join(env.XDG_CONFIG_HOME ?? path.join(home, ".config"), appId);
  const stateDir = stateOverride ?? path.join(env.XDG_STATE_HOME ?? path.join(home, ".local", "state"), appId);
  const logDir = path.join(stateDir, "logs");
  return {
    configDir,
    configFile: path.join(configDir, "config.yaml"),
    stateDb: path.join(configDir, "state.db"),
    tokenFile: path.join(configDir, "token"),
    caddyDataDir: path.join(configDir, "caddy"),
    stateDir,
    logDir,
    coreLogFile: path.join(logDir, "core.log"),
    coreOutFile: path.join(logDir, "core.out.log"),
    corePidFile: path.join(stateDir, "core.pid"),
    supervisorDir: path.join(stateDir, "supervisor"),
    accessLogFile: path.join(stateDir, "access.log"),
    caddyBin: path.join(stateDir, "bin", "caddy"),
  };
}

/**
 * The Caddy binary core runs, and where it came from: `GROUNDCONTROL_CADDY` (an explicit
 * path), then `caddy` on the user's PATH, then the copy `gctl setup` downloaded into
 * `paths.caddyBin`.
 */
export function resolveCaddy(
  paths: Pick<GroundControlPaths, "caddyBin">,
  pathVar: string,
  env: NodeJS.ProcessEnv = process.env,
): { path: string; source: "env" | "path" | "managed" } | null {
  const exe = (p: string) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (env.GROUNDCONTROL_CADDY && exe(env.GROUNDCONTROL_CADDY)) return { path: env.GROUNDCONTROL_CADDY, source: "env" };
  for (const dir of pathVar.split(":")) {
    if (!dir) continue;
    const p = path.join(dir, "caddy");
    if (exe(p)) return { path: p, source: "path" };
  }
  return exe(paths.caddyBin) ? { path: paths.caddyBin, source: "managed" } : null;
}
