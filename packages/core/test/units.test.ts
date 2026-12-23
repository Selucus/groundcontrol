import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCaddyConfig } from "../src/proxy.js";
import {
  buildCommand,
  nodeInstallCommand,
  nodeVersionInstalled,
  pickManager,
  portFlags,
  portFromLogLine,
  shq,
  stripAnsi,
  wrapNodeVersion,
} from "../src/project/command.js";
import {
  chooseScript,
  detectFramework,
  detectPackageManager,
  nodeVersionRequest,
  needsInstall,
  slugify,
  uniqueId,
} from "../src/project/detect.js";
import { parseLsof, parseSs } from "../src/platform/index.js";
import { cleanEnv, installedNodeVersions } from "../src/env.js";

describe("lsof parser (macOS)", () => {
  it("parses pids, commands and IPv4/IPv6/wildcard addresses", () => {
    const out = ["p501", "cnode", "f23", "n127.0.0.1:5173", "f24", "n[::1]:5173", "p777", "cpython3", "f3", "n*:8000", ""].join("\n");
    expect(parseLsof(out)).toEqual([
      { pid: 501, command: "node", address: "127.0.0.1", port: 5173 },
      { pid: 501, command: "node", address: "::1", port: 5173 },
      { pid: 777, command: "python3", address: "*", port: 8000 },
    ]);
  });

  it("dedupes and tolerates empty output", () => {
    expect(parseLsof("")).toEqual([]);
    expect(parseLsof("p1\ncx\nn*:1\nn*:1\n")).toHaveLength(1);
  });
});

describe("ss parser (Linux)", () => {
  it("parses ss -ltnpH output", () => {
    const out = [
      'LISTEN 0      511        127.0.0.1:5173      0.0.0.0:*    users:(("node",pid=1234,fd=20))',
      'LISTEN 0      4096            [::]:22           [::]:*    users:(("sshd",pid=900,fd=4),("sshd",pid=901,fd=4))',
      "LISTEN 0      128          0.0.0.0:631      0.0.0.0:*",
      'LISTEN 0      511    [fe80::1%eth0]:3000         [::]:*    users:(("node",pid=55,fd=3))',
    ].join("\n");
    expect(parseSs(out)).toEqual([
      { pid: 1234, command: "node", address: "127.0.0.1", port: 5173 },
      { pid: 900, command: "sshd", address: "::", port: 22 },
      { pid: 901, command: "sshd", address: "::", port: 22 },
      { pid: 0, command: "", address: "0.0.0.0", port: 631 },
      { pid: 55, command: "node", address: "fe80::1", port: 3000 },
    ]);
  });
});

describe("project IDs", () => {
  it("slugs package names, stripping scopes", () => {
    expect(slugify("@me/blog")).toBe("blog");
    expect(slugify("My Cool_App!")).toBe("my-cool-app");
    expect(slugify("---")).toBe("app");
  });

  it("adds the parent folder on clashes, then a number", () => {
    const taken = new Set(["api"]);
    expect(uniqueId("/x/work/api", { name: "api" }, (id) => taken.has(id))).toBe("work-api");
    taken.add("work-api");
    expect(uniqueId("/y/work/api", { name: "api" }, (id) => taken.has(id))).toBe("work-api-2");
    expect(uniqueId("/z/folder-name", null, () => false)).toBe("folder-name");
  });
});

