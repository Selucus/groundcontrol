import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ToolAvailability, VersionManager } from "./project/command.js";

const exec = promisify(execFile);

const EXTRA_DIRS = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  path.join(os.homedir(), ".local/bin"),
  path.join(os.homedir(), ".bun/bin"),
  path.join(os.homedir(), ".volta/bin"),
  path.join(os.homedir(), "Library/pnpm"),
  path.join(os.homedir(), ".local/share/pnpm"),
  path.join(os.homedir(), ".cargo/bin"),
];

/**
 * PATH as the user's interactive login shell sees it. Core may run under launchd
 * or systemd, started at login with a minimal PATH, so dev servers would not find pnpm,
 * fnm or the right node without this.
 */
export async function userShellPath(shell: string): Promise<string> {
  const base = process.env.PATH ?? "/usr/bin:/bin";
  let fromShell = "";
  try {
    const { stdout } = await exec(shell, ["-ilc", 'printf "__DDPATH__%s__DDPATH__" "$PATH"'], {
      timeout: 8000,
      env: { ...process.env, GROUNDCONTROL_PROBE: "1" },
    });
    fromShell = /__DDPATH__(.*)__DDPATH__/s.exec(stdout)?.[1] ?? "";
  } catch {
    /* fall back below */
  }
  const parts = [...fromShell.split(":"), ...base.split(":"), ...EXTRA_DIRS].filter(Boolean);
  return [...new Set(parts)].join(":");
}

export function which(bin: string, pathVar: string): string | null {
  for (const dir of pathVar.split(":")) {
    const p = path.join(dir, bin);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      /* next */
    }
  }
  return null;
}

export function detectTools(pathVar: string): ToolAvailability {
  const nvmDir = process.env.NVM_DIR ?? path.join(os.homedir(), ".nvm");
  const nvmSh = path.join(nvmDir, "nvm.sh");
  return {
    fnm: which("fnm", pathVar) !== null,
    volta: which("volta", pathVar) !== null,
    nvm: fs.existsSync(nvmSh) ? nvmSh : null,
  };
}

/** Node versions a version manager has installed ("v22.11.0"…), or null when we can't tell. */
export function installedNodeVersions(manager: VersionManager, tools: ToolAvailability): string[] | null {
  const home = os.homedir();
  const dirs =
    manager === "nvm" && tools.nvm
      ? [path.join(path.dirname(tools.nvm), "versions", "node")]
      : manager === "fnm"
        ? [
            process.env.FNM_DIR,
            process.env.XDG_DATA_HOME ? path.join(process.env.XDG_DATA_HOME, "fnm") : undefined,
            path.join(home, ".local", "share", "fnm"),
            path.join(home, "Library", "Application Support", "fnm"),
            path.join(home, ".fnm"),
          ]
            .filter((d): d is string => !!d)
            .map((d) => path.join(d, "node-versions"))
        : [];
  for (const d of dirs) {
    try {
      return fs.readdirSync(d).filter((n) => /^v\d/.test(n));
    } catch {
      /* not this one */
    }
  }
  return null;
}

export async function defaultNodeVersion(pathVar: string): Promise<string | null> {
  const node = which("node", pathVar);
  if (!node) return null;
  try {
    const { stdout } = await exec(node, ["-v"], { timeout: 5000 });
    return stdout.trim();
  } catch {
    return null;
  }
}

/**
 * The environment handed to dev servers: our env minus lowercase variables (process
 * managers such as PM2 inject pm_id, name, status…) and what the service manager
 * sets for core itself (launchd's XPC_*, systemd's INVOCATION_ID / JOURNAL_STREAM).
 */
export function cleanEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const keep = new Set(["http_proxy", "https_proxy", "no_proxy", "all_proxy"]);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (k === k.toLowerCase() && /[a-z]/.test(k) && !keep.has(k)) continue;
    if (/^(PM2_|pm_|NODE_APP_INSTANCE|GROUNDCONTROL_|XPC_)/.test(k) && k !== "PM2_HOME") continue;
    if (k === "INVOCATION_ID" || k === "JOURNAL_STREAM" || k === "MANAGERPID" || k === "LISTEN_PID" || k === "LISTEN_FDS") continue;
    out[k] = v;
  }
  return out;
}
