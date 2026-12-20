import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  LEGACY_SERVICE_LABEL,
  LEGACY_SERVICE_UNIT,
  connectInfo,
  connectInfoFor,
  legacyPaths,
  listRecorded,
  privateInstance,
  resolvePaths,
  stopAllRecorded,
  type GroundControlPaths,
} from "@groundcontrol/core/light";
import { GroundControlClient, type ProjectView } from "@groundcontrol/shared";
import { coreStart, serviceMode, serviceStatus, waitHealthy } from "./service.js";
import { linkBins } from "./setup.js";
import { c } from "./ui.js";

/**
 * One-time move from the Devdock-named build (same code, earlier name): stop the old
 * core, its Caddy and dev servers, move ~/.config/devdock and ~/.local/state/devdock to
 * the Ground Control locations (Caddy's local CA moves with them, so the certificate
 * already trusted in the keychain keeps working), then start the new service and bring
 * back the projects that were running.
 */

/** Process names the Devdock-era supervisor used. */
const OLD_PROC_PREFIX = "dd:";
const OLD_JOB_PREFIX = "ddjob:";

const homeOf = (env: NodeJS.ProcessEnv) => env.HOME ?? os.homedir();
const legacyPlistPath = (env: NodeJS.ProcessEnv) => path.join(homeOf(env), "Library", "LaunchAgents", `${LEGACY_SERVICE_LABEL}.plist`);
const legacyUnitPath = (env: NodeJS.ProcessEnv) =>
  path.join(env.XDG_CONFIG_HOME ?? path.join(homeOf(env), ".config"), "systemd", "user", LEGACY_SERVICE_UNIT);

export interface LegacyInstall {
  paths: GroundControlPaths;
  configDir: boolean;
  stateDir: boolean;
  /** The old LaunchAgent plist, if present. */
  plist: string | null;
  /** The old systemd unit file, if present. */
  unit: string | null;
}

/**
 * Look for a Devdock-era install (old folders or old login service). Private instances
 * (sandbox, tests: GROUNDCONTROL_CONFIG_DIR/STATE_DIR set) never see the user's real one.
 */
export function findLegacyInstall(env: NodeJS.ProcessEnv = process.env): LegacyInstall | null {
  if (privateInstance(env)) return null;
  const paths = legacyPaths(env);
  const found: LegacyInstall = {
    paths,
    configDir: fs.existsSync(paths.configDir),
    stateDir: fs.existsSync(paths.stateDir),
    plist: fs.existsSync(legacyPlistPath(env)) ? legacyPlistPath(env) : null,
    unit: fs.existsSync(legacyUnitPath(env)) ? legacyUnitPath(env) : null,
  };
  return found.configDir || found.stateDir || found.plist || found.unit ? found : null;
}

export function devdockEraDetected(env: NodeJS.ProcessEnv = process.env): boolean {
  return findLegacyInstall(env) !== null;
}

// ---- folder move (pure filesystem; unit-tested) -------------------------------------------

/**
 * Does the new location already hold a real Ground Control install? Only a config.yaml
 * counts (setup always writes one). A core of the new build that ran before migrating
 * (e.g. launchd restarting the old service after a rebuild) leaves a token, Caddy data, an
 * empty-ish state.db and a state folder, but no config.yaml: that is a stub, set aside.
 */
export function targetInUse(target: GroundControlPaths): boolean {
  return fs.existsSync(target.configFile);
}

function conflict(from: string, to: string): MigrationConflict {
  return new MigrationConflict(
    `both ${from} and ${to} exist and ${to} holds a config.yaml, so it isn't clear which install to keep. Nothing was changed.\n` +
      `  Keep the one you want: move the other aside (e.g. \`mv ${to} ${to}.bak\`), then run \`groundcontrol migrate-devdock\` again.`,
  );
}

