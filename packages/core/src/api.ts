import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import type { IncomingMessage, Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve, type HttpBindings } from "@hono/node-server";
import {
  type PortListener,
  EventSourceSchema,
  type EventSource,
  type ProjectDetail,
  type StartResult,
  type WsClientMessage,
} from "@groundcontrol/shared";
import { Hono, type Context } from "hono";
import { WebSocketServer, type WebSocket } from "ws";
import type { App } from "./app.js";
import { applyProjectPatch, applyScanRoots, type ProjectPatch } from "./config/parse.js";
import { expandHome } from "./paths.js";
import { suggestScanRoots } from "./project/roots.js";
import { detectNonNode } from "./project/nonnode.js";
import { stripAnsi } from "./project/command.js";
import { preferredId, readPackageJson, uniqueId } from "./project/detect.js";
import { ERROR_RE } from "./logs.js";
import { httpProbeBody } from "./runtime.js";
import { kill, isAlive, sleep } from "./proc.js";
import { CADDY_PROC_NAME, DASHBOARD_HOST } from "./proxy.js";
import { wakePage } from "./wake.js";

type Env = { Bindings: HttpBindings };

const here = path.dirname(fileURLToPath(import.meta.url));

export function webDir(): string | null {
  // The published package ships the dashboard next to its bundle (dist/web); a checkout
  // serves packages/web/dist.
  const candidates = [process.env.GROUNDCONTROL_WEB_DIR, path.resolve(here, "web"), path.resolve(here, "../../web/dist"), path.resolve(here, "../web")];
  for (const c of candidates) if (c && fs.existsSync(path.join(c, "index.html"))) return c;
  return null;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

const isLoopback = (addr: string | undefined) =>
  !!addr && (addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1");

/** Hosts and origins allowed to talk to core (§15: DNS rebinding + CSRF protection). */
export function allowedHosts(app: App): { hosts: Set<string>; origins: Set<string> } {
  const s = app.config.current.settings;
  const dash = DASHBOARD_HOST(s.tld);
  const p = app.proxy.ports();
  const hosts = new Set([`127.0.0.1:${s.apiPort}`, `localhost:${s.apiPort}`, `[::1]:${s.apiPort}`, dash, `${dash}:${p.http}`, `${dash}:${p.https}`]);
  const origins = new Set([
    `http://127.0.0.1:${s.apiPort}`,
    `http://localhost:${s.apiPort}`,
    `http://[::1]:${s.apiPort}`,
    `https://${dash}`,
    `http://${dash}`,
    `https://${dash}:${p.https}`,
    `http://${dash}:${p.http}`,
  ]);
  return { hosts, origins };
}

function starting(c: Context<Env>) {
  return c.json({ error: "Ground Control core is starting" }, 503, { "retry-after": "2" });
}

/**
 * Wake routes are reachable from any web page (an <img> or fetch to a project URL),
 * so only real visits may act. Browsers always send Sec-Fetch-* to localhost and
 * HTTPS origins; when they're absent the client is a script (curl, an agent) or a
 * very old browser, which may wake a project but never force-start or restart one.
 */
export function wakeAllowed(headers: { mode?: string; site?: string; dest?: string }, kind: "visit" | "force" | "poll"): boolean {
  const { mode, site, dest } = headers;
  const sameOrigin = site === "none" || site === "same-origin";
  if (kind === "force") return mode === "navigate" && sameOrigin;
  if (kind === "poll") return site === undefined || site === "same-origin";
  if (dest === undefined && mode === undefined) return true;
  return dest === "document";
}

function notFound(c: Context<Env>) {
  return c.json({ error: `unknown project "${c.req.param("id") ?? ""}"` }, 404);
}

const STATUS_FILTERS = new Set(["stopped", "starting", "running", "unhealthy", "stopping", "restarting", "crashed", "idle", "discovered", "enabled", "hidden", "missing"]);

function sourceOf(c: Context<Env>): EventSource {
  const r = EventSourceSchema.safeParse(c.req.header("x-groundcontrol-source"));
  return r.success ? r.data : "ui";
}

export function createApi(app: App): Hono<Env> {
  const api = new Hono<Env>();

  // ---- security --------------------------------------------------------------
  api.use("*", async (c, next) => {
    if (!isLoopback(c.env.incoming.socket.remoteAddress)) return c.text("forbidden", 403);
    const { hosts, origins } = allowedHosts(app);
    const host = (c.req.header("host") ?? "").toLowerCase();
    if (!hosts.has(host)) return c.text("invalid Host header", 403);
    const method = c.req.method;
    const origin = c.req.header("origin");
    if (method !== "GET" && method !== "HEAD" && origin && !origins.has(origin)) {
      return c.json({ error: "cross-origin request rejected" }, 403);
    }
    // Defence in depth: browsers may not send Origin on some requests; Sec-Fetch-Site does.
    const site = c.req.header("sec-fetch-site");
    if (method !== "GET" && method !== "HEAD" && site === "cross-site") {
      return c.json({ error: "cross-site request rejected" }, 403);
    }
    await next();
  });

  api.use("/api/*", async (c, next) => {
    const auth = c.req.header("authorization") ?? "";
    const tok = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!tok || !safeEqual(tok, app.token)) return c.json({ error: "missing or invalid token" }, 401);
    await next();
  });

  // Until the runtime has re-adopted the supervisor's processes (core just restarted), a start or
  // stop would act on state that's about to be overwritten. Health stays available.
  api.use("/api/v1/*", async (c, next) => {
    if (app.ready || c.req.path === "/api/v1/health") return next();
    const method = c.req.method;
    if (method === "GET" || method === "HEAD") {
      // The project list is meaningless before adoption (everything looks stopped).
      if (c.req.path === "/api/v1/projects" && !(await app.whenReady(5000))) return starting(c);
      return next();
    }
    if (!(await app.whenReady(2000))) return starting(c);
    return next();
  });

  const v1 = new Hono<Env>();

  v1.get("/health", (c) => c.json(app.healthSync()));

  v1.get("/projects", (c) => {
    const status = c.req.query("status");
    const group = c.req.query("group");
    if (status && !STATUS_FILTERS.has(status)) {
      return c.json({ error: `unknown status "${status}"; use one of ${[...STATUS_FILTERS].join(", ")}` }, 400);
    }
    if (group && !app.allGroups().includes(group)) {
      return c.json({ error: `no group named "${group}"${app.allGroups().length ? `; groups: ${app.allGroups().join(", ")}` : " (no groups configured)"}` }, 404);
    }
    let projects = app.views();
    if (status) {
      projects = projects.filter((p) =>
        status === "idle" ? p.idle : status === p.status || status === p.registryStatus,
      );
    }
    if (group) projects = projects.filter((p) => p.groups.includes(group));
    return c.json({ projects, totals: app.totals() });
  });

  /** Add a folder outside the scan roots (`gctl add`): writes projects.<id>.path to config.yaml. */
  v1.post("/projects", async (c) => {
    if (sourceOf(c) === "mcp") return c.json({ error: "projects cannot be added through MCP" }, 403);
    const body = (await c.req.json().catch(() => ({}))) as { path?: unknown; id?: unknown };
    if (typeof body.path !== "string" || !body.path.startsWith("/")) return c.json({ error: "body must be {\"path\": \"/absolute/path\"}" }, 400);
    let dir: string;
    try {
      dir = fs.realpathSync(body.path);
    } catch {
      return c.json({ error: `${body.path} does not exist` }, 404);
    }
    const existing = app.registry.byPath(dir);
    if (existing) {
      if (existing.status !== "enabled") app.registry.update(existing.id, { status: "enabled" });
      return c.json(app.view(existing.id));
    }
    const pkg = readPackageJson(dir);
    if (!pkg && !detectNonNode(dir)) return c.json({ error: `${dir} has no package.json and no Python/Procfile/Rojo project Ground Control can run` }, 422);
    const id = typeof body.id === "string" && body.id ? body.id : uniqueId(dir, pkg, (x) => app.registry.get(x) !== null, undefined, preferredId({ dir, pkg, soleInTopFolder: true }));
    const r = app.config.updateProject(id, { path: dir });
    if (!r.ok) return c.json({ error: r.errors.map((e) => e.message).join("; "), errors: r.errors }, 400);
    await app.scanner.scan();
    const row = app.registry.byPath(dir);
    if (!row) return c.json({ error: "added to config.yaml but the scan didn't pick it up" }, 500);
    app.registry.update(row.id, { status: "enabled" });
    app.registry.addEvent("added", row.id, { path: dir }, sourceOf(c));
    return c.json(app.view(row.id), 201);
  });

  v1.get("/projects/by-path", async (c) => {
    const p = c.req.query("path");
    if (!p) return c.json({ error: "path is required" }, 400);
    let real = p;
    try {
      real = fs.realpathSync(p);
    } catch {
      /* use as given */
    }
    // A worktree of a known project beats the project that merely contains it on disk.
    const wt = await app.ensureWorktreeVariant(real, sourceOf(c)).catch(() => null);
    if (wt) return c.json(app.view(wt));
    const row = app.registry.containing(real) ?? app.registry.containing(p);
    if (!row) return c.json({ error: `no Ground Control project contains ${p}` }, 404);
    return c.json(app.view(row.id));
  });

  const need = (c: Context<Env>) => {
    const id = c.req.param("id")!;
    return app.registry.get(id) ? id : null;
  };

  v1.get("/projects/:id", (c) => {
    const id = need(c);
    if (!id) return notFound(c);
    const detail: ProjectDetail = { ...app.view(id)!, runs: app.registry.runs(id), overrides: app.config.current.projects[id] ?? {} };
    return c.json(detail);
  });

  const startLike = async (c: Context<Env>, restart: boolean) => {
    const id = need(c);
    if (!id) return notFound(c);
    if (restart && sourceOf(c) === "mcp" && app.registry.resolved(id)?.agentProtected) {
      const st = app.runtime.peek(id)?.status;
      if (st && st !== "stopped" && st !== "crashed") {
        return c.json({ error: `${id} is agentProtected; agents may not restart it` }, 403);
      }
    }
    const body = (await c.req.json().catch(() => ({}))) as { waitUntilReady?: boolean; timeoutSec?: number; port?: unknown };
    if (body.port !== undefined && body.port !== null && !(Number.isInteger(body.port) && (body.port as number) >= 1024 && (body.port as number) <= 65535)) {
      return c.json({ error: `port must be an integer between 1024 and 65535 (got ${JSON.stringify(body.port)})` }, 400);
    }
    const wasInbox = app.registry.get(id)!.status;
    const opts = {
      source: sourceOf(c),
      waitUntilReady: body.waitUntilReady ?? false,
      timeoutSec: Math.min(Math.max(body.timeoutSec ?? 90, 1), 600),
      ...(typeof body.port === "number" ? { port: body.port } : {}),
    };
    const r = restart ? await app.runtime.restart(id, opts) : await app.runtime.start(id, opts);
    if (r.ok && opts.waitUntilReady) await app.proxy.flush();
    if (wasInbox === "discovered" || wasInbox === "hidden") {
      app.registry.addEvent(wasInbox === "hidden" ? "unhidden" : "enabled", id, { by: "start" }, sourceOf(c));
    }
    const result: StartResult & { enabled?: boolean } = {
      ok: r.ok,
      ...(wasInbox === "discovered" || wasInbox === "hidden" ? { enabled: true } : {}),
      project: app.view(id)!,
      ...(r.error ? { error: r.error } : {}),
      ...(r.conflict ? { conflict: r.conflict } : {}),
      ...(r.logs ? { logs: r.logs } : {}),
    };
    return c.json(result, r.ok ? 200 : r.conflict ? 409 : 422);
  };
  v1.post("/projects/:id/start", (c) => startLike(c, false));
  v1.post("/projects/:id/restart", (c) => startLike(c, true));

  v1.post("/projects/:id/stop", async (c) => {
    const id = need(c);
    if (!id) return notFound(c);
    const source = sourceOf(c);
    if (source === "mcp" && app.registry.resolved(id)?.agentProtected) {
      return c.json({ error: `${id} is agentProtected; agents may not stop it` }, 403);
    }
    await app.runtime.stop(id, "user", source);
    await app.proxy.flush(); // so the URL shows the wake/stopped page right away, not a 502
    return c.json({ ok: true, project: app.view(id) });
  });

  v1.post("/projects/:id/install", async (c) => {
    const id = need(c);
    if (!id) return notFound(c);
    const r = await app.runtime.install(id, sourceOf(c));
    return c.json(r, r.ok ? 200 : 422);
  });

  v1.patch("/projects/:id", async (c) => {
    const id = need(c);
    if (!id) return notFound(c);
    if (sourceOf(c) === "mcp") return c.json({ error: "configuration cannot be changed through MCP" }, 403);
    const patch = (await c.req.json().catch(() => null)) as ProjectPatch | null;
    if (!patch || typeof patch !== "object") return c.json({ error: "body must be a JSON object" }, 400);
    // §15: anything that decides what code runs (a custom command, or env such as
    // NODE_OPTIONS/BASH_ENV/PATH) needs an explicit confirmation.
    const risky = Boolean(patch.command) || (patch.env !== undefined && patch.env !== null && Object.keys(patch.env).length > 0);
    if (risky && c.req.query("confirm") !== "command" && c.req.header("x-groundcontrol-confirm") !== "command") {
      return c.json({ error: "changing the command or environment requires confirmation (?confirm=command)" }, 428);
    }
    const r = app.config.updateProject(id, patch);
    if (!r.ok) return c.json({ error: r.errors.map((e) => e.message).join("; "), errors: r.errors }, 400);
    if ("preserveHost" in patch) app.runtime.state(id).hostBlocked = false;
    // Filing a project away isn't a settings change worth an event.
    if (Object.keys(patch).some((k) => !ORGANISE_FIELDS.has(k))) {
      app.registry.addEvent("settings_changed", id, { fields: Object.keys(patch) }, sourceOf(c));
    }
    return c.json(app.view(id));
  });

  /** Move several projects into a folder (or out of one, with folder: null) in one config write. */
  v1.post("/folders/move", async (c) => {
    if (sourceOf(c) === "mcp") return c.json({ error: "configuration cannot be changed through MCP" }, 403);
    const body = (await c.req.json().catch(() => ({}))) as { ids?: unknown; folder?: unknown };
    const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string") : [];
    const folder = typeof body.folder === "string" && body.folder.trim() ? body.folder.trim() : null;
    if (!ids.length) return c.json({ error: 'body must be {"ids": [...], "folder": "name" | null}' }, 400);
    const unknown = ids.filter((id) => !app.registry.get(id));
    if (unknown.length) return c.json({ error: `unknown project: ${unknown.join(", ")}` }, 404);
    const r = app.config.mutate((text) => patchMany(text, ids.map((id) => [id, { folder }])));
    if (!r.ok) return c.json({ error: r.errors.map((e) => e.message).join("; "), errors: r.errors }, 400);
    return c.json({ ok: true, projects: ids.map((id) => app.view(id)) });
  });

  /** Rename a folder (merging into an existing one if the name is taken), or delete it with to: null. */
  v1.post("/folders/rename", async (c) => {
    if (sourceOf(c) === "mcp") return c.json({ error: "configuration cannot be changed through MCP" }, 403);
    const body = (await c.req.json().catch(() => ({}))) as { from?: unknown; to?: unknown };
    if (typeof body.from !== "string" || !body.from) return c.json({ error: 'body must be {"from": "name", "to": "new name" | null}' }, 400);
    const to = typeof body.to === "string" && body.to.trim() ? body.to.trim() : null;
    const ids = Object.entries(app.config.current.projects)
      .filter(([, o]) => o.folder === body.from)
      .map(([id]) => id);
    if (!ids.length) return c.json({ error: `no folder named "${body.from}"` }, 404);
    const r = app.config.mutate((text) => patchMany(text, ids.map((id) => [id, { folder: to }])));
    if (!r.ok) return c.json({ error: r.errors.map((e) => e.message).join("; "), errors: r.errors }, 400);
    return c.json({ ok: true, projects: ids.map((id) => app.view(id)) });
  });

  v1.post("/projects/:id/rename", async (c) => {
    const id = need(c);
    if (!id) return notFound(c);
    if (sourceOf(c) === "mcp") return c.json({ error: "projects cannot be renamed through MCP" }, 403);
    const body = (await c.req.json().catch(() => ({}))) as { to?: unknown };
    if (typeof body.to !== "string") return c.json({ error: "body must be {\"to\": \"new-id\"}" }, 400);
    const r = await app.renameProject(id, body.to.trim(), sourceOf(c));
    if (!r.ok) return c.json({ error: r.error }, r.status as 400 | 409);
    return c.json(app.view(body.to.trim()));
  });

  v1.post("/projects/:id/enable", (c) => {
    const id = need(c);
    if (!id) return notFound(c);
    app.registry.update(id, { status: "enabled" });
    try {
      app.registry.ensurePort(id, new Set());
    } catch {
      /* reported on start */
    }
    app.registry.addEvent("enabled", id, null, sourceOf(c));
    return c.json(app.view(id));
  });

  v1.post("/projects/:id/hide", async (c) => {
    const id = need(c);
    if (!id) return notFound(c);
    const s = app.runtime.peek(id)?.status;
    if (s && s !== "stopped" && s !== "crashed") await app.runtime.stop(id, "user", sourceOf(c));
    app.registry.update(id, { status: "hidden" });
    app.registry.addEvent("hidden", id, null, sourceOf(c));
    return c.json(app.view(id));
  });

  v1.delete("/projects/:id", async (c) => {
    const id = need(c);
    if (!id) return notFound(c);
    if (sourceOf(c) === "mcp") return c.json({ error: "projects cannot be removed through MCP" }, 403);
    await app.forget(id, sourceOf(c));
    return c.json({ ok: true });
  });

  v1.get("/projects/:id/logs", (c) => {
    const id = need(c);
    if (!id) return notFound(c);
    const lines = Math.min(Number(c.req.query("lines") ?? 200) || 200, 5000);
    const stream = (c.req.query("stream") ?? "both") as "out" | "err" | "both";
    const since = Number(c.req.query("sinceMs") ?? 0) || undefined;
    const plainOut = Boolean(c.req.query("plain"));
    // Optional filters (for agents and `gctl logs --errors/--grep`).
    let grep: RegExp | null = null;
    try {
      grep = c.req.query("grep") ? new RegExp(c.req.query("grep")!, "i") : null;
    } catch {
      return c.json({ error: `invalid grep pattern: ${c.req.query("grep")}` }, 400);
    }
    const errorsOnly = Boolean(c.req.query("errors"));
    const keep = (line: string, stream: "out" | "err" | null) => {
      const text = stripAnsi(line);
      if (grep && !grep.test(text)) return false;
      if (errorsOnly && stream !== "err" && !ERROR_RE.test(text)) return false;
      return true;
    };
    if (c.req.query("entries")) {
      // Timestamped entries from memory, so followers can resume without gaps/duplicates.
      const scanN = grep || errorsOnly ? 1000 : lines;
      const entries = app.logs
        .recent(id, scanN, stream, since)
        .filter((l) => keep(l.line, l.stream))
        .slice(-lines)
        .map((l) => ({ ts: l.ts, stream: l.stream, line: plainOut ? stripAnsi(l.line) : l.line }));
      return c.json({ entries, lines: entries.map((e) => e.line) });
    }
    const raw = (grep || errorsOnly ? app.logs.read(id, 2000, stream, since).filter((l) => keep(l, null)) : app.logs.read(id, lines, stream, since)).slice(-lines);
    return c.json({ lines: plainOut ? raw.map(stripAnsi) : raw });
  });

  /** "Is my change OK?": a request through the project's real hostname plus warnings and recent errors. */
  v1.get("/projects/:id/check", async (c) => {
    const id = need(c);
    if (!id) return notFound(c);
    const v = app.view(id)!;
    const s = app.runtime.peek(id);
    const since = Number(c.req.query("sinceMs") ?? 0) || (s?.startedAt ?? 0);
    const errors = app.logs
      .recent(id, 1000, "both", since)
      .filter((l) => l.stream === "err" || ERROR_RE.test(stripAnsi(l.line)))
      .slice(-20)
      .map((l) => stripAnsi(l.line));
    let http: { status: number | null; ok: boolean; via: string } | null = null;
    if (s?.primaryPort) {
      const host = app.effectivePreserveHost(app.registry.resolved(id)!, s) ? `${id}.${app.config.current.settings.tld}` : `127.0.0.1:${s.primaryPort}`;
      const urlPath = c.req.query("path") ?? v.healthPath ?? "/";
      const r = await httpProbeBody(s.primaryAddress && s.primaryAddress.includes(":") && s.primaryAddress !== "::" ? "::1" : "127.0.0.1", s.primaryPort, urlPath, 5000, host);
      http = { status: r?.status ?? null, ok: !!r && r.status < 400, via: `${host}${urlPath}` };
    }
    const healthy = v.status === "running" && (http?.ok ?? false) && v.warnings.length === 0 && errors.length === 0;
    return c.json({ id, healthy, status: v.status, url: v.url, http, warnings: v.warnings, error: v.error, recentErrors: errors, restarts: v.restarts });
  });

  v1.get("/projects/:id/metrics", (c) => {
    const id = need(c);
    if (!id) return notFound(c);
    const range = (c.req.query("range") ?? "1h") as "1h" | "24h" | "7d";
    if (!["1h", "24h", "7d"].includes(range)) return c.json({ error: "range must be 1h, 24h or 7d" }, 400);
    return c.json({ points: app.metrics.series(id, range) });
  });

  v1.post("/projects/:id/open-editor", (c) => {
    const id = need(c);
    if (!id) return notFound(c);
    if (sourceOf(c) === "mcp") return c.json({ error: "agents can't open the editor; ask the user" }, 403);
    const p = app.registry.get(id)!;
    const editor = app.config.current.settings.editor;
    try {
      const child = spawn(editor, [p.path], { detached: true, stdio: "ignore", env: { ...process.env, PATH: app.runtime.userPath } });
      child.on("error", () => undefined);
      child.unref();
    } catch (err) {
      return c.json({ error: `could not run ${editor}: ${(err as Error).message}` }, 500);
    }
    return c.json({ ok: true });
  });

  /** Open the user's terminal in the project's folder. */
  v1.post("/projects/:id/open-terminal", (c) => {
    const id = need(c);
    if (!id) return notFound(c);
    if (sourceOf(c) === "mcp") return c.json({ error: "agents can't open terminal windows" }, 403);
    const p = app.registry.get(id)!;
    const t = terminalCommand(app.config.current.settings.terminal, p.path);
    if (!t) return c.json({ error: "no terminal found; set settings.terminal in config.yaml" }, 500);
    try {
      const child = spawn(t.cmd, t.args, { cwd: p.path, detached: true, stdio: "ignore", env: { ...process.env, PATH: app.runtime.userPath } });
      child.on("error", () => undefined);
      child.unref();
    } catch (err) {
      return c.json({ error: `could not open ${t.label}: ${(err as Error).message}` }, 500);
    }
    return c.json({ ok: true, terminal: t.label });
  });

  v1.post("/projects/:id/reveal", (c) => {
    const id = need(c);
    if (!id) return notFound(c);
    if (sourceOf(c) === "mcp") return c.json({ error: "agents can't open Finder windows" }, 403);
    const p = app.registry.get(id)!;
    const [cmd, args] = process.platform === "darwin" ? ["open", ["-R", p.path]] : ["xdg-open", [path.dirname(p.path)]];
    const child = spawn(cmd as string, args as string[], { detached: true, stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
    return c.json({ ok: true });
  });

  v1.get("/ports", async (c) => {
    const list = await app.runtime.portListeners(0);
    const caddyPid = (await app.supervisor.describe(CADDY_PROC_NAME).catch(() => null))?.pid ?? -1;
    const ports = await Promise.all(
      list.map(async (l) => {
        const cwd = l.pid ? await app.plat.processCwd(l.pid) : null;
        const projectId = app.runtime.ownerOfPid(l.pid);
        const kind: PortListener["kind"] = projectId
          ? "project"
          : l.pid === process.pid
            ? "groundcontrol-core"
            : l.pid === caddyPid || (/caddy/i.test(l.command) && cwd === app.paths.configDir)
              ? "groundcontrol-proxy"
              : cwd === "/" || l.pid === 0
                ? "system"
                : "other";
        return { port: l.port, address: l.address, pid: l.pid, command: l.command, cwd, projectId, kind };
      }),
    );
    ports.sort((a, b) => a.port - b.port);
    return c.json({ ports });
  });

  /** A port free right now and not assigned to any project (for "use another port this time"). */
  v1.get("/ports/suggest", async (c) => {
    const near = Number(c.req.query("near") ?? 0);
    const busy = new Set((await app.runtime.portListeners(0)).map((l) => l.port));
    const assigned = new Set(app.registry.list().map((r) => app.registry.resolve(r).port).filter((p): p is number => !!p));
    const [lo, hi] = app.config.current.settings.portRange;
    const start = near >= lo && near <= hi ? near + 1 : lo;
    for (let i = 0; i <= hi - lo; i++) {
      const p = lo + ((start - lo + i) % (hi - lo + 1));
      if (!busy.has(p) && !assigned.has(p)) return c.json({ port: p });
    }
    return c.json({ error: "no free port in the range" }, 409);
  });

  v1.post("/ports/:port/kill", async (c) => {
    // Killing an arbitrary process is a human decision (the dashboard confirms the PID first).
    if (sourceOf(c) === "mcp") return c.json({ error: "agents can't kill processes by port" }, 403);
    const port = Number(c.req.param("port"));
    const body = (await c.req.json().catch(() => ({}))) as { confirmPid?: number };
    if (!body.confirmPid) return c.json({ error: "confirmPid is required" }, 400);
    const holders = (await app.runtime.portListeners(0)).filter((l) => l.port === port);
    const target = holders.find((l) => l.pid === body.confirmPid);
    if (!target) return c.json({ error: `PID ${body.confirmPid} is not listening on port ${port} (any more)` }, 409);
    const owner = app.runtime.ownerOfPid(target.pid);
    if (owner) return c.json({ error: `port ${port} belongs to Ground Control project "${owner}"; stop it instead` }, 409);
    if (target.pid === process.pid) return c.json({ error: "refusing to kill Ground Control itself" }, 409);
    if (target.pid === 0 || (await app.plat.processCwd(target.pid)) === "/") {
      return c.json({ error: `${target.command} looks like a system process; refusing to kill it` }, 409);
    }
    const caddy = await app.supervisor.describe(CADDY_PROC_NAME).catch(() => null);
    if (caddy?.pid === target.pid) return c.json({ error: "that is Ground Control's Caddy proxy; refusing to kill it" }, 409);
    kill(target.pid, "SIGTERM");
    for (let i = 0; i < 20 && isAlive(target.pid); i++) await sleep(100);
    if (isAlive(target.pid)) kill(target.pid, "SIGKILL");
    app.registry.addEvent("port_killed", null, { port, pid: target.pid, command: target.command }, sourceOf(c));
    return c.json({ ok: true });
  });

  v1.get("/profiles", (c) => c.json({ profiles: app.profiles(), active: app.registry.kvGet("activeProfile") }));
  v1.post("/profiles/deactivate", (c) => {
    app.deactivateProfile(sourceOf(c));
    return c.json({ ok: true });
  });
  v1.get("/profiles/:name/preview", (c) => {
    try {
      return c.json(app.previewProfile(c.req.param("name")));
    } catch (err) {
      return c.json({ error: (err as Error).message }, 404);
    }
  });
  v1.post("/profiles/:name/activate", async (c) => {
    try {
      const r = await app.activateProfile(c.req.param("name"), sourceOf(c));
      return c.json({ ok: true, ...r });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 404);
    }
  });

  v1.get("/groups", (c) => c.json({ groups: app.allGroups().map((g) => ({ name: g, members: app.groupMembers(g) })) }));
  v1.post("/groups/:name/:action", async (c) => {
    const ids = app.groupMembers(c.req.param("name"));
    const action = c.req.param("action");
    const source = sourceOf(c);
    if (action === "start") ids.forEach((id) => void app.runtime.start(id, { source }));
    else if (action === "stop") await app.stopMany(ids, "user", source);
    else if (action === "restart") ids.forEach((id) => void app.runtime.restart(id, { source }));
    else return c.json({ error: "action must be start, stop or restart" }, 400);
    return c.json({ ok: true, projects: ids });
  });

  v1.post("/actions/stop-idle", async (c) => {
    const stopped = await app.stopMany(app.idle.idleIds(), "idle", sourceOf(c));
    return c.json({ ok: true, stopped });
  });
  v1.post("/actions/stop-all", async (c) => {
    const stopped = await app.stopMany(app.registry.list().map((r) => r.id), "user", sourceOf(c));
    return c.json({ ok: true, stopped });
  });
  v1.post("/actions/start-autostart", async (c) => {
    const started = await app.runtime.startAutostart(sourceOf(c));
    return c.json({ ok: true, started });
  });

  v1.post("/scan", async (c) => c.json(await app.scanner.scan()));

  /** Folders Ground Control scans, plus folders elsewhere under ~ that look like they hold projects. */
  v1.get("/scan-roots", async (c) => {
    const roots = app.config.current.settings.scanRoots;
    return c.json({
      roots: roots.map((r) => ({ path: r, exists: fs.existsSync(expandHome(r)) })),
      suggestions: await cachedSuggestions(roots, app.config.current.settings.scanDepth),
    });
  });

  /** Add or remove a scan root ({"add": "~/code"} or {"remove": "~/code"}), then rescan. */
  v1.post("/scan-roots", async (c) => {
    if (sourceOf(c) === "mcp") return c.json({ error: "agents can't change scan folders" }, 403);
    const body = (await c.req.json().catch(() => ({}))) as { add?: unknown; remove?: unknown };
    const current = app.config.current.settings.scanRoots;
    const same = (a: string, b: string) => path.resolve(expandHome(a)) === path.resolve(expandHome(b));
    let next: string[];
    if (typeof body.add === "string" && body.add.trim()) {
      const abs = path.resolve(expandHome(body.add.trim()));
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return c.json({ error: `${body.add} is not a folder` }, 404);
      if (current.some((r) => same(r, abs))) return c.json({ error: `${tildify(abs)} is already a scan folder` }, 409);
      next = [...current, tildify(abs)];
    } else if (typeof body.remove === "string" && body.remove.trim()) {
      const rm = body.remove.trim();
      if (!current.some((r) => same(r, rm))) return c.json({ error: `${rm} is not a scan folder` }, 404);
      next = current.filter((r) => !same(r, rm));
    } else {
      return c.json({ error: 'body must be {"add": "<folder>"} or {"remove": "<folder>"}' }, 400);
    }
    const before = new Set(app.registry.list().map((r) => r.id));
    const r = app.config.mutate((text) => applyScanRoots(text, next));
    if (!r.ok) return c.json({ error: r.errors.map((e) => e.message).join("; "), errors: r.errors }, 400);
    // The first read of a protected folder (~/Documents, ~/Desktop) can wait on a
    // macOS privacy prompt; don't hold the request hostage to it.
    const scanning = app.scanner.scan();
    const scan = await Promise.race([scanning, new Promise<null>((r) => setTimeout(() => r(null), 15_000))]);
    const found = app.registry.list().map((x) => x.id).filter((id) => !before.has(id));
    if (!scan) {
      scanning.catch(() => {});
      return c.json({ ok: true, roots: next, found, missing: [], pending: true });
    }
    return c.json({ ok: true, roots: next, found, missing: scan.missing, pending: false });
  });

  /** Trust Ground Control's local HTTPS CA once (macOS shows its own approval dialog). */
  v1.post("/https/trust", async (c) => {
    if (sourceOf(c) === "mcp") return c.json({ error: "agents can't change certificate trust" }, 403);
    const r = await app.proxy.trustRoot();
    app.registry.addEvent(r.ok ? "https_trusted" : "https_trust_failed", null, r.error ? { error: r.error } : null, sourceOf(c));
    return c.json(r, r.ok ? 200 : 409);
  });

  v1.get("/events", (c) => {
    const since = Number(c.req.query("since") ?? 0) || undefined;
    const limit = Math.min(Number(c.req.query("limit") ?? 200) || 200, 1000);
    const projectId = c.req.query("projectId") || undefined;
    return c.json({ events: app.registry.events({ since, limit, projectId }) });
  });

  v1.get("/insights", (c) => {
    const idle = app.registry
      .list()
      .filter((r) => app.runtime.peek(r.id)?.status === "running")
      .map((r) => ({ projectId: r.id, lastActiveAt: app.idle.lastActive(r.id), mem: app.metrics.latest(r.id)?.mem ?? null }))
      .sort((a, b) => (a.lastActiveAt ?? 0) - (b.lastActiveAt ?? 0));
    return c.json({
      memByProject: app.metrics.memByProject("24h"),
      idle,
      crashes: app.registry.events({ types: ["crash"], limit: 50 }),
    });
  });

  v1.get("/unknown-processes", (c) => c.json({ processes: app.runtime.unknownProcesses }));
  v1.delete("/unknown-processes/:name", async (c) => {
    await app.runtime.deleteUnknown(c.req.param("name"));
    return c.json({ ok: true });
  });

  api.route("/api/v1", v1);

  // ---- wake on request (§9) -------------------------------------------------------
  api.get("/wake/:id/*", (c) => wake(c));
  api.get("/wake/:id", (c) => wake(c));
  const wake = (c: Context<Env>) => {
    const id = c.req.param("id")!;
    // Only Caddy's wake route (which sets this header) may wake projects, not any page hitting :7777.
    if (c.req.header("x-groundcontrol-wake") !== id) return c.text("not found", 404);
    const row = app.registry.get(id);
    if (!row || row.status !== "enabled") return c.text("unknown project", 404);
    const rest = c.req.path.slice(`/wake/${id}`.length);
    const s = app.runtime.state(id);
    const userStopped = app.runtime.stoppedByUser(id);
    const fetchMeta = { mode: c.req.header("sec-fetch-mode"), site: c.req.header("sec-fetch-site"), dest: c.req.header("sec-fetch-dest") };
    if (rest.startsWith("/__groundcontrol/status")) {
      // A visit that landed while the project was stopping: start it once it's down (unless stopped on purpose).
      if (app.ready && s.status === "stopped" && !s.error && !s.conflict && !userStopped && wakeAllowed(fetchMeta, "poll")) {
        void app.runtime.start(id, { source: "core" });
      }
      // Only the latest attempt's output, not every crash-loop repeat.
      const lines = app.logs.recent(id, 200, "both", s.startedAt ?? undefined).map((l) => stripAnsi(l.line));
      const sinceExit = lines.lastIndexOf(lines.findLast((l) => /\[groundcontrol\] process exited/.test(l)) ?? "\u0000");
      return c.json(
        {
          status: s.status,
          error: s.error,
          restarts: s.restarts,
          exitCode: s.lastExitCode,
          userStopped: s.status === "stopped" && userStopped,
          lines: (sinceExit >= 0 ? lines.slice(sinceExit) : lines).slice(-50),
        },
        200,
        { "cache-control": "no-store" },
      );
    }
    const force = wakeAllowed(fetchMeta, "force");
    const retry = force && c.req.query("__gc_retry") !== undefined;
    const explicitStart = force && c.req.query("__gc_start") !== undefined;
    if (s.status === "stopped" && userStopped && !explicitStart) {
      // Stopped on purpose: don't let a stale tab or a stray request revive it.
      return c.html(wakePage(id, "stopped"), 503, { "cache-control": "no-store" });
    }
    // Before adoption the state is stale, and subresource requests never wake anything.
    if (!app.ready || !wakeAllowed(fetchMeta, "visit")) {
      return c.html(wakePage(id), 503, { "cache-control": "no-store", "retry-after": "2" });
    }
    if (s.status === "stopped" || (retry && (s.status === "crashed" || s.status === "unhealthy"))) {
      if (retry && s.status !== "stopped") void app.runtime.restart(id, { source: "core" });
      else void app.runtime.start(id, { source: "core" });
      app.registry.addEvent("wake", id, { path: rest || "/" });
    }
    return c.html(wakePage(id), 503, { "cache-control": "no-store", "retry-after": "2" });
  };

  // ---- dashboard ---------------------------------------------------------------
  api.get("*", (c) => {
    const dir = webDir();
    if (!dir) {
      return c.html(
        `<!doctype html><meta charset="utf-8"><title>Ground Control</title><body style="font-family:system-ui;padding:40px">
        <h1>Ground Control core is running</h1><p>The web UI hasn't been built. Run <code>pnpm --filter @groundcontrol/web build</code>.</p></body>`,
      );
    }
    let rel: string;
    try {
      rel = decodeURIComponent(c.req.path).replace(/^\/+/, "");
    } catch {
      return c.text("bad request", 400);
    }
    let file = path.resolve(dir, rel);
    const inside = file === dir || file.startsWith(dir + path.sep);
    if (!inside || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dir, "index.html");
    const ext = path.extname(file);
    if (file.endsWith("index.html")) {
      // §12: the token is injected only for loopback requests with a valid Host (checked above).
      const html = fs
        .readFileSync(file, "utf8")
        .replace("</head>", `<meta name="groundcontrol-token" content="${app.token}"></head>`);
      return c.html(html, 200, { "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer" });
    }
    const body = fs.readFileSync(file);
    return c.body(body, 200, {
      "content-type": MIME[ext] ?? "application/octet-stream",
      "cache-control": rel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    });
  });

  return api;
}

// ---- WebSocket ---------------------------------------------------------------------

export function attachWebSocket(app: App, server: Server): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const subs = new Map<WebSocket, Set<string>>();

  server.on("upgrade", (req: IncomingMessage, socket, head) => {
    const url = new URL(req.url ?? "/", "http://x");
    const reject = (code: number, msg: string) => {
      socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (url.pathname !== "/api/v1/ws") return reject(404, "Not Found");
    if (!isLoopback(req.socket.remoteAddress)) return reject(403, "Forbidden");
    const { hosts, origins } = allowedHosts(app);
    if (!hosts.has((req.headers.host ?? "").toLowerCase())) return reject(403, "Forbidden");
    const origin = req.headers.origin;
    if (origin && !origins.has(origin)) return reject(403, "Forbidden");
    const tok = url.searchParams.get("token") ?? "";
    if (!tok || !safeEqual(tok, app.token)) return reject(401, "Unauthorized");
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  wss.on("connection", (ws) => {
    subs.set(ws, new Set());
    let alive = true;
    ws.on("pong", () => (alive = true));
    const ping = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, 30_000);
    ws.on("message", (raw) => {
      let msg: WsClientMessage;
      try {
        msg = JSON.parse(String(raw)) as WsClientMessage;
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      const set = subs.get(ws);
      if (!set) return;
      const sub = Array.isArray(msg.subscribe) ? msg.subscribe : [];
      const unsub = Array.isArray(msg.unsubscribe) ? msg.unsubscribe : [];
      for (const t of sub) if (typeof t === "string" && set.size < 200) set.add(t);
      for (const t of unsub) if (typeof t === "string") set.delete(t);
      if (sub.includes("health")) ws.send(JSON.stringify({ type: "health", health: app.healthSync() }));
    });
    ws.on("close", () => {
      clearInterval(ping);
      subs.delete(ws);
    });
    ws.on("error", () => undefined);
  });

  app.on("message", (msg, topic) => {
    let data: string | null = null;
    for (const [ws, set] of subs) {
      if (!set.has(topic) || ws.readyState !== ws.OPEN) continue;
      // Slow consumers drop log batches rather than buffering without bound.
      if (msg.type === "logs" && ws.bufferedAmount > 4 * 1024 * 1024) continue;
      ws.send((data ??= JSON.stringify(msg)));
    }
  });
  return wss;
}

export function listen(app: App): Promise<Server> {
  const api = createApi(app);
  const port = app.config.current.settings.apiPort;
  return new Promise((resolve, reject) => {
    const server = serve({ fetch: api.fetch, port, hostname: "127.0.0.1" }, () => resolve(server as Server)) as Server;
    server.once("error", reject);
    attachWebSocket(app, server);
  });
}

function tildify(p: string): string {
  const home = os.homedir();
  return p === home ? "~" : p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p;
}

type Suggestions = { path: string; projects: number; examples: string[] }[];
/** Walking ~ can take seconds (iCloud, privacy checks), so remember the answer briefly. */
let suggestCache: { key: string; at: number; value: Suggestions } | null = null;
let suggestInflight: { key: string; promise: Promise<Suggestions> } | null = null;
function cachedSuggestions(roots: string[], scanDepth: number): Promise<Suggestions> {
  const key = JSON.stringify([roots, scanDepth]);
  if (suggestCache && suggestCache.key === key && Date.now() - suggestCache.at < 5 * 60_000) return Promise.resolve(suggestCache.value);
  // Concurrent dashboard tabs share one walk.
  if (suggestInflight?.key === key) return suggestInflight.promise;
  const promise = suggestScanRoots(roots, { scanDepth })
    .then((list) => {
      const value = list.map((s) => ({ ...s, path: tildify(s.path) }));
      suggestCache = { key, at: Date.now(), value };
      return value;
    })
    .catch(() => [] as Suggestions)
    .finally(() => {
      if (suggestInflight?.promise === promise) suggestInflight = null;
    });
  suggestInflight = { key, promise };
  return promise;
}

/** Fields that only organise the dashboard (no effect on how a project runs). */
const ORGANISE_FIELDS = new Set(["folder", "pinned", "notes"]);

/** Apply several project patches to config text in one go. */
function patchMany(text: string, patches: [string, ProjectPatch][]) {
  let cur = text;
  let last: ReturnType<typeof applyProjectPatch> | null = null;
  for (const [id, patch] of patches) {
    last = applyProjectPatch(cur, id, patch);
    if (!last.ok) return last;
    cur = last.text;
  }
  return last!;
}

/** macOS terminals, most specific first; Terminal.app always exists. */
const MAC_TERMINALS = ["Ghostty", "iTerm", "Warp", "WezTerm", "kitty", "Alacritty", "Terminal"];

export function terminalCommand(setting: string | undefined, dir: string): { cmd: string; args: string[]; label: string } | null {
  if (process.platform === "darwin") {
    const installed = (name: string) =>
      ["/Applications", path.join(os.homedir(), "Applications"), "/System/Applications/Utilities"].some((d) => fs.existsSync(path.join(d, `${name}.app`)));
    const app = setting ?? MAC_TERMINALS.find(installed) ?? "Terminal";
    return { cmd: "open", args: ["-a", app, dir], label: app };
  }
  const cmd = setting ?? ["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"].find((c) => {
    try {
      return spawnSync("which", [c]).status === 0;
    } catch {
      return false;
    }
  });
  return cmd ? { cmd, args: [], label: cmd } : null;
}
