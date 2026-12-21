#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { ApiError, type GroundControlClient, type LogEntry, type ProjectView } from "@groundcontrol/shared";
import { clientFromEnv, connectInfo, packageVersion } from "@groundcontrol/core/light";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/**
 * Ground Control MCP server. A thin wrapper over the HTTP API. Agents may
 * start, stop, restart and read, but never change commands, env or config.
 */

/**
 * Connect lazily, on the first tool call. The server has to start and list its tools even
 * before `gctl setup` has written a token (MCP clients and directories probe it that way);
 * without one, each tool call returns the "run gctl setup" error instead.
 */
let connected: GroundControlClient | null = null;
const client = new Proxy({} as GroundControlClient, {
  get(_target, key) {
    connected ??= clientFromEnv("mcp").client;
    const v = (connected as unknown as Record<PropertyKey, unknown>)[key];
    return typeof v === "function" ? v.bind(connected) : v;
  },
});

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: "text", text: t }], ...(isError ? { isError } : {}) });
const json = (v: unknown, isError = false) => text(JSON.stringify(v, null, 2), isError);

/** The fields an agent needs; never env values or other noise. */
const summary = (p: ProjectView) => ({
  id: p.id,
  status: p.status,
  url: p.url,
  directUrl: p.directUrl,
  port: p.primaryPort ?? p.assignedPort,
  path: p.path,
  framework: p.framework,
  ...(p.error ? { error: p.error } : {}),
  ...(p.warnings.length ? { warnings: p.warnings } : {}),
  ...(p.restartPending ? { restartPending: true } : {}),
  ...(p.httpStatus && p.httpStatus >= 400 ? { httpStatus: p.httpStatus } : {}),
  ...(p.registryStatus !== "enabled" ? { registryStatus: p.registryStatus } : {}),
});

async function guard(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ApiError) {
      const body = (err.body && typeof err.body === "object" ? err.body : {}) as {
        project?: ProjectView;
        conflict?: unknown;
        logs?: string[];
      };
      // Error first, then what to do about it, then the project summary: truncation-safe.
      return json(
        {
          error: err.message,
          ...(body.conflict ? { conflict: body.conflict, hint: "the port is held by another process; ask the user before freeing it" } : {}),
          ...(body.logs?.length ? { logs: body.logs } : {}),
          ...(body.project ? { project: summary(body.project) } : {}),
        },
        true,
      );
    }
    const msg = (err as Error).message ?? String(err);
    if (/ECONNREFUSED|fetch failed/i.test(msg)) {
      return text(`Ground Control core is not reachable at ${connectInfo().baseUrl}. Ask the user to run \`gctl core start\`.`, true);
    }
    return text(`Error: ${msg}`, true);
  }
}

const expand = (p: string) => (p === "~" ? os.homedir() : p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p);

async function resolveId(c: GroundControlClient, id: string): Promise<string> {
  // Accept a path too, since agents know their cwd better than Ground Control IDs.
  if (id.startsWith("/") || id.startsWith("~")) return (await c.findByPath(expand(id))).id;
  return id;
}

/** Keep the newest lines within a byte budget. */
function capBytes(entries: LogEntry[], maxBytes: number): { kept: LogEntry[]; truncated: boolean } {
  let total = 0;
  const kept: LogEntry[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    total += entries[i]!.line.length + 1;
    if (total > maxBytes) return { kept: kept.reverse(), truncated: true };
    kept.push(entries[i]!);
  }
  return { kept: kept.reverse(), truncated: false };
}

const ID = z.string().describe("Project id (e.g. \"blog\") or an absolute path inside the project (e.g. your cwd).");
const READ = { readOnlyHint: true, openWorldHint: false } as const;

const server = new McpServer(
  { name: "groundcontrol", version: packageVersion(import.meta.url) },
  {
    instructions:
      "Ground Control runs the user's local dev servers. Typical flow: find_project_by_path(<your cwd>) → start_project (waits until ready, returns url) → " +
      "after editing code, wait_for_log or check_project to see whether it compiled and serves → get_logs({errorsOnly:true}) to debug. " +
      "Use the returned url (http(s)://<id>.localhost) in a browser, or directUrl for tools that can't resolve *.localhost. " +
      "Working in a git worktree? find_project_by_path from inside it gives you that worktree's own project; start that one, not the main project. " +
      "You cannot change project configuration; ask the user for that.",
  },
);

