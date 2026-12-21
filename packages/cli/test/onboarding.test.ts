import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveCaddy } from "@groundcontrol/core/light";
import type { HealthInfo } from "@groundcontrol/shared";
import { caddyAsset, parseChecksums, verifySha512 } from "../src/caddy.js";
import {
  caddyCheck,
  coreCheck,
  icloudChecks,
  isOffloaded,
  nodeCheck,
  proxyCheck,
  rootChecks,
  serviceCheck,
  summarize,
  trustCheck,
  type DoctorCheck,
} from "../src/doctor.js";
import { ourLinks, planUninstall } from "../src/uninstall.js";

const tmps: string[] = [];
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc-onb-")));
  tmps.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function health(over: Partial<HealthInfo> = {}): HealthInfo {
  return {
    ok: true,
    version: "0.1.0",
    pid: 42,
    uptimeSec: 120,
    supervisor: { ok: true },
    caddy: { ok: true, httpPort: 80, httpsPort: 443 },
    https: { enabled: true, trusted: true },
    config: { ok: true, errors: [] },
    scanRoots: [],
    activeProfile: null,
    idleThresholdHours: 24,
    dashboardUrl: "https://groundcontrol.localhost/",
    rssBytes: 50 * 1024 * 1024,
    platform: "darwin",
    ...over,
  };
}

describe("doctor", () => {
  it("produces a stable JSON shape: ok is false only on a ✗, and every problem carries a fix", () => {
    const checks: DoctorCheck[] = [
      nodeCheck("v22.3.0"),
      caddyCheck(null, null, "linux"),
      serviceCheck({ mode: "launchd", installed: false, file: "/p.plist", atLogin: false, running: false, pid: null }),
      coreCheck({ mode: "pidfile", installed: true, file: "/x/core.pid", atLogin: false, running: false, pid: null }, null, "http://127.0.0.1:7777"),
      trustCheck(health({ https: { enabled: true, trusted: false } }))!,
    ];
    const report = summarize(checks, { version: "0.1.0", platform: "linux", dashboardUrl: null });
    expect(Object.keys(report).sort()).toEqual(["checks", "dashboardUrl", "ok", "platform", "version"]);
    expect(report.ok).toBe(false);
    for (const ch of report.checks) {
      expect(["ok", "warn", "fail"]).toContain(ch.status);
      expect(typeof ch.id).toBe("string");
      expect(typeof ch.title).toBe("string");
      if (ch.status !== "ok") expect(ch.fix, ch.title).toBeTruthy();
    }
    expect(report.checks.map((c) => c.status)).toEqual(["ok", "fail", "fail", "fail", "warn"]);
    expect(report.checks[1]!.fix).toMatch(/gctl setup/);
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
    expect(summarize([nodeCheck("v24.0.0"), trustCheck(health({ https: { enabled: true, trusted: false } }))!], { version: "x", platform: "darwin", dashboardUrl: null }).ok).toBe(true);
  });

  it("rejects Node older than 22", () => {
    expect(nodeCheck("v20.11.0").status).toBe("fail");
    expect(nodeCheck("v22.0.0").status).toBe("ok");
  });

  it("explains the 443 → 8443 fallback and who holds the port", () => {
    const h = health({ caddy: { ok: true, httpPort: 80, httpsPort: 8443, error: "Using fallback ports 80/8443: port 443 is held by OrbStack (PID 812)" } });
    const ch = proxyCheck(h, "/opt/homebrew/bin/caddy", "darwin");
    expect(ch.status).toBe("warn");
    expect(ch.title).toContain(":8443 instead of :443");
    expect(ch.fix).toContain("quit OrbStack");
    expect(ch.detail).toBe("port 443 is held by OrbStack (PID 812)");
    const linux = proxyCheck(
      health({ caddy: { ok: true, httpPort: 8080, httpsPort: 8443, error: "Using fallback ports 8080/8443: Caddy could not bind port 443 (permission denied)" } }),
      "/usr/bin/caddy",
      "linux",
    );
    expect(linux.fix).toContain("setcap cap_net_bind_service=+ep /usr/bin/caddy");
    expect(proxyCheck(health(), null).status).toBe("ok");
    expect(proxyCheck(health({ caddy: { ok: false, httpPort: null, httpsPort: null, error: "Caddy is not installed: run `gctl setup`" } }), null, "darwin").fix).toMatch(/brew install caddy/);
  });

  it("flags missing and empty scan roots", () => {
    const home = "/Users/u";
    const out = rootChecks(
      [
        { path: "~/code", exists: true },
        { path: "~/empty", exists: true },
        { path: "~/gone", exists: false },
      ],
      [
        { path: "/Users/u/code/blog", registryStatus: "enabled" },
        { path: "/Users/u/code-other/x", registryStatus: "discovered" },
      ],
      home,
    );
    expect(out.map((c) => [c.status, c.title])).toEqual([
      ["ok", "Scan folder ~/code"],
      ["warn", "No projects found in ~/empty"],
      ["warn", "Scan folder ~/gone doesn't exist"],
    ]);
    expect(out[0]!.detail).toBe("1 project");
    expect(out[2]!.fix).toBe("gctl roots rm ~/gone (or create the folder)");
    expect(rootChecks([], null)[0]!.status).toBe("fail");
    // A symlinked scan root still counts the projects core stores under their real path.
    const realDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc-real-")));
    const link = `${realDir}-link`;
    fs.symlinkSync(realDir, link);
    const viaLink = rootChecks([{ path: link, exists: true }], [{ path: path.join(realDir, "app"), registryStatus: "enabled" }]);
    expect(viaLink[0]!.status).toBe("ok");
    fs.unlinkSync(link);
    fs.rmSync(realDir, { recursive: true });
  });

  it("detects iCloud-offloaded files (size but no blocks) on macOS only", () => {
    expect(isOffloaded({ size: 100, blocks: 0 })).toBe(true);
    expect(isOffloaded({ size: 0, blocks: 0 })).toBe(false);
    expect(isOffloaded({ size: 100, blocks: 8 })).toBe(false);
    const info = (dir: string) => (dir.endsWith("cloud") ? { synced: true, offloaded: 3, sampled: 10 } : { synced: false, offloaded: 0, sampled: 4 });
    const out = icloudChecks(["~/cloud", "~/code"], "darwin", "/Users/u", info);
    expect(out).toHaveLength(1);
    expect(out[0]!.title).toContain("3 project files are offloaded");
    expect(out[0]!.fix).toContain("Keep Downloaded");
    expect(icloudChecks(["~/cloud"], "linux", "/Users/u", info)).toEqual([]);
  });
});

