import type { Framework, PackageManager } from "@groundcontrol/shared";

/** POSIX single-quote a word for the shell. */
export function shq(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The flag appended so the server uses the assigned port. Empty when PORT env is enough. */
export function portFlags(framework: Framework, port: number): string[] {
  switch (framework) {
    case "vite":
    case "sveltekit":
    case "remix":
    case "react-router":
      return ["--port", String(port), "--strictPort"];
    case "next":
      return ["-p", String(port)];
    case "astro":
    case "nuxt":
      return ["--port", String(port)];
    default:
      return [];
  }
}

export interface CommandInput {
  packageManager: PackageManager;
  script: string | null;
  /** Full override from config; used verbatim. */
  command?: string | undefined;
  framework: Framework;
  port: number;
  portFlag: boolean;
}

/** Build the shell command for a project. Returns null if nothing is runnable. */
export function buildCommand(i: CommandInput): string | null {
  if (i.command) return i.command;
  if (!i.script) return null;
  const flags = i.portFlag ? portFlags(i.framework, i.port) : [];
  const base = `${i.packageManager} run ${shq(i.script)}`;
  if (flags.length === 0) return base;
  // npm needs "--" to forward args; pnpm, yarn and bun forward them directly.
  const sep = i.packageManager === "npm" ? " --" : "";
  return `${base}${sep} ${flags.join(" ")}`;
}

export type VersionManager = "fnm" | "nvm" | "volta" | "none";

export interface ToolAvailability {
  fnm: boolean;
  nvm: string | null; // path to nvm.sh
  volta: boolean;
}

/**
 * Wrap a command so it runs on the project's Node version.
 * Volta's shims already pick the right version, so no wrapping is needed.
 */
export function wrapNodeVersion(
  cmd: string,
  version: string | null,
  mode: "auto" | VersionManager,
  tools: ToolAvailability,
): { command: string; manager: VersionManager } {
  if (!version) return { command: cmd, manager: "none" };
  const manager = pickManager(mode, tools);
  if (manager === "fnm") return { command: `fnm exec --using=${shq(version)} -- ${cmd}`, manager };
  if (manager === "nvm" && tools.nvm) {
    return { command: `. ${shq(tools.nvm)} >/dev/null && nvm exec --silent ${shq(version)} ${cmd}`, manager };
  }
  return { command: cmd, manager };
}

/** The version manager that runs a project's Node version: the setting, or in auto mode fnm, then Volta, then nvm. */
export function pickManager(mode: "auto" | VersionManager, tools: ToolAvailability): VersionManager {
  if (mode === "none") return "none";
  if (mode === "fnm" || (mode === "auto" && tools.fnm)) return "fnm";
  if (mode === "volta" || (mode === "auto" && tools.volta)) return "volta";
  if ((mode === "nvm" || mode === "auto") && tools.nvm) return "nvm";
  return "none";
}

/** The command that installs a Node version with a manager, or null if it can't (Volta fetches on demand). */
export function nodeInstallCommand(version: string, manager: VersionManager, tools: ToolAvailability): string | null {
  if (manager === "fnm") return `fnm install ${shq(version)}`;
  if (manager === "nvm" && tools.nvm) return `. ${shq(tools.nvm)} >/dev/null && nvm install ${shq(version)}`;
  return null;
}

/**
 * Whether an installed version ("v22.11.0") satisfies a requested one ("22", "v22.11", "22.11.0").
 * Null for requests that aren't plain versions (lts/*, node, ranges): those are left to the manager.
 */
export function nodeVersionInstalled(request: string, installed: string[]): boolean | null {
  const want = request.trim().replace(/^v/, "");
  if (!/^\d+(\.\d+){0,2}$/.test(want)) return null;
  return installed.some((i) => {
    const have = i.replace(/^v/, "");
    return have === want || have.startsWith(`${want}.`);
  });
}

/** Strip ANSI escape sequences. */
export function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)|\x1b[@-Z\\-_]/g, "");
}

const URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d+)/;

/** The port printed in a log line like "Local: http://localhost:5173/". */
export function portFromLogLine(line: string): number | null {
  const m = URL_RE.exec(stripAnsi(line));
  return m ? Number(m[1]) : null;
}
