import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { legacyPaths, packageVersion, privateInstance, resolvePaths } from "@groundcontrol/core/light";
import { MigrationConflict, findLegacyInstall, moveLegacyDirs, rewriteMovedInstall } from "../src/migrate-devdock.js";
import { removeLegacyLinks } from "../src/setup.js";

const tmps: string[] = [];
function tmp(prefix: string): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmps.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

/** A Devdock-era install under a fake home, as the old setup and core left it. */
function fakeDevdockHome(): { home: string; env: NodeJS.ProcessEnv } {
  const home = tmp("gc-mig-");
  const cfg = path.join(home, ".config", "devdock");
  const state = path.join(home, ".local", "state", "devdock");
  write(path.join(cfg, "config.yaml"), "# Devdock configuration. Changes are picked up automatically.\nsettings:\n  https: true   # Caddy local HTTPS (run `devdock trust` once)\n  editor: devdock-editor\n");
  write(path.join(cfg, "state.db"), "SQLite format 3\0fake");
  write(path.join(cfg, "token"), "secret-token\n");
  write(path.join(cfg, "caddy.json"), JSON.stringify({ storage: { root: path.join(cfg, "caddy") } }));
  write(path.join(cfg, "caddy", "pki", "authorities", "local", "root.crt"), "-----BEGIN CERTIFICATE-----\nROOT\n-----END CERTIFICATE-----\n");
  write(path.join(cfg, "caddy", "pki", "authorities", "local", "root.key"), "KEY");
  write(path.join(state, "supervisor", "procs.json"), JSON.stringify({ version: 1, procs: [{ spec: { name: "dd:blog" }, pid: 0, status: "online" }] }));
  write(path.join(state, "supervisor", "logs", "dd_blog.out"), "old output\n");
  write(path.join(state, "supervisor", "logs", "devdock-caddy.err"), "caddy\n");
  write(path.join(state, "supervisor", "dd_blog.exit"), "0");
  write(path.join(state, "projects", "blog", "out.log"), "history\n");
  write(path.join(state, "logs", "core.log"), "{}\n");
  return { home, env: { HOME: home } };
}

