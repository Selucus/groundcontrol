import { z } from "zod";

/**
 * Schema for ~/.config/groundcontrol/config.yaml (design doc §4).
 *
 * Objects are strict so typos in a hand-edited file surface as errors instead
 * of being silently ignored. Paths are kept exactly as written (e.g. "~/projects");
 * expand them at the point of use.
 */

export const PROJECT_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const ProjectIdSchema = z
  .string()
  .max(63, "must be at most 63 characters (it's a hostname)")
  .regex(PROJECT_ID_RE, "must be lowercase letters, digits and single dashes (e.g. my-app)")
  .refine((id) => id !== "groundcontrol", { message: '"groundcontrol" is reserved for the dashboard (groundcontrol.localhost)' });

const Port = z.number().int().min(1).max(65535);

const RegexString = z.string().refine(
  (s) => {
    try {
      new RegExp(s);
      return true;
    } catch {
      return false;
    }
  },
  { message: "is not a valid regular expression" },
);

export const IdlePolicySchema = z.enum(["notify", "stop", "never"]);
export type IdlePolicy = z.infer<typeof IdlePolicySchema>;

export const NodeVersionManagerSchema = z.enum(["auto", "fnm", "nvm", "volta", "none"]);

export const SettingsSchema = z
  .strictObject({
    scanRoots: z.array(z.string().min(1)).default(["~/projects"]),
    scanDepth: z.number().int().min(1).max(10).default(3),
    ignore: z
      .array(z.string())
      .default([
        "**/node_modules/**",
        "**/.git/**",
        "**/dist/**",
        "**/archive/**",
        "**/.next/**",
        "**/.nuxt/**",
        "**/.output/**",
        "**/.svelte-kit/**",
        "**/.turbo/**",
        "**/.vercel/**",
        "**/build/**",
      ]),
    portRange: z
      .tuple([Port, Port])
      .default([4100, 4999])
      .refine(([lo, hi]) => lo < hi, { message: "portRange must be [low, high] with low < high" }),
    tld: z.string().regex(/^[a-z0-9.-]+$/).default("localhost"),
    https: z.boolean().default(true),
    proxyHttpPort: Port.default(80),
    proxyHttpsPort: Port.default(443),
    apiPort: Port.default(7777),
    idle: z
      .strictObject({
        thresholdHours: z.number().positive().default(24),
        defaultPolicy: IdlePolicySchema.default("notify"),
      })
      .prefault({}),
    wakeOnRequest: z.boolean().default(true),
    metrics: z
      .strictObject({
        sampleIntervalSec: z.number().int().min(1).default(10),
        retentionDays: z.number().int().min(1).default(7),
        memoryWarnMB: z.number().int().positive().default(1536),
      })
      .prefault({}),
    nodeVersionManager: NodeVersionManagerSchema.default("auto"),
    editor: z.string().min(1).default("code"),
    /** Terminal for "Open terminal": a macOS app name (Ghostty, iTerm, Warp…) or, on Linux, a command. Auto-detected when unset. */
    terminal: z.string().min(1).optional(),
  })
  .prefault({});
export type Settings = z.infer<typeof SettingsSchema>;

export const ProjectOverrideSchema = z.strictObject({
  path: z.string().min(1).optional(),
  script: z.string().min(1).optional(),
  command: z.string().min(1).optional(),
  port: Port.optional(),
  portFlag: z.boolean().optional(),
  groups: z.array(z.string().min(1)).optional(),
  autostart: z.boolean().optional(),
  idlePolicy: IdlePolicySchema.optional(),
  env: z.record(z.string(), z.string()).optional(),
  readyPattern: RegexString.optional(),
  healthPath: z.string().startsWith("/").optional(),
  preserveHost: z.boolean().optional(),
  aliases: z.array(ProjectIdSchema).optional(),
  hidden: z.boolean().optional(),
  dependsOn: z.array(ProjectIdSchema).optional(),
  agentProtected: z.boolean().optional(),
  memoryRestartMB: z.number().int().positive().optional(),
  /** Dashboard folder this project is filed under (organisation only; doesn't affect running). */
  folder: z.string().trim().min(1).max(48).optional(),
  /** Pinned projects sort to the top of their folder. */
  pinned: z.boolean().optional(),
  /** Free-form notes shown in the dashboard. */
  notes: z.string().max(4000).optional(),
  /** This project is a git worktree of another project: it inherits that project's run settings. */
  worktreeOf: ProjectIdSchema.optional(),
});
export type ProjectOverride = z.infer<typeof ProjectOverrideSchema>;