function moveDir(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    // Different filesystems (custom XDG dirs): copy everything, then remove the original.
    fs.cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

export class MigrationConflict extends Error {}

/**
 * Move the old config and state folders to their new places. Refuses when the new
 * location already holds an install (see targetInUse); stub folders are set aside as
 * <dir>.pre-migrate-<time>.
 */
export function moveLegacyDirs(legacy: GroundControlPaths, target: GroundControlPaths, say: (s: string) => void = () => {}): void {
  const pairs = [
    { from: legacy.configDir, to: target.configDir },
    { from: legacy.stateDir, to: target.stateDir },
  ].filter((p) => fs.existsSync(p.from) && path.resolve(p.from) !== path.resolve(p.to));
  if (targetInUse(target) && pairs.length) throw conflict(pairs[0]!.from, target.configDir);
  for (const p of pairs) {
    if (fs.existsSync(p.to)) {
      const aside = `${p.to}.pre-migrate-${Date.now()}`;
      fs.renameSync(p.to, aside);
      say(`${c.yellow("!")} set aside ${p.to} (no config.yaml in it) as ${aside}`);
    }
    moveDir(p.from, p.to);
    say(`${c.green("✓")} moved ${p.from} → ${p.to}`);
  }
}

/**
 * Make a moved install fit the new name. Everything was stopped first, so the process
 * table is cleared (the new core starts with an empty one) and caddy.json is dropped
 * (core writes it at every start). The database keeps project ids, ports, folders,
 * notes and events unchanged: it stores project folders, never our own paths.
 */
export function rewriteMovedInstall(target: GroundControlPaths, say: (s: string) => void = () => {}): void {
  const table = path.join(target.supervisorDir, "procs.json");
  if (fs.existsSync(table)) {
    fs.rmSync(table);
    say(`${c.green("✓")} cleared the old process table (${table})`);
  }
  // Supervisor log files are named after the process ("dd:blog" → dd_blog.out); keep them under the new names.
  const logs = path.join(target.supervisorDir, "logs");
  if (fs.existsSync(logs)) {
    for (const f of fs.readdirSync(logs)) {
      const m = /^dd(job)?_(.*)$/.exec(f);
      if (!m) continue;
      const to = path.join(logs, `gc${m[1] ?? ""}_${m[2]}`);
      if (!fs.existsSync(to)) fs.renameSync(path.join(logs, f), to);
    }
  }
  for (const f of fs.existsSync(target.supervisorDir) ? fs.readdirSync(target.supervisorDir) : []) {
    // Exit-status files of the old processes; meaningless now.
    if (/^dd(job)?_.*\.exit$/.test(f)) fs.rmSync(path.join(target.supervisorDir, f), { force: true });
  }
  const caddyJson = path.join(target.configDir, "caddy.json");
  if (fs.existsSync(caddyJson)) fs.rmSync(caddyJson);
  // The comments setup wrote into config.yaml name the old command; settings are untouched.
  if (fs.existsSync(target.configFile)) {
    const text = fs.readFileSync(target.configFile, "utf8");
    const next = text
      .split("\n")
      .map((line) => {
        const hash = line.indexOf("#");
        if (hash < 0) return line;
        const comment = line.slice(hash).replace(/\bDevdock\b/g, "Ground Control").replace(/\bdevdock (?=[a-z])/g, "gctl ");
        return line.slice(0, hash) + comment;
      })
      .join("\n");
    if (next !== text) {
      fs.writeFileSync(target.configFile, next);
      say(`${c.green("✓")} updated the comments in ${target.configFile} (settings unchanged)`);
    }
  }
}

// ---- stopping the old install ------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The old core's pid from its pidfile, if that process is alive and is a core daemon. */
function legacyCorePid(paths: GroundControlPaths): number | null {
  let pid: number;
  try {
    pid = Number(fs.readFileSync(paths.corePidFile, "utf8").trim());
  } catch {
    return null;
  }
  if (!Number.isInteger(pid) || pid <= 1 || !alive(pid)) return null;
  try {
    const cmd = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    return /daemon\.js|devdock-core/.test(cmd) ? pid : null;
  } catch {
    return null;
  }
}

function sh(cmd: string, args: string[]): { code: number; out: string } {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 30_000 });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