describe("migrate-devdock: folder move and rewrite", () => {
  it("moves the old folders intact (Caddy CA included) and rewrites what names the old install", () => {
    const { home, env } = fakeDevdockHome();
    const legacy = legacyPaths(env);
    const target = resolvePaths(env);
    expect(legacy.configDir).toBe(path.join(home, ".config", "devdock"));
    expect(target.configDir).toBe(path.join(home, ".config", "groundcontrol"));
    expect(target.stateDir).toBe(path.join(home, ".local", "state", "groundcontrol"));
    const rootBefore = fs.readFileSync(path.join(legacy.caddyDataDir, "pki", "authorities", "local", "root.crt"));
    expect(findLegacyInstall(env)).not.toBeNull();

    moveLegacyDirs(legacy, target);
    rewriteMovedInstall(target);

    expect(fs.existsSync(legacy.configDir)).toBe(false);
    expect(fs.existsSync(legacy.stateDir)).toBe(false);
    expect(findLegacyInstall(env)).toBeNull();
    // Caddy's PKI lives under the config dir's caddy/ folder; the new core points Caddy's storage there.
    expect(target.caddyDataDir).toBe(path.join(target.configDir, "caddy"));
    expect(fs.readFileSync(path.join(target.caddyDataDir, "pki", "authorities", "local", "root.crt"))).toEqual(rootBefore);
    expect(fs.readFileSync(path.join(target.caddyDataDir, "pki", "authorities", "local", "root.key"), "utf8")).toBe("KEY");
    // Data is kept as is.
    expect(fs.readFileSync(target.stateDb, "utf8")).toBe("SQLite format 3\0fake");
    expect(fs.readFileSync(target.tokenFile, "utf8")).toBe("secret-token\n");
    expect(fs.readFileSync(path.join(target.stateDir, "projects", "blog", "out.log"), "utf8")).toBe("history\n");
    // Old names and absolute paths are gone.
    expect(fs.existsSync(path.join(target.supervisorDir, "procs.json"))).toBe(false);
    expect(fs.existsSync(path.join(target.configDir, "caddy.json"))).toBe(false);
    expect(fs.existsSync(path.join(target.supervisorDir, "dd_blog.exit"))).toBe(false);
    expect(fs.readFileSync(path.join(target.supervisorDir, "logs", "gc_blog.out"), "utf8")).toBe("old output\n");
    const yaml = fs.readFileSync(target.configFile, "utf8");
    expect(yaml).toContain("# Ground Control configuration.");
    expect(yaml).toContain("(run `gctl trust` once)");
    expect(yaml).toContain("editor: devdock-editor"); // settings are never touched
  });

  it("refuses when both the old and the new folders hold data, and changes nothing", () => {
    const { env } = fakeDevdockHome();
    const legacy = legacyPaths(env);
    const target = resolvePaths(env);
    write(target.configFile, "settings: {}\n");
    expect(() => moveLegacyDirs(legacy, target)).toThrow(MigrationConflict);
    expect(fs.existsSync(legacy.configFile)).toBe(true);
    expect(fs.existsSync(legacy.stateDir)).toBe(true);
    expect(fs.readFileSync(target.configFile, "utf8")).toBe("settings: {}\n");
  });

  it("sets aside new folders without a config.yaml (a new-build core that ran before migrating)", () => {
    const { env } = fakeDevdockHome();
    const legacy = legacyPaths(env);
    const target = resolvePaths(env);
    write(target.tokenFile, "stray\n");
    write(target.stateDb, "fresh db");
    write(path.join(target.stateDir, "supervisor", "procs.json"), "{}");
    moveLegacyDirs(legacy, target);
    expect(fs.readFileSync(target.tokenFile, "utf8")).toBe("secret-token\n");
    expect(fs.readFileSync(target.stateDb, "utf8")).toBe("SQLite format 3\0fake");
    expect(fs.readdirSync(path.dirname(target.configDir)).filter((f) => f.startsWith("groundcontrol.pre-migrate-"))).toHaveLength(1);
    expect(fs.readdirSync(path.dirname(target.stateDir)).filter((f) => f.startsWith("groundcontrol.pre-migrate-"))).toHaveLength(1);
  });

  it("never looks at the real install from a private instance (sandbox, tests)", () => {
    const { home } = fakeDevdockHome();
    expect(findLegacyInstall({ HOME: home, GROUNDCONTROL_CONFIG_DIR: "/tmp/x" })).toBeNull();
    expect(privateInstance({ DEVDOCK_STATE_DIR: "/tmp/x" })).toBe(true);
  });
});

describe("paths and versions", () => {
  it("reads the deprecated DEVDOCK_* folder overrides as fallbacks", () => {
    expect(resolvePaths({ HOME: "/h", DEVDOCK_CONFIG_DIR: "/old/cfg" }).configDir).toBe("/old/cfg");
    expect(resolvePaths({ HOME: "/h", DEVDOCK_CONFIG_DIR: "/old/cfg", GROUNDCONTROL_CONFIG_DIR: "/new/cfg" }).configDir).toBe("/new/cfg");
    expect(resolvePaths({ HOME: "/h", XDG_STATE_HOME: "/xs" }).stateDir).toBe("/xs/groundcontrol");
  });

  it("reads the version from package.json", () => {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(packageVersion(import.meta.url)).toBe(pkg.version);
  });
});

describe("legacy command links", () => {
  it("removes devdock links into this checkout only", () => {
    const bin = tmp("gc-bin-");
    const repo = tmp("gc-repo-");
    write(path.join(repo, "packages", "cli", "dist", "index.js"), "");
    fs.symlinkSync(path.join(repo, "packages", "cli", "dist", "index.js"), path.join(bin, "devdock"));
    fs.symlinkSync("/somewhere/else/devdock-mcp.js", path.join(bin, "devdock-mcp"));
    const removed = removeLegacyLinks([bin], repo);
    expect(removed).toEqual([path.join(bin, "devdock")]);
    expect(fs.lstatSync(path.join(bin, "devdock-mcp")).isSymbolicLink()).toBe(true);
  });
});
