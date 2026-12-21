import { describe, expect, it } from "vitest";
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
