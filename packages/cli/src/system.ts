import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { suggestScanRoots } from "@devdock/core/light";
import { fileURLToPath } from "node:url";

/** Paths to the bundled PM2 CLI and the core daemon entry point. */
export function bundled(): { pm2: string; daemon: string; mcp: string } {
  const corePkg = fileURLToPath(import.meta.resolve("@devdock/core/package.json"));
  const req = createRequire(corePkg);
  const pm2Pkg = req.resolve("pm2/package.json");
  const here = path.dirname(fileURLToPath(import.meta.url));
  return {
    pm2: path.join(path.dirname(pm2Pkg), "bin", "pm2"),
    daemon: path.join(path.dirname(corePkg), "dist", "daemon.js"),
    mcp: path.resolve(here, "../../mcp/dist/index.js"),
  };
}

/** Run the bundled PM2 CLI. */
export function pm2(args: string[], opts: { inherit?: boolean } = {}): { code: number; out: string } {
  const r = spawnSync(process.execPath, [bundled().pm2, ...args], {
    encoding: "utf8",
    stdio: opts.inherit ? "inherit" : "pipe",
    env: process.env,
  });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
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
  // Also folders anywhere under ~ that hold several projects (e.g. ~/Documents/Uni/Coding).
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
