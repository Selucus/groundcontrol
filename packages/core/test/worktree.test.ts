import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/config/store.js";
import { openDb } from "../src/db/index.js";
import { resolvePaths } from "../src/paths.js";
import { worktreeInfo, worktreeSlug } from "../src/project/worktree.js";

// PM2's module pings its daemon socket on import; keep that path short and private.
process.env.PM2_HOME = fs.mkdtempSync("/tmp/ddw-");
const log = pino({ level: "silent" });
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });

describe("git worktree variants", () => {
  let dir: string;
  let repo: string;
  let wt: string;
  let app: import("../src/app.js").App;

  beforeAll(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "devdock-wt-")));
    repo = path.join(dir, "shop");
    fs.mkdirSync(path.join(repo, "web"), { recursive: true });
    fs.writeFileSync(path.join(repo, "web", "package.json"), JSON.stringify({ name: "web", scripts: { dev: "vite" }, devDependencies: { vite: "1" } }));
    git(repo, "init", "-q");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "init");
    wt = path.join(dir, "worktrees", "shop", "Feature Login");
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    git(repo, "worktree", "add", "-q", "-b", "feature-login", wt);

    const paths = resolvePaths({ HOME: dir, DEVDOCK_CONFIG_DIR: path.join(dir, "cfg"), DEVDOCK_STATE_DIR: path.join(dir, "state") });
    fs.mkdirSync(paths.configDir, { recursive: true });
    fs.writeFileSync(paths.configFile, `settings:\n  scanRoots: ["${path.join(dir, "nothing")}"]\nprojects:\n  shop-web:\n    path: ${path.join(repo, "web")}\n    env: { API: "x" }\n    readyPattern: "ready in"\n    groups: [work]\n`);
    const config = new ConfigStore(paths.configFile);
    config.load();
    const { App } = await import("../src/app.js");
    app = new App(paths, config, openDb(":memory:"), "a".repeat(64), log);
    await app.scanner.scan();
    app.registry.update("shop-web", { status: "enabled" });
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("recognises linked worktrees and nothing else", () => {
    expect(worktreeInfo(path.join(wt, "web"))).toEqual({ root: wt, mainRoot: repo, name: "Feature-Login" });
    expect(worktreeInfo(path.join(repo, "web"))).toBeNull();
    expect(worktreeInfo(dir)).toBeNull();
    expect(worktreeSlug("Feature Login")).toBe("feature-login");
  });

  it("registers a worktree copy that inherits run settings, nests under its parent and stops when idle", async () => {
    const id = await app.ensureWorktreeVariant(path.join(wt, "web", "src"), "mcp");
    expect(id).toBe("shop-web-feature-login");
    const v = app.view(id!)!;
    expect(v.path).toBe(path.join(wt, "web"));
    expect(v.parentId).toBe("shop-web");
    expect(v.worktreeOf).toBe("shop-web");
    expect(v.registryStatus).toBe("enabled");
    expect(v.idlePolicy).toBe("stop");
    expect(v.groups).toEqual([]); // organisation isn't inherited, run settings are
    const r = app.registry.resolved(id!)!;
    expect(r.env).toEqual({ API: "x" });
    expect(r.override.readyPattern).toBe("ready in");
    // Asking again finds the same project.
    expect(await app.ensureWorktreeVariant(path.join(wt, "web"), "cli")).toBe(id);
    // Not a worktree: nothing to do.
    expect(await app.ensureWorktreeVariant(path.join(repo, "web"), "cli")).toBeNull();
  });

  it("forgets the variant once the worktree is removed", async () => {
    git(repo, "worktree", "remove", "--force", wt);
    await app.pruneWorktrees();
    expect(app.registry.get("shop-web-feature-login")).toBeNull();
    expect(app.config.current.projects["shop-web-feature-login"]).toBeUndefined();
    expect(app.registry.get("shop-web")).not.toBeNull();
  });
});
