import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { connectInfo, ensureToken, expandHome, parseConfig, resolvePaths } from "@devdock/core/light";
import { DevdockClient } from "@devdock/shared";
import { migratePm2, pm2EraDetected, pm2Home } from "./migrate.js";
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
  return `# Devdock configuration. Changes are picked up automatically.
# Full reference: see README.md in the Devdock repo.
version: 1

settings:
  scanRoots: [${roots.map((r) => JSON.stringify(tilde(r))).join(", ")}]
  scanDepth: 3                 # how deep to look for package.json
  ignore: ["**/node_modules/**", "**/.git/**", "**/dist/**", "**/archive/**", "**/.next/**", "**/.nuxt/**",
           "**/.output/**", "**/.svelte-kit/**", "**/.turbo/**", "**/build/**", "**/fixtures/**", "**/.worktrees/**"]
  portRange: [4100, 4999]      # stable ports are assigned from this range
  tld: localhost               # projects are served at https://<id>.localhost
  https: true                  # Caddy local HTTPS (run \`devdock trust\` once)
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

# Named sets of projects/groups: \`devdock up work\`.
profiles: {}
#  work:
#    projects: [api, dashboard]
#    exclusive: true
`;
}

export async function setup(opts: { yes?: boolean; roots?: string }): Promise<void> {
  const yes = Boolean(opts.yes);
  const paths = resolvePaths();
  console.log(c.bold("Devdock setup\n"));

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
    console.log(`An earlier Devdock build runs under PM2 (${pm2Home()}). Devdock now supervises its own processes.`);
    if (await confirm("Move Devdock out of PM2 now? (other PM2 processes are left alone)", true, yes)) {
      await migratePm2();
    } else {
      bad("skipped: the PM2-era core still holds the API port. Run `devdock migrate-pm2` when ready.");
      return;
    }
  }
  const health = await coreStart();
  const svc = serviceStatus();
  if (svc.mode === "pidfile") ok(`devdock-core started in the background (pidfile ${svc.file}; not started at login)`);
  else ok(`devdock-core installed as a login service (${svc.mode}: ${svc.file})`);
  if (!health) {
    bad("core didn't come up within 30s. Check `devdock core logs`.");
    return;
  }
  ok(`core is running (pid ${health.pid})`);
  if (health.caddy.ok) ok(`Caddy proxy is running${health.caddy.error ? ` (${health.caddy.error})` : ""}`);
  else warn(`Caddy: ${health.caddy.error ?? "not running"}`);
  ok("dev server logs rotate at 10MB (Devdock does it itself)");

  step("5. Start on login");
  if (svc.atLogin) ok(`starts at login (no sudo needed); dev servers that were running come back with it`);
  else warn("not started at login in this mode; run `devdock core start` after a reboot");

  step("6. HTTPS");
  if (health.https.enabled && health.https.trusted === false) {
    console.log("Browsers need Caddy's local CA to trust https://*.localhost.");
    if (!yes && process.stdin.isTTY && (await confirm("Trust it now? (asks for your password)", true, false))) await trust();
    else console.log(`  Run ${c.cyan("devdock trust")} later, or set ${c.cyan("https: false")} in config.yaml.`);
  } else if (health.https.trusted) ok("local CA trusted");

  step("7. Projects");
  const client = new DevdockClient({ baseUrl: connectInfo().baseUrl, token: connectInfo().token!, source: "cli" });
  const scan = await client.scan();
  const { projects } = await client.projects();
  ok(`${projects.length} projects found${scan.added.length ? ` (${scan.added.length} new)` : ""}. Enable them from the dashboard inbox.`);

  const h2 = (await waitHealthy(5000)) ?? health;
  console.log(`\n${c.bold("Done.")} Dashboard: ${c.blue(h2.dashboardUrl)}`);
  console.log(`MCP for agents: add ${c.cyan(`{"command": "${stableNode()}", "args": ["${bundled().mcp}"]}`)} or run ${c.cyan("devdock mcp-config")}.`);
  if (!yes) openUrl(h2.dashboardUrl);
}

/** Symlink `devdock` and `devdock-mcp` into a writable directory on PATH. */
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
    warn(`No writable folder on PATH; add an alias instead: alias devdock="node ${cli}"`);
    return;
  }
  for (const [name, file] of [["devdock", cli], ["devdock-mcp", mcp]] as const) {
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
}

export async function trust(): Promise<void> {
  const root = path.join(resolvePaths().caddyDataDir, "pki", "authorities", "local", "root.crt");
  if (process.platform === "darwin") {
    if (!fs.existsSync(root)) throw new Error("Caddy hasn't created its local CA yet; is devdock-core running?");
    console.log("Adding Devdock's local CA to your login keychain (macOS will ask you to approve)…");
    const keychain = path.join(os.homedir(), "Library", "Keychains", "login.keychain-db");
    const r = spawnSync("security", ["add-trusted-cert", "-r", "trustRoot", "-p", "ssl", "-k", keychain, root], { stdio: "inherit" });
    if (r.status === 0) ok("trusted: every https://*.localhost project now loads without warnings (restart Firefox if it still warns)");
    else bad("not trusted (approval cancelled or failed)");
    return;
  }
  const caddy = which("caddy");
  if (!caddy) throw new Error("Caddy is not installed");
  const admin = process.env.DEVDOCK_CADDY_ADMIN ?? "localhost:2019";
  console.log(`Running ${c.cyan("caddy trust")} (installs Devdock's local CA into the system trust store; needs sudo)…`);
  const r = spawnSync(caddy, ["trust", "--address", admin], { stdio: "inherit" });
  if (r.status === 0) ok("local CA trusted. Restart your browser if it still warns.");
  else bad("caddy trust failed");
}

export async function doctor(): Promise<boolean> {
  const paths = resolvePaths();
  let healthy = true;
  console.log(c.bold("Devdock doctor\n"));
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
  } else warn(`no config yet; run devdock setup`);

  const svc = serviceStatus(paths);
  if (svc.mode === "pidfile") ok(`core runs in pidfile mode (${svc.file})${svc.running ? `, pid ${svc.pid}` : ""}`);
  else if (!svc.installed) {
    healthy = false;
    bad(`login service not installed (${svc.mode}); run \`devdock core start\``);
  } else ok(`login service installed (${svc.mode}: ${svc.file})${svc.atLogin ? "" : c.yellow(" but not enabled")}`);
  if (svc.running) ok(`devdock-core running (pid ${svc.pid})`);
  else {
    const h = await probeHealth(1500);
    if (h) warn(`a devdock-core (pid ${h.pid}) answers but isn't managed by the ${svc.mode} service${pm2EraDetected() ? "; it looks like the PM2-era core: run `devdock migrate-pm2`" : ""}`);
    else {
      healthy = false;
      bad("devdock-core is not running: `devdock core start`");
    }
  }
  if (pm2EraDetected()) warn(`PM2 still has entries from the PM2-based Devdock (${pm2Home()}): run \`devdock migrate-pm2\``);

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
    else warn("local CA not trusted: run `devdock trust`");
  }
  for (const r of health.scanRoots) (r.exists ? ok : warn)(`scan root ${r.path}${r.exists ? "" : " does not exist"}`);
  console.log(`\nDashboard: ${c.blue(health.dashboardUrl)}`);
  return healthy && health.ok;
}
