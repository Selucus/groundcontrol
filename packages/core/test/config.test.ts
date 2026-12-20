import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigSchema } from "@groundcontrol/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { applyProjectPatch, ConfigStore, parseConfig } from "../src/index.js";

// The example config from the design doc, §4.
const EXAMPLE = `version: 1

settings:
  scanRoots: ["~/projects", "~/work"]
  scanDepth: 3                       # how deep to look for package.json
  ignore: ["**/node_modules/**", "**/.git/**", "**/dist/**", "**/archive/**"]
  portRange: [4100, 4999]
  tld: "localhost"                   # => <name>.localhost
  https: true                        # caddy \`tls internal\`
  proxyHttpPort: 80                  # fallback 8080 if binding fails
  proxyHttpsPort: 443                # fallback 8443
  apiPort: 7777
  idle:
    thresholdHours: 24
    defaultPolicy: notify            # notify | stop | never
  wakeOnRequest: true                # start stopped projects when their URL is visited
  metrics:
    sampleIntervalSec: 10
    retentionDays: 7
  nodeVersionManager: auto           # auto | fnm | nvm | volta | none

projects:                            # overrides; discovered projects need no entry
  blog:
    path: ~/projects/blog
    script: dev                      # which package.json script
    port: 4101                       # pin a port
    groups: [personal]
    autostart: true                  # start on groundcontrol boot
    idlePolicy: never
    env:
      DEBUG: "app:*"
  api:
    path: ~/work/api
    command: "pnpm dev"              # full override instead of script
    readyPattern: "Server listening" # optional regex
    healthPath: /health              # optional HTTP readiness check
    preserveHost: false              # see §8
    aliases: [backend]               # extra hostnames: backend.localhost
  old-thing:
    hidden: true

profiles:
  work:
    projects: [api, dashboard, worker]
    exclusive: true                  # stop everything not in this profile
  side:
    groups: [personal]
    exclusive: false
`;

describe("parseConfig", () => {
  it("accepts the design doc's example", () => {
    const r = parseConfig(EXAMPLE);
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    expect(r.config.projects.blog?.port).toBe(4101);
    expect(r.config.projects.api?.aliases).toEqual(["backend"]);
    expect(r.config.profiles.work?.exclusive).toBe(true);
  });

  it("round-trips: parse → stringify → parse gives the same config", () => {
    const first = parseConfig(EXAMPLE);
    if (!first.ok) throw new Error("example invalid");
    const second = parseConfig(stringify(first.config));
    if (!second.ok) throw new Error(JSON.stringify(second.errors));
    expect(second.config).toEqual(first.config);
    // And the parsed object is a fixed point of the schema.
    expect(ConfigSchema.parse(first.config)).toEqual(first.config);
  });

  it("treats an empty or comment-only file as all defaults", () => {
    for (const text of ["", "# nothing here\n"]) {
      const r = parseConfig(text);
      expect(r.ok && r.config).toEqual(ConfigSchema.parse({}));
    }
  });

  it("reports YAML syntax errors with a line number", () => {
    const r = parseConfig("settings:\n  scanDepth: 3\n   bad: [\n");
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]?.line).toBeGreaterThanOrEqual(2);
  });

  it("reports schema errors with the line of the offending key", () => {
    const text = "settings:\n  apiPort: 7777\nprojects:\n  blog:\n    port: 99999\n";
    const r = parseConfig(text);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]).toMatchObject({ path: ["projects", "blog", "port"], line: 5 });
    expect(r.errors[0]?.message).toMatch(/^projects\.blog\.port: /);
  });

  it("points unknown keys at the key itself", () => {
    const r = parseConfig("projects:\n  blog:\n    path: ~/x\n    autoStart: true\n");
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]?.line).toBe(4);
  });

  it("rejects duplicate keys", () => {
    expect(parseConfig("settings:\n  apiPort: 1\n  apiPort: 2\n").ok).toBe(false);
  });
});

