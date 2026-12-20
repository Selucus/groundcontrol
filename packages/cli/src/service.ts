import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { SERVICE_LABEL, SERVICE_UNIT, connectInfo, privateInstance, resolvePaths, type GroundControlPaths } from "@groundcontrol/core/light";
import { GroundControlClient, type HealthInfo } from "@groundcontrol/shared";
import { devdockEraDetected } from "./migrate-devdock.js";
import { bundled, stableNode } from "./system.js";
import { c } from "./ui.js";

/**
 * Runs groundcontrol-core under the OS service manager, without sudo:
 * - macOS: a LaunchAgent (~/Library/LaunchAgents/<label>.plist), managed with launchctl;
 * - Linux: a systemd --user unit;
 * - otherwise, and whenever GROUNDCONTROL_STATE_DIR / GROUNDCONTROL_CONFIG_DIR point at a private
 *   instance (sandbox, tests): a detached process tracked by a pidfile.
 * GROUNDCONTROL_SERVICE=launchd|systemd|pidfile forces a mode.
 *
 * Dev servers are not children of core in any mode that matters: they run in their own
 * sessions, so stopping or restarting core leaves them running.
 */
export type ServiceMode = "launchd" | "systemd" | "pidfile";

export function serviceMode(env: NodeJS.ProcessEnv = process.env): ServiceMode {
  const forced = env.GROUNDCONTROL_SERVICE;
  if (forced === "launchd" || forced === "systemd" || forced === "pidfile") return forced;
  if (privateInstance(env)) return "pidfile";
  if (process.platform === "darwin" && fs.existsSync("/bin/launchctl")) return "launchd";
  if (process.platform === "linux" && systemdUserAvailable()) return "systemd";
  return "pidfile";
}

function systemdUserAvailable(): boolean {
  try {
    execFileSync("systemctl", ["--user", "show-environment"], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export interface ServiceStatus {
  mode: ServiceMode;
  /** The unit/plist exists (always true for pidfile mode). */
  installed: boolean;
  /** Where the service definition lives (plist/unit/pidfile). */
  file: string;
  /** Starts at login (launchd/systemd only). */
  atLogin: boolean;
  running: boolean;
  pid: number | null;
}

// ---- shared helpers --------------------------------------------------------------------

function sh(cmd: string, args: string[]): { code: number; out: string } {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 30_000 });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The pid in core's pidfile, if that process is alive and is a groundcontrol-core. */
export function pidfileCore(paths: GroundControlPaths = resolvePaths()): number | null {
  let pid: number;
  try {
    pid = Number(fs.readFileSync(paths.corePidFile, "utf8").trim());
  } catch {
    return null;
  }
  if (!Number.isInteger(pid) || pid <= 1 || !alive(pid)) return null;
  try {
    const cmd = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    return /daemon\.js|groundcontrol-core/.test(cmd) ? pid : null;
  } catch {
    return null;
  }
}

export async function health(timeoutMs = 1500): Promise<HealthInfo | null> {
  const info = connectInfo();
  if (!info.token) return null;
  try {
    return await new GroundControlClient({ baseUrl: info.baseUrl, token: info.token, source: "cli" }).request<HealthInfo>("GET", "/health", undefined, timeoutMs);
  } catch {
    return null;
  }
}

export async function waitHealthy(timeoutMs: number, notPid?: number | null): Promise<HealthInfo | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const h = await health(2000);
    if (h && h.pid !== notPid) return h;
    await sleep(500);
  }
  return null;
}

function daemonPath(): string {
  const { daemon } = bundled();
  if (!fs.existsSync(daemon)) throw new Error(`core is not built (${daemon}). Run \`pnpm build\` in the Ground Control repo.`);
  return daemon;
}

/** Environment the service gets: enough for core to find the user's shell and tools. */
function serviceEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ["PATH", "SHELL", "LANG", "GROUNDCONTROL_CADDY_ADMIN", "GROUNDCONTROL_API_PORT", "GROUNDCONTROL_LOG_LEVEL"]) {
    const v = process.env[k];
    if (v) env[k] = v;
  }
  return env;
}

// ---- launchd ---------------------------------------------------------------------------

