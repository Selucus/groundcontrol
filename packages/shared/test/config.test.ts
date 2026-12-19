import { describe, expect, it } from "vitest";
import { ConfigSchema } from "@groundcontrol/shared";

describe("ConfigSchema", () => {
  it("fills every default from an empty object", () => {
    const cfg = ConfigSchema.parse({});
    expect(cfg.version).toBe(1);
    expect(cfg.settings.scanRoots).toEqual(["~/projects"]);
    expect(cfg.settings.portRange).toEqual([4100, 4999]);
    expect(cfg.settings.idle).toEqual({ thresholdHours: 24, defaultPolicy: "notify" });
    expect(cfg.settings.metrics.sampleIntervalSec).toBe(10);
    expect(cfg.projects).toEqual({});
    expect(cfg.profiles).toEqual({});
  });

  it("fills nested defaults when a parent object is partly given", () => {
    const cfg = ConfigSchema.parse({ settings: { idle: { thresholdHours: 2 } } });
    expect(cfg.settings.idle).toEqual({ thresholdHours: 2, defaultPolicy: "notify" });
    expect(cfg.settings.apiPort).toBe(7777);
  });

  it("rejects unknown keys (typos)", () => {
    const r = ConfigSchema.safeParse({ projects: { blog: { autoStart: true } } });
    expect(r.success).toBe(false);
  });

  it("rejects invalid project ids", () => {
    expect(ConfigSchema.safeParse({ projects: { Blog: {} } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ projects: { "my--app": {} } }).success).toBe(false);
  });

  it("rejects two projects pinning the same port", () => {
    const r = ConfigSchema.safeParse({ projects: { a: { port: 4101 }, b: { port: 4101 } } });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.path).toEqual(["projects", "b", "port"]);
    expect(r.error?.issues[0]?.message).toMatch(/also pinned by "a"/);
  });

  it("rejects an alias that clashes with another project's hostname", () => {
    const r = ConfigSchema.safeParse({ projects: { api: {}, web: { aliases: ["api"] } } });
    expect(r.success).toBe(false);
  });

  it("rejects dependency cycles once", () => {
    const r = ConfigSchema.safeParse({
      projects: { a: { dependsOn: ["b"] }, b: { dependsOn: ["c"] }, c: { dependsOn: ["a"] } },
    });
    expect(r.success).toBe(false);
    expect(r.error?.issues).toHaveLength(1);
    expect(r.error?.issues[0]?.message).toMatch(/a → b → c → a/);
  });

  it("allows a dependency DAG and dependencies on unconfigured projects", () => {
    const r = ConfigSchema.safeParse({
      projects: { web: { dependsOn: ["api", "auth"] }, api: { dependsOn: ["auth"] } },
    });
    expect(r.success).toBe(true);
  });

  it("rejects an invalid readyPattern regex and empty profiles", () => {
    expect(ConfigSchema.safeParse({ projects: { a: { readyPattern: "(" } } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ profiles: { work: {} } }).success).toBe(false);
  });

  it("rejects an inverted port range", () => {
    expect(ConfigSchema.safeParse({ settings: { portRange: [5000, 4000] } }).success).toBe(false);
  });
});
