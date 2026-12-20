#!/usr/bin/env node
// A tiny stand-in for groundcontrol-core's API (§11), for developing the tray without a real core.
//
//   node scripts/mock-core.mjs [--port 7788] [--token <hex>] [--crash-after 4] [--quiet]
//
// Then run the tray against it:
//   GROUNDCONTROL_API_URL=http://127.0.0.1:7788 GROUNDCONTROL_TOKEN=<token> GROUNDCONTROL_TRAY_DEBUG=1 \
//   GROUNDCONTROL_TRAY_NO_AUTOSTART=1 pnpm --filter @groundcontrol/tray dev
//
// Enforces the same Host / bearer-token / x-groundcontrol-source checks as core, serves sample
// projects and profiles, applies start/stop/restart/profile actions and broadcasts them over the
// WebSocket, sends metrics every 2s, and (with --crash-after N) crashes "worker" after N seconds,
// sending a "crash" event and a duplicate "notify:crash" to exercise the tray's rate limit.
import http from "node:http";
import { parseArgs } from "node:util";
import { WebSocketServer } from "ws";

const { values: args } = parseArgs({
  options: {
    port: { type: "string", default: process.env.MOCK_PORT ?? "7788" },
    token: { type: "string", default: process.env.MOCK_TOKEN ?? "0".repeat(64) },
    "crash-after": { type: "string", default: "4" },
    quiet: { type: "boolean", default: false },
  },
});
const PORT = Number(args.port);
const TOKEN = args.token;
const CRASH_AFTER = Number(args["crash-after"]);
const log = (...a) => !args.quiet && console.log("[mock-core]", ...a);

const MB = 1024 * 1024;
const now = Date.now();
const DAY = 86_400_000;

function project(id, over = {}) {
  return {
    id,
    name: id,
    path: `/Users/dev/code/${id}`,
    parentId: null,
    framework: "vite",
    packageManager: "pnpm",
    scripts: { dev: "vite" },
    registryStatus: "enabled",
    runnable: true,
    status: "stopped",
    script: "dev",
    command: "pnpm run dev",
    customCommand: false,
    assignedPort: null,
    ports: [],
    primaryPort: null,
    portDrift: false,
    url: `https://${id}.localhost`,
    directUrl: null,
    hostnames: [`${id}.localhost`],
    groups: [],
    aliases: [],
    autostart: false,
    idlePolicy: "default",
    preserveHost: false,
    portFlag: true,
    readyPattern: null,
    healthPath: null,
    dependsOn: [],
    agentProtected: false,
    hidden: false,
    env: {},
    memoryRestartMB: null,
    pinnedPort: null,
    pid: null,
    startedAt: null,
    readyAt: null,
    restarts: 0,
    nodeVersion: "22.11.0",
    needsInstall: false,
    cpu: null,
    mem: null,
    memWarning: false,
    lastActiveAt: now - 60_000,
    tabConnected: false,
    idle: false,
    error: null,
    conflict: null,
    hostBlocked: false,
    ...over,
  };
}

let nextPort = 4101;
function run(p) {
  const port = p.assignedPort ?? nextPort++;
  Object.assign(p, {
    status: "running",
    assignedPort: port,
    primaryPort: port,
    ports: [port],
    directUrl: `http://127.0.0.1:${port}`,
    pid: 10000 + port,
    startedAt: Date.now(),
    readyAt: Date.now(),
    mem: Math.round((150 + Math.random() * 600) * MB),
    cpu: Math.random() * 5,
    error: null,
  });
  return p;
}
function stop(p) {
  return Object.assign(p, { status: "stopped", ports: [], primaryPort: null, pid: null, mem: null, cpu: null, idle: false });
}

const projects = new Map(
  [
    run(project("blog", { autostart: true, groups: ["work"] })),
    run(project("api", { framework: "express", groups: ["work"] })),
    run(project("dashboard", { framework: "next", idle: true, lastActiveAt: now - 3 * DAY })),
    run(project("worker", { framework: "node" })),
    project("docs", { framework: "astro", groups: ["side"] }),
    project("landing", { lastActiveAt: now - 9 * DAY }),
    project("crashy", { status: "crashed", error: "exit code 1", url: null }),
    project("inbox-item", { registryStatus: "discovered" }),
    project("secret", { hidden: true }),
    project("mono-root", { runnable: false }),
  ].map((p) => [p.id, p]),
);
const profiles = [
  { name: "work", projects: ["blog", "api"], groups: ["work"], exclusive: false },
  { name: "side", projects: ["docs"], groups: ["side"], exclusive: true },
];
let activeProfile = "work";

const totals = () => {
  const running = [...projects.values()].filter((p) => p.status === "running");
  return {
    running: running.length,
    mem: running.reduce((a, p) => a + (p.mem ?? 0), 0),
    cpu: running.reduce((a, p) => a + (p.cpu ?? 0), 0),
  };
};
const profileViews = () =>
  profiles.map((p) => ({ ...p, members: p.projects, active: p.name === activeProfile }));
const health = () => ({
  ok: true,
  version: "0.0.0-mock",
  pid: process.pid,
  uptimeSec: Math.round(process.uptime()),
  supervisor: { ok: true },
  caddy: { ok: true, httpPort: 80, httpsPort: 443 },
  https: { enabled: true, trusted: true },
  config: { ok: true, errors: [] },
  scanRoots: [],
  activeProfile,
  dashboardUrl: `http://127.0.0.1:${PORT}/`,
  rssBytes: process.memoryUsage().rss,
  platform: process.platform,
});

