import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { connectInfo, ensureToken, expandHome, legacyPaths, parseConfig, resolvePaths } from "@groundcontrol/core/light";
import { GroundControlClient } from "@groundcontrol/shared";
import { migratePm2, pm2EraDetected, pm2Home } from "./migrate.js";
import { devdockEraDetected, findLegacyInstall, migrateDevdock } from "./migrate-devdock.js";
import { coreStart, health as probeHealth, serviceStatus, waitHealthy } from "./service.js";
import { bundled, openUrl, stableNode, suggestRoots, version, which } from "./system.js";
import { c } from "./ui.js";

const ok = (s: string) => console.log(`${c.green("✓")} ${s}`);
const warn = (s: string) => console.log(`${c.yellow("!")} ${s}`);
const bad = (s: string) => console.log(`${c.red("✗")} ${s}`);
const step = (s: string) => console.log(`\n${c.bold(s)}`);

async function ask(q: string, def: string, yes: boolean): Promise<string> {
  if (yes || !process.stdin.isTTY) return def;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(`${q} ${c.dim(`[${def}]`)} `)).trim();
  rl.close();
  return a || def;
}

async function confirm(q: string, def: boolean, yes: boolean): Promise<boolean> {
  const a = await ask(`${q} (${def ? "Y/n" : "y/N"})`, def ? "y" : "n", yes);
  return /^y/i.test(a);
}

export function configTemplate(roots: string[]): string {
  const home = os.homedir();
  const tilde = (p: string) => (p.startsWith(home) ? `~${p.slice(home.length)}` : p);
  return `# Ground Control configuration. Changes are picked up automatically.
# Full reference: see README.md in the Ground Control repo.
version: 1

settings:
  scanRoots: [${roots.map((r) => JSON.stringify(tilde(r))).join(", ")}]
  scanDepth: 3                 # how deep to look for package.json
  ignore: ["**/node_modules/**", "**/.git/**", "**/dist/**", "**/archive/**", "**/.next/**", "**/.nuxt/**",
           "**/.output/**", "**/.svelte-kit/**", "**/.turbo/**", "**/build/**", "**/fixtures/**", "**/.worktrees/**"]
  portRange: [4100, 4999]      # stable ports are assigned from this range
  tld: localhost               # projects are served at https://<id>.localhost
  https: true                  # Caddy local HTTPS (run \`gctl trust\` once)
  idle:
    thresholdHours: 24
    defaultPolicy: notify      # notify | stop | never
  wakeOnRequest: true          # visiting a stopped project's URL starts it
  editor: code                 # command for "Open in editor" (code, cursor, zed…)

# Per-project overrides. Discovered projects need no entry.
projects: {}
#  blog:
#    script: dev
#    port: 4101
#    groups: [personal]
#    autostart: true
#    idlePolicy: never

# Named sets of projects/groups: \`gctl up work\`.
profiles: {}
#  work:
#    projects: [api, dashboard]
#    exclusive: true
`;
}