/** Ids of the projects the old install is running: from its API if it answers, else its process table. */
async function runningProjects(paths: GroundControlPaths, env: NodeJS.ProcessEnv, say: (s: string) => void): Promise<string[]> {
  const info = connectInfoFor(paths, { HOME: env.HOME, GROUNDCONTROL_API_PORT: env.DEVDOCK_API_PORT });
  if (info.token) {
    try {
      const client = new GroundControlClient({ baseUrl: info.baseUrl, token: info.token, source: "cli" });
      const { projects } = await client.projects();
      const ids = projects
        .filter((p: ProjectView) => ["running", "starting", "unhealthy", "restarting"].includes(p.status))
        .map((p) => p.id);
      say(`${c.green("✓")} asked the old core (${info.baseUrl}) what is running: ${ids.length ? ids.join(", ") : "nothing"}`);
      return ids;
    } catch {
      /* not answering: fall back to the process table */
    }
  }
  const recorded = await listRecorded(paths.supervisorDir).catch(() => []);
  const ids = recorded.filter((p) => p.name.startsWith(OLD_PROC_PREFIX) && p.status === "online").map((p) => p.name.slice(OLD_PROC_PREFIX.length));
  say(`${c.green("✓")} read the old process table: ${ids.length ? `${ids.join(", ")} running` : "nothing running"}`);
  return ids;
}

/** Stop the old core (and remove its login service), then everything its supervisor runs. */
async function stopLegacy(found: LegacyInstall, say: (s: string) => void): Promise<void> {
  const mode = serviceMode();
  // Core first: while it runs, its watchdog would start Caddy and crashed servers again.
  if (mode === "launchd") {
    const target = `gui/${typeof process.getuid === "function" ? process.getuid() : 0}/${LEGACY_SERVICE_LABEL}`;
    if (sh("launchctl", ["print", target]).code === 0) {
      sh("launchctl", ["bootout", target]);
      say(`${c.green("✓")} stopped and unloaded the old LaunchAgent (${LEGACY_SERVICE_LABEL})`);
    }
    if (found.plist) {
      fs.rmSync(found.plist, { force: true });
      say(`${c.green("✓")} removed ${found.plist}`);
    }
  } else if (mode === "systemd") {
    sh("systemctl", ["--user", "disable", "--now", LEGACY_SERVICE_UNIT]);
    if (found.unit) {
      fs.rmSync(found.unit, { force: true });
      sh("systemctl", ["--user", "daemon-reload"]);
      say(`${c.green("✓")} stopped and removed the old systemd unit (${found.unit})`);
    }
  }
  const pid = legacyCorePid(found.paths);
  if (pid) {
    process.kill(pid, "SIGTERM");
    for (let i = 0; i < 100 && alive(pid); i++) await sleep(100);
    if (alive(pid)) process.kill(pid, "SIGKILL");
    say(`${c.green("✓")} stopped the old core (pid ${pid})`);
  } else say(c.dim("  the old core was not running"));
  const names = await stopAllRecorded(found.paths.supervisorDir);
  const shown = names.filter((n) => !n.startsWith(OLD_JOB_PREFIX));
  say(`${c.green("✓")} ${shown.length ? `stopped ${shown.join(", ")}` : "no old dev servers or Caddy were running"}`);
}

// ---- the command -------------------------------------------------------------------------

export interface DevdockMigrateResult {
  moved: boolean;
  wasRunning: string[];
  restarted: string[];
  log: string[];
}