// ---------------------------------------------------------------- WebSocket
const clients = new Set();
let eventId = 1;
function broadcast(topic, msg) {
  const s = JSON.stringify(msg);
  for (const c of clients) if (c.topics.has(topic)) c.ws.send(s);
}
const sendStatus = (p) => broadcast("status", { type: "status", project: p });
function sendEvent(type, projectId, payload) {
  broadcast("events", {
    type: "event",
    event: { id: eventId++, ts: Date.now(), projectId, type, source: "core", payload },
  });
}

// ---------------------------------------------------------------- HTTP
const allowedHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
function send(res, code, body) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  log(`${req.method} ${url.pathname}  source=${req.headers["x-groundcontrol-source"] ?? "-"}`);
  if (!allowedHosts.has((req.headers.host ?? "").toLowerCase())) return send(res, 403, { error: "invalid Host header" });
  if (url.pathname === "/" || url.pathname === "/index.html") {
    res.writeHead(200, { "content-type": "text/html" });
    return res.end("<h1>Ground Control mock dashboard</h1>");
  }
  const auth = req.headers.authorization ?? "";
  if (auth !== `Bearer ${TOKEN}`) return send(res, 401, { error: "missing or invalid token" });

  // drain body
  req.resume();
  req.on("end", () => route(req.method, url.pathname.replace(/^\/api\/v1/, ""), res));
});

function route(method, path, res) {
  let m;
  if (method === "GET" && path === "/health") return send(res, 200, health());
  if (method === "GET" && path === "/projects") return send(res, 200, { projects: [...projects.values()], totals: totals() });
  if (method === "GET" && path === "/profiles") return send(res, 200, { profiles: profileViews(), active: activeProfile });
  if (method === "POST" && (m = path.match(/^\/projects\/([^/]+)\/(start|stop|restart)$/))) {
    const p = projects.get(decodeURIComponent(m[1]));
    if (!p) return send(res, 404, { error: "no such project" });
    if (m[2] === "stop") stop(p);
    else {
      p.status = "starting";
      sendStatus(p);
      run(p);
      p.idle = false;
    }
    sendStatus(p);
    return send(res, 200, { ok: true, project: p });
  }
  if (method === "POST" && (m = path.match(/^\/profiles\/([^/]+)\/activate$/))) {
    const name = decodeURIComponent(m[1]);
    const prof = profiles.find((p) => p.name === name);
    if (!prof) return send(res, 404, { error: `no profile ${name}` });
    activeProfile = name;
    const started = [];
    for (const id of prof.projects) {
      const p = projects.get(id);
      if (p && p.status !== "running") sendStatus(run(p)), started.push(id);
    }
    broadcast("profile", { type: "profile", active: name });
    return send(res, 200, { ok: true, started, stopped: [] });
  }
  if (method === "POST" && path === "/profiles/deactivate") {
    activeProfile = null;
    broadcast("profile", { type: "profile", active: null });
    return send(res, 200, { ok: true });
  }
  if (method === "POST" && path === "/actions/stop-idle") {
    const stopped = [];
    for (const p of projects.values()) if (p.idle && p.status === "running") sendStatus(stop(p)), stopped.push(p.id);
    return send(res, 200, { ok: true, stopped });
  }
  if (method === "POST" && path === "/actions/start-autostart") {
    const started = [];
    for (const p of projects.values()) if (p.autostart && p.status !== "running") sendStatus(run(p)), started.push(p.id);
    return send(res, 200, { ok: true, started });
  }
  if (method === "POST" && path === "/scan") return send(res, 200, { added: ["inbox-item"], missing: [] });
  return send(res, 404, { error: `no route ${method} ${path}` });
}

const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const ok =
    url.pathname === "/api/v1/ws" &&
    allowedHosts.has((req.headers.host ?? "").toLowerCase()) &&
    (url.searchParams.get("token") === TOKEN || req.headers.authorization === `Bearer ${TOKEN}`);
  if (!ok) {
    log("ws upgrade rejected");
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    const client = { ws, topics: new Set() };
    clients.add(client);
    log(`ws connected (source=${req.headers["x-groundcontrol-source"] ?? "-"})`);
    ws.on("message", (data) => {
      try {
        const msg = JSON.parse(String(data));
        for (const t of msg.subscribe ?? []) client.topics.add(t);
        log(`ws subscribe ${JSON.stringify(msg.subscribe)}`);
      } catch {
        /* ignore */
      }
    });
    ws.on("close", () => clients.delete(client));
  });
});

setInterval(() => {
  const data = [];
  for (const p of projects.values()) {
    if (p.status !== "running") continue;
    p.mem = Math.max(50 * MB, p.mem + (Math.random() - 0.5) * 20 * MB);
    p.cpu = Math.random() * 8;
    data.push({ projectId: p.id, cpu: p.cpu, mem: p.mem });
  }
  broadcast("metrics", { type: "metrics", data, total: totals() });
}, 2000);

if (CRASH_AFTER > 0) {
  setTimeout(() => {
    const p = projects.get("worker");
    Object.assign(p, { status: "crashed", error: "exit code 1 (crashed 3× in 60s)", mem: null, cpu: null, ports: [], primaryPort: null });
    log("simulating crash of worker");
    sendStatus(p);
    sendEvent("crash", "worker", { exitCode: 1 });
    // Same project + type within the hour: the tray must suppress this one.
    sendEvent("notify:crash", "worker", { title: "worker crashed", body: "Crashed 3 times in 60s; auto-restart paused." });
    sendEvent("notify:idle", "dashboard", { title: "dashboard is idle", body: "No requests for 3 days. Stop it?" });
  }, CRASH_AFTER * 1000);
}

server.listen(PORT, "127.0.0.1", () => log(`listening on http://127.0.0.1:${PORT} (token ${TOKEN.slice(0, 8)}…)`));