describe("script and framework detection", () => {
  it("prefers dev > start:dev > serve > start, honouring overrides", () => {
    expect(chooseScript({ start: "x", dev: "y" })).toBe("dev");
    expect(chooseScript({ start: "x", serve: "y" })).toBe("serve");
    expect(chooseScript({ build: "x" })).toBeNull();
    expect(chooseScript({ dev: "a", other: "b" }, "other")).toBe("other");
  });

  it("detects frameworks from deps and the script", () => {
    expect(detectFramework({ dependencies: { next: "1" }, scripts: { dev: "next dev" } }, "dev")).toBe("next");
    expect(detectFramework({ devDependencies: { vite: "1" }, scripts: { dev: "vite" } }, "dev")).toBe("vite");
    expect(detectFramework({ devDependencies: { vite: "1" }, scripts: { dev: "node server.js" } }, "dev")).toBe("unknown");
    expect(detectFramework({ devDependencies: { vite: "1", "@sveltejs/kit": "1" }, scripts: { dev: "vite dev" } }, "dev")).toBe("sveltekit");
    expect(detectFramework({ dependencies: { astro: "1" } }, "dev")).toBe("astro");
    expect(detectFramework({ dependencies: { nuxt: "1" } }, "dev")).toBe("nuxt");
    expect(detectFramework({ devDependencies: { "@react-router/dev": "1" } }, "dev")).toBe("react-router");
    expect(detectFramework({ dependencies: { express: "1" } }, "dev")).toBe("express");
  });
});

describe("filesystem detection", () => {
  let dir: string;
  beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), "groundcontrol-detect-"))));
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("detects the package manager from lockfiles, walking up to a monorepo root", () => {
    const child = path.join(dir, "packages", "web");
    fs.mkdirSync(child, { recursive: true });
    expect(detectPackageManager(child, dir)).toBe("npm");
    fs.writeFileSync(path.join(dir, "pnpm-lock.yaml"), "");
    expect(detectPackageManager(child, dir)).toBe("pnpm");
    fs.writeFileSync(path.join(child, "bun.lock"), "");
    expect(detectPackageManager(child, dir)).toBe("bun");
  });

  it("reads Node version files", () => {
    expect(nodeVersionRequest(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, ".nvmrc"), "20.11.0\n");
    expect(nodeVersionRequest(dir)).toEqual({ version: "20.11.0", source: ".nvmrc" });
  });

  it("knows when node_modules is missing", () => {
    expect(needsInstall(dir, { dependencies: { vite: "1" } })).toBe(true);
    expect(needsInstall(dir, { scripts: { dev: "node x" } })).toBe(false);
    fs.mkdirSync(path.join(dir, "node_modules"));
    expect(needsInstall(dir, { dependencies: { vite: "1" } })).toBe(false);
  });
});

