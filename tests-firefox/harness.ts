import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DaemonClient, MeadowDaemon } from "@meadow-cobrowsing/daemon";
import {
  applyAutoloadPrefs,
  detectFirefox,
  launchFirefoxWithMeadow,
  socketPathFor,
  type FirefoxEnvironment
} from "../packages/cli/src/firefox-launcher.js";
import { makePatternPng } from "./png.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const extensionPkg = path.join(repoRoot, "packages", "extension");
const fixturesDir = path.join(here, "fixtures");

const QUIET_PREFS = `
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("browser.aboutwelcome.enabled", false);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("startup.homepage_welcome_url", "about:blank");
user_pref("startup.homepage_welcome_url.additional", "");
user_pref("browser.startup.page", 0);
user_pref("datareporting.policy.dataSubmissionEnabled", false);
user_pref("datareporting.healthreport.uploadEnabled", false);
user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);
user_pref("app.update.auto", false);
user_pref("extensions.update.enabled", false);
user_pref("media.autoplay.default", 0);
user_pref("media.block-autoplay-until-in-foreground", false);
`;

export interface FirefoxHarness {
  client: DaemonClient;
  daemon: MeadowDaemon;
  /** Base URL of the fixture server, e.g. http://127.0.0.1:41234 */
  baseUrl: string;
  /** Opens a fixture page (path relative to the fixture server) in a new Meadow tab. */
  open(pagePath: string): Promise<number>;
  /** Present when started with `{ priv: true }`: the second space's own daemon and client. */
  privClient?: DaemonClient;
  privDaemon?: MeadowDaemon;
  /** The throwaway Firefox profile (e.g. to read containers.json). */
  profileDir: string;
  stop(): Promise<void>;
}

export function findFirefoxForTests(): FirefoxEnvironment | undefined {
  try {
    return detectFirefox({ binary: process.env.MEADOW_FIREFOX_BIN });
  } catch {
    return undefined;
  }
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8"
};

