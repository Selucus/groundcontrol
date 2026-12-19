import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/config/store.js";
import { openDb, type Db } from "../src/db/index.js";
import { resolvePaths } from "../src/paths.js";
import { Registry } from "../src/registry.js";
import { Scanner } from "../src/scanner.js";
import { IdleManager, type ActivityTracker } from "../src/monitor.js";
import type { Runtime, RunState } from "../src/runtime.js";

const log = pino({ level: "silent" });

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writePkg(dir: string, pkg: Record<string, unknown>): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg));
}

describe("API security (§15)", () => {
  let api: Awaited<ReturnType<typeof import("../src/api.js").createApi>>;
let apiApp: import("../src/app.js").App;
  let token: string;
  let dir: string;
  const env = { incoming: { socket: { remoteAddress: "127.0.0.1" } } } as never;
  const env_ = env;
  const remoteEnv = { incoming: { socket: { remoteAddress: "192.168.1.20" } } } as never;

  beforeAll(async () => {
    dir = tmp("groundcontrol-api-");
    const paths = resolvePaths({ HOME: dir, GROUNDCONTROL_CONFIG_DIR: path.join(dir, "cfg"), GROUNDCONTROL_STATE_DIR: path.join(dir, "state") });
    const config = new ConfigStore(paths.configFile);
    config.load();
    const db = openDb(":memory:");
    token = "a".repeat(64);
    const { App } = await import("../src/app.js");
    const { createApi } = await import("../src/api.js");
    const app = new App(paths, config, db, token, log);
    apiApp = app;
    app.registry.insert({
      id: "blog",
      path: path.join(dir, "blog"),
      name: "blog",
      parentId: null,
      framework: "vite",
      packageManager: "npm",
      scripts: { dev: "vite" },
      status: "enabled",
      assignedPort: 4101,
      discoveredAt: 1,
      lastSeenAt: 1,
    });
    api = createApi(app);
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  const auth = () => ({ authorization: `Bearer ${token}` });

  it("refuses lifecycle changes until the runtime has re-adopted the supervisor's processes", async () => {
    const stop = await api.request("/api/v1/projects/blog/stop", { method: "POST", headers: { host: "127.0.0.1:7777", ...auth() } }, env);
    expect(stop.status).toBe(503);
    expect((await stop.json()).error).toBe("Ground Control core is starting");
    const health = await api.request("/api/v1/health", { headers: { host: "127.0.0.1:7777", ...auth() } }, env);
    expect(health.status).toBe(200);
    // The project list waits briefly for adoption instead of showing everything stopped.
    setTimeout(() => apiApp.markReady(), 100);
    const list = await api.request("/api/v1/projects", { headers: { host: "127.0.0.1:7777", ...auth() } }, env);
    expect(list.status).toBe(200);
  });

  it("accepts a valid request", async () => {
    const res = await api.request("/api/v1/health", { headers: { host: "127.0.0.1:7777", ...auth() } }, env);
    expect(res.status).toBe(200);
    expect((await res.json()).version).toBeTruthy();
  });

  it("requires the token", async () => {
    const res = await api.request("/api/v1/projects", { headers: { host: "127.0.0.1:7777" } }, env);
    expect(res.status).toBe(401);
    const bad = await api.request("/api/v1/projects", { headers: { host: "127.0.0.1:7777", authorization: "Bearer nope" } }, env);
    expect(bad.status).toBe(401);
  });

  it("rejects foreign Host headers (DNS rebinding)", async () => {
    const res = await api.request("/api/v1/health", { headers: { host: "evil.example:7777", ...auth() } }, env);
    expect(res.status).toBe(403);
  });

  it("rejects mutating requests from another origin (CSRF)", async () => {
    const res = await api.request(
      "/api/v1/projects/blog/stop",
      { method: "POST", headers: { host: "127.0.0.1:7777", origin: "https://evil.example", ...auth() } },
      env,
    );
    expect(res.status).toBe(403);
    const site = await api.request(
      "/api/v1/projects/blog/stop",
      { method: "POST", headers: { host: "127.0.0.1:7777", "sec-fetch-site": "cross-site", ...auth() } },
      env,
    );
    expect(site.status).toBe(403);
  });

  it("allows the dashboard origin", async () => {
    const res = await api.request(
      "/api/v1/scan",
      { method: "POST", headers: { host: "groundcontrol.localhost", origin: "https://groundcontrol.localhost", ...auth() } },
      env,
    );
    expect(res.status).toBe(200);
  });

  it("rejects non-loopback clients", async () => {
    const res = await api.request("/api/v1/health", { headers: { host: "127.0.0.1:7777", ...auth() } }, remoteEnv);
    expect(res.status).toBe(403);
  });

  it("refuses config changes over MCP and unconfirmed custom commands", async () => {
    const mcp = await api.request(
      "/api/v1/projects/blog",
      { method: "PATCH", headers: { host: "127.0.0.1:7777", "x-groundcontrol-source": "mcp", "content-type": "application/json", ...auth() }, body: JSON.stringify({ port: 4200 }) },
      env,
    );
    expect(mcp.status).toBe(403);
    const cmd = await api.request(
      "/api/v1/projects/blog",
      { method: "PATCH", headers: { host: "127.0.0.1:7777", "content-type": "application/json", ...auth() }, body: JSON.stringify({ command: "rm -rf ~" }) },
      env,
    );
    expect(cmd.status).toBe(428);
    const envRes = await api.request(
      "/api/v1/projects/blog",
      { method: "PATCH", headers: { host: "127.0.0.1:7777", "content-type": "application/json", ...auth() }, body: JSON.stringify({ env: { NODE_OPTIONS: "--require /tmp/x.js" } }) },
      env_,
    );
    expect(envRes.status).toBe(428);
  });

  it("keeps agents away from the editor, Finder, killing processes and removing projects", async () => {
    const asMcp = (path: string, method: string, body?: unknown) =>
      api.request(
        path,
        { method, headers: { host: "127.0.0.1:7777", "x-groundcontrol-source": "mcp", "content-type": "application/json", ...auth() }, ...(body ? { body: JSON.stringify(body) } : {}) },
        env,
      );
    expect((await asMcp("/api/v1/projects/blog/open-editor", "POST", {})).status).toBe(403);
    expect((await asMcp("/api/v1/projects/blog/reveal", "POST", {})).status).toBe(403);
    expect((await asMcp("/api/v1/projects/blog/open-terminal", "POST", {})).status).toBe(403);
    expect((await asMcp("/api/v1/ports/4101/kill", "POST", { confirmPid: 1 })).status).toBe(403);
    expect((await asMcp("/api/v1/projects/blog", "DELETE")).status).toBe(403);
    expect(apiApp.registry.get("blog")).not.toBeNull();
  });

  it("only lets Caddy's wake route wake projects", async () => {
    const direct = await api.request("/wake/blog", { headers: { host: "127.0.0.1:7777" } }, env_);
    expect(direct.status).toBe(404);
  });

  it("wakes only on real visits, and force-starts only from the project's own page", async () => {
    const started: string[] = [];
    const rt = apiApp.runtime as unknown as Record<string, unknown>;
    rt.start = (id: string) => (started.push(`start ${id}`), Promise.resolve({ ok: true }));
    rt.restart = (id: string) => (started.push(`restart ${id}`), Promise.resolve({ ok: true }));
    const prevStatus = apiApp.registry.get("blog")!.status; // an earlier POST /scan marked it missing
    apiApp.registry.update("blog", { status: "enabled" });
    try {
      const wake = (q: string, h: Record<string, string>) =>
        api.request(`/wake/blog${q}`, { headers: { host: "groundcontrol.localhost", "x-groundcontrol-wake": "blog", ...h } }, env);
      // <img src="https://blog.localhost/"> on some other site.
      await wake("/", { "sec-fetch-dest": "image", "sec-fetch-mode": "no-cors", "sec-fetch-site": "cross-site" });
      expect(started).toEqual([]);
      // A real visit (or curl, which sends no Sec-Fetch headers) wakes it.
      const v = await wake("/", { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "none" });
      expect(v.status).toBe(503);
      await wake("/", {});
      expect(started).toEqual(["start blog", "start blog"]);
      started.length = 0;

      apiApp.registry.kvSet("stoppedByUser:blog", "1");
      // Stopped on purpose: a cross-site navigation or a script can't force it back on.
      const cross = await wake("/?__gc_start=1", { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "cross-site" });
      expect(cross.status).toBe(503);
      expect(await cross.text()).toContain("is stopped");
      await wake("/?__gc_start=1", {});
      expect(started).toEqual([]);
      // The Start button on the stopped page itself does.
      await wake("/?__gc_start=1", { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "same-origin" });
      expect(started).toEqual(["start blog"]);
    } finally {
      delete rt.start;
      delete rt.restart;
      apiApp.registry.kvSet("stoppedByUser:blog", null);
      apiApp.registry.update("blog", { status: prevStatus });
    }
  });

  it("forgetting a project removes its config.yaml block, so a later project with that id starts clean", async () => {
    apiApp.registry.insert({
      id: "gone",
      path: path.join(dir, "gone"),
      name: "gone",
      parentId: null,
      framework: "vite",
      packageManager: "npm",
      scripts: { dev: "vite" },
      status: "enabled",
      assignedPort: null,
      discoveredAt: 1,
      lastSeenAt: 1,
    });
    apiApp.config.updateProject("gone", { command: "echo old", env: { SECRET: "x" } });
    const res = await api.request("/api/v1/projects/gone", { method: "DELETE", headers: { host: "127.0.0.1:7777", ...auth() } }, env);
    expect(res.status).toBe(200);
    expect(apiApp.config.current.projects.gone).toBeUndefined();
    expect(apiApp.registry.get("gone")).toBeNull();
  });

  it("rejects the token in a query string and path traversal", async () => {
    const q = await api.request(`/api/v1/health?token=${token}`, { headers: { host: "127.0.0.1:7777" } }, env_);
    expect(q.status).toBe(401);
    const bad = await api.request("/%E0%A4%A", { headers: { host: "127.0.0.1:7777" } }, env_);
    expect(bad.status).toBe(400);
  });

  it("validates PATCH bodies against the schema", async () => {
    const res = await api.request(
      "/api/v1/projects/blog",
      { method: "PATCH", headers: { host: "127.0.0.1:7777", "content-type": "application/json", ...auth() }, body: JSON.stringify({ port: "nope" }) },
      env,
    );
    expect(res.status).toBe(400);
    const ok = await api.request(
      "/api/v1/projects/blog",
      { method: "PATCH", headers: { host: "127.0.0.1:7777", "content-type": "application/json", ...auth() }, body: JSON.stringify({ groups: ["personal"] }) },
      env,
    );
    expect(ok.status).toBe(200);
    expect((await ok.json()).groups).toEqual(["personal"]);
  });

  it("renames a stopped project everywhere", async () => {
    const res = await api.request(
      "/api/v1/projects/blog/rename",
      { method: "POST", headers: { host: "127.0.0.1:7777", "content-type": "application/json", ...auth() }, body: JSON.stringify({ to: "my-blog" }) },
      env,
    );
    expect(res.status).toBe(200);
    expect((await res.json()).hostnames).toEqual(["my-blog.localhost"]);
    const old = await api.request("/api/v1/projects/blog", { headers: { host: "127.0.0.1:7777", ...auth() } }, env);
    expect(old.status).toBe(404);
    const detail = await (await api.request("/api/v1/projects/my-blog", { headers: { host: "127.0.0.1:7777", ...auth() } }, env)).json();
    expect(detail.overrides.groups).toEqual(["personal"]); // config.yaml block moved with it
    const bad = await api.request(
      "/api/v1/projects/my-blog/rename",
      { method: "POST", headers: { host: "127.0.0.1:7777", "content-type": "application/json", ...auth() }, body: JSON.stringify({ to: "groundcontrol" }) },
      env,
    );
    expect(bad.status).toBe(400);
  });

  it("files projects into folders, renames and deletes folders, without logging events", async () => {
    const post = (path: string, body: unknown) =>
      api.request(path, { method: "POST", headers: { host: "127.0.0.1:7777", "content-type": "application/json", ...auth() }, body: JSON.stringify(body) }, env);
    const before = apiApp.registry.events({ limit: 1000 }).length;
    const moved = await post("/api/v1/folders/move", { ids: ["my-blog"], folder: "Personal" });
    expect(moved.status).toBe(200);
    expect((await moved.json()).projects[0].folder).toBe("Personal");
    expect((await post("/api/v1/folders/move", { ids: ["nope"], folder: "X" })).status).toBe(404);
    const renamed = await post("/api/v1/folders/rename", { from: "Personal", to: "Side projects" });
    expect((await renamed.json()).projects.map((p: { folder: string }) => p.folder)).toEqual(["Side projects"]);
    const deleted = await post("/api/v1/folders/rename", { from: "Side projects", to: null });
    expect((await deleted.json()).projects[0].folder).toBeNull();
    expect(apiApp.config.current.projects["my-blog"]?.folder).toBeUndefined();
    expect(apiApp.registry.events({ limit: 1000 }).length).toBe(before);
  });

  it("suggests a free, unassigned port and labels the view", async () => {
    const res = await api.request("/api/v1/ports/suggest?near=4101", { headers: { host: "127.0.0.1:7777", ...auth() } }, env);
    expect(res.status).toBe(200);
    const { port } = await res.json();
    expect(port).toBeGreaterThan(4101);
    const list = await (await api.request("/api/v1/projects", { headers: { host: "127.0.0.1:7777", ...auth() } }, env)).json();
    expect(list.totals).toMatchObject({ running: 0, starting: 0, unhealthy: 0 });
    expect(list.projects[0]).toMatchObject({ restartPending: false, httpStatus: null, warnings: [] });
  });

  it("rejects unknown status/group filters with a helpful message", async () => {
    const bad = await api.request("/api/v1/projects?status=bogus", { headers: { host: "127.0.0.1:7777", ...auth() } }, env);
    expect(bad.status).toBe(400);
    const grp = await api.request("/api/v1/projects?group=nope", { headers: { host: "127.0.0.1:7777", ...auth() } }, env);
    expect(grp.status).toBe(404);
    const unknown = await api.request("/api/v1/projects/nope/logs", { headers: { host: "127.0.0.1:7777", ...auth() } }, env);
    expect((await unknown.json()).error).toBe('unknown project "nope"');
  });

  it("trusts the HTTPS CA only for humans, and explains when there's no CA yet", async () => {
    const mcp = await api.request("/api/v1/https/trust", { method: "POST", headers: { host: "127.0.0.1:7777", "x-groundcontrol-source": "mcp", ...auth() } }, env);
    expect(mcp.status).toBe(403);
    const res = await api.request("/api/v1/https/trust", { method: "POST", headers: { host: "127.0.0.1:7777", ...auth() } }, env);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/hasn't created its local CA yet/);
  });

  it("injects the token into the dashboard only for valid hosts", async () => {
    const res = await api.request("/", { headers: { host: "127.0.0.1:7777" } }, env);
    expect(res.status).toBe(200);
    const html = await res.text();
    if (html.includes("<head>")) expect(html).toContain(`content="${token}"`);
    const evil = await api.request("/", { headers: { host: "evil.example" } }, env);
    expect(evil.status).toBe(403);
    expect(await evil.text()).not.toContain(token);
  });
});

describe("Scanner (§6)", () => {
  let root: string;
  let db: Db;
  let registry: Registry;
  let scanner: Scanner;
  let cfgFile: string;

  beforeEach(() => {
    root = tmp("groundcontrol-scan-");
    cfgFile = path.join(root, "config.yaml");
    fs.writeFileSync(cfgFile, `settings:\n  scanRoots: ["${root}/code"]\n  scanDepth: 3\n`);
    const config = new ConfigStore(cfgFile);
    config.load();
    db = openDb(":memory:");
    registry = new Registry(db, config);
    scanner = new Scanner(registry, log);

    const code = path.join(root, "code");
    writePkg(path.join(code, "blog"), { name: "@me/blog", scripts: { dev: "vite" }, devDependencies: { vite: "1" } });
    writePkg(path.join(code, "work", "api"), { name: "api", scripts: { start: "node ." } });
    writePkg(path.join(code, "other", "api"), { name: "api", scripts: { dev: "node ." } });
    writePkg(path.join(code, "lib-only"), { name: "lib-only", scripts: { build: "tsc" } });
    writePkg(path.join(code, "blog", "node_modules", "dep"), { name: "dep", scripts: { dev: "x" } });
    // Monorepo with one runnable package and one library.
    writePkg(path.join(code, "mono"), { name: "mono", private: true, workspaces: ["packages/*"] });
    writePkg(path.join(code, "mono", "packages", "web"), { name: "@mono/web", scripts: { dev: "next dev" }, dependencies: { next: "1" } });
    writePkg(path.join(code, "mono", "packages", "util"), { name: "@mono/util", scripts: { build: "tsc" } });
  });

  it("finds runnable projects, nests monorepo packages and resolves ID clashes", async () => {
    const r = await scanner.scan();
    const rows = Object.fromEntries(registry.list().map((x) => [x.id, x]));
    expect(Object.keys(rows).sort()).toEqual(["blog", "mono", "mono-web", "other", "work"].sort());
    expect(r.added).toHaveLength(5);
    expect(rows.blog!.framework).toBe("vite");
    expect(rows.blog!.status).toBe("discovered");
    expect(rows["mono-web"]!.parentId).toBe("mono");
    expect(rows["mono-web"]!.framework).toBe("next");
    expect(registry.resolve(rows.mono!).runnable).toBe(false);
    expect(registry.resolve(rows.work!).script).toBe("start");
  });

  it("keeps IDs stable across renames, marks missing folders and relinks moved ones", async () => {
    await scanner.scan();
    const blog = registry.list().find((x) => x.name === "@me/blog")!;
    registry.update(blog.id, { status: "enabled", assignedPort: 4101 });

    // Rename in package.json: the ID stays.
    writePkg(path.join(root, "code", "blog"), { name: "@me/renamed", scripts: { dev: "vite" } });
    await scanner.scan();
    expect(registry.get("blog")!.name).toBe("@me/renamed");

    // Move the folder: missing, then relinked by package name + folder name.
    fs.renameSync(path.join(root, "code", "blog"), path.join(root, "elsewhere"));
    const r1 = await scanner.scan();
    expect(r1.missing).toEqual(["blog"]);
    expect(registry.get("blog")!.status).toBe("missing");
    fs.mkdirSync(path.join(root, "code", "moved"));
    fs.renameSync(path.join(root, "elsewhere"), path.join(root, "code", "moved", "blog"));
    const r2 = await scanner.scan();
    expect(r2.restored).toEqual(["blog"]);
    const moved = registry.get("blog")!;
    expect(moved.path).toBe(fs.realpathSync(path.join(root, "code", "moved", "blog")));
    expect(moved.status).toBe("enabled");
    expect(moved.assignedPort).toBe(4101);
  });

  it("doesn't let an unrelated project with the same generic package name take over a missing one", async () => {
    writePkg(path.join(root, "code", "shop", "web"), { name: "web", scripts: { dev: "vite" } });
    await scanner.scan();
    const shop = registry.byPath(fs.realpathSync(path.join(root, "code", "shop", "web")))!;
    registry.update(shop.id, { status: "enabled", assignedPort: 4150 });
    fs.rmSync(path.join(root, "code", "shop"), { recursive: true });
    await scanner.scan();
    expect(registry.get(shop.id)!.status).toBe("missing");
    // A brand-new project, also called "web", in a differently named folder.
    writePkg(path.join(root, "code", "crm", "frontend"), { name: "web", scripts: { dev: "vite" } });
    const r = await scanner.scan();
    expect(r.restored).toEqual([]);
    expect(registry.get(shop.id)!.status).toBe("missing");
    const crm = registry.byPath(fs.realpathSync(path.join(root, "code", "crm", "frontend")))!;
    expect(crm.id).not.toBe(shop.id);
    expect(crm.assignedPort).toBeNull();
  });

  it("relinks a moved-and-renamed folder by its git remote", async () => {
    const repo = path.join(root, "code", "site");
    writePkg(repo, { name: "web", scripts: { dev: "vite" } });
    fs.mkdirSync(path.join(repo, ".git"));
    fs.writeFileSync(path.join(repo, ".git", "config"), '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:me/site.git\n');
    await scanner.scan();
    const id = registry.byPath(fs.realpathSync(repo))!.id;
    fs.renameSync(repo, path.join(root, "parked"));
    await scanner.scan();
    fs.renameSync(path.join(root, "parked"), path.join(root, "code", "site-v2"));
    fs.writeFileSync(path.join(root, "code", "site-v2", ".git", "config"), '[remote "origin"]\n\turl = https://github.com/me/site\n');
    const r = await scanner.scan();
    expect(r.restored).toEqual([id]);
  });

  it("never reuses the id of a forgotten project whose config block is still around", async () => {
    await scanner.scan();
    // An old core forgot "blog" but left projects.blog behind.
    registry.delete("blog");
    registry.addEvent("forgotten", "blog", null);
    fs.appendFileSync(cfgFile, "projects:\n  blog:\n    command: echo stale\n");
    registry.config.load();
    await scanner.scan();
    const row = registry.byPath(fs.realpathSync(path.join(root, "code", "blog")))!;
    expect(row.id).not.toBe("blog");
    expect(registry.resolve(row).override.command).toBeUndefined();
  });

  it("allocates stable ports, skipping busy and pinned ones", async () => {
    await scanner.scan();
    fs.appendFileSync(cfgFile, "projects:\n  mono-web:\n    port: 4100\n");
    registry.config.load();
    expect(registry.ensurePort("mono-web", new Set())).toBe(4100);
    expect(registry.ensurePort("blog", new Set([4101]))).toBe(4102);
    expect(registry.ensurePort("blog", new Set())).toBe(4102); // stable
    expect(registry.ensurePort("work", new Set())).toBe(4101);
  });

  it("finds the project containing a path", async () => {
    await scanner.scan();
    const src = path.join(root, "code", "mono", "packages", "web", "src");
    fs.mkdirSync(src, { recursive: true });
    expect(registry.containing(fs.realpathSync(src))?.id).toBe("mono-web");
    expect(registry.containing(fs.realpathSync(path.join(root, "code", "mono")))?.id).toBe("mono");
    expect(registry.containing("/nowhere")).toBeNull();
  });
});

describe("Idle policy (§9)", () => {
  it("is idle only when running and inactive longer than the threshold", () => {
    const cfg = path.join(tmp("groundcontrol-idle-"), "config.yaml");
    fs.writeFileSync(cfg, "settings:\n  idle:\n    thresholdHours: 1\n");
    const config = new ConfigStore(cfg);
    config.load();
    const db = openDb(":memory:");
    const registry = new Registry(db, config);
    registry.insert({ id: "a", path: "/a", name: "a", parentId: null, framework: "vite", packageManager: "npm", scripts: { dev: "x" }, status: "enabled", assignedPort: 1, discoveredAt: 0, lastSeenAt: 0 });
    let now = 10 * 3600_000;
    const state: Partial<RunState> = { status: "running", startedAt: now - 30 * 60_000 };
    const runtime = { peek: () => state } as unknown as Runtime;
    let last: number | null = null;
    const activity = { lastActiveAt: () => last } as unknown as ActivityTracker;
    const idle = new IdleManager(registry, runtime, activity, log, () => now);

    expect(idle.isIdle("a")).toBe(false); // running for only 30 minutes
    now += 60 * 60_000;
    expect(idle.isIdle("a")).toBe(true); // 90 minutes, no requests
    last = now - 10 * 60_000;
    expect(idle.isIdle("a")).toBe(false); // recent request
    state.status = "stopped";
    last = null;
    expect(idle.isIdle("a")).toBe(false);
  });
});