export async function setup(opts: { yes?: boolean; roots?: string }): Promise<void> {
  const yes = Boolean(opts.yes);
  const paths = resolvePaths();
  console.log(c.bold("Ground Control setup\n"));

  step("1. Requirements");
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 22) throw new Error(`Node 22+ is required (found ${process.version})`);
  ok(`Node ${process.version}`);
  let caddy = which("caddy");
  if (!caddy) {
    if (process.platform === "darwin" && which("brew") && (await confirm("Caddy is not installed. Install it with Homebrew?", true, yes))) {
      spawnSync("brew", ["install", "caddy"], { stdio: "inherit" });
      caddy = which("caddy");
    } else {
      warn("Caddy is not installed. Nice URLs need it:");
      console.log(process.platform === "darwin" ? "    brew install caddy" : "    sudo apt install caddy   (or see https://caddyserver.com/docs/install)");
    }
  }
  if (caddy) ok(`Caddy ${version(caddy, ["version"])?.split(" ")[0] ?? ""}`);

  step("2. Command-line tools");
  linkBins();

  if (devdockEraDetected()) {
    step("Devdock install found");
    console.log(`This machine has an install from when Ground Control was called Devdock (${legacyPaths().configDir}).`);
    if (await confirm("Move it to Ground Control now? (keeps projects, ports, settings, history and the trusted HTTPS certificate)", true, yes)) {
      if (pm2EraDetected()) await migratePm2({ startCore: true });
      else await migrateDevdock();
    } else {
      bad("skipped: the Devdock core still holds the API port. Run `groundcontrol migrate-devdock` when ready.");
      return;
    }
  }

  step("3. Configuration");
  fs.mkdirSync(paths.configDir, { recursive: true, mode: 0o700 });
  if (fs.existsSync(paths.configFile)) {
    const r = parseConfig(fs.readFileSync(paths.configFile, "utf8"));
    if (r.ok) ok(`Using existing ${paths.configFile}`);
    else warn(`${paths.configFile} has errors: ${r.errors.map((e) => `line ${e.line ?? "?"}: ${e.message}`).join("; ")}`);
  } else {
    const suggestions = await suggestRoots();
    const def = suggestions.length ? suggestions.join(",") : path.join(os.homedir(), "projects");
    const answer = opts.roots ?? (await ask("Folders to scan for projects (comma-separated):", def, yes));
    const roots = answer.split(",").map((s) => expandHome(s.trim())).filter(Boolean);
    for (const r of roots) if (!fs.existsSync(r)) warn(`${r} doesn't exist yet`);
    fs.writeFileSync(paths.configFile, configTemplate(roots));
    ok(`Wrote ${paths.configFile}`);
  }
  ensureToken(paths.tokenFile);
  ok(`API token at ${paths.tokenFile} (mode 600)`);

  step("4. Background service");
  if (pm2EraDetected()) {
    console.log(`An earlier build (then called Devdock) runs under PM2 (${pm2Home()}). Ground Control supervises its own processes.`);
    if (await confirm("Move it out of PM2 now? (other PM2 processes are left alone)", true, yes)) {
      await migratePm2();
    } else {
      bad("skipped: the PM2-era core still holds the API port. Run `gctl migrate-pm2` when ready.");
      return;
    }
  }
  const health = await coreStart();
  const svc = serviceStatus();
  if (svc.mode === "pidfile") ok(`groundcontrol-core started in the background (pidfile ${svc.file}; not started at login)`);
  else ok(`groundcontrol-core installed as a login service (${svc.mode}: ${svc.file})`);
  if (!health) {
    bad("core didn't come up within 30s. Check `gctl core logs`.");
    return;
  }
  ok(`core is running (pid ${health.pid})`);
  if (health.caddy.ok) ok(`Caddy proxy is running${health.caddy.error ? ` (${health.caddy.error})` : ""}`);
  else warn(`Caddy: ${health.caddy.error ?? "not running"}`);
  ok("dev server logs rotate at 10MB (Ground Control does it itself)");

  step("5. Start on login");
  if (svc.atLogin) ok(`starts at login (no sudo needed); dev servers that were running come back with it`);
  else warn("not started at login in this mode; run `gctl core start` after a reboot");

  step("6. HTTPS");
  if (health.https.enabled && health.https.trusted === false) {
    console.log("Browsers need Caddy's local CA to trust https://*.localhost.");
    if (!yes && process.stdin.isTTY && (await confirm("Trust it now? (asks for your password)", true, false))) await trust();
    else console.log(`  Run ${c.cyan("gctl trust")} later, or set ${c.cyan("https: false")} in config.yaml.`);
  } else if (health.https.trusted) ok("local CA trusted");

  step("7. Projects");
  const client = new GroundControlClient({ baseUrl: connectInfo().baseUrl, token: connectInfo().token!, source: "cli" });
  const scan = await client.scan();
  const { projects } = await client.projects();
  ok(`${projects.length} projects found${scan.added.length ? ` (${scan.added.length} new)` : ""}. Enable them from the dashboard inbox.`);

  const h2 = (await waitHealthy(5000)) ?? health;
  console.log(`\n${c.bold("Done.")} Dashboard: ${c.blue(h2.dashboardUrl)}`);
  console.log(`MCP for agents: add ${c.cyan(`{"command": "${stableNode()}", "args": ["${bundled().mcp}"]}`)} or run ${c.cyan("gctl mcp-config")}.`);
  if (!yes) openUrl(h2.dashboardUrl);
}

/** The checkout this CLI runs from (links into it are ours to replace or remove). */
function repoRoot(): string {
  return path.resolve(path.dirname(bundled().mcp), "../../..");
}

/**
 * Symlink `groundcontrol`, its short alias `gctl` and `groundcontrol-mcp` into a writable
 * directory on PATH, and remove the Devdock-era `devdock`/`devdock-mcp` links when they
 * point into this checkout.
 */
