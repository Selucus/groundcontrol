import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isDevdockPm2Name, migratePm2, pm2EraDetected } from "../src/migrate.js";
import { launchdPlist, serviceMode, systemdUnit } from "../src/service.js";

describe("core service definitions", () => {
  it("uses pidfile mode for private instances (sandbox, tests) and when forced", () => {
    expect(serviceMode({ GROUNDCONTROL_STATE_DIR: "/tmp/x" })).toBe("pidfile");
    expect(serviceMode({ GROUNDCONTROL_CONFIG_DIR: "/tmp/x" })).toBe("pidfile");
    expect(serviceMode({ GROUNDCONTROL_SERVICE: "pidfile" })).toBe("pidfile");
    expect(serviceMode({ GROUNDCONTROL_STATE_DIR: "/tmp/x", GROUNDCONTROL_SERVICE: "launchd" })).toBe("launchd");
  });

  it("writes a LaunchAgent that restarts on crash and never takes dev servers down with core", () => {
    const plist = launchdPlist({ node: "/opt/homebrew/bin/node", daemon: "/a&b/daemon.js", outFile: "/l/core.out.log", home: "/Users/u", env: { PATH: "/bin:/usr/bin" } });
    expect(plist).toContain("<key>AbandonProcessGroup</key>\n  <true/>");
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
    expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(plist).toContain("<string>/a&amp;b/daemon.js</string>");
    expect(plist).toContain("<key>PATH</key>");
    expect(plist).toContain("<key>ProcessType</key>\n  <string>Interactive</string>");
  });

  it("writes a systemd user unit that only kills core itself", () => {
    const unit = systemdUnit({ node: "/usr/bin/node", daemon: "/opt/dd/daemon.js", outFile: "/l/core.out.log", env: { PATH: "/bin" } });
    expect(unit).toContain("KillMode=process");
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain('ExecStart="/usr/bin/node" "/opt/dd/daemon.js"');
    expect(unit).toContain('Environment="PATH=/bin"');
    expect(unit).toContain("WantedBy=default.target");
  });
});

describe("migrate-pm2 (PM2 daemon not running)", () => {
  const prev = process.env.PM2_HOME;
  afterEach(() => {
    if (prev === undefined) delete process.env.PM2_HOME;
    else process.env.PM2_HOME = prev;
  });

  it("removes only Devdock's entries from PM2's saved list", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ddpm-"));
    process.env.PM2_HOME = home;
    const dump = [
      { name: "devdock-core", pm2_env: { status: "online" } },
      { name: "devdock-caddy", pm2_env: { status: "online" } },
      { name: "dd:blog", pm2_env: { status: "online" } },
      { name: "dd:old", pm2_env: { status: "stopped" } },
      { name: "ddjob:install:blog", pm2_env: { status: "stopped" } },
      { name: "my-bot", pm2_env: { status: "online" } },
    ];
    fs.writeFileSync(path.join(home, "dump.pm2"), JSON.stringify(dump));
    expect(pm2EraDetected(home)).toBe(true);
    const r = await migratePm2({ startCore: false });
    expect(r.removed.sort()).toEqual(["dd:blog", "dd:old", "ddjob:install:blog", "devdock-caddy", "devdock-core"]);
    expect(r.kept).toEqual(["my-bot"]);
    const left = JSON.parse(fs.readFileSync(path.join(home, "dump.pm2"), "utf8")) as { name: string }[];
    expect(left.map((p) => p.name)).toEqual(["my-bot"]);
    expect(fs.existsSync(path.join(home, "dump.pm2.devdock-backup"))).toBe(true);
    expect(pm2EraDetected(home)).toBe(false);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("recognises Devdock's PM2 names only", () => {
    for (const n of ["devdock-core", "devdock-caddy", "dd:x", "ddjob:install:x"]) expect(isDevdockPm2Name(n)).toBe(true);
    for (const n of ["pm2-logrotate", "api", "devdock", "my-dd:x"]) expect(isDevdockPm2Name(n)).toBe(false);
  });
});
