import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { suggestScanRoots } from "@groundcontrol/core/light";
import { fileURLToPath } from "node:url";

/**
 * Where Ground Control's entry points live. Two layouts:
 * - the published npm package (`@selucus/groundcontrol`): one bundle whose entry points are siblings
 *   in its dist/ (cli.js, daemon.js, mcp.js), with `packaged: true`;
 * - the source checkout: each workspace package's own dist/.
 * `root` is the package folder or the checkout.
 */
export interface Bundled {
  cli: string;
  daemon: string;
  mcp: string;
  root: string;
  /** Installed from npm (or a packed tarball): the package manager owns the bin links. */
  packaged: boolean;
}

/**
 * Homebrew installs into a versioned keg (<prefix>/Cellar/groundcontrol/0.1.0/…) that
 * `brew upgrade` deletes; <prefix>/opt/groundcontrol/… always points at the current one.
 * Prefer it so the LaunchAgent/systemd unit and MCP configs survive upgrades.
 */
export function stableInstallPath(p: string, realpath: (p: string) => string = fs.realpathSync): string {
  const m = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/(.+)$/.exec(p);
  if (!m) return p;
  const opt = path.join(m[1]!, "opt", m[2]!, m[3]!);
  try {
    return realpath(opt) === realpath(p) ? opt : p;
  } catch {
    return p;
  }
}

export function bundled(): Bundled {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const sib = (name: string) => path.join(stableInstallPath(here), name);
  if (fs.existsSync(sib("daemon.js")) && fs.existsSync(sib("mcp.js"))) {
    return { cli: sib("cli.js"), daemon: sib("daemon.js"), mcp: sib("mcp.js"), root: path.dirname(path.dirname(sib("cli.js"))), packaged: true };
  }
  const corePkg = fileURLToPath(import.meta.resolve("@groundcontrol/core/package.json"));
  const root = path.resolve(here, "../../..");
  return {
    cli: path.join(root, "packages", "cli", "dist", "index.js"),
    daemon: path.join(path.dirname(corePkg), "dist", "daemon.js"),
    mcp: path.join(root, "packages", "mcp", "dist", "index.js"),
    root,
    packaged: false,
  };
}

export function which(bin: string): string | null {
  const dirs = [...(process.env.PATH ?? "").split(":"), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const d of dirs) {
    const p = path.join(d, bin);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      /* next */
    }
  }
  return null;
}

export function openUrl(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(cmd, [url], { detached: true, stdio: "ignore" });
  child.on("error", () => console.log(url));
  child.unref();
}

export function version(cmd: string, args = ["--version"]): string | null {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n")[0] ?? null;
  } catch {
    return null;
  }
}

/** Common places people keep code, for the setup wizard's suggestions. */
export async function suggestRoots(): Promise<string[]> {
  const home = os.homedir();
  const names = ["projects", "Projects", "code", "Code", "dev", "Developer", "src", "work", "repos", "git", "sites"];
  const named = names.map((n) => path.join(home, n)).filter((p) => fs.existsSync(p) && fs.statSync(p).isDirectory());
  // Also folders anywhere under ~ that hold several projects (e.g. ~/Documents/archive/side).
  const found = (await suggestScanRoots(named)).map((s) => s.path);
  return [...named, ...found];
}

/**
 * A node path that survives upgrades: prefer a symlink on PATH (e.g.
 * /opt/homebrew/bin/node) that resolves to the running node over the
 * versioned Cellar path in process.execPath.
 */
export function stableNode(): string {
  const real = fs.realpathSync(process.execPath);
  const dirs = [...(process.env.PATH ?? "").split(":"), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const d of dirs) {
    const p = path.join(d, "node");
    try {
      if (p !== real && fs.realpathSync(p) === real) return p;
    } catch {
      /* next */
    }
  }
  return process.execPath;
}