function startFixtureServer(): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    // /img/<seed>.png?w=..&h=.. → deterministic pattern image
    const img = /^\/img\/(\d+)\.png$/.exec(url.pathname);
    if (img) {
      const w = Math.min(2000, Number(url.searchParams.get("w") ?? 400));
      const h = Math.min(2000, Number(url.searchParams.get("h") ?? 300));
      res.writeHead(200, { "content-type": "image/png", "cache-control": "max-age=3600" });
      res.end(makePatternPng(Number(img[1]), w, h));
      return;
    }
    const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const file = path.join(fixturesDir, path.normalize(rel));
    if (!file.startsWith(fixturesDir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": CONTENT_TYPES[path.extname(file)] ?? "application/octet-stream" });
    res.end(fs.readFileSync(file));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${address.port}` });
    });
  });
}

function firefoxPid(profileDir: string): number | undefined {
  try {
    const m = /:\+?(\d+)$/.exec(fs.readlinkSync(path.join(profileDir, "lock")));
    return m ? Number(m[1]) : undefined;
  } catch {
    return undefined;
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function startFirefoxHarness(
  firefox: FirefoxEnvironment,
  options: { priv?: boolean } = {}
): Promise<FirefoxHarness> {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "meadow-e2e-cfg-"));
  const daemon = new MeadowDaemon({ port: 0, configDir, idleTimeoutMs: 0, space: "meadow" });
  const info = await daemon.start();
  const token = daemon.auth.getToken();

  // Optional second daemon for the second container, with its own token and config directory.
  const privConfigDir = options.priv ? fs.mkdtempSync(path.join(os.tmpdir(), "meadow-e2e-priv-")) : undefined;
  const privDaemon = privConfigDir
    ? new MeadowDaemon({ port: 0, configDir: privConfigDir, idleTimeoutMs: 0, space: "priv" })
    : undefined;
  const privInfo = privDaemon ? await privDaemon.start() : undefined;
  const privToken = privDaemon?.auth.getToken();

  // Test build of the extension with this run's pairing baked in (never the release dist/).
  execFileSync(process.execPath, [path.join(extensionPkg, "scripts", "build.mjs")], {
    cwd: extensionPkg,
    env: {
      ...process.env,
      MEADOW_EXT_OUTDIR: "dist-e2e",
      MEADOW_E2E_PAIRING: JSON.stringify({
        port: info.port,
        token,
        ...(privInfo ? { priv: { port: privInfo.port, token: privToken } } : {})
      })
    },
    stdio: "ignore"
  });

  // A snap-confined Firefox can only use profiles inside its own data directory.
  const profileBase =
    firefox.kind === "snap" ? path.join(path.dirname(firefox.socketDir), "meadow-e2e") : os.tmpdir();
  fs.mkdirSync(profileBase, { recursive: true });
  const profileDir = fs.mkdtempSync(path.join(profileBase, "p-"));
  fs.writeFileSync(path.join(profileDir, "user.js"), QUIET_PREFS);
  applyAutoloadPrefs(profileDir);

  const fixtures = await startFixtureServer();

  const client = new DaemonClient({ host: "127.0.0.1", port: info.port, token });
  const privClient =
    privInfo && privToken ? new DaemonClient({ host: "127.0.0.1", port: privInfo.port, token: privToken }) : undefined;

  const stop = async () => {
    const pid = firefoxPid(profileDir);
    if (pid) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // already gone
      }
      for (let i = 0; i < 40 && firefoxPid(profileDir) === pid; i++) {
        try {
          process.kill(pid, 0);
        } catch {
          break;
        }
        await sleep(250);
      }
    }
    await daemon.stop();
    await privDaemon?.stop();
    if (privConfigDir) fs.rmSync(privConfigDir, { recursive: true, force: true });
    await new Promise<void>((r) => fixtures.server.close(() => r()));
    fs.rmSync(socketPathFor(firefox, profileDir), { force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  };

  process.env.MOZ_HEADLESS_WIDTH = "1280";
  process.env.MOZ_HEADLESS_HEIGHT = "900";
  const headed = process.env.MEADOW_E2E_HEADED === "1";
  try {
    await launchFirefoxWithMeadow({
      firefox,
      profileDir,
      explicitProfile: true,
      extensionPath: path.join(extensionPkg, "dist-e2e"),
      firefoxArgs: [...(headed ? [] : ["--headless"]), "--no-remote", "about:blank"],
      timeoutMs: 60_000
    });

    const deadline = Date.now() + 45_000;
    for (;;) {
      const status = await client.getStatus();
      if (status.extensionConnected) break;
      if (Date.now() > deadline) throw new Error("Extension did not connect to the test daemon");
      await sleep(250);
    }

    if (privClient) {
      const privDeadline = Date.now() + 45_000;
      for (;;) {
        if ((await privClient.getStatus()).extensionConnected) break;
        if (Date.now() > privDeadline) throw new Error("Extension did not connect to the second test daemon");
        await sleep(250);
      }
    }
  } catch (err) {
    // Otherwise a failed start leaves a headless Firefox running.
    await stop();
    throw err;
  }

  return {
    client,
    daemon,
    privClient,
    privDaemon,
    profileDir,
    baseUrl: fixtures.baseUrl,
    async open(pagePath: string) {
      const res = await client.navigate({
        url: `${fixtures.baseUrl}/${pagePath.replace(/^\//, "")}`,
        active: true
      });
      const tabId = res.tab?.tabId;
      if (typeof tabId !== "number") throw new Error(`navigate returned no tab: ${JSON.stringify(res)}`);
      // Firefox's own startup tab can grab the foreground just after launch. A background tab has
      // its timers throttled to 1/s and its media paused, so make sure ours is the visible one.
      let stableChecks = 0;
      for (let attempt = 0; attempt < 40 && stableChecks < 3; attempt++) {
        const { tabs } = await client.tabsCommand({ action: "list" });
        if (tabs.find((t) => t.tabId === tabId)?.active) {
          stableChecks++;
        } else {
          stableChecks = 0;
          await client.tabsCommand({ action: "focus", tabId });
        }
        await sleep(150);
      }
      return tabId;
    },
    stop
  };
}
