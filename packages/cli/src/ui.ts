import type { ProjectView, RunStatus } from "@groundcontrol/shared";

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const wrap = (code: string) => (s: string | number) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
export const c = {
  dim: wrap("2"),
  bold: wrap("1"),
  red: wrap("31"),
  green: wrap("32"),
  yellow: wrap("33"),
  blue: wrap("34"),
  magenta: wrap("35"),
  cyan: wrap("36"),
  gray: wrap("90"),
};

const ANSI = /\x1b\[[0-9;]*m/g;
// eslint-disable-next-line no-control-regex
export const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)/g, "");
export const visible = (s: string) => s.replace(ANSI, "").length;
const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - visible(s)));

export function table(rows: string[][], header?: string[]): string {
  const all = header ? [header.map((h) => c.dim(h)), ...rows] : rows;
  const widths: number[] = [];
  for (const r of all) r.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, visible(cell))));
  return all.map((r) => r.map((cell, i) => (i === r.length - 1 ? cell : pad(cell, widths[i]!))).join("  ")).join("\n");
}

export function dot(status: RunStatus): string {
  switch (status) {
    case "running":
      return c.green("●");
    case "starting":
    case "stopping":
    case "restarting":
      return c.yellow("●");
    case "crashed":
      return c.red("●");
    case "unhealthy":
      return c.magenta("●");
    default:
      return c.gray("○");
  }
}

export function bytes(n: number | null): string {
  if (n === null || n === undefined) return "";
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.round(n / 1024 ** 2)} MB`;
}

export function ago(ts: number | null): string {
  if (!ts) return "";
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function duration(ts: number | null): string {
  if (!ts) return "";
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

export function projectLine(p: ProjectView): string[] {
  const port = p.primaryPort ?? p.assignedPort;
  const portStr = port ? (p.portDrift ? c.yellow(`${port}!`) : String(port)) : "";
  const notes: string[] = [];
  if (p.idle) notes.push(c.yellow("idle"));
  if (p.error && p.status !== "running") notes.push(c.red(p.error));
  else if (p.problem && p.status !== "stopped") notes.push(c.yellow(p.problem));
  if (p.restartPending) notes.push(c.cyan("restart to apply"));
  for (const w of p.warnings) notes.push(c.yellow(w.split(";")[0]!));
  if (p.registryStatus === "discovered") notes.push(c.cyan("new"));
  if (p.registryStatus === "hidden") notes.push(c.gray("hidden"));
  if (p.registryStatus === "missing") notes.push(c.gray("missing"));
  if (p.needsInstall && p.status === "stopped") notes.push(c.dim(p.missingNode ? `needs Node ${p.missingNode}` : `needs install`));
  if (!p.runnable) {
    return [`${c.dim("▾")} ${c.bold(p.id)}`, c.dim("group"), "", "", "", "", c.dim(p.path.replace(process.env.HOME ?? "~", "~"))];
  }
  return [
    `${dot(p.status)} ${p.parentId ? c.dim("└ ") : ""}${c.bold(p.id)}`,
    c.dim(p.status),
    portStr,
    p.url && p.status !== "stopped" ? c.blue(p.url) : c.dim(p.url ?? ""),
    (p.status === "running" || p.status === "unhealthy") && p.mem ? bytes(p.mem) : "",
    p.status === "running" ? duration(p.startedAt) : "",
    notes.join(" "),
  ];
}