export async function migrateDevdock(opts: { startCore?: boolean; alsoRestart?: string[]; env?: NodeJS.ProcessEnv } = {}): Promise<DevdockMigrateResult> {
  const env = opts.env ?? process.env;
  const result: DevdockMigrateResult = { moved: false, wasRunning: [], restarted: [], log: [] };
  const say = (s: string) => {
    result.log.push(s);
    console.log(s);
  };
  if (privateInstance(env)) {
    throw new Error("migrate-devdock moves the real ~/.config/devdock; unset GROUNDCONTROL_CONFIG_DIR/GROUNDCONTROL_STATE_DIR (and DEVDOCK_*) first.");
  }
  const found = findLegacyInstall(env);
  const target = resolvePaths(env);
  if (!found) {
    say(`No Devdock install found (${legacyPaths(env).configDir}); nothing to migrate.`);
    return result;
  }
  say(c.bold("1. Stop Devdock"));
  // Check the destination before stopping anything, so a conflict leaves the old install running.
  if ((found.configDir || found.stateDir) && targetInUse(target)) throw conflict(found.paths.configDir, target.configDir);
  result.wasRunning = await runningProjects(found.paths, env, say);
  await stopLegacy(found, say);
  // A stub install of the new build may have started its own Caddy; stop it before setting it aside.
  const stray = fs.existsSync(path.join(target.supervisorDir, "procs.json")) ? await stopAllRecorded(target.supervisorDir).catch(() => []) : [];
  if (stray.length) say(`${c.green("✓")} stopped ${stray.join(", ")} (started by a Ground Control core that ran before migrating)`);

  say(c.bold("\n2. Move files"));
  moveLegacyDirs(found.paths, target, say);
  result.moved = true;
  say(c.dim(`  Caddy's local CA moved with the config (${path.join(target.caddyDataDir, "pki", "authorities", "local", "root.crt")}), so the certificate you already trusted keeps working.`));

  say(c.bold("\n3. Update for the new name"));
  rewriteMovedInstall(target, say);

  say(c.bold("\n4. Command-line tools"));
  linkBins();

  const restart = [...new Set([...result.wasRunning, ...(opts.alsoRestart ?? [])])];
  if (opts.startCore === false) return result;
  say(c.bold("\n5. Start Ground Control"));
  const h = await coreStart();
  if (!h) throw new Error("the new core didn't come up within 30s; see `gctl core logs`");
  const svc = serviceStatus();
  say(`${c.green("✓")} groundcontrol-core is running (pid ${h.pid}; ${svc.mode}${svc.atLogin ? `, starts at login: ${svc.file}` : ""})`);
  const info = connectInfo();
  const client = new GroundControlClient({ baseUrl: info.baseUrl, token: info.token!, source: "cli" });
  for (const id of restart) {
    try {
      const r = await client.start(id, { waitUntilReady: false });
      if (r.ok) {
        result.restarted.push(id);
        say(`${c.green("✓")} started ${id} again`);
      } else say(`${c.yellow("!")} could not start ${id}: ${r.error ?? "unknown error"}`);
    } catch (err) {
      say(`${c.yellow("!")} could not start ${id}: ${(err as Error).message}`);
    }
  }
  if (!restart.length) say(c.dim("  no projects were running, so none were started"));
  // Caddy may still have been starting when core first answered; ask again for the final URL.
  const latest = (await waitHealthy(5000)) ?? h;
  say(`\nDashboard: ${c.blue(latest.dashboardUrl)}`);
  say(
    c.dim(
      "Dev servers now get GROUNDCONTROL_URL, GROUNDCONTROL_<DEP>_URL etc. instead of DEVDOCK_*; update any project code that reads the old names.\n" +
        "If an agent's MCP config runs `devdock-mcp`, point it at `groundcontrol-mcp` (Claude Code: `claude mcp remove devdock && claude mcp add groundcontrol -- groundcontrol-mcp`).",
    ),
  );
  const trays = ["/Applications/Devdock.app", path.join(os.homedir(), "Applications", "Devdock.app")].filter((p) => fs.existsSync(p));
  const trayLogin = path.join(os.homedir(), "Library", "LaunchAgents", "Devdock.plist");
  if (trays.length || fs.existsSync(trayLogin)) {
    say(
      `${c.yellow("!")} The Devdock tray app is the old build${trays.length ? ` (${trays.join(", ")})` : ""}. Quit it, turn off its "Start at login"` +
        `${fs.existsSync(trayLogin) ? ` (or delete ${trayLogin})` : ""}, delete it, and build Ground Control.app: pnpm --filter @groundcontrol/tray build`,
    );
  }
  return result;
}
