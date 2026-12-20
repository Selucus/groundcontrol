import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyScanRoots,
  connectInfo,
  ensureToken,
  expandHome,
  legacyPaths,
  packageVersion,
  parseConfig,
  privateInstance,
  resolvePaths,
  suggestScanRoots,
  type GroundControlPaths,
} from "@groundcontrol/core/light";
import { GroundControlClient, type HealthInfo } from "@groundcontrol/shared";
import { caddyVersion, downloadCaddy, findCaddy } from "./caddy.js";
import { formatCheck, proxyCheck } from "./doctor.js";
import { migratePm2, pm2EraDetected, pm2Home } from "./migrate.js";
import { devdockEraDetected, migrateDevdock } from "./migrate-devdock.js";
import { ask as prompt, confirm, interactive, multiSelect, spin } from "./prompt.js";
import { coreStart, health as probeHealth, serviceStatus } from "./service.js";
import { bundled, openUrl, which } from "./system.js";
import { c } from "./ui.js";

const ok = (s: string) => console.log(`${c.green("✓")} ${s}`);
const warn = (s: string) => console.log(`${c.yellow("!")} ${s}`);
const bad = (s: string) => console.log(`${c.red("✗")} ${s}`);
const step = (s: string) => console.log(`\n${c.bold(s)}`);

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

export interface SetupOptions {
  /** Accept every default without prompting. */
  yes?: boolean;
  /** Comma-separated folders to scan (skips the folder picker; added to an existing config). */
  roots?: string;
  /** false: don't offer to trust the HTTPS certificate (--no-trust). */
  trust?: boolean;
  /** false: don't open the dashboard at the end (--no-open). */
  open?: boolean;
  /** false: run core as a plain background process, not a login service (--no-service). */
  service?: boolean;
}

const tilde = (p: string) => {
  const home = os.homedir();
  return p === home ? "~" : p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;
};
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/**
 * The first-run wizard. Safe to re-run: every step checks what is already there and only
 * fixes what is missing or broken (config is kept, the service is updated in place).
 */