export const ProfileSchema = z
  .strictObject({
    projects: z.array(ProjectIdSchema).optional(),
    groups: z.array(z.string().min(1)).optional(),
    exclusive: z.boolean().default(false),
  })
  .refine((p) => (p.projects?.length ?? 0) + (p.groups?.length ?? 0) > 0, {
    message: "a profile needs at least one project or group",
  });
export type Profile = z.infer<typeof ProfileSchema>;

export const ConfigSchema = z
  .strictObject({
    version: z.literal(1).default(1),
    settings: SettingsSchema,
    projects: z.record(ProjectIdSchema, ProjectOverrideSchema).default({}),
    profiles: z.record(z.string().min(1), ProfileSchema).default({}),
  })
  .superRefine((cfg, ctx) => {
    checkPinnedPorts(cfg.projects, ctx);
    checkHostnameClashes(cfg.projects, ctx);
    checkDependencyCycles(cfg.projects, ctx);
  });
export type Config = z.infer<typeof ConfigSchema>;
/** What a user may write: every field optional. */
export type ConfigInput = z.input<typeof ConfigSchema>;

type Projects = Record<string, ProjectOverride>;

function checkPinnedPorts(projects: Projects, ctx: z.RefinementCtx): void {
  const owner = new Map<number, string>();
  for (const [id, p] of Object.entries(projects)) {
    if (p.port === undefined) continue;
    const other = owner.get(p.port);
    if (other) {
      ctx.addIssue({
        code: "custom",
        path: ["projects", id, "port"],
        message: `port ${p.port} is also pinned by "${other}"`,
      });
    } else owner.set(p.port, id);
  }
}

function checkHostnameClashes(projects: Projects, ctx: z.RefinementCtx): void {
  const owner = new Map<string, string>([["groundcontrol", "the Ground Control dashboard"], ...Object.keys(projects).map((id): [string, string] => [id, id])]);
  for (const [id, p] of Object.entries(projects)) {
    (p.aliases ?? []).forEach((alias, i) => {
      const other = owner.get(alias);
      if (other && other !== id) {
        ctx.addIssue({
          code: "custom",
          path: ["projects", id, "aliases", i],
          message: `hostname "${alias}" is already used by "${other}"`,
        });
      } else owner.set(alias, id);
    });
  }
}

function checkDependencyCycles(projects: Projects, ctx: z.RefinementCtx): void {
  const state = new Map<string, "visiting" | "done">();
  const reported = new Set<string>();
  const visit = (id: string, stack: string[]): void => {
    const s = state.get(id);
    if (s === "done") return;
    if (s === "visiting") {
      const cycle = [...stack.slice(stack.indexOf(id)), id];
      const first = cycle[0]!;
      if (!reported.has(first)) {
        cycle.forEach((c) => reported.add(c));
        ctx.addIssue({
          code: "custom",
          path: ["projects", first, "dependsOn"],
          message: `dependency cycle: ${cycle.join(" → ")}`,
        });
      }
      return;
    }
    state.set(id, "visiting");
    for (const dep of projects[id]?.dependsOn ?? []) visit(dep, [...stack, id]);
    state.set(id, "done");
  };
  for (const id of Object.keys(projects)) visit(id, []);
}
