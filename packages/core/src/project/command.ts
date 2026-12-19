import type { Framework, PackageManager } from "@groundcontrol/shared";

/** POSIX single-quote a word for the shell. */
export function shq(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The flag appended so the server uses the assigned port (§7). Empty when PORT env is enough. */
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

/** Build the shell command for a project (§5, §7). Returns null if nothing is runnable. */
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
 * Wrap a command so it runs on the project's Node version (§5).
 * Volta's shims already pick the right version, so no wrapping is needed.
 */
export function wrapNodeVersion(
  cmd: string,
  version: string | null,
  mode: "auto" | VersionManager,
  tools: ToolAvailability,
): { command: string; manager: VersionManager } {
  if (!version || mode === "none") return { command: cmd, manager: "none" };
  const useFnm = mode === "fnm" || (mode === "auto" && tools.fnm);
  const useVolta = mode === "volta" || (mode === "auto" && !tools.fnm && tools.volta);
  const useNvm = mode === "nvm" || (mode === "auto" && !tools.fnm && !tools.volta && tools.nvm);
  if (useFnm) return { command: `fnm exec --using=${shq(version)} -- ${cmd}`, manager: "fnm" };
  if (useVolta) return { command: cmd, manager: "volta" };
  if (useNvm && tools.nvm) {
    return {
      command: `. ${shq(tools.nvm)} >/dev/null && nvm exec --silent ${shq(version)} ${cmd}`,
      manager: "nvm",
    };
  }
  return { command: cmd, manager: "none" };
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