export async function setup(opts: SetupOptions): Promise<void> {
  const yes = Boolean(opts.yes);
  const ask = (q: string, def: boolean) => (yes ? Promise.resolve(def) : confirm(q, def));
  const paths = resolvePaths();
  console.log(`${c.bold("Ground Control setup")} ${c.dim(`v${packageVersion(import.meta.url)}`)}\n`);

  // 1. Requirements
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 22) {
    bad(`Node ${process.version} is too old ${c.dim("→")} ${c.cyan("install Node 22 or newer (https://nodejs.org)")}`);
    process.exitCode = 1;
    return;
  }
  ok(`Node ${process.version}`);
  let caddy = findCaddy(paths);
  if (!caddy) caddy = await installCaddy(paths, ask);
  if (caddy) ok(`Caddy ${caddyVersion(caddy.path) ?? ""} ${c.dim(`(${tilde(caddy.path)})`)}`);

  // 2. Commands on PATH (source checkouts only; npm/Homebrew link them themselves)
  linkBins();

  if (devdockEraDetected()) {
    step("Devdock install found");
    console.log(`This machine has an install from when Ground Control was called Devdock (${legacyPaths().configDir}).`);
    if (await ask("Move it to Ground Control now? (keeps projects, ports, settings, history and the trusted HTTPS certificate)", true)) {
      if (pm2EraDetected()) await migratePm2({ startCore: true });
      else await migrateDevdock();
    } else {
      bad(`skipped: the Devdock core still holds the API port ${c.dim("→")} ${c.cyan("gctl migrate-devdock")}`);
      return;
    }
  }

  // 3. Scan folders + config
  fs.mkdirSync(paths.configDir, { recursive: true, mode: 0o700 });
  if (fs.existsSync(paths.configFile)) {
    const text = fs.readFileSync(paths.configFile, "utf8");
    const r = parseConfig(text);
    if (!r.ok) {
      const e = r.errors[0]!;
      warn(`Config has errors ${c.dim("→")} ${c.cyan(`edit ${tilde(paths.configFile)}${e.line ? ` line ${e.line}` : ""}: ${e.message}`)}`);
    } else {
      let roots = r.config.settings.scanRoots;
      if (opts.roots) {
        const add = parseRootList(opts.roots).map(tilde).filter((x) => !roots.some((y) => expandHome(y) === expandHome(x)));
        if (add.length) {
          const next = applyScanRoots(text, [...roots, ...add]);
          if (next.ok) {
            fs.writeFileSync(paths.configFile, next.text);
            roots = next.config.settings.scanRoots;
          }
        }
      }
      ok(`Config ${c.dim(`(${tilde(paths.configFile)}, kept)`)}: scanning ${roots.map((x) => tilde(expandHome(x))).join(", ") || c.yellow("nothing")}`);
    }
  } else {
    const picked = await chooseRoots(opts.roots, yes);
    for (const r of picked) if (!fs.existsSync(r.path)) warn(`${tilde(r.path)} doesn't exist yet; create it or ${c.cyan("gctl roots rm")} it`);
    fs.writeFileSync(paths.configFile, configTemplate(picked.map((r) => r.path)), { mode: 0o600 });
    ok(`Scanning ${picked.map((r) => `${tilde(r.path)}${r.projects ? c.dim(` (${r.projects})`) : ""}`).join(", ")} ${c.dim(`→ ${tilde(paths.configFile)}`)}`);
  }
  ensureToken(paths.tokenFile);

  // 4. Background service
  if (pm2EraDetected()) {
    console.log(`An earlier build (then called Devdock) runs under PM2 (${pm2Home()}). Ground Control supervises its own processes.`);
    if (await ask("Move it out of PM2 now? (other PM2 processes are left alone)", true)) await migratePm2();
    else {
      bad(`skipped: the PM2-era core still holds the API port ${c.dim("→")} ${c.cyan("gctl migrate-pm2")}`);
      return;
    }
  }
  if (opts.service === false) process.env.GROUNDCONTROL_SERVICE = "pidfile";
  let health: HealthInfo | null;
  try {
    health = await spin("Starting Ground Control core…", coreStart());
  } catch (err) {
    bad(`Core didn't start: ${(err as Error).message}`);
    process.exitCode = 1;
    return;
  }
  if (!health) {
    const tail = readTail(paths.coreOutFile, 40).join("\n");
    const busy = /EADDRINUSE[\s\S]*?port: (\d+)/.exec(tail)?.[1];
    if (busy) {
      bad(`Core couldn't listen on port ${busy}: another program uses it ${c.dim("→")} ${c.cyan(`lsof -nP -iTCP:${busy} -sTCP:LISTEN`)} shows which; or set ${c.cyan("settings.apiPort")} in ${tilde(paths.configFile)}`);
      process.exitCode = 1;
      return;
    }
    bad("Core didn't answer within 30 seconds.");
    const last = tail.split("\n").slice(-4);
    if (tail) console.log(c.dim(last.map((l) => `    ${l}`).join("\n")));
    console.log(`  Next: ${c.cyan("gctl core logs")} shows why, then re-run ${c.cyan("gctl setup")} (it picks up where it stopped) or ${c.cyan("gctl doctor")}.`);
    process.exitCode = 1;
    return;
  }
  const svc = serviceStatus();
  ok(
    svc.mode === "pidfile"
      ? `Core running ${c.dim(`(pid ${health.pid}; a background process, not started at login: run gctl core start after a reboot)`)}`
      : `Core running as a login service ${c.dim(`(${svc.mode}, pid ${health.pid}; starts at login)`)}`,
  );

  // 5. Proxy: core pushes Caddy's config right after it answers, so give it a moment.
  if (caddy) health = await spin("Starting the HTTPS proxy…", waitProxy(health, 15_000));
  const proxyLine = proxyCheck(health, caddy?.path ?? null);
  const pp = health.caddy.httpsPort ?? health.caddy.httpPort;
  const shownPort = pp && pp !== (health.caddy.httpsPort ? 443 : 80) ? `:${pp}` : "";
  if (proxyLine.status === "ok") ok(`Proxy serving ${health.caddy.httpsPort ? "https" : "http"}://<project>.localhost${shownPort}`);
  else if (caddy) console.log(formatCheck(proxyLine));
  else warn(`No Caddy, so projects only answer on http://127.0.0.1:<port> ${c.dim("→")} ${c.cyan(process.platform === "darwin" ? "brew install caddy" : "re-run gctl setup")}`);

  // 6. HTTPS trust
  if (health.https.enabled && health.caddy.ok) {
    if (health.https.trusted) ok("HTTPS certificate trusted");
    else if (opts.trust !== false && !yes && interactive()) {
      console.log(c.dim("  Browsers only open https://*.localhost without warnings once they trust Ground Control's local certificate."));
      if (await confirm(process.platform === "darwin" ? "Trust it now? (macOS asks for your password once)" : "Trust it now? (needs sudo)", true)) await trust();
      else warn(`HTTPS not trusted yet ${c.dim("→")} ${c.cyan("gctl trust")}`);
    } else warn(`HTTPS not trusted yet, so browsers will warn ${c.dim("→")} ${c.cyan("gctl trust")}`);
  }

  // 7. Projects
  const info = connectInfo();
  const client = new GroundControlClient({ baseUrl: info.baseUrl, token: info.token!, source: "cli" });
  await client.scan().catch(() => null);
  const { projects } = await client.projects();
  const runnable = projects.filter((p) => p.runnable && p.registryStatus !== "missing" && p.registryStatus !== "hidden");
  const enabled = runnable.filter((p) => p.registryStatus === "enabled").length;
  if (runnable.length === 0) warn(`No projects found yet ${c.dim("→")} ${c.cyan("gctl roots")} ${c.dim("lists folders under ~ that hold projects")}`);
  else ok(`Found ${plural(runnable.length, "project")}${enabled ? ` (${enabled} enabled)` : ""}${enabled < runnable.length ? c.dim(": choose which to enable in the dashboard") : ""}`);

  // Summary
  const url = health.caddy.ok ? health.dashboardUrl : info.baseUrl;
  console.log(`\n${c.bold("Dashboard")}  ${c.blue(url)}`);
  console.log(`${c.bold("Try next")}   ${c.cyan("gctl ls")}            ${c.dim("list projects, their ports and URLs")}`);
  console.log(`           ${c.cyan("gctl start <id>")}    ${c.dim("start one; it keeps its port and URL")}`);
  console.log(`           ${c.cyan("gctl mcp-config")}    ${c.dim("connect Claude Code or another AI agent")}`);
  if (opts.open !== false && interactive() && (await ask("Open the dashboard now?", true))) openUrl(url);
}