server.registerTool(
  "list_projects",
  {
    title: "List projects",
    description: "List the user's local dev-server projects with status, URL, port, path and framework.",
    inputSchema: {
      status: z
        .enum(["running", "stopped", "starting", "crashed", "unhealthy", "idle", "enabled", "discovered"])
        .optional()
        .describe("Only projects in this state. \"discovered\" = new projects the user hasn't enabled yet."),
      group: z.string().optional().describe("Only projects in this group (from the user's config)."),
    },
    annotations: READ,
  },
  ({ status, group }) =>
    guard(async () => {
      const { projects } = await client.projects({ status, group });
      return json(projects.filter((p) => p.registryStatus !== "hidden" && p.runnable).map(summary));
    }),
);

server.registerTool(
  "get_project",
  {
    title: "Get project details",
    description: "Full detail for one project: resolved command, Node version, ports, metrics, warnings and recent run history.",
    inputSchema: { id: ID },
    annotations: READ,
  },
  ({ id }) =>
    guard(async () => {
      const d = await client.project(await resolveId(client, id));
      const { env: _env, overrides: _o, scripts, ...rest } = d;
      return json({ ...rest, scripts: Object.keys(scripts), runs: d.runs.slice(0, 10) });
    }),
);

server.registerTool(
  "find_project_by_path",
  {
    title: "Find project by path",
    description: "Find the Ground Control project containing a filesystem path, usually your current working directory. Inside a git worktree of a known project, this registers the worktree as its own project (same settings, its own port and URL), so you run and test your branch's code rather than the main checkout's.",
    inputSchema: { path: z.string().describe("Absolute path (\"~/\" is expanded). Relative paths can't be resolved.") },
    annotations: READ,
  },
  ({ path: p }) =>
    guard(async () => {
      const abs = expand(p);
      if (!abs.startsWith("/")) return text(`"${p}" is relative. Pass an absolute path (e.g. your cwd) or use list_projects to find the id.`, true);
      return json(summary(await client.findByPath(abs)));
    }),
);

