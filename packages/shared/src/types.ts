import { z } from "zod";

/** Discovery/registry status stored in SQLite (§4). */
export const ProjectRegistryStatusSchema = z.enum(["discovered", "enabled", "hidden", "missing"]);
export type ProjectRegistryStatus = z.infer<typeof ProjectRegistryStatusSchema>;

/** Runtime state machine (§5). */
export const RunStatusSchema = z.enum([
  "stopped",
  "starting",
  "running",
  "unhealthy",
  "stopping",
  "restarting",
  "crashed",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const StopReasonSchema = z.enum(["user", "idle", "crash", "profile", "shutdown"]);
export type StopReason = z.infer<typeof StopReasonSchema>;

export const FrameworkSchema = z.enum([
  "vite",
  "next",
  "astro",
  "nuxt",
  "sveltekit",
  "remix",
  "react-router",
  "express",
  "fastapi",
  "flask",
  "django",
  "streamlit",
  "python",
  "rojo",
  "unknown",
]);
export type Framework = z.infer<typeof FrameworkSchema>;

export const PackageManagerSchema = z.enum(["npm", "pnpm", "yarn", "bun", "uv", "poetry", "pip", "none"]);
export type PackageManager = z.infer<typeof PackageManagerSchema>;

/** Where an action came from; recorded with every event (§14). */
export const EventSourceSchema = z.enum(["core", "ui", "cli", "mcp", "tray"]);
export type EventSource = z.infer<typeof EventSourceSchema>;

/** Prefix for every supervised dev-server process Ground Control manages (§3). */
export const PROC_PREFIX = "gc:";
export const procName = (projectId: string): string => `${PROC_PREFIX}${projectId}`;
