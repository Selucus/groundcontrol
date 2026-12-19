import os from "node:os";
import path from "node:path";

/**
 * The one name everything else derives from (service label, unit name, folders), so a
 * product rename is a one-line change.
 */
export const APP_ID = "devdock";
/** launchd label (macOS LaunchAgent). */
export const SERVICE_LABEL = `dev.${APP_ID}.core`;
/** systemd --user unit (Linux). */
export const SERVICE_UNIT = `${APP_ID}-core.service`;

/** Expand a leading "~" to the user's home directory. */
export function expandHome(p: string, home: string = os.homedir()): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
}

export interface DevdockPaths {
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
  /** Written by the running core (pid), for `devdock core stop/status` in pidfile mode. */
  corePidFile: string;
  /** Devdock's process supervisor: process table and Caddy's logs. */
  supervisorDir: string;
  accessLogFile: string;
}

/**
 * File locations (§4). Overridable with DEVDOCK_CONFIG_DIR / DEVDOCK_STATE_DIR
 * (used by tests and for running a second instance), then the XDG variables.
 */
export function resolvePaths(env: NodeJS.ProcessEnv = process.env): DevdockPaths {
  const home = env.HOME ?? os.homedir();
  const configDir =
    env.DEVDOCK_CONFIG_DIR ?? path.join(env.XDG_CONFIG_HOME ?? path.join(home, ".config"), APP_ID);
  const stateDir =
    env.DEVDOCK_STATE_DIR ??
    path.join(env.XDG_STATE_HOME ?? path.join(home, ".local", "state"), APP_ID);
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
  };
}
