import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { connectInfo, expandHome, packageVersion, parseConfig, resolvePaths, type GroundControlPaths } from "@groundcontrol/core/light";
import { GroundControlClient, type HealthInfo, type ProjectView } from "@groundcontrol/shared";
import { caddyVersion, findCaddy } from "./caddy.js";
import { pm2EraDetected, pm2Home } from "./migrate.js";
import { findLegacyInstall } from "./migrate-devdock.js";
import { health as probeHealth, serviceStatus, type ServiceStatus } from "./service.js";
import { c } from "./ui.js";

/**
 * `gctl doctor`: one check per line. Anything that isn't ✓ says exactly what fixes it.
 * `ok` is false only when something is broken (✗); warnings (!) don't fail it.
 */

export type CheckStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  id: string;
  status: CheckStatus;
  title: string;
  detail?: string;
  /** The command or action that fixes it (always set unless status is "ok"). */
  fix?: string;
}

export interface DoctorReport {
  ok: boolean;
  version: string;
  platform: NodeJS.Platform;
  dashboardUrl: string | null;
  checks: DoctorCheck[];
}

const okc = (id: string, title: string, detail?: string): DoctorCheck => ({ id, status: "ok", title, ...(detail ? { detail } : {}) });
const warnc = (id: string, title: string, fix: string, detail?: string): DoctorCheck => ({ id, status: "warn", title, fix, ...(detail ? { detail } : {}) });
const failc = (id: string, title: string, fix: string, detail?: string): DoctorCheck => ({ id, status: "fail", title, fix, ...(detail ? { detail } : {}) });

export function summarize(checks: DoctorCheck[], meta: { version: string; platform: NodeJS.Platform; dashboardUrl: string | null }): DoctorReport {
  return { ok: !checks.some((ch) => ch.status === "fail"), ...meta, checks };
}

const tilde = (p: string, home = os.homedir()) => (p === home ? "~" : p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p);
const q = (p: string) => (/[^\w@%+=:,./~-]/.test(p) ? JSON.stringify(p) : p);

export function nodeCheck(version: string = process.version): DoctorCheck {
  const major = Number(version.replace(/^v/, "").split(".")[0]);
  return major >= 22 ? okc("node", `Node ${version}`) : failc("node", `Node ${version} is too old (Ground Control needs 22+)`, "install Node 22 or newer (https://nodejs.org, or `brew install node`)");
}

export function caddyCheck(found: { path: string; source: string } | null, version: string | null, platform: NodeJS.Platform = process.platform): DoctorCheck {
  if (found) return okc("caddy", `Caddy ${version ?? ""}`.trim(), `${tilde(found.path)}${found.source === "managed" ? ", downloaded by setup" : ""}`);
  const fix = platform === "darwin" ? "brew install caddy (or `gctl setup`, which can install it)" : "gctl setup (downloads the official Caddy release), or see https://caddyserver.com/docs/install";
  return failc("caddy", "Caddy is not installed, so https://<project>.localhost URLs don't work", fix);
}

export function configCheck(paths: Pick<GroundControlPaths, "configFile">): DoctorCheck {
  if (!fs.existsSync(paths.configFile)) return failc("config", "No config yet", "gctl setup");
  const r = parseConfig(fs.readFileSync(paths.configFile, "utf8"));
  if (r.ok) return okc("config", "Config is valid", tilde(paths.configFile));
  const first = r.errors[0]!;
  return failc(
    "config",
    `Config has ${r.errors.length} error${r.errors.length === 1 ? "" : "s"}`,
    `edit ${tilde(paths.configFile)}${first.line ? ` line ${first.line}` : ""}: ${first.message}`,
    r.errors.map((e) => `line ${e.line ?? "?"}: ${e.message}`).join("; "),
  );
}

export function serviceCheck(svc: ServiceStatus): DoctorCheck {
  if (svc.mode === "pidfile") return okc("service", "Core runs as a background process (not started at login)", tilde(svc.file));
  if (!svc.installed) return failc("service", `Login service not installed (${svc.mode})`, "gctl core start");
  if (!svc.atLogin) return warnc("service", `Login service installed but not enabled at login (${svc.mode})`, "gctl core start");
  return okc("service", `Login service installed (${svc.mode})`, tilde(svc.file));
}

export function coreCheck(svc: ServiceStatus, h: HealthInfo | null, baseUrl: string): DoctorCheck {
  if (h && svc.running && svc.pid !== h.pid && svc.mode !== "pidfile")
    return warnc("core", `A core (pid ${h.pid}) answers, but not the one the ${svc.mode} service runs`, "gctl core restart");
  if (h) return okc("core", `Core API v${h.version} answering`, `pid ${h.pid}, up ${Math.round(h.uptimeSec / 60)}m, ${Math.round(h.rssBytes / 1024 / 1024)} MB`);
  if (svc.running) return failc("core", `Core is running (pid ${svc.pid}) but its API doesn't answer on ${baseUrl}`, "gctl core logs, then gctl core restart");
  return failc("core", "Core is not running", "gctl core start (if it won't stay up: gctl core logs)");
}