const uid = () => (typeof process.getuid === "function" ? process.getuid() : 0);
const launchdTarget = () => `gui/${uid()}/${SERVICE_LABEL}`;
export const plistPath = () => path.join(os.homedir(), "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function launchdPlist(opts: { node: string; daemon: string; outFile: string; home: string; env: Record<string, string> }): string {
  const envXml = Object.entries(opts.env)
    .map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(SERVICE_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(opts.node)}</string>
    <string>${xml(opts.daemon)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(opts.home)}</string>
  <key>RunAtLoad</key>
  <true/>
  <!-- Restart after a crash; a clean exit (gctl core stop) stays stopped. -->
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <!-- Dev servers run in their own sessions; never kill them along with core. -->
  <key>AbandonProcessGroup</key>
  <true/>
  <!-- Not Background: that would throttle the dev servers core starts. -->
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${xml(opts.outFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(opts.outFile)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
</dict>
</plist>
`;
}

function launchdLoaded(): boolean {
  return sh("launchctl", ["print", launchdTarget()]).code === 0;
}

function launchdPid(): number | null {
  const r = sh("launchctl", ["print", launchdTarget()]);
  if (r.code !== 0) return null;
  const m = /^\s*pid = (\d+)/m.exec(r.out);
  return m ? Number(m[1]) : null;
}

function launchdInstall(paths: GroundControlPaths): { changed: boolean } {
  const file = plistPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.dirname(paths.coreOutFile), { recursive: true });
  const text = launchdPlist({ node: stableNode(), daemon: daemonPath(), outFile: paths.coreOutFile, home: os.homedir(), env: serviceEnv() });
  const prev = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  const changed = prev !== text;
  if (changed) fs.writeFileSync(file, text);
  const loaded = launchdLoaded();
  if (loaded && changed) sh("launchctl", ["bootout", launchdTarget()]); // reload the new definition
  if (!loaded || changed) {
    const r = sh("launchctl", ["bootstrap", `gui/${uid()}`, file]);
    if (r.code !== 0 && !launchdLoaded()) throw new Error(`launchctl bootstrap failed: ${r.out}`);
  }
  return { changed };
}

// ---- systemd ---------------------------------------------------------------------------

export const unitPath = () =>
  path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "systemd", "user", SERVICE_UNIT);

const sdq = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

export function systemdUnit(opts: { node: string; daemon: string; outFile: string; env: Record<string, string> }): string {
  const env = Object.entries(opts.env)
    .map(([k, v]) => `Environment=${sdq(`${k}=${v}`)}`)
    .join("\n");
  return `[Unit]
Description=Ground Control core (local dev server manager)
After=network.target

[Service]
Type=simple
ExecStart=${sdq(opts.node)} ${sdq(opts.daemon)}
WorkingDirectory=%h
Restart=on-failure
RestartSec=3
# Dev servers and Caddy run in their own sessions and must outlive core restarts.
KillMode=process
StandardOutput=append:${opts.outFile}
StandardError=append:${opts.outFile}
${env}

[Install]
WantedBy=default.target
`;
}

function systemctl(...args: string[]): { code: number; out: string } {
  return sh("systemctl", ["--user", ...args]);
}

function systemdInstall(paths: GroundControlPaths): void {
  const file = unitPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.dirname(paths.coreOutFile), { recursive: true });
  const text = systemdUnit({ node: stableNode(), daemon: daemonPath(), outFile: paths.coreOutFile, env: serviceEnv() });
  const prev = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  if (prev !== text) {
    fs.writeFileSync(file, text);
    systemctl("daemon-reload");
  }
  const r = systemctl("enable", SERVICE_UNIT);
  if (r.code !== 0) throw new Error(`systemctl --user enable failed: ${r.out}`);
}

function systemdPid(): number | null {
  const r = systemctl("show", "-p", "MainPID", "--value", SERVICE_UNIT);
  const n = Number(r.out.trim());
  return r.code === 0 && n > 0 ? n : null;
}

// ---- pidfile ---------------------------------------------------------------------------

function pidfileStart(paths: GroundControlPaths): void {
  if (pidfileCore(paths)) return;
  const daemon = daemonPath();
  fs.mkdirSync(path.dirname(paths.coreOutFile), { recursive: true });
  const fd = fs.openSync(paths.coreOutFile, "a");
  try {
    const child = spawn(stableNode(), [daemon], {
      detached: true,
      stdio: ["ignore", fd, fd],
      cwd: os.homedir(),
      env: process.env,
    });
    child.unref();
  } finally {
    fs.closeSync(fd);
  }
}

async function pidfileStop(paths: GroundControlPaths): Promise<boolean> {
  const pid = pidfileCore(paths);
  if (!pid) return false;
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 100 && alive(pid); i++) await sleep(100);
  if (alive(pid)) process.kill(pid, "SIGKILL");
  return true;
}

// ---- public commands -------------------------------------------------------------------

export function serviceStatus(paths: GroundControlPaths = resolvePaths()): ServiceStatus {
  const mode = serviceMode();
  if (mode === "launchd") {
    const pid = launchdPid();
    const installed = fs.existsSync(plistPath());
    return { mode, installed, file: plistPath(), atLogin: installed, running: pid !== null, pid };
  }
  if (mode === "systemd") {
    const pid = systemdPid();
    const installed = fs.existsSync(unitPath());
    const enabled = systemctl("is-enabled", SERVICE_UNIT).out.trim() === "enabled";
    return { mode, installed, file: unitPath(), atLogin: enabled, running: pid !== null, pid };
  }
  const pid = pidfileCore(paths);
  return { mode, installed: true, file: paths.corePidFile, atLogin: false, running: pid !== null, pid };
}

/**
 * Refuse to start a second core: one answering on the API port that this service
 * mode doesn't manage (a PM2-era core, or one started in another mode).
 */
async function assertNoForeignCore(paths: GroundControlPaths): Promise<void> {
  const h = await health(1500);
  if (!h) return;
  const st = serviceStatus(paths);
  if (st.pid === h.pid) return;
  throw new Error(
    `another groundcontrol-core (pid ${h.pid}) is already answering on ${connectInfo().baseUrl}, outside the ${st.mode} service.` +
      ` If it was started by PM2 (the earlier PM2-based Devdock), run \`gctl migrate-pm2\`; otherwise stop it first.`,
  );
}

/** Install (if needed) and start core. Returns the healthy core's info, or null on timeout. */
export async function coreStart(opts: { wait?: number } = {}): Promise<HealthInfo | null> {
  const paths = resolvePaths();
  if (devdockEraDetected()) {
    throw new Error("this machine still has a Devdock install (the earlier name); run `gctl migrate-devdock` to move it to Ground Control first.");
  }
  await assertNoForeignCore(paths);
  const mode = serviceMode();
  if (mode === "launchd") {
    launchdInstall(paths);
    sh("launchctl", ["kickstart", launchdTarget()]); // no-op if already running
  } else if (mode === "systemd") {
    systemdInstall(paths);
    const r = systemctl("start", SERVICE_UNIT);
    if (r.code !== 0) throw new Error(`systemctl --user start failed: ${r.out}`);
  } else pidfileStart(paths);
  return waitHealthy(opts.wait ?? 30_000);
}

/** Stop core. Dev servers and Caddy keep running (the next core re-adopts them). */
export async function coreStop(): Promise<boolean> {
  const paths = resolvePaths();
  const mode = serviceMode();
  if (mode === "launchd") {
    const pid = launchdPid();
    if (!pid) return false;
    // A clean exit keeps it stopped (KeepAlive only restarts after a crash).
    sh("launchctl", ["kill", "SIGTERM", launchdTarget()]);
    for (let i = 0; i < 100 && alive(pid); i++) await sleep(100);
    return true;
  }
  if (mode === "systemd") {
    const was = systemdPid() !== null;
    systemctl("stop", SERVICE_UNIT);
    return was;
  }
  return pidfileStop(paths);
}

export async function coreRestart(): Promise<HealthInfo | null> {
  const paths = resolvePaths();
  const before = serviceStatus(paths).pid;
  const mode = serviceMode();
  if (mode === "launchd") {
    launchdInstall(paths); // picks up a moved node/daemon path
    sh("launchctl", ["kickstart", "-k", launchdTarget()]);
  } else if (mode === "systemd") {
    systemdInstall(paths);
    systemctl("restart", SERVICE_UNIT);
  } else {
    await pidfileStop(paths);
    pidfileStart(paths);
  }
  return waitHealthy(30_000, before);
}

/** Remove the login service (core is stopped; dev servers keep running). */
export async function serviceUninstall(): Promise<string | null> {
  const mode = serviceMode();
  if (mode === "launchd") {
    if (launchdLoaded()) sh("launchctl", ["bootout", launchdTarget()]);
    if (!fs.existsSync(plistPath())) return null;
    fs.rmSync(plistPath());
    return plistPath();
  }
  if (mode === "systemd") {
    systemctl("disable", "--now", SERVICE_UNIT);
    if (!fs.existsSync(unitPath())) return null;
    fs.rmSync(unitPath());
    systemctl("daemon-reload");
    return unitPath();
  }
  await pidfileStop(resolvePaths());
  return null;
}

/** Print core's log (pino JSON lines, shown readably) and its stdout/stderr file. */
export function coreLogs(opts: { follow?: boolean; lines?: number }): Promise<void> {
  const paths = resolvePaths();
  const files = [paths.coreLogFile, paths.coreOutFile].filter((f) => fs.existsSync(f));
  if (!files.length) {
    console.log(c.dim(`no core logs yet (${paths.coreLogFile})`));
    return Promise.resolve();
  }
  const args = ["-n", String(opts.lines ?? 100), ...(opts.follow ? ["-F"] : []), ...files];
  const child = spawn("tail", args, { stdio: ["ignore", "pipe", "inherit"] });
  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => console.log(formatLogLine(line)));
  return new Promise((resolve) => child.on("close", () => resolve()));
}

const LEVELS: Record<number, (s: string) => string> = {
  10: (s) => c.gray(s),
  20: (s) => c.gray(s),
  30: (s) => c.green(s),
  40: (s) => c.yellow(s),
  50: (s) => c.red(s),
  60: (s) => c.red(s),
};
const LEVEL_NAMES: Record<number, string> = { 10: "trace", 20: "debug", 30: "info", 40: "warn", 50: "error", 60: "fatal" };

export function formatLogLine(line: string): string {
  if (!line.startsWith("{")) return line;
  try {
    const o = JSON.parse(line) as Record<string, unknown>;
    const { time, level, msg, pid: _pid, hostname: _h, name: _n, ...rest } = o;
    const lv = Number(level);
    const t = typeof time === "number" ? new Date(time).toLocaleTimeString() : "";
    const extra = Object.keys(rest).length ? ` ${c.dim(JSON.stringify(rest))}` : "";
    return `${c.dim(t)} ${(LEVELS[lv] ?? ((s: string) => s))((LEVEL_NAMES[lv] ?? String(level)).padEnd(5))} ${String(msg ?? "")}${extra}`;
  } catch {
    return line;
  }
}