export function linkBins(): void {
  const { mcp } = bundled();
  const cli = path.resolve(path.dirname(mcp), "../../cli/dist/index.js");
  const pathDirs = (process.env.PATH ?? "").split(":");
  const candidates = ["/opt/homebrew/bin", "/usr/local/bin", path.join(os.homedir(), ".local/bin"), path.join(os.homedir(), "bin")];
  const target = candidates.find((d) => {
    try {
      fs.accessSync(d, fs.constants.W_OK);
      return pathDirs.includes(d);
    } catch {
      return false;
    }
  });
  if (!target) {
    warn(`No writable folder on PATH; add aliases instead: alias groundcontrol="node ${cli}" gctl="node ${cli}"`);
    return;
  }
  for (const [name, file] of [["groundcontrol", cli], ["gctl", cli], ["groundcontrol-mcp", mcp]] as const) {
    const link = path.join(target, name);
    try {
      fs.chmodSync(file, 0o755);
      const existing = fs.lstatSync(link, { throwIfNoEntry: false });
      if (existing && !existing.isSymbolicLink()) {
        warn(`${link} exists and isn't a symlink; leaving it alone`);
        continue;
      }
      if (existing) fs.unlinkSync(link);
      fs.symlinkSync(file, link);
      ok(`${name} → ${link}`);
    } catch (err) {
      warn(`could not link ${name}: ${(err as Error).message}`);
    }
  }
  removeLegacyLinks([...new Set([target, ...candidates.filter((d) => pathDirs.includes(d))])]);
}

/** Remove `devdock`/`devdock-mcp` symlinks that point into this checkout (left by the Devdock-era setup). */
export function removeLegacyLinks(dirs: string[], root: string = repoRoot()): string[] {
  const removed: string[] = [];
  for (const dir of dirs) {
    for (const name of ["devdock", "devdock-mcp"]) {
      const link = path.join(dir, name);
      const st = fs.lstatSync(link, { throwIfNoEntry: false });
      if (!st?.isSymbolicLink()) continue;
      const dest = path.resolve(dir, fs.readlinkSync(link));
      if (dest !== root && !dest.startsWith(`${root}${path.sep}`)) continue;
      try {
        fs.unlinkSync(link);
        removed.push(link);
        ok(`removed the old ${name} link (${link})`);
      } catch (err) {
        warn(`could not remove ${link}: ${(err as Error).message}`);
      }
    }
  }
  return removed;
}

export async function trust(): Promise<void> {
  const root = path.join(resolvePaths().caddyDataDir, "pki", "authorities", "local", "root.crt");
  if (process.platform === "darwin") {
    if (!fs.existsSync(root)) throw new Error("Caddy hasn't created its local CA yet; is groundcontrol-core running?");
    console.log("Adding Ground Control's local CA to your login keychain (macOS will ask you to approve)…");
    const keychain = path.join(os.homedir(), "Library", "Keychains", "login.keychain-db");
    const r = spawnSync("security", ["add-trusted-cert", "-r", "trustRoot", "-p", "ssl", "-k", keychain, root], { stdio: "inherit" });
    if (r.status === 0) ok("trusted: every https://*.localhost project now loads without warnings (restart Firefox if it still warns)");
    else bad("not trusted (approval cancelled or failed)");
    return;
  }
  const caddy = which("caddy");
  if (!caddy) throw new Error("Caddy is not installed");
  const admin = process.env.GROUNDCONTROL_CADDY_ADMIN ?? "localhost:2019";
  console.log(`Running ${c.cyan("caddy trust")} (installs Ground Control's local CA into the system trust store; needs sudo)…`);
  const r = spawnSync(caddy, ["trust", "--address", admin], { stdio: "inherit" });
  if (r.status === 0) ok("local CA trusted. Restart your browser if it still warns.");
  else bad("caddy trust failed");
}

/**
 * Undo `trust`: remove Ground Control's local CA from the trust store, and with
 * `deleteCa` also delete the CA itself (a new one is made on the next start).
 */
export async function untrust(opts: { deleteCa?: boolean } = {}): Promise<void> {
  const authority = path.join(resolvePaths().caddyDataDir, "pki", "authorities", "local");
  const root = path.join(authority, "root.crt");
  if (!fs.existsSync(root)) {
    ok("no local CA exists, so nothing is trusted");
    return;
  }
  if (process.platform === "darwin") {
    // Match by SHA-1 so only this exact certificate is removed, never another "Caddy Local Authority".
    const sha1 = new crypto.X509Certificate(fs.readFileSync(root)).fingerprint.replace(/:/g, "");
    const keychain = path.join(os.homedir(), "Library", "Keychains", "login.keychain-db");
    const r = spawnSync("security", ["delete-certificate", "-Z", sha1, keychain], { encoding: "utf8" });
    if (r.status === 0) ok("removed Ground Control's local CA from your login keychain");
    else if (/could not be found|unable to find/i.test(`${r.stdout}${r.stderr}`)) ok("the local CA wasn't in your login keychain");
    else bad(`could not remove it: ${(r.stderr || r.stdout).trim()}`);
    // `caddy trust` (older setups) may have put it in the System keychain instead.
    const sys = spawnSync("security", ["find-certificate", "-Z", "-a", "/Library/Keychains/System.keychain"], { encoding: "utf8" });
    if (sys.stdout?.includes(sha1)) warn(`it's also in the System keychain; remove it with: sudo security delete-certificate -Z ${sha1} /Library/Keychains/System.keychain`);
  } else {
    const caddy = which("caddy");
    if (!caddy) throw new Error("Caddy is not installed, so it can't untrust its CA");
    const admin = process.env.GROUNDCONTROL_CADDY_ADMIN ?? "localhost:2019";
    console.log(`Running ${c.cyan("caddy untrust")} (removes the CA from the system trust store; needs sudo)…`);
    const r = spawnSync(caddy, ["untrust", "--address", admin], { stdio: "inherit" });
    if (r.status === 0) ok("local CA removed from the system trust store");
    else bad("caddy untrust failed");
  }
  if (opts.deleteCa) {
    fs.rmSync(authority, { recursive: true, force: true });
    ok(`deleted the CA (${authority}); restart the core to create a fresh, untrusted one: gctl core restart`);
  } else console.log(c.dim(`The CA files stay in ${authority}; pass --delete-ca to remove them too.`));
  console.log(c.dim("Firefox keeps its own certificate list: remove \"Caddy Local Authority\" there if you added it."));
}