/** Caddy proxy state from core's health, including the 443 → 8443 fallback. */
export function proxyCheck(h: HealthInfo, caddyPath: string | null, platform: NodeJS.Platform = process.platform): DoctorCheck {
  const cd = h.caddy;
  if (!cd.ok) {
    if (/not installed/i.test(cd.error ?? "")) return failc("proxy", "Proxy is down: Caddy is not installed", platform === "darwin" ? "brew install caddy, then gctl core restart" : "gctl setup");
    return failc("proxy", "Proxy (Caddy) is not running", "gctl core restart (details: gctl core logs)", cd.error);
  }
  const port = cd.httpsPort ?? cd.httpPort;
  const where = cd.httpsPort ? `https on :${cd.httpsPort}` : `http on :${cd.httpPort}`;
  if (cd.error && /fallback/i.test(cd.error)) {
    const denied = /permission denied/i.test(cd.error);
    const holder = /held by ([^;(]+)/.exec(cd.error)?.[1]?.trim();
    const wanted = Number(/port (\d+)/.exec(cd.error.replace(/^Using fallback ports?[^:]*:/i, ""))?.[1]) || null;
    const fix =
      denied && platform === "linux" && caddyPath
        ? `sudo setcap cap_net_bind_service=+ep ${caddyPath}, then gctl core restart`
        : `quit ${holder ?? "the app using it"} to free :${wanted ?? "the port"}; Ground Control moves back by itself within ~2 minutes (or keep using :${port})`;
    const title = wanted ? `Proxy on :${port} instead of :${wanted}, so URLs look like https://<id>.localhost:${port}` : `Proxy on fallback ports (${where})`;
    return warnc("proxy", title, fix, cd.error.replace(/^Using fallback ports?[^:]*:\s*/i, ""));
  }
  return okc("proxy", `Proxy running (${where})`, cd.error);
}

export function trustCheck(h: HealthInfo): DoctorCheck | null {
  if (!h.https.enabled) return null;
  if (h.https.trusted) return okc("trust", "HTTPS certificate trusted", "Firefox keeps its own list: if it still warns, restart it");
  return warnc("trust", "HTTPS certificate not trusted: browsers warn on every project URL", "gctl trust (or click Trust in the dashboard)");
}

/** Missing or empty scan folders. `projects` (when core answers) counts what each root holds. */
export function rootChecks(roots: { path: string; exists: boolean }[], projects: Pick<ProjectView, "path" | "registryStatus">[] | null, home = os.homedir()): DoctorCheck[] {
  if (roots.length === 0) return [failc("roots", "No scan folders configured", "gctl roots (shows folders that hold projects), then gctl roots add <dir>")];
  return roots.map((r) => {
    const abs = expandHome(r.path, home);
    if (!r.exists) return warnc("roots", `Scan folder ${tilde(abs, home)} doesn't exist`, `gctl roots rm ${q(r.path)} (or create the folder)`);
    if (!projects) return okc("roots", `Scan folder ${tilde(abs, home)}`);
    // Core stores real paths, so a symlinked root (/tmp → /private/tmp, ~/code → /Volumes/…) must be resolved too.
    let real = abs;
    try {
      real = fs.realpathSync(abs);
    } catch {
      /* keep as written */
    }
    const under = (p: string, dir: string) => p === dir || p.startsWith(`${dir}/`);
    const n = projects.filter((p) => p.registryStatus !== "missing" && (under(p.path, abs) || under(p.path, real))).length;
    if (n === 0) return warnc("roots", `No projects found in ${tilde(abs, home)}`, "gctl roots (lists folders under ~ that do hold projects), then gctl roots add <dir>");
    return okc("roots", `Scan folder ${tilde(abs, home)}`, `${n} project${n === 1 ? "" : "s"}`);
  });
}

/** iCloud offloads a file by keeping its size but dropping its blocks (see core's envfiles.ts). */
export function isOffloaded(st: Pick<fs.Stats, "size" | "blocks">): boolean {
  return st.size > 0 && st.blocks === 0;
}

/** Is this folder synced by iCloud Drive, and how many of its projects' files are offloaded? */
export function icloudInfo(dir: string, home = os.homedir()): { synced: boolean; offloaded: number; sampled: number } {
  let real = dir;
  try {
    real = fs.realpathSync(dir);
  } catch {
    return { synced: false, offloaded: 0, sampled: 0 };
  }
  const mobile = path.join(home, "Library", "Mobile Documents");
  const within = (p: string, parent: string) => p === parent || p.startsWith(`${parent}/`);
  let synced = within(real, mobile);
  for (const top of ["Desktop", "Documents"]) {
    if (within(real, path.join(home, top)) && fs.existsSync(path.join(mobile, "com~apple~CloudDocs", top))) synced = true;
  }
  let offloaded = 0;
  let sampled = 0;
  const look = (file: string) => {
    try {
      const st = fs.statSync(file);
      sampled++;
      if (isOffloaded(st)) offloaded++;
    } catch {
      /* not there */
    }
  };
  let kids: fs.Dirent[] = [];
  try {
    kids = fs.readdirSync(real, { withFileTypes: true });
  } catch {
    /* unreadable */
  }
  for (const k of kids.slice(0, 300)) {
    if (!k.isDirectory() || k.name.startsWith(".") || k.name === "node_modules") continue;
    for (const f of ["package.json", "pyproject.toml", "package-lock.json", "pnpm-lock.yaml"]) look(path.join(real, k.name, f));
  }
  return { synced: synced || offloaded > 0, offloaded, sampled };
}

export function icloudChecks(roots: string[], platform: NodeJS.Platform = process.platform, home = os.homedir(), info = icloudInfo): DoctorCheck[] {
  if (platform !== "darwin") return [];
  const out: DoctorCheck[] = [];
  for (const r of roots) {
    const abs = expandHome(r, home);
    const i = info(abs, home);
    if (!i.synced) continue;
    const fix = `in Finder, right-click ${tilde(abs, home)} → Keep Downloaded (or move your projects out of iCloud Drive)`;
    out.push(
      i.offloaded > 0
        ? warnc("icloud", `${tilde(abs, home)} is in iCloud Drive and ${i.offloaded} project file${i.offloaded === 1 ? " is" : "s are"} offloaded: starts will be slow`, fix)
        : warnc("icloud", `${tilde(abs, home)} is in iCloud Drive: macOS may offload files, which makes starts slow`, fix),
    );
  }
  return out;
}

export function legacyChecks(): DoctorCheck[] {
  const out: DoctorCheck[] = [];
  const legacy = findLegacyInstall();
  if (legacy) {
    const what = [legacy.configDir && legacy.paths.configDir, legacy.stateDir && legacy.paths.stateDir, legacy.plist, legacy.unit].filter(Boolean).map((p) => tilde(String(p)));
    out.push(failc("devdock", "An old Devdock install is still here", "gctl migrate-devdock", what.join(", ")));
  }
  if (pm2EraDetected()) out.push(warnc("pm2", `PM2 still has Devdock entries (${tilde(pm2Home())})`, "gctl migrate-pm2"));
  return out;
}

export async function collectDoctor(paths: GroundControlPaths = resolvePaths()): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [nodeCheck()];
  const caddy = findCaddy(paths);
  checks.push(caddyCheck(caddy, caddy ? caddyVersion(caddy.path) : null));
  checks.push(configCheck(paths));
  checks.push(...legacyChecks());
  const svc = serviceStatus(paths);
  checks.push(serviceCheck(svc));
  const info = connectInfo();
  const h = await probeHealth(2000);
  checks.push(coreCheck(svc, h, info.baseUrl));

  let roots: { path: string; exists: boolean }[] = [];
  if (h) {
    if (!h.supervisor.ok) checks.push(failc("supervisor", "Process supervisor unavailable", "gctl core restart (details: gctl core logs)", h.supervisor.error));
    checks.push(proxyCheck(h, caddy?.path ?? null));
    const t = trustCheck(h);
    if (t) checks.push(t);
    roots = h.scanRoots;
    let projects: ProjectView[] | null = null;
    try {
      projects = (await new GroundControlClient({ baseUrl: info.baseUrl, token: info.token!, source: "cli" }).projects()).projects;
    } catch {
      /* counts are optional */
    }
    checks.push(...rootChecks(roots, projects));
  } else if (fs.existsSync(paths.configFile)) {
    const r = parseConfig(fs.readFileSync(paths.configFile, "utf8"));
    if (r.ok) {
      roots = r.config.settings.scanRoots.map((p) => ({ path: p, exists: fs.existsSync(expandHome(p)) }));
      checks.push(...rootChecks(roots, null));
    }
  }
  checks.push(...icloudChecks(roots.filter((r) => r.exists).map((r) => r.path)));
  return summarize(checks, { version: packageVersion(import.meta.url), platform: process.platform, dashboardUrl: h?.dashboardUrl ?? null });
}

export function formatCheck(ch: DoctorCheck): string {
  const icon = ch.status === "ok" ? c.green("✓") : ch.status === "warn" ? c.yellow("!") : c.red("✗");
  const detail = ch.detail ? c.dim(` (${ch.detail})`) : "";
  return `${icon} ${ch.title}${detail}${ch.fix ? `${c.dim(" → ")}${c.cyan(ch.fix)}` : ""}`;
}

export async function doctor(opts: { json?: boolean } = {}): Promise<boolean> {
  const report = await collectDoctor();
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return report.ok;
  }
  console.log(c.bold("Ground Control doctor\n"));
  for (const ch of report.checks) console.log(formatCheck(ch));
  const problems = report.checks.filter((ch) => ch.status !== "ok").length;
  console.log(
    `\n${report.ok ? (problems ? c.yellow(`Working, with ${problems} thing${problems === 1 ? "" : "s"} to look at.`) : c.green("All good.")) : c.red("Something needs fixing (✗ above).")}` +
      (report.dashboardUrl ? ` Dashboard: ${c.blue(report.dashboardUrl)}` : ""),
  );
  return report.ok;
}
