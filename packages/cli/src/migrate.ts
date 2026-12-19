import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { connectInfo } from "@groundcontrol/core/light";
import { GroundControlClient } from "@groundcontrol/shared";
import { devdockEraDetected, migrateDevdock } from "./migrate-devdock.js";
import { coreStart, serviceStatus } from "./service.js";
import { which } from "./system.js";
import { c } from "./ui.js";

/**
 * One-time move from the PM2 era (pre-release builds, then named Devdock, ran core, Caddy and
 * dev servers under the user's PM2). Removes only those PM2 entries (which keep their
 * Devdock-era names: devdock-core, devdock-caddy, dd:*), leaves everything else in PM2 alone,
 * then starts the new core service and brings back the servers that were running.
 */

/** The PM2 process names the PM2-era (Devdock-named) builds used. */
export function isDevdockPm2Name(name: string): boolean {
  return name === "devdock-core" || name === "devdock-caddy" || name.startsWith("dd:") || name.startsWith("ddjob:");
}

export const pm2Home = (env: NodeJS.ProcessEnv = process.env) => env.PM2_HOME ?? path.join(os.homedir(), ".pm2");

interface Pm2Entry {
  name: string;
  status: string;
  module: boolean;
}

/** Does this PM2 home still know about Devdock processes (running, or saved for resurrect)? */
export function pm2EraDetected(home = pm2Home()): boolean {
  try {
    if (/"name"\s*:\s*"(devdock-core|devdock-caddy|dd:[^"]*)"/.test(fs.readFileSync(path.join(home, "dump.pm2"), "utf8"))) return true;
  } catch {
    /* no dump */
  }
  try {
    return fs.readdirSync(path.join(home, "pids")).some((f) => /^(devdock-core|devdock-caddy|dd:|dd-)/.test(f));
  } catch {
    return false;
  }
}

