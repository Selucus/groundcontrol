import type { IdlePolicy, ProjectOverride, ProjectPatchInput, ProjectView } from "@groundcontrol/shared";

export interface Form {
  script: string;
  useCommand: boolean;
  command: string;
  port: string;
  env: { k: string; v: string }[];
  groups: string;
  aliases: string;
  idlePolicy: IdlePolicy;
  autostart: boolean;
  preserveHost: boolean;
  portFlag: boolean;
  readyPattern: string;
  healthPath: string;
  dependsOn: string;
  agentProtected: boolean;
  memoryRestartMB: string;
  notes: string;
}

/** The script core runs when none is configured. */
export function defaultScript(p: ProjectView): string | null {
  if (p.scripts.dev) return "dev";
  if (p.scripts.start) return "start";
  return null;
}

export function toForm(p: ProjectView, o: ProjectOverride | undefined): Form {
  const rawScript = o ? (o.script ?? "") : (p.script ?? "");
  return {
    // Choosing the default script explicitly is the same as leaving it unset.
    script: rawScript === defaultScript(p) ? "" : rawScript,
    useCommand: o ? o.command !== undefined : p.customCommand,
    command: o ? (o.command ?? "") : p.customCommand ? (p.command ?? "") : "",
    port: String(o ? (o.port ?? "") : (p.pinnedPort ?? "")),
    env: Object.entries(o ? (o.env ?? {}) : p.env).map(([k, v]) => ({ k, v })),
    groups: (o ? (o.groups ?? []) : p.groups).join(", "),
    aliases: (o ? (o.aliases ?? []) : p.aliases).join(", "),
    idlePolicy: o?.idlePolicy ?? p.idlePolicy,
    autostart: o?.autostart ?? p.autostart,
    preserveHost: o?.preserveHost ?? p.preserveHost,
    portFlag: o?.portFlag ?? p.portFlag,
    readyPattern: o ? (o.readyPattern ?? "") : (p.readyPattern ?? ""),
    healthPath: o ? (o.healthPath ?? "") : (p.healthPath ?? ""),
    dependsOn: (o ? (o.dependsOn ?? []) : p.dependsOn).join(", "),
    agentProtected: o?.agentProtected ?? p.agentProtected,
    memoryRestartMB: String(o ? (o.memoryRestartMB ?? "") : (p.memoryRestartMB ?? "")),
    notes: o ? (o.notes ?? "") : (p.notes ?? ""),
  };
}

export const list = (s: string) =>
  s
    .split(/[,\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

const envObj = (rows: Form["env"]) => Object.fromEntries(rows.filter((e) => e.k.trim()).map((e) => [e.k.trim(), e.v]));

/** Turns form changes into a PATCH body: only changed fields; empty → null (clear). */
export function diff(a: Form, b: Form): ProjectPatchInput {
  const patch: ProjectPatchInput = {};
  const str = (x: string) => (x.trim() === "" ? null : x.trim());
  const num = (x: string) => (x.trim() === "" ? null : Number(x));
  if (a.script !== b.script) patch.script = str(b.script);
  if (a.useCommand !== b.useCommand || (b.useCommand && a.command !== b.command)) patch.command = b.useCommand ? str(b.command) : null;
  if (a.port !== b.port) patch.port = num(b.port);
  const envA = envObj(a.env);
  const envB = envObj(b.env);
  if (JSON.stringify(envA) !== JSON.stringify(envB)) patch.env = Object.keys(envB).length ? envB : null;
  if (!sameList(list(a.groups), list(b.groups))) patch.groups = list(b.groups).length ? list(b.groups) : null;
  if (!sameList(list(a.aliases), list(b.aliases))) patch.aliases = list(b.aliases).length ? list(b.aliases) : null;
  if (!sameList(list(a.dependsOn), list(b.dependsOn))) patch.dependsOn = list(b.dependsOn).length ? list(b.dependsOn) : null;
  if (a.idlePolicy !== b.idlePolicy) patch.idlePolicy = b.idlePolicy;
  if (a.autostart !== b.autostart) patch.autostart = b.autostart;
  if (a.preserveHost !== b.preserveHost) patch.preserveHost = b.preserveHost;
  if (a.portFlag !== b.portFlag) patch.portFlag = b.portFlag;
  if (a.agentProtected !== b.agentProtected) patch.agentProtected = b.agentProtected;
  if (a.readyPattern !== b.readyPattern) patch.readyPattern = str(b.readyPattern);
  if (a.healthPath !== b.healthPath) patch.healthPath = str(b.healthPath);
  if (a.memoryRestartMB !== b.memoryRestartMB) patch.memoryRestartMB = num(b.memoryRestartMB);
  if (a.notes !== b.notes) patch.notes = b.notes.trim() ? b.notes.replace(/\s+$/, "") : null;
  return patch;
}

/** Fields that only take effect on the next start. */
const RESTART_FIELDS: (keyof ProjectPatchInput)[] = ["script", "command", "port", "env", "portFlag", "readyPattern", "healthPath", "preserveHost"];
export const needsRestart = (patch: ProjectPatchInput) => RESTART_FIELDS.some((k) => k in patch);

/** Env keys that change what actually runs (or how a shell starts). */
export function riskyEnvKey(k: string): boolean {
  return /^(NODE_OPTIONS|PATH|BASH_ENV|ENV|ZDOTDIR)$/.test(k) || /^(LD_|DYLD_)/.test(k);
}

export function localErrors(f: Form): string[] {
  const errs: string[] = [];
  if (f.port.trim() && !(Number.isInteger(Number(f.port)) && Number(f.port) >= 1 && Number(f.port) <= 65535)) errs.push("Pinned port must be a number from 1 to 65535.");
  if (f.memoryRestartMB.trim() && !(Number.isInteger(Number(f.memoryRestartMB)) && Number(f.memoryRestartMB) > 0)) errs.push("Memory restart limit must be a positive whole number of MB.");
  if (f.healthPath.trim() && !f.healthPath.trim().startsWith("/")) errs.push("Health path must start with /.");
  if (f.readyPattern.trim()) {
    try {
      new RegExp(f.readyPattern);
    } catch {
      errs.push("Ready pattern isn't a valid regular expression.");
    }
  }
  if (f.useCommand && !f.command.trim()) errs.push("Enter a custom command, or switch back to a script.");
  const keys = f.env.map((e) => e.k.trim()).filter(Boolean);
  if (new Set(keys).size !== keys.length) errs.push("Environment variable names must be unique.");
  for (const id of [...list(f.aliases), ...list(f.dependsOn)]) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
      errs.push(`“${id}” must be lowercase letters, digits and single dashes.`);
      break;
    }
  }
  return errs;
}