/** Install Caddy: Homebrew on macOS, otherwise the official release binary (checksum-verified). */
async function installCaddy(paths: GroundControlPaths, ask: (q: string, def: boolean) => Promise<boolean>): Promise<ReturnType<typeof findCaddy>> {
  const why = "Caddy (the local HTTPS proxy behind https://<project>.localhost) isn't installed.";
  if (process.platform === "darwin" && which("brew")) {
    console.log(c.dim(`  ${why}`));
    if (await ask("Install it with Homebrew (brew install caddy)?", true)) {
      spawnSync("brew", ["install", "caddy"], { stdio: "inherit" });
      const found = findCaddy(paths);
      if (found) return found;
      bad(`brew install caddy failed ${c.dim("→")} ${c.cyan("run it yourself, then gctl setup")}`);
      return null;
    }
  } else {
    console.log(c.dim(`  ${why}`));
    if (await ask(`Download the official Caddy release into ${tilde(paths.caddyBin)}? (checksum-verified)`, true)) {
      try {
        const r = await spin("Downloading Caddy…", downloadCaddy({ dest: paths.caddyBin }));
        return { path: r.path, source: "managed" as const };
      } catch (err) {
        bad(`Couldn't download Caddy: ${(err as Error).message} ${c.dim("→")} ${c.cyan("install it from https://caddyserver.com/docs/install, then gctl setup")}`);
        return null;
      }
    }
  }
  warn(`Skipped Caddy: projects only get http://127.0.0.1:<port> URLs ${c.dim("→")} ${c.cyan(process.platform === "darwin" ? "brew install caddy" : "gctl setup")}`);
  return null;
}

function parseRootList(s: string): string[] {
  return s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => path.resolve(expandHome(x)));
}

/** Pick scan folders: --roots, else the folders under ~ that hold projects (checkbox list on a TTY). */
async function chooseRoots(rootsOpt: string | undefined, yes: boolean): Promise<{ path: string; projects: number }[]> {
  if (rootsOpt) return parseRootList(rootsOpt).map((p) => ({ path: p, projects: 0 }));
  const found = await spin("Looking for folders that hold projects…", suggestScanRoots([], { budgetMs: 5000 }));
  const fallback = path.join(os.homedir(), "projects");
  if (found.length === 0) {
    const answer = yes ? fallback : await prompt("No project folders found under ~. Folder to scan for projects:", tilde(fallback));
    return parseRootList(answer).map((p) => ({ path: p, projects: 0 }));
  }
  const shown = found.slice(0, 12);
  if (yes || !interactive()) {
    if (!yes) console.log(c.dim("  Not a terminal: scanning the suggested folders (pass --roots to choose)."));
    return shown.map((s) => ({ path: s.path, projects: s.projects }));
  }
  const choices = [
    ...shown.map((s) => ({
      label: tilde(s.path),
      hint: `${plural(s.projects, "project")}: ${s.examples.join(", ")}${s.projects > s.examples.length ? ", …" : ""}`,
      checked: true,
    })),
    { label: "Another folder…", checked: false },
  ];
  const idx = await multiSelect("Which folders should Ground Control scan for projects?", choices);
  const out = idx.filter((i) => i < shown.length).map((i) => ({ path: shown[i]!.path, projects: shown[i]!.projects }));
  if (idx.includes(shown.length)) {
    const extra = await prompt("Other folders (comma-separated):", "");
    for (const p of parseRootList(extra)) if (!out.some((o) => o.path === p)) out.push({ path: p, projects: 0 });
  }
  if (out.length === 0) {
    warn(`No folders picked; scanning ${tilde(fallback)} ${c.dim("(change it later with gctl roots add/rm)")}`);
    return [{ path: fallback, projects: 0 }];
  }
  return out;
}