describe("caddy download", () => {
  it("names the release asset for each platform", () => {
    expect(caddyAsset("v2.10.2", "linux", "x64")).toBe("caddy_2.10.2_linux_amd64.tar.gz");
    expect(caddyAsset("2.10.2", "darwin", "arm64")).toBe("caddy_2.10.2_mac_arm64.tar.gz");
    expect(caddyAsset("v2.10.2", "linux", "arm")).toBe("caddy_2.10.2_linux_armv7.tar.gz");
    expect(caddyAsset("v2.10.2", "win32", "x64")).toBeNull();
    expect(caddyAsset("v2.10.2", "linux", "ia32")).toBeNull();
  });

  it("verifies the archive's SHA-512 against the checksums file", () => {
    const data = Buffer.from("pretend this is a tarball");
    const good = crypto.createHash("sha512").update(data).digest("hex");
    const sums = parseChecksums(`${good}  caddy_2.10.2_linux_amd64.tar.gz\n${"a".repeat(128)}  caddy_2.10.2_mac_arm64.tar.gz\n# junk line\n`);
    expect(sums.size).toBe(2);
    expect(() => verifySha512(data, "caddy_2.10.2_linux_amd64.tar.gz", sums)).not.toThrow();
    expect(() => verifySha512(data, "caddy_2.10.2_mac_arm64.tar.gz", sums)).toThrow(/checksum mismatch/);
    expect(() => verifySha512(data, "caddy_2.10.2_freebsd_amd64.tar.gz", sums)).toThrow(/no entry/);
    // A SHA-256 entry is not accepted as a stand-in.
    const sha256 = parseChecksums(`${crypto.createHash("sha256").update(data).digest("hex")}  x.tar.gz`);
    expect(() => verifySha512(data, "x.tar.gz", sha256)).toThrow(/not SHA-512/);
  });

  it("core finds Caddy via GROUNDCONTROL_CADDY, then PATH, then the downloaded copy", () => {
    const d = tmp();
    const mk = (p: string) => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, "#!/bin/sh\n");
      fs.chmodSync(p, 0o755);
      return p;
    };
    const managed = path.join(d, "state", "bin", "caddy");
    expect(resolveCaddy({ caddyBin: managed }, path.join(d, "nobin"), {})).toBeNull();
    mk(managed);
    expect(resolveCaddy({ caddyBin: managed }, path.join(d, "nobin"), {})).toEqual({ path: managed, source: "managed" });
    const onPath = mk(path.join(d, "bin", "caddy"));
    expect(resolveCaddy({ caddyBin: managed }, `${path.join(d, "nobin")}:${path.join(d, "bin")}`, {})).toEqual({ path: onPath, source: "path" });
    const explicit = mk(path.join(d, "custom", "caddy2"));
    expect(resolveCaddy({ caddyBin: managed }, path.join(d, "bin"), { GROUNDCONTROL_CADDY: explicit })).toEqual({ path: explicit, source: "env" });
  });
});