export async function doctor(): Promise<boolean> {
  const paths = resolvePaths();
  let healthy = true;
  console.log(c.bold("Ground Control doctor\n"));
  const major = Number(process.versions.node.split(".")[0]);
  (major >= 22 ? ok : bad)(`Node ${process.version}`);
  const caddy = which("caddy");
  (caddy ? ok : warn)(caddy ? `Caddy ${version(caddy, ["version"])?.split(" ")[0]} (${caddy})` : "Caddy not installed");

  if (fs.existsSync(paths.configFile)) {
    const r = parseConfig(fs.readFileSync(paths.configFile, "utf8"));
    if (r.ok) ok(`config valid (${paths.configFile})`);
    else {
      healthy = false;
      bad(`config invalid (${paths.configFile})`);
      for (const e of r.errors) console.log(`    line ${e.line ?? "?"}: ${e.message}`);
    }
  } else warn(`no config yet; run gctl setup`);

  const svc = serviceStatus(paths);
  if (svc.mode === "pidfile") ok(`core runs in pidfile mode (${svc.file})${svc.running ? `, pid ${svc.pid}` : ""}`);
  else if (!svc.installed) {
    healthy = false;
    bad(`login service not installed (${svc.mode}); run \`gctl core start\``);
  } else ok(`login service installed (${svc.mode}: ${svc.file})${svc.atLogin ? "" : c.yellow(" but not enabled")}`);
  if (svc.running) ok(`groundcontrol-core running (pid ${svc.pid})`);
  else {
    const h = await probeHealth(1500);
    if (h) warn(`a groundcontrol-core (pid ${h.pid}) answers but isn't managed by the ${svc.mode} service${pm2EraDetected() ? "; it looks like the PM2-era core: run `gctl migrate-pm2`" : ""}`);
    else {
      healthy = false;
      bad("groundcontrol-core is not running: `gctl core start`");
    }
  }
  if (pm2EraDetected()) warn(`PM2 still has entries from the PM2-based Devdock (${pm2Home()}): run \`gctl migrate-pm2\``);
  const legacy = findLegacyInstall();
  if (legacy) {
    healthy = false;
    const what = [legacy.configDir && legacy.paths.configDir, legacy.stateDir && legacy.paths.stateDir, legacy.plist, legacy.unit].filter(Boolean).join(", ");
    bad(`a Devdock-era install is still here (${what}): run \`gctl migrate-devdock\``);
  }

  const health = await waitHealthy(3000);
  if (!health) {
    bad(`core API not answering on ${connectInfo().baseUrl}`);
    return false;
  }
  ok(`core API v${health.version} up ${Math.round(health.uptimeSec / 60)}m, ${Math.round(health.rssBytes / 1024 / 1024)}MB RSS`);
  if (health.caddy.ok) ok(`Caddy proxy on ${health.caddy.httpsPort ? `https :${health.caddy.httpsPort}` : `http :${health.caddy.httpPort}`}${health.caddy.error ? c.yellow(` (${health.caddy.error})`) : ""}`);
  else {
    healthy = false;
    bad(`Caddy: ${health.caddy.error}`);
  }
  if (health.https.enabled) {
    if (health.https.trusted) ok("local CA trusted");
    else warn("local CA not trusted: run `gctl trust`");
  }
  for (const r of health.scanRoots) (r.exists ? ok : warn)(`scan root ${r.path}${r.exists ? "" : " does not exist"}`);
  console.log(`\nDashboard: ${c.blue(health.dashboardUrl)}`);
  return healthy && health.ok;
}