function daemonRunning(home: string): boolean {
  try {
    const pid = Number(fs.readFileSync(path.join(home, "pm2.pid"), "utf8").trim());
    if (!Number.isInteger(pid) || pid <= 1) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The pm2 CLI: one on PATH, else `npx --yes pm2` (a tool run once, not a dependency). */
function pm2Cli(): { cmd: string; pre: string[]; label: string } {
  const onPath = which("pm2");
  if (onPath) return { cmd: onPath, pre: [], label: onPath };
  return { cmd: "npx", pre: ["--yes", "pm2"], label: "npx --yes pm2" };
}

function parseJlist(out: string): Pm2Entry[] {
  const start = out.indexOf("[");
  const end = out.lastIndexOf("]");
  if (start < 0 || end < start) throw new Error(`unexpected \`pm2 jlist\` output: ${out.slice(0, 200)}`);
  const list = JSON.parse(out.slice(start, end + 1)) as { name?: string; pm2_env?: { status?: string; pmx_module?: boolean } }[];
  return list.map((p) => ({ name: p.name ?? "", status: p.pm2_env?.status ?? "unknown", module: Boolean(p.pm2_env?.pmx_module) }));
}

function parseDump(text: string): { name?: string; status?: string; pmx_module?: boolean; pm2_env?: { status?: string } }[] {
  const v = JSON.parse(text) as unknown;
  return Array.isArray(v) ? (v as { name?: string }[]) : [];
}

export interface MigrateResult {
  restarted: string[];
  removed: string[];
  kept: string[];
  logrotate: "removed" | "kept" | "absent";
  log: string[];
}

export async function migratePm2(opts: { startCore?: boolean } = {}): Promise<MigrateResult> {
  const home = pm2Home();
  const say = (s: string) => {
    result.log.push(s);
    console.log(s);
  };
  const result: MigrateResult = { restarted: [], removed: [], kept: [], logrotate: "absent", log: [] };
  let wasRunning: string[] = [];
  const logrotateInstalled = fs.existsSync(path.join(home, "modules", "pm2-logrotate"));

  if (!fs.existsSync(home)) {
    say(`No PM2 home at ${home}; nothing to migrate.`);
  } else if (daemonRunning(home)) {
    const cli = pm2Cli();
    const pm2 = (...args: string[]) => {
      const r = spawnSync(cli.cmd, [...cli.pre, ...args], { encoding: "utf8", env: process.env, timeout: 180_000 });
      return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
    };
    say(`Using ${c.cyan(cli.label)} with PM2_HOME=${home} (PM2 daemon is running).`);
    const jl = pm2("jlist");
    if (jl.code !== 0) throw new Error(`pm2 jlist failed:\n${jl.out}`);
    const procs = parseJlist(jl.out);
    const ours = procs.filter((p) => !p.module && isDevdockPm2Name(p.name));
    wasRunning = ours.filter((p) => p.name.startsWith("dd:") && p.status === "online").map((p) => p.name.slice(3));
    // The old core first: while it runs, its Caddy watchdog would start devdock-caddy
    // again under PM2 the moment we delete it. Caddy last, after the servers.
    const rank = (n: string) => (n === "devdock-core" ? 0 : n === "devdock-caddy" ? 2 : 1);
    for (const p of [...ours].sort((a, b) => rank(a.name) - rank(b.name))) {
      const r = pm2("delete", p.name);
      if (r.code !== 0) throw new Error(`pm2 delete ${p.name} failed:\n${r.out}`);
      result.removed.push(p.name);
      say(`${c.green("✓")} removed ${p.name} from PM2 (was ${p.status})`);
    }
    // Anything the old core managed to restart before it stopped: remove it too.
    for (let pass = 0; pass < 3; pass++) {
      const again = pm2("jlist");
      const back = again.code === 0 ? parseJlist(again.out).filter((p) => !p.module && isDevdockPm2Name(p.name)) : [];
      if (!back.length) break;
      for (const p of back) {
        pm2("delete", p.name);
        say(`${c.green("✓")} removed ${p.name} from PM2 again (the old core had restarted it)`);
      }
    }
    result.kept = procs.filter((p) => !p.module && !isDevdockPm2Name(p.name)).map((p) => p.name);
    const hasLogrotate = logrotateInstalled || procs.some((p) => p.module && p.name === "pm2-logrotate");
    if (hasLogrotate && result.kept.length === 0) {
      const r = pm2("uninstall", "pm2-logrotate");
      if (r.code === 0) {
        result.logrotate = "removed";
        say(`${c.green("✓")} uninstalled the pm2-logrotate module (nothing else uses PM2)`);
      } else say(`${c.yellow("!")} could not uninstall pm2-logrotate:\n${r.out.trim()}`);
    } else if (hasLogrotate) {
      result.logrotate = "kept";
      say(`${c.yellow("!")} left pm2-logrotate installed: PM2 still runs ${result.kept.join(", ")}`);
    }
    const save = pm2("save", "--force");
    if (save.code === 0) say(`${c.green("✓")} pm2 save (PM2's saved list no longer includes Devdock)`);
    else say(`${c.yellow("!")} pm2 save failed:\n${save.out.trim()}`);
  } else {
    // No PM2 daemon: edit the saved list directly instead of starting PM2 just to clean it.
    const dump = path.join(home, "dump.pm2");
    if (fs.existsSync(dump)) {
      const list = parseDump(fs.readFileSync(dump, "utf8"));
      const ours = list.filter((p) => p.name && isDevdockPm2Name(p.name) && !p.pmx_module);
      wasRunning = ours
        .filter((p) => p.name!.startsWith("dd:") && (p.pm2_env?.status ?? p.status ?? "online") === "online")
        .map((p) => p.name!.slice(3));
      const rest = list.filter((p) => !ours.includes(p));
      if (ours.length) {
        fs.copyFileSync(dump, `${dump}.devdock-backup`);
        fs.writeFileSync(dump, JSON.stringify(rest, null, 2));
        for (const p of ours) {
          result.removed.push(p.name!);
          say(`${c.green("✓")} removed ${p.name} from PM2's saved list (${dump}; backup at dump.pm2.devdock-backup)`);
        }
      }
      result.kept = rest.filter((p) => !p.pmx_module && p.name).map((p) => p.name!);
    }
    if (logrotateInstalled) {
      result.logrotate = "kept";
      say(
        `${c.yellow("!")} pm2-logrotate is still installed in ${home}; PM2 isn't running, so it was left alone.` +
          (result.kept.length ? "" : ` Remove it with ${c.cyan("pm2 uninstall pm2-logrotate")} if you don't use PM2.`),
      );
    }
  }

  if (!result.removed.length) say("No Devdock processes were registered in PM2.");
  if (result.kept.length) say(`Left alone in PM2: ${result.kept.join(", ")}`);
  else if (result.removed.length) {
    say(
      c.dim(
        `Nothing else uses PM2. If you set up \`pm2 startup\` only for Devdock, you can remove it with \`pm2 unstartup\` (needs sudo) and stop PM2 with \`pm2 kill\`.`,
      ),
    );
  }

  if (opts.startCore === false) return result;
  if (devdockEraDetected()) {
    // Its files still use the Devdock folders: move them, then start everything under the new name.
    say(`\nThe PM2-era install keeps its files in the Devdock folders; moving them to Ground Control's.`);
    const m = await migrateDevdock({ alsoRestart: wasRunning });
    result.restarted.push(...m.restarted);
    return result;
  }
  const h = await coreStart();
  if (!h) throw new Error("the new core didn't come up within 30s; see `gctl core logs`");
  const svc = serviceStatus();
  say(`${c.green("✓")} groundcontrol-core is running (pid ${h.pid}; ${svc.mode}${svc.atLogin ? ", starts at login" : ""})`);
  const info = connectInfo();
  const client = new GroundControlClient({ baseUrl: info.baseUrl, token: info.token!, source: "cli" });
  for (const id of wasRunning) {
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
  return result;
}
