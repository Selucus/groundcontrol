import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger, ensureToken, expandHome, migrate, openDb, resolvePaths, schemaVersion } from "../src/index.js";
import { migrations } from "../src/db/migrations.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "groundcontrol-infra-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("database", () => {
  it("creates every table and records the schema version", () => {
    const db = openDb(path.join(dir, "nested", "state.db"));
    expect(schemaVersion(db)).toBe(migrations.length);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .pluck()
      .all();
    expect(tables).toEqual(["activity", "events", "kv", "metrics", "projects", "runs"]);
    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    db.close();
  });

  it("is idempotent when reopened", () => {
    const file = path.join(dir, "state.db");
    const a = openDb(file);
    a.prepare("INSERT INTO projects(id, path, name, status) VALUES ('blog', '/p/blog', 'blog', 'enabled')").run();
    a.close();
    const b = openDb(file);
    expect(b.prepare("SELECT count(*) FROM projects").pluck().get()).toBe(1);
    b.close();
  });

  it("applies only pending migrations, in order", () => {
    const db = openDb(":memory:");
    const extra = [...migrations, "CREATE TABLE extra (x INTEGER);"];
    expect(migrate(db, extra)).toBe(extra.length);
    expect(() => migrate(db, migrations)).toThrow(/newer than this Ground Control build/);
  });

  it("rolls back a failing migration", () => {
    const db = openDb(":memory:");
    const bad = [...migrations, "CREATE TABLE ok_part (x INTEGER); NOT VALID SQL;"];
    expect(() => migrate(db, bad)).toThrow();
    expect(schemaVersion(db)).toBe(migrations.length);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='ok_part'").get()).toBeUndefined();
  });

  it("enforces unique assigned ports and valid statuses", () => {
    const db = openDb(":memory:");
    const ins = db.prepare("INSERT INTO projects(id, path, name, status, assigned_port) VALUES (?, ?, ?, ?, ?)");
    ins.run("a", "/a", "a", "enabled", 4101);
    expect(() => ins.run("b", "/b", "b", "enabled", 4101)).toThrow(/UNIQUE/);
    expect(() => ins.run("c", "/c", "c", "bogus", 4102)).toThrow(/CHECK/);
  });
});

describe("logger", () => {
  it("writes JSON lines to the log file", () => {
    const file = path.join(dir, "logs", "core.log");
    const log = createLogger({ file, sync: true, level: "info" });
    log.info({ projectId: "blog" }, "hello");
    log.debug("hidden at info level");
    const lines = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ msg: "hello", projectId: "blog", name: "groundcontrol-core" });
  });
});

describe("token", () => {
  it("creates a 64-hex-char token with mode 600 and reuses it", () => {
    const file = path.join(dir, "cfg", "token");
    const t = ensureToken(file);
    expect(t).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(ensureToken(file)).toBe(t);
  });

  it("tightens loose permissions and replaces garbage", () => {
    const file = path.join(dir, "token");
    fs.writeFileSync(file, "not-a-token", { mode: 0o644 });
    const t = ensureToken(file);
    expect(t).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe("paths", () => {
  it("expands ~", () => {
    expect(expandHome("~/projects", "/home/me")).toBe("/home/me/projects");
    expect(expandHome("~", "/home/me")).toBe("/home/me");
    expect(expandHome("/abs/~x", "/home/me")).toBe("/abs/~x");
  });

  it("follows XDG and GROUNDCONTROL_* overrides", () => {
    expect(resolvePaths({ HOME: "/h" })).toMatchObject({
      configFile: "/h/.config/groundcontrol/config.yaml",
      stateDb: "/h/.config/groundcontrol/state.db",
      coreLogFile: "/h/.local/state/groundcontrol/logs/core.log",
    });
    expect(resolvePaths({ HOME: "/h", XDG_CONFIG_HOME: "/x" }).configDir).toBe("/x/groundcontrol");
    expect(resolvePaths({ HOME: "/h", GROUNDCONTROL_STATE_DIR: "/s" }).logDir).toBe("/s/logs");
  });
});
