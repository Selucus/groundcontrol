import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyScanRoots } from "../src/config/parse.js";
import { suggestScanRoots } from "../src/project/roots.js";

let home: string;
beforeEach(() => (home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "groundcontrol-roots-")))));
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function mk(rel: string, files: Record<string, string> = {}): void {
  const dir = path.join(home, rel);
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, body] of Object.entries(files)) {
    if (f.endsWith("/")) fs.mkdirSync(path.join(dir, f), { recursive: true });
    else fs.writeFileSync(path.join(dir, f), body);
  }
}
const app = { "package.json": JSON.stringify({ scripts: { dev: "vite" } }) };

describe("suggestScanRoots", () => {
  it("finds a nested folder of projects that isn't scanned", async () => {
    mk("code/a", app);
    mk("Documents/archive/side/fit-tracker", app);
    mk("Documents/archive/side/notes", { ".git/": "" });
    mk("Documents/archive/side/py", { "pyproject.toml": "" });
    const s = await suggestScanRoots(["~/code"], { home });
    expect(s.map((x) => x.path)).toEqual([path.join(home, "Documents/archive/side")]);
    expect(s[0]!.projects).toBe(3);
  });

  it("ignores editor extensions, installed packages and already-scanned folders", async () => {
    mk("backup/extensions/x", { "package.json": JSON.stringify({ engines: { vscode: "^1" }, scripts: { start: "x" } }) });
    mk("backup/extensions/y", { "package.json": JSON.stringify({ engines: { vscode: "^1" } }) });
    mk("libs/a", { "package.json": JSON.stringify({ name: "a" }) });
    mk("libs/b", { "package.json": JSON.stringify({ name: "b" }) });
    mk("code/a", app);
    mk("code/b", app);
    expect(await suggestScanRoots(["~/code"], { home })).toEqual([]);
  });

  it("drops a smaller suggestion that a bigger one above it already covers", async () => {
    for (const n of ["a", "b", "c"]) mk(`Coding/${n}`, app);
    mk("Coding/hack/x", app);
    mk("Coding/hack/y", app);
    expect((await suggestScanRoots([], { home })).map((x) => x.path)).toEqual([path.join(home, "Coding")]);
  });

  it("returns what it found so far when the budget runs out, without blocking", async () => {
    for (let i = 0; i < 30; i++) mk(`deep/d${i}/x/y`, {});
    const t0 = Date.now();
    const s = await suggestScanRoots([], { home, budgetMs: 0 });
    expect(s).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

describe("applyScanRoots", () => {
  it("replaces settings.scanRoots and keeps comments", () => {
    const text = "# top\nversion: 1\nsettings:\n  scanRoots: [\"~/a\"] # roots\n  scanDepth: 3\n";
    const r = applyScanRoots(text, ["~/a", "~/b c"]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.config.settings.scanRoots).toEqual(["~/a", "~/b c"]);
    expect(r.text).toContain("# top");
    expect(r.text).toContain("scanDepth: 3");
  });
});
