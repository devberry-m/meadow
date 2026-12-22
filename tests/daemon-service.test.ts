import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type CommandRunner,
  daemonServiceState,
  disableDaemonService,
  enableDaemonService,
  renderServiceUnit,
  serviceName
} from "../packages/cli/src/daemon-service.js";

describe("meadow daemon enable/disable (start at login)", () => {
  it("writes one unit per space that keeps the daemon running without an idle shutdown", () => {
    const unit = renderServiceUnit({ space: "priv", nodePath: "/opt/my node/bin/node", daemonBin: "/srv/100%/bin.js" });
    expect(serviceName("meadow")).toBe("meadowd.service");
    expect(serviceName("priv")).toBe("meadowd-priv.service");
    expect(unit).toContain("Description=Meadow daemon for the Meadow Priv Firefox container");
    // Paths with spaces are quoted and a literal % is doubled, as systemd requires.
    expect(unit).toContain('ExecStart="/opt/my node/bin/node" "/srv/100%%/bin.js" "--space" "priv" "--idle-timeout-sec" "0"');
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain("WantedBy=default.target");
  });

  it.runIf(process.platform === "linux")("enables, reports and removes the service through systemctl --user", async () => {
    const config = fs.mkdtempSync(path.join(os.tmpdir(), "meadow-svc-test-"));
    const env = { XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: "/run/user/test" };
    const calls: string[] = [];
    const run: CommandRunner = async (file, args) => {
      calls.push([file, ...args].join(" "));
      return { code: 0, stdout: args.includes("is-enabled") ? "enabled\n" : "", stderr: "" };
    };
    try {
      const unitPath = path.join(config, "systemd", "user", "meadowd.service");
      const on = await enableDaemonService({ space: "meadow", nodePath: "/usr/bin/node", daemonBin: "/x/bin.js", env, run });
      expect(on).toMatchObject({ ok: true, unitPath });
      expect(fs.readFileSync(unitPath, "utf8")).toContain('"--space" "meadow"');
      expect(calls).toEqual(["systemctl --user daemon-reload", "systemctl --user enable --now meadowd.service"]);
      expect(await daemonServiceState("meadow", env, run)).toBe("enabled");
      expect(await daemonServiceState("priv", env, run)).toBeUndefined();

      calls.length = 0;
      const off = await disableDaemonService({ space: "meadow", env, run });
      expect(off.ok).toBe(true);
      expect(fs.existsSync(unitPath)).toBe(false);
      expect(calls).toEqual(["systemctl --user disable --now meadowd.service", "systemctl --user daemon-reload"]);

      // A failing systemctl is reported, not swallowed.
      const failing: CommandRunner = async () => ({ code: 1, stdout: "", stderr: "Failed to connect to bus" });
      const bad = await enableDaemonService({ space: "meadow", nodePath: "/usr/bin/node", daemonBin: "/x/bin.js", env, run: failing });
      expect(bad.ok).toBe(false);
      expect(bad.message).toContain("Failed to connect to bus");
    } finally {
      fs.rmSync(config, { recursive: true, force: true });
    }
  });
});