describe("applyProjectPatch", () => {
  it("updates a project while keeping comments and other formatting", () => {
    const r = applyProjectPatch(EXAMPLE, "blog", { port: 4200, idlePolicy: null, groups: ["personal", "writing"] });
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    expect(r.text).toContain("# how deep to look for package.json");
    expect(r.text).toContain("# full override instead of script");
    expect(r.config.projects.blog).toMatchObject({ port: 4200, groups: ["personal", "writing"] });
    expect(r.config.projects.blog?.idlePolicy).toBeUndefined();
    const before = parseConfig(EXAMPLE);
    expect(before.ok && r.config.projects.api).toEqual(before.ok && before.config.projects.api);
  });

  it("creates the projects map in an empty file", () => {
    const r = applyProjectPatch("", "new-app", { script: "serve" });
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    expect(r.config.projects["new-app"]).toEqual({ script: "serve" });
  });

  it("removes a block that becomes empty", () => {
    const r = applyProjectPatch(EXAMPLE, "old-thing", { hidden: null });
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    expect(r.config.projects["old-thing"]).toBeUndefined();
    expect(r.text).not.toContain("old-thing");
  });

  it("refuses a patch that would make the config invalid", () => {
    const r = applyProjectPatch(EXAMPLE, "api", { port: 4101 }); // blog already pins 4101
    expect(r.ok).toBe(false);
  });

  it("refuses a malformed patch value", () => {
    const r = applyProjectPatch(EXAMPLE, "api", { port: -1 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]?.path).toEqual(["projects", "api", "port"]);
  });
});

describe("ConfigStore", () => {
  let dir: string;
  let file: string;
  let store: ConfigStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "groundcontrol-config-"));
    file = path.join(dir, "config.yaml");
    store = new ConfigStore(file);
  });
  afterEach(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("uses defaults when the file is missing", () => {
    expect(store.load().ok).toBe(true);
    expect(store.current).toEqual(ConfigSchema.parse({}));
  });

  it("keeps the last good config when the file becomes invalid", () => {
    fs.writeFileSync(file, EXAMPLE);
    store.load();
    const good = store.current;
    fs.writeFileSync(file, "projects:\n  blog:\n    port: nope\n");
    const r = store.load();
    expect(r.ok).toBe(false);
    expect(store.errors[0]?.line).toBe(3);
    expect(store.current).toBe(good);
  });

  it("writes project updates to disk, preserving comments", () => {
    fs.writeFileSync(file, EXAMPLE);
    store.load();
    const r = store.updateProject("api", { groups: ["work"] });
    expect(r.ok).toBe(true);
    const text = fs.readFileSync(file, "utf8");
    expect(text).toContain("# optional HTTP readiness check");
    expect(parseConfig(text)).toMatchObject({ ok: true, config: { projects: { api: { groups: ["work"] } } } });
    expect(store.current.projects.api?.groups).toEqual(["work"]);
  });

  it("reloads when the file changes on disk", async () => {
    fs.writeFileSync(file, "settings:\n  apiPort: 7777\n");
    store.load();
    await store.watch();
    const changed = new Promise((resolve) => store.once("change", resolve));
    const invalid = vi.fn();
    store.on("invalid", invalid);
    fs.writeFileSync(file, "settings:\n  apiPort: 7778\n");
    await changed;
    expect(store.current.settings.apiPort).toBe(7778);
    expect(invalid).not.toHaveBeenCalled();
  }, 20_000);

  it("keeps watching after an atomic save (write temp file + rename)", async () => {
    fs.writeFileSync(file, "settings:\n  apiPort: 7777\n");
    store.load();
    await store.watch();
    for (const port of [7781, 7782]) {
      const changed = new Promise((resolve) => store.once("change", resolve));
      fs.writeFileSync(`${file}.tmp`, `settings:\n  apiPort: ${port}\n`);
      fs.renameSync(`${file}.tmp`, file);
      await changed;
      expect(store.current.settings.apiPort).toBe(port);
    }
  }, 20_000);
});