describe("uninstall planning", () => {
  it("removes only command links that point into this install", () => {
    const d = tmp();
    const root = path.join(d, "install");
    const other = path.join(d, "other");
    fs.mkdirSync(path.join(root, "dist"), { recursive: true });
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(root, "dist", "cli.js"), "");
    fs.writeFileSync(path.join(other, "cli.js"), "");
    const bin = path.join(d, "bin");
    fs.mkdirSync(bin);
    fs.symlinkSync(path.join(root, "dist", "cli.js"), path.join(bin, "gctl"));
    fs.symlinkSync(path.join(root, "dist", "cli.js"), path.join(bin, "groundcontrol"));
    fs.symlinkSync(path.join(other, "cli.js"), path.join(bin, "groundcontrol-mcp")); // someone else's
    fs.writeFileSync(path.join(bin, "devdock"), ""); // a real file, not a link
    fs.symlinkSync(path.join(root, "gone.js"), path.join(bin, "devdock-mcp")); // dangling, but ours
    expect(ourLinks([bin, bin], root).sort()).toEqual([path.join(bin, "devdock-mcp"), path.join(bin, "gctl"), path.join(bin, "groundcontrol")]);
  });

  it("leaves package-manager links alone and never purges a folder holding scan roots", () => {
    const d = tmp();
    const home = path.join(d, "home");
    const cfg = path.join(home, ".config", "groundcontrol");
    const state = path.join(home, ".local", "state", "groundcontrol");
    fs.mkdirSync(cfg, { recursive: true });
    fs.mkdirSync(state, { recursive: true });
    const base = { paths: { configDir: cfg, stateDir: state }, linkDirs: [], root: "/opt/homebrew/Cellar/groundcontrol/0.1.0/libexec", home };

    const brew = planUninstall({ ...base, purge: false, scanRoots: [], packaged: true, privateInstance: false });
    expect(brew).toEqual({ links: [], packageManagerHint: "brew uninstall groundcontrol", dirs: [], keptDirs: [], purge: false });
    expect(planUninstall({ ...base, root: "/usr/lib/node_modules/groundcontrol", purge: false, scanRoots: [], packaged: true, privateInstance: false }).packageManagerHint).toBe(
      "npm uninstall -g @selucus/groundcontrol",
    );

    const purge = planUninstall({ ...base, purge: true, scanRoots: ["~/code"], packaged: true, privateInstance: false });
    expect(purge.dirs).toEqual([cfg, state]);

    const risky = planUninstall({ ...base, purge: true, scanRoots: ["~/.config/groundcontrol/projects"], packaged: false, privateInstance: true });
    expect(risky.dirs).toEqual([state]);
    expect(risky.keptDirs).toEqual([cfg]);
    expect(risky.packageManagerHint).toBeNull();
    expect(risky.links).toEqual([]);

    fs.rmSync(state, { recursive: true });
    expect(planUninstall({ ...base, purge: true, scanRoots: [], packaged: false, privateInstance: true }).dirs).toEqual([cfg]);
  });
});