/** Wait (up to `ms`) for core to report Caddy up, or a settled error. */
async function waitProxy(first: HealthInfo, ms: number): Promise<HealthInfo> {
  let h = first;
  const deadline = Date.now() + ms;
  while (!h.caddy.ok && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    h = (await probeHealth(2000)) ?? h;
  }
  return h;
}

function readTail(file: string, n: number): string[] {
  try {
    return fs.readFileSync(file, "utf8").trimEnd().split("\n").slice(-n);
  } catch {
    return [];
  }
}

/** The checkout this CLI runs from (links into it are ours to replace or remove). */
function repoRoot(): string {
  return bundled().root;
}

/**
 * Symlink `groundcontrol`, its short alias `gctl` and `groundcontrol-mcp` into a writable
 * directory on PATH, and remove the Devdock-era `devdock`/`devdock-mcp` links when they
 * point into this checkout.
 */
export function linkBins(): void {
  const { mcp, cli, packaged } = bundled();
  // npm/pnpm/Homebrew already linked the bins; never replace them with links of our own.
  if (packaged) return;
  // A private instance (sandbox, tests) shares the user's global commands: leave them alone.
  if (privateInstance()) return;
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
    warn(`No writable folder on PATH for the commands ${c.dim("→")} ${c.cyan(`alias gctl="node ${cli}"`)}`);
    return;
  }
  const linked: string[] = [];
  for (const [name, file] of [["groundcontrol", cli], ["gctl", cli], ["groundcontrol-mcp", mcp]] as const) {
    const link = path.join(target, name);
    try {
      fs.chmodSync(file, 0o755);
      const existing = fs.lstatSync(link, { throwIfNoEntry: false });
      if (existing && !existing.isSymbolicLink()) {
        warn(`${link} exists and isn't a symlink; leaving it alone`);
        continue;
      }
      if (existing && path.resolve(target, fs.readlinkSync(link)) === file) {
        linked.push(name);
        continue;
      }
      if (existing) fs.unlinkSync(link);
      fs.symlinkSync(file, link);
      linked.push(name);
    } catch (err) {
      warn(`could not link ${name}: ${(err as Error).message}`);
    }
  }
  if (linked.length) ok(`Commands ${linked.join(", ")} ${c.dim(`in ${target}`)}`);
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
  const caddy = findCaddy()?.path ?? null;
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
export async function untrust(opts: { deleteCa?: boolean; quiet?: boolean } = {}): Promise<void> {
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
    const listed = spawnSync("security", ["find-certificate", "-a", "-Z", keychain], { encoding: "utf8" });
    if (!listed.stdout?.includes(sha1)) ok("the HTTPS certificate wasn't in your login keychain");
    else {
      const r = spawnSync("security", ["delete-certificate", "-Z", sha1, keychain], { encoding: "utf8" });
      if (r.status === 0) ok("removed Ground Control's HTTPS certificate from your login keychain");
      else bad(`could not remove it from your login keychain: ${(r.stderr || r.stdout).trim()} ${c.dim("→")} ${c.cyan("open Keychain Access and delete \"Caddy Local Authority\"")}`);
    }
    // `caddy trust` (older setups) may have put it in the System keychain instead.
    const sys = spawnSync("security", ["find-certificate", "-Z", "-a", "/Library/Keychains/System.keychain"], { encoding: "utf8" });
    if (sys.stdout?.includes(sha1)) warn(`it's also in the System keychain; remove it with: sudo security delete-certificate -Z ${sha1} /Library/Keychains/System.keychain`);
  } else {
    const caddy = findCaddy()?.path ?? null;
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
  } else if (!opts.quiet) console.log(c.dim(`The CA files stay in ${authority}; pass --delete-ca to remove them too.`));
  if (!opts.quiet) console.log(c.dim("Firefox keeps its own certificate list: remove \"Caddy Local Authority\" there if you added it."));
}

export { doctor } from "./doctor.js";
