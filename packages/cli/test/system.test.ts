import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bundled, stableInstallPath } from "../src/system.js";

const tmps: string[] = [];
afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("stableInstallPath", () => {
  it("prefers Homebrew's opt/ link over the versioned Cellar keg", () => {
    const prefix = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc-brew-")));
    tmps.push(prefix);
    const keg = path.join(prefix, "Cellar", "groundcontrol", "0.1.0");
    const dist = path.join(keg, "libexec", "lib", "node_modules", "groundcontrol", "dist");
    fs.mkdirSync(dist, { recursive: true });
    fs.mkdirSync(path.join(prefix, "opt"));
    fs.symlinkSync(keg, path.join(prefix, "opt", "groundcontrol"));
    expect(stableInstallPath(dist)).toBe(path.join(prefix, "opt", "groundcontrol", "libexec", "lib", "node_modules", "groundcontrol", "dist"));
  });

  it("keeps the path when opt/ is missing or points at another version", () => {
    expect(stableInstallPath("/nope/Cellar/groundcontrol/0.1.0/libexec/x")).toBe("/nope/Cellar/groundcontrol/0.1.0/libexec/x");
    const real = (p: string) => p.replace("/opt/groundcontrol/", "/Cellar/groundcontrol/0.2.0/");
    expect(stableInstallPath("/h/Cellar/groundcontrol/0.1.0/libexec/x", real)).toBe("/h/Cellar/groundcontrol/0.1.0/libexec/x");
  });

  it("leaves non-Homebrew paths alone", () => {
    expect(stableInstallPath("/usr/local/lib/node_modules/groundcontrol/dist")).toBe("/usr/local/lib/node_modules/groundcontrol/dist");
  });
});

describe("bundled", () => {
  it("finds the workspace packages' entry points in a checkout", () => {
    const b = bundled();
    expect(b.packaged).toBe(false);
    expect(b.daemon).toMatch(/packages\/core\/dist\/daemon\.js$/);
    expect(b.mcp).toMatch(/packages\/mcp\/dist\/index\.js$/);
    expect(b.cli).toMatch(/packages\/cli\/dist\/index\.js$/);
    expect(fs.existsSync(path.join(b.root, "pnpm-workspace.yaml"))).toBe(true);
  });
});