describe("command building", () => {
  const base = { framework: "vite" as const, port: 4101, portFlag: true, script: "dev" };

  it("appends framework port flags with -- for npm only", () => {
    expect(buildCommand({ ...base, packageManager: "npm" })).toBe("npm run dev -- --port 4101 --strictPort");
    expect(buildCommand({ ...base, packageManager: "pnpm" })).toBe("pnpm run dev --port 4101 --strictPort");
    expect(buildCommand({ ...base, packageManager: "bun", framework: "next" })).toBe("bun run dev -p 4101");
    expect(buildCommand({ ...base, packageManager: "npm", framework: "express" })).toBe("npm run dev");
  });

  it("respects portFlag: false and custom commands", () => {
    expect(buildCommand({ ...base, packageManager: "yarn", portFlag: false })).toBe("yarn run dev");
    expect(buildCommand({ ...base, packageManager: "npm", command: "make serve" })).toBe("make serve");
    expect(buildCommand({ ...base, packageManager: "npm", script: null })).toBeNull();
  });

  it("quotes odd script names", () => {
    expect(buildCommand({ ...base, packageManager: "npm", framework: "unknown", script: "dev:all it's" })).toBe(
      `npm run 'dev:all it'\\''s'`,
    );
    expect(shq("plain-word")).toBe("plain-word");
    expect(portFlags("astro", 1)).toEqual(["--port", "1"]);
  });

  it("wraps for Node version managers", () => {
    const none = { fnm: false, volta: false, nvm: null };
    expect(wrapNodeVersion("npm run dev", "20", "auto", { ...none, fnm: true }).command).toBe("fnm exec --using=20 -- npm run dev");
    expect(wrapNodeVersion("npm run dev", "20", "auto", { ...none, volta: true }).command).toBe("npm run dev");
    expect(wrapNodeVersion("npm run dev", "20", "auto", { ...none, nvm: "/h/.nvm/nvm.sh" }).command).toBe(
      ". /h/.nvm/nvm.sh >/dev/null && nvm exec --silent 20 npm run dev",
    );
    expect(wrapNodeVersion("npm run dev", null, "auto", { ...none, fnm: true }).command).toBe("npm run dev");
    expect(wrapNodeVersion("npm run dev", "20", "none", { ...none, fnm: true }).command).toBe("npm run dev");
  });

  it("picks a version manager and knows how it installs Node", () => {
    const none = { fnm: false, volta: false, nvm: null };
    const nvm = { ...none, nvm: "/h/.nvm/nvm.sh" };
    expect(pickManager("auto", { ...nvm, fnm: true })).toBe("fnm");
    expect(pickManager("auto", { ...nvm, volta: true })).toBe("volta");
    expect(pickManager("auto", nvm)).toBe("nvm");
    expect(pickManager("nvm", none)).toBe("none");
    expect(pickManager("none", nvm)).toBe("none");
    expect(nodeInstallCommand("22", "nvm", nvm)).toBe(". /h/.nvm/nvm.sh >/dev/null && nvm install 22");
    expect(nodeInstallCommand("22", "fnm", none)).toBe("fnm install 22");
    expect(nodeInstallCommand("22", "volta", none)).toBeNull();
  });

  it("matches requested Node versions against installed ones", () => {
    const installed = ["v20.18.0", "v22.11.0"];
    expect(nodeVersionInstalled("22", installed)).toBe(true);
    expect(nodeVersionInstalled("v22.11", installed)).toBe(true);
    expect(nodeVersionInstalled("22.11.0", installed)).toBe(true);
    expect(nodeVersionInstalled("2", installed)).toBe(false);
    expect(nodeVersionInstalled("24", installed)).toBe(false);
    expect(nodeVersionInstalled("22.12", installed)).toBe(false);
    expect(nodeVersionInstalled("lts/*", installed)).toBeNull();
    expect(nodeVersionInstalled(">=20", installed)).toBeNull();
  });

  it("lists versions nvm has installed", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-nvm-"));
    fs.mkdirSync(path.join(dir, "versions/node/v20.18.0"), { recursive: true });
    fs.writeFileSync(path.join(dir, "nvm.sh"), "");
    const tools = { fnm: false, volta: false, nvm: path.join(dir, "nvm.sh") };
    expect(installedNodeVersions("nvm", tools)).toEqual(["v20.18.0"]);
    expect(installedNodeVersions("volta", tools)).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("finds ports printed in logs", () => {
    expect(portFromLogLine("  \x1b[32m➜\x1b[39m  Local:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m")).toBe(5173);
    expect(portFromLogLine("ready - started server on 0.0.0.0:3000, url: http://127.0.0.1:3000")).toBe(3000);
    expect(portFromLogLine("listening on http://[::1]:8080")).toBe(8080);
    expect(portFromLogLine("compiled successfully")).toBeNull();
    expect(stripAnsi("\x1b[31mred\x1b[0m")).toBe("red");
  });
});

describe("environment cleaning", () => {
  it("drops process-manager-injected lowercase vars but keeps proxies", () => {
    const env = cleanEnv({ PATH: "/bin", pm_id: "3", name: "groundcontrol-core", status: "online", https_proxy: "x", PM2_USAGE: "1", HOME: "/h" });
    expect(env).toEqual({ PATH: "/bin", https_proxy: "x", HOME: "/h" });
  });
});

describe("Caddy config", () => {
  const input = {
    tld: "localhost",
    https: true,
    httpPort: 80,
    httpsPort: 443,
    apiPort: 7777,
    accessLog: "/state/access.log",
    dataDir: "/cfg/caddy",
    routes: [
      { id: "blog", hosts: ["blog.localhost"], upstream: { host: "127.0.0.1", port: 4101 }, preserveHost: true, wake: true },
      { id: "api", hosts: ["api.localhost", "backend.localhost"], upstream: { host: "::1", port: 4102 }, preserveHost: false, wake: true },
      { id: "docs", hosts: ["docs.localhost"], upstream: null, preserveHost: true, wake: true },
      { id: "old", hosts: ["old.localhost"], upstream: null, preserveHost: true, wake: false },
    ],
  };

  it("matches the snapshot", () => {
    expect(buildCaddyConfig(input)).toMatchSnapshot();
  });

  it("routes running projects to their upstream and stopped ones to the wake endpoint", () => {
    const cfg = buildCaddyConfig(input) as any;
    const routes = cfg.apps.http.servers.groundcontrol.routes.filter((r: any) => r.match?.[0]?.host);
    expect(routes[0].match[0].host).toEqual(["groundcontrol.localhost"]);
    const api = routes.find((r: any) => r.match[0].host.includes("api.localhost"));
    expect(api.handle[0].upstreams[0].dial).toBe("[::1]:4102");
    expect(api.handle[0].headers.request.set.Host).toEqual(["[::1]:4102"]);
    const docs = routes.find((r: any) => r.match[0].host.includes("docs.localhost"));
    expect(docs.handle[0]).toEqual({ handler: "rewrite", uri: "/wake/docs{http.request.uri}" });
    const old = routes.find((r: any) => r.match[0].host.includes("old.localhost"));
    expect(old.handle[0].handler).toBe("static_response");
    expect(cfg.apps.tls.automation.policies[0].subjects).toContain("backend.localhost");
    expect(cfg.apps.pki.certificate_authorities.local.install_trust).toBe(false);
  });

  it("refuses non-loopback clients, locks the admin API and keeps the dashboard out of the access log", () => {
    const cfg = buildCaddyConfig(input) as any;
    const servers = cfg.apps.http.servers;
    for (const srv of [servers.groundcontrol, servers["groundcontrol-redirect"]]) {
      expect(srv.routes[0]).toEqual({
        match: [{ not: [{ remote_ip: { ranges: ["127.0.0.0/8", "::1/128"] } }] }],
        handle: [{ handler: "static_response", abort: true }],
        terminal: true,
      });
    }
    expect(servers.groundcontrol.automatic_https).toEqual({ disable_redirects: true, skip_certificates: ["*.localhost"] });
    expect(servers.groundcontrol.routes[1].match[0].remote_ip.ranges).toContain("127.0.0.0/8");
    expect(servers.groundcontrol.logs.skip_hosts).toEqual(["groundcontrol.localhost"]);
    expect(cfg.admin.enforce_origin).toBe(true);
  });

  it("disables automatic HTTPS in http mode", () => {
    const cfg = buildCaddyConfig({ ...input, https: false, httpPort: 8080 }) as any;
    expect(cfg.apps.http.servers.groundcontrol.listen).toEqual([":8080"]);
    expect(cfg.apps.http.servers.groundcontrol.automatic_https).toEqual({ disable: true });
    expect(cfg.apps.tls).toBeUndefined();
  });
});

describe("ps snapshot", async () => {
  const { parseCpuTime, parsePs, treeOf } = await import("../src/proc.js");
  it("parses macOS and Linux cputime formats", () => {
    expect(parseCpuTime("0:02.60")).toBeCloseTo(2.6);
    expect(parseCpuTime("1:02:03.50")).toBeCloseTo(3723.5);
    expect(parseCpuTime("00:00:07")).toBe(7);
    expect(parseCpuTime("2-01:00:00")).toBe(2 * 86400 + 3600);
  });
  it("builds process trees", () => {
    const rows = parsePs(["  1     0  1000 0:01.00", " 10     1  2000 0:00.50", " 11    10  3000 0:00.10", " 12    10   100 0:00.00", " 20     1    50 0:00.00"].join("\n"));
    expect(rows.get(11)).toMatchObject({ pid: 11, ppid: 10, rss: 3000 * 1024, cpuTime: 0.1 });
    expect(treeOf(rows, 10).sort()).toEqual([10, 11, 12]);
    expect(treeOf(rows, 99)).toEqual([]);
  });
});

describe("monorepo child ids", () => {
  it("prefixes clashes with the monorepo root's id when given", () => {
    expect(uniqueId("/r/groundcontrol/packages/web", { name: "@groundcontrol/web" }, (id) => id === "web", "groundcontrol")).toBe("groundcontrol-web");
  });
});

describe("preferredId (naming with context)", async () => {
  const { preferredId, uniqueId } = await import("../src/project/detect.js");
  const root = "/Users/me/projects";
  it("keeps distinctive package names", () => {
    expect(preferredId({ dir: `${root}/beat-lab`, pkg: { name: "beatbox" }, scanRoot: root, soleInTopFolder: true })).toBe("beatbox");
    expect(preferredId({ dir: `${root}/weather/station-dashboard`, pkg: { name: "station-dashboard" }, scanRoot: root, soleInTopFolder: true })).toBe("station-dashboard");
  });
  it("names generic packages after their project folder", () => {
    expect(preferredId({ dir: `${root}/job-board/web`, pkg: { name: "web" }, scanRoot: root, soleInTopFolder: true })).toBe("job-board");
    expect(preferredId({ dir: `${root}/shop/apps/web`, pkg: { name: "web" }, scanRoot: root, soleInTopFolder: false })).toBe("shop-web");
    expect(preferredId({ dir: `${root}/blog`, pkg: { name: "my-app" }, scanRoot: root, soleInTopFolder: true })).toBe("blog");
    expect(preferredId({ dir: `${root}/web`, pkg: { name: "web" }, scanRoot: root, soleInTopFolder: true })).toBe("web");
  });
  it("prefixes workspace packages with their monorepo", () => {
    const monorepo = { dir: `${root}/local-project-manager`, id: "local-project-manager" };
    expect(preferredId({ dir: `${monorepo.dir}/packages/tray`, pkg: { name: "@groundcontrol/tray" }, scanRoot: root, monorepo })).toBe("groundcontrol-tray");
    expect(preferredId({ dir: `${monorepo.dir}/apps/web`, pkg: { name: "web" }, scanRoot: root, monorepo })).toBe("local-project-manager-web");
    expect(preferredId({ dir: `${monorepo.dir}/apps/storybook`, pkg: { name: "storybook" }, scanRoot: root, monorepo })).toBe("storybook");
  });
  it("never uses the reserved dashboard id", () => {
    expect(uniqueId("/x/local-project-manager", { name: "groundcontrol" }, () => false)).toBe("local-project-manager");
  });
});

describe("collapseRepeats", async () => {
  const { collapseRepeats } = await import("../src/runtime.js");
  it("collapses a repeated crash block", () => {
    const block = ["starting", "fatal: boom", "exit 1"];
    expect(collapseRepeats(["a", ...block, ...block, ...block, "z"])).toEqual(["a", ...block, "… (the 3 lines above repeated 3×)", "z"]);
    expect(collapseRepeats(["x", "y", "z"])).toEqual(["x", "y", "z"]);
  });
});

describe("iCloud offloaded-file detection", () => {
  it("matches the shell's and Node's forms of EDEADLK", async () => {
    const { ICLOUD_OFFLOADED_RE } = await import("../src/runtime.js");
    expect(ICLOUD_OFFLOADED_RE.test("sh: /x/node_modules/.bin/next: Resource deadlock avoided")).toBe(true);
    expect(ICLOUD_OFFLOADED_RE.test("Error: Unknown system error -11: Unknown system error -11, read")).toBe(true);
    expect(ICLOUD_OFFLOADED_RE.test("Error: Unknown system error -110")).toBe(false);
    expect(ICLOUD_OFFLOADED_RE.test("listen EADDRINUSE: address already in use")).toBe(false);
  });
});