server.registerTool(
  "start_project",
  {
    title: "Start project",
    description:
      "Start a project's dev server and (by default) wait until it answers HTTP. Returns status, url and port; on failure the error plus the last log lines. " +
      "Fails fast if the process exits before becoming ready.",
    inputSchema: {
      id: ID,
      waitUntilReady: z.boolean().default(true).describe("Wait until the server answers HTTP before returning."),
      timeoutSec: z.number().int().min(1).max(600).default(90).describe("How long to wait for readiness."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  ({ id, waitUntilReady, timeoutSec }) =>
    guard(async () => {
      const pid = await resolveId(client, id);
      const r = await client.start(pid, { waitUntilReady, timeoutSec });
      return json({ ok: r.ok, ...(r.error ? { error: r.error } : {}), ...summary(r.project), ...(r.logs?.length ? { logs: r.logs } : {}) }, !r.ok);
    }),
);

server.registerTool(
  "stop_project",
  {
    title: "Stop project",
    description: "Stop a project's dev server and free its port.",
    inputSchema: { id: ID },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  ({ id }) =>
    guard(async () => {
      const r = await client.stop(await resolveId(client, id));
      return json({ ok: true, ...summary(r.project) });
    }),
);

server.registerTool(
  "restart_project",
  {
    title: "Restart project",
    description:
      "Restart a project's dev server (e.g. after changing config or dependencies) and wait until it is ready. " +
      "Returns the log output produced during the restart, so you can see compile errors immediately.",
    inputSchema: {
      id: ID,
      waitUntilReady: z.boolean().default(true).describe("Wait until it answers HTTP again."),
      timeoutSec: z.number().int().min(1).max(600).default(90),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  ({ id, waitUntilReady, timeoutSec }) =>
    guard(async () => {
      const pid = await resolveId(client, id);
      const t0 = Date.now();
      const r = await client.restart(pid, { waitUntilReady, timeoutSec });
      const { entries } = await client.logEntries(pid, { sinceMs: t0, lines: 60, plain: true });
      return json(
        { ok: r.ok, ...(r.error ? { error: r.error } : {}), ...summary(r.project), logsSinceRestart: entries.map((e) => e.line) },
        !r.ok,
      );
    }),
);

server.registerTool(
  "get_logs",
  {
    title: "Get logs",
    description:
      "Recent dev-server log output (ANSI colours stripped). Pass the returned nextSinceMs as sinceMs next time to get only new lines. " +
      "errorsOnly keeps stderr and lines that look like errors or stack traces.",
    inputSchema: {
      id: ID,
      lines: z.number().int().min(1).max(1000).default(100).describe("Maximum number of lines."),
      stream: z.enum(["out", "err", "both"]).default("both"),
      sinceMs: z.number().int().optional().describe("Only lines logged after this epoch-ms timestamp (use nextSinceMs from a previous call)."),
      errorsOnly: z.boolean().default(false).describe("Only stderr and error-looking lines."),
      grep: z.string().optional().describe("Case-insensitive regex filter."),
      maxBytes: z.number().int().min(500).max(200_000).default(20_000).describe("Cap on returned text; the newest lines are kept."),
    },
    annotations: READ,
  },
  ({ id, lines, stream, sinceMs, errorsOnly, grep, maxBytes }) =>
    guard(async () => {
      const pid = await resolveId(client, id);
      const { entries } = await client.logEntries(pid, { lines, stream, sinceMs, plain: true, errors: errorsOnly, grep });
      const { kept, truncated } = capBytes(entries, maxBytes);
      const nextSinceMs = entries.at(-1)?.ts ?? sinceMs ?? Date.now();
      return json({ lines: kept.map((e) => e.line), nextSinceMs, ...(truncated ? { truncated: true } : {}) });
    }),
);

server.registerTool(
  "wait_for_log",
  {
    title: "Wait for a log line",
    description:
      "Wait until a project's logs print a line matching a regex (e.g. \"compiled|ready|error\" after you edited code). " +
      "Returns the matching line and the lines just before it, or times out.",
    inputSchema: {
      id: ID,
      pattern: z.string().describe("Case-insensitive regex, e.g. \"compiled|error|failed\"."),
      timeoutSec: z.number().int().min(1).max(300).default(30),
      sinceMs: z.number().int().optional().describe("Only consider lines after this epoch-ms timestamp. Defaults to now."),
    },
    annotations: READ,
  },
  ({ id, pattern, timeoutSec, sinceMs }) =>
    guard(async () => {
      let re: RegExp;
      try {
        re = new RegExp(pattern, "i");
      } catch {
        return text(`Invalid regex: ${pattern}`, true);
      }
      const pid = await resolveId(client, id);
      let cursor = sinceMs ?? Date.now();
      const context: string[] = [];
      const deadline = Date.now() + timeoutSec * 1000;
      while (Date.now() < deadline) {
        const { entries } = await client.logEntries(pid, { sinceMs: cursor, lines: 500, plain: true });
        for (const e of entries) {
          if (re.test(e.line)) return json({ matched: true, line: e.line, ts: e.ts, before: context.slice(-10), nextSinceMs: e.ts });
          context.push(e.line);
          cursor = Math.max(cursor, e.ts);
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      return json({ matched: false, error: `no line matched /${pattern}/i within ${timeoutSec}s`, recent: context.slice(-15), nextSinceMs: cursor }, true);
    }),
);

server.registerTool(
  "check_project",
  {
    title: "Check project health",
    description:
      "One-call \"is it working?\": status, an HTTP request through the project's real hostname, warnings (host blocked, port drift), " +
      "and error lines logged since it started (or since sinceMs).",
    inputSchema: {
      id: ID,
      path: z.string().optional().describe("URL path to request, default / (or the project's healthPath)."),
      sinceMs: z.number().int().optional().describe("Only report errors logged after this time (e.g. when you saved a file)."),
    },
    annotations: READ,
  },
  ({ id, path: p, sinceMs }) =>
    guard(async () => {
      const r = await client.check(await resolveId(client, id), { path: p, sinceMs });
      return json(r, !r.healthy);
    }),
);

server.registerTool(
  "get_url",
  {
    title: "Get URL",
    description:
      "The best URL for a project: the <id>.localhost proxy URL plus a direct http://127.0.0.1:<port> fallback for tools that don't resolve *.localhost.",
    inputSchema: { id: ID },
    annotations: READ,
  },
  ({ id }) =>
    guard(async () => {
      const p = await client.project(await resolveId(client, id));
      return json({ id: p.id, status: p.status, url: p.url, directUrl: p.directUrl, running: p.status === "running" });
    }),
);

server.registerTool(
  "list_ports",
  {
    title: "List listening ports",
    description: "Listening TCP ports on this machine with their owning process and whether Ground Control manages them.",
    inputSchema: {
      port: z.number().int().optional().describe("Only this port."),
      managedOnly: z.boolean().default(false).describe("Only ports owned by Ground Control projects."),
    },
    annotations: READ,
  },
  ({ port, managedOnly }) =>
    guard(async () => {
      let { ports } = await client.ports();
      if (port) ports = ports.filter((p) => p.port === port);
      if (managedOnly) ports = ports.filter((p) => p.projectId);
      return json(ports.map(({ port: pt, pid, command, projectId, cwd, kind }) => ({ port: pt, pid, command, kind, projectId, cwd })));
    }),
);

await server.connect(new StdioServerTransport());
