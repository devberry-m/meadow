import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FirefoxRdpClient } from "../packages/cli/src/firefox-rdp.js";
import {
  AUTOLOAD_PREFS,
  applyAutoloadPrefs,
  detectFirefox,
  hasAutoloadPrefs,
  installDesktopLauncher,
  launchFirefoxWithMeadow,
  removeAutoloadPrefs,
  removeDesktopLauncher,
  renderLauncherScript,
  resolveProfileDir,
  rewriteDesktopEntry,
  snapCanRead,
  socketPathFor,
  type FirefoxEnvironment
} from "../packages/cli/src/firefox-launcher.js";

const ADDON_ID = "meadow-cobrowsing@devberry-m.github.io";
// Unix socket paths are capped at ~100 bytes, so avoid deep sandbox temp directories.
const TMP_BASE = os.tmpdir().length < 40 ? os.tmpdir() : "/tmp";

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(TMP_BASE, "mdw-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function frame(obj: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(obj), "utf8");
  return Buffer.concat([Buffer.from(`${json.length}:`), json]);
}

interface FakeFirefox {
  server: net.Server;
  installs: string[];
  addons: { id: string; temporarilyInstalled: boolean }[];
  close: () => Promise<void>;
}

/** A stand-in for Firefox's DevTools server that speaks just enough RDP for Meadow. */
function startFakeFirefox(
  socketPath: string,
  opts: { failInstall?: boolean; splitChunks?: boolean } = {}
): Promise<FakeFirefox> {
  const installs: string[] = [];
  const addons: { id: string; temporarilyInstalled: boolean }[] = [];
  const sockets = new Set<net.Socket>();
  // Writes are chained so a packet split across two chunks is never interleaved with the next one.
  let writes: Promise<void> = Promise.resolve();
  const write = (socket: net.Socket, obj: unknown) => {
    const packet = frame(obj);
    writes = writes.then(
      () =>
        new Promise<void>((done) => {
          if (opts.splitChunks && packet.length > 6) {
            socket.write(packet.subarray(0, 5));
            setTimeout(() => {
              socket.write(packet.subarray(5));
              done();
            }, 5);
          } else {
            socket.write(packet);
            done();
          }
        })
    );
  };
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    write(socket, { from: "root", applicationType: "browser", traits: { note: "grüße" } });
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const sep = buf.indexOf(0x3a);
        if (sep < 0) return;
        const len = Number(buf.subarray(0, sep).toString());
        if (buf.length < sep + 1 + len) return;
        const msg = JSON.parse(buf.subarray(sep + 1, sep + 1 + len).toString("utf8")) as {
          to: string;
          type: string;
          addonPath?: string;
        };
        buf = buf.subarray(sep + 1 + len);
        if (msg.type === "getRoot") {
          write(socket, { from: "root", addonsActor: "conn0.addonsActor2" });
        } else if (msg.type === "listAddons") {
          // Real Firefox interleaves unsolicited events; the client must skip them.
          write(socket, { from: "root", type: "tabListChanged" });
          write(socket, { from: "root", addons });
        } else if (msg.type === "installTemporaryAddon") {
          if (opts.failInstall) {
            write(socket, { from: msg.to, error: "unknownError", message: "manifest.json is broken" });
            continue;
          }
          installs.push(msg.addonPath ?? "");
          if (!addons.some((a) => a.id === ADDON_ID)) {
            addons.push({ id: ADDON_ID, temporarilyInstalled: true });
          }
          write(socket, { from: msg.to, addon: { id: ADDON_ID, actor: false } });
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(socketPath, () =>
      resolve({
        server,
        installs,
        addons,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          })
      })
    );
  });
}

function makeExtensionDir(): string {
  const dir = path.join(tmp, "ext");
  fs.mkdirSync(dir);
  fs.writeFileSync(
    path.join(dir, "manifest.json"),
    JSON.stringify({ browser_specific_settings: { gecko: { id: ADDON_ID } } })
  );
  return dir;
}

function makeProfile(withPrefs = true): string {
  const dir = path.join(tmp, "abc.default");
  fs.mkdirSync(dir);
  if (withPrefs) applyAutoloadPrefs(dir);
  return dir;
}

function makeEnv(): FirefoxEnvironment {
  return {
    kind: "native",
    binary: "/usr/bin/firefox",
    profilesRoot: tmp,
    socketDir: path.join(tmp, "sock")
  };
}

describe("FirefoxRdpClient", () => {
  it("lists and installs add-ons, skipping events and reassembling split packets", async () => {
    const sock = path.join(tmp, "rdp.sock");
    const fake = await startFakeFirefox(sock, { splitChunks: true });
    const client = await FirefoxRdpClient.connect(sock);
    try {
      expect(await client.listAddons()).toEqual([]);
      expect(await client.installTemporaryAddon("/some/ext")).toEqual({ id: ADDON_ID });
      expect(await client.listAddons()).toEqual([
        { id: ADDON_ID, name: undefined, temporarilyInstalled: true }
      ]);
      expect(fake.installs).toEqual(["/some/ext"]);
    } finally {
      client.close();
      await fake.close();
    }
  });

  it("surfaces Firefox error replies and connection failures", async () => {
    const sock = path.join(tmp, "rdp.sock");
    const fake = await startFakeFirefox(sock, { failInstall: true });
    const client = await FirefoxRdpClient.connect(sock);
    await expect(client.installTemporaryAddon("/bad")).rejects.toThrow(/manifest\.json is broken/);
    client.close();
    await fake.close();
    await expect(FirefoxRdpClient.connect(path.join(tmp, "missing.sock"), 500)).rejects.toThrow();
  });
});

describe("profile discovery", () => {
  it("prefers the install default, then Default=1, then a sole profile", () => {
    for (const name of ["a.default", "b.dev", "c.other"]) fs.mkdirSync(path.join(tmp, name));
    const ini = (extra: string) =>
      fs.writeFileSync(
        path.join(tmp, "profiles.ini"),
        `[General]\nVersion=2\n\n[Profile0]\nName=a\nIsRelative=1\nPath=a.default\nDefault=1\n\n[Profile1]\nName=b\nIsRelative=1\nPath=b.dev\n${extra}`
      );
    ini("");
    expect(resolveProfileDir(tmp)).toBe(path.join(tmp, "a.default"));
    ini("\n[InstallABCDEF]\nDefault=b.dev\nLocked=1\n");
    expect(resolveProfileDir(tmp)).toBe(path.join(tmp, "b.dev"));
    expect(resolveProfileDir(tmp, path.join(tmp, "c.other"))).toBe(path.join(tmp, "c.other"));
    expect(() => resolveProfileDir(tmp, path.join(tmp, "nope"))).toThrow(/does not exist/);

    fs.writeFileSync(
      path.join(tmp, "profiles.ini"),
      "[Profile0]\nPath=a.default\nIsRelative=1\n\n[Profile1]\nPath=b.dev\nIsRelative=1\n"
    );
    expect(() => resolveProfileDir(tmp)).toThrow(/--profile/);
  });

  it("detects snap-wrapped Firefox and keeps its socket inside the snap's own data dir", () => {
    const wrapper = path.join(tmp, "firefox");
    fs.writeFileSync(wrapper, "#!/bin/sh\nexec /snap/bin/firefox \"$@\"\n", { mode: 0o755 });
    const snap = detectFirefox({ binary: wrapper, home: "/home/u", platform: "linux", env: {} });
    expect(snap.kind).toBe("snap");
    expect(snap.profilesRoot).toBe("/home/u/snap/firefox/common/.mozilla/firefox");
    expect(snap.socketDir).toBe("/home/u/snap/firefox/common/meadow");

    const real = path.join(tmp, "firefox-bin");
    fs.writeFileSync(real, "\x7fELF", { mode: 0o755 });
    const native = detectFirefox({
      binary: real,
      home: "/home/u",
      platform: "linux",
      env: {},
      configDir: path.join(tmp, "cfg")
    });
    expect(native.kind).toBe("native");
    expect(native.socketDir).toBe(path.join(tmp, "cfg", "firefox"));

    expect(() => detectFirefox({ binary: real, platform: "win32" })).toThrow(/Windows/);
    expect(snapCanRead("/home/u/ai/meadow/dist", "/home/u")).toBe(true);
    expect(snapCanRead("/home/u/.cache/meadow/dist", "/home/u")).toBe(false);
    expect(snapCanRead("/opt/meadow/dist", "/home/u")).toBe(false);
  });

  it("rejects socket paths too long for sockaddr_un", () => {
    const env = { ...makeEnv(), socketDir: path.join(tmp, "x".repeat(120)) };
    expect(() => socketPathFor(env, "/p/abc.default")).toThrow(/too long/);
    expect(socketPathFor(makeEnv(), "/p/we ird$name")).toBe(path.join(tmp, "sock", "we_ird_name.sock"));
  });
});

describe("user.js preference block", () => {
  it("is idempotent, preserves the user's own prefs, and can be removed again", () => {
    const profile = makeProfile(false);
    const userJs = path.join(profile, "user.js");
    const own = '// my fonts\nuser_pref("font.name.serif.x-western", "Red Hat Text");\n';
    fs.writeFileSync(userJs, own);

    expect(hasAutoloadPrefs(profile)).toBe(false);
    expect(applyAutoloadPrefs(profile)).toBe(true);
    expect(applyAutoloadPrefs(profile)).toBe(false);
    const text = fs.readFileSync(userJs, "utf8");
    expect(text.startsWith(own)).toBe(true);
    for (const [name, value] of AUTOLOAD_PREFS) {
      expect(text).toContain(`user_pref("${name}", ${String(value)});`);
    }
    expect(text.match(/>>> meadow firefox autoload/g)).toHaveLength(1);
    expect(hasAutoloadPrefs(profile)).toBe(true);

    // Firefox copies user.js values into prefs.js; unsetup resets them while Firefox is closed.
    fs.writeFileSync(
      path.join(profile, "prefs.js"),
      'user_pref("browser.startup.page", 3);\nuser_pref("devtools.chrome.enabled", true);\nuser_pref("devtools.debugger.prompt-connection", false);\nuser_pref("devtools.debugger.remote-enabled", true);\n'
    );
    const removed = removeAutoloadPrefs(profile);
    expect(removed.userJsChanged).toBe(true);
    expect(fs.readFileSync(userJs, "utf8")).toBe(own);
    if (process.platform === "linux") {
      expect(removed.prefsJsCleaned).toBe(true);
      expect(fs.readFileSync(path.join(profile, "prefs.js"), "utf8")).toBe(
        'user_pref("browser.startup.page", 3);\n'
      );
      expect(hasAutoloadPrefs(profile)).toBe(false);
    }
    expect(removeAutoloadPrefs(profile).userJsChanged).toBe(false);
  });

  it("leaves prefs.js alone while Firefox holds the profile lock", () => {
    if (process.platform !== "linux") return;
    const profile = makeProfile();
    fs.symlinkSync(`127.0.1.1:+${process.pid}`, path.join(profile, "lock"));
    const prefs = 'user_pref("devtools.chrome.enabled", true);\n';
    fs.writeFileSync(path.join(profile, "prefs.js"), prefs);
    const removed = removeAutoloadPrefs(profile);
    expect(removed).toMatchObject({ userJsChanged: true, prefsJsCleaned: false, firefoxRunning: true });
    expect(fs.readFileSync(path.join(profile, "prefs.js"), "utf8")).toBe(prefs);
  });
});

const SNAP_ENTRY = `[Desktop Entry]
Version=1.0
Type=Application
Exec=/snap/bin/firefox %u
Icon=/snap/firefox/current/default256.png
StartupWMClass=firefox_firefox
Actions=new-window;open-profile-manager;
Name=Firefox

[Desktop Action new-window]
Exec=env BAMF_DESKTOP_FILE_HINT=/x.desktop /snap/bin/firefox --new-window %u
Name=New Window

[Desktop Action open-profile-manager]
Exec=/snap/bin/firefox --ProfileManager
Name=Open Profile Manager
`;

describe("desktop launcher", () => {
  const command = ["/opt/node dir/bin/node", "/home/u/meadow/bin.js", "firefox", "launch", "--notify"];

  it("routes every Firefox Exec line through the launcher and keeps the original arguments", () => {
    const out = rewriteDesktopEntry(SNAP_ENTRY, "/home/u/my data/meadow/firefox-launcher");
    const execs = out.split("\n").filter((l) => l.startsWith("Exec="));
    const prefix = 'Exec="/home/u/my data/meadow/firefox-launcher"';
    expect(execs).toEqual([`${prefix} %u`, `${prefix} --new-window %u`, `${prefix} --ProfileManager`]);
    expect(out).toContain("[Desktop Entry]\nX-Meadow-Managed=true\n");
    expect(out).toContain("StartupWMClass=firefox_firefox");
    expect(out.match(/X-Meadow-Managed/g)).toHaveLength(1);
  });

  it("never overwrites or deletes a desktop entry it did not write", () => {
    const source = path.join(tmp, "firefox_firefox.desktop");
    fs.writeFileSync(source, SNAP_ENTRY);
    const env = { XDG_DATA_HOME: path.join(tmp, "data") };
    const opts = { firefox: makeEnv(), launcherCommand: command, sourceEntry: source, env, home: tmp };
    const dest = path.join(tmp, "data", "applications", "firefox_firefox.desktop");

    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, "[Desktop Entry]\nExec=my-own-wrapper\n");
    expect(() => installDesktopLauncher(opts)).toThrow(/not created by Meadow/);
    expect(removeDesktopLauncher(env, tmp)).toEqual([]);
    expect(fs.existsSync(dest)).toBe(true);

    expect(installDesktopLauncher({ ...opts, force: true })).toBe(dest);
    expect(installDesktopLauncher(opts)).toBe(dest); // refreshing a managed entry is fine
    const script = path.join(tmp, "data", "meadow", "firefox-launcher");
    expect(fs.readFileSync(dest, "utf8")).toContain(`Exec=${script} %u`);
    expect(fs.statSync(script).mode & 0o111).not.toBe(0);
    expect(() => installDesktopLauncher({ ...opts, sourceEntry: dest })).toThrow(/already a Meadow-managed/);
    expect(removeDesktopLauncher(env, tmp)).toEqual([dest, script]);
    expect(fs.existsSync(dest)).toBe(false);
  });

  it("falls back to plain Firefox when the Meadow CLI is missing or fails before starting it", () => {
    const fakeFirefox = path.join(tmp, "firefox");
    const marker = path.join(tmp, "started");
    fs.writeFileSync(fakeFirefox, `#!/bin/sh\necho "$@" >> '${marker}'\n`, { mode: 0o755 });
    const failing = path.join(tmp, "failing-cli");
    fs.writeFileSync(failing, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const working = path.join(tmp, "working-cli");
    fs.writeFileSync(working, `#!/bin/sh\necho "cli $@" >> '${marker}'\nexit 0\n`, { mode: 0o755 });

    const run = (program: string) => {
      const script = path.join(tmp, "launcher");
      fs.writeFileSync(script, renderLauncherScript([program, "it's", "launch"], fakeFirefox), {
        mode: 0o755
      });
      fs.rmSync(marker, { force: true });
      execFileSync(script, ["--new-window", "https://example.com/?a=b c"]);
      return fs.readFileSync(marker, "utf8").trim();
    };
    expect(run(working)).toBe("cli it's launch -- --new-window https://example.com/?a=b c");
    expect(run(failing)).toBe("--new-window https://example.com/?a=b c");
    expect(run(path.join(tmp, "gone"))).toBe("--new-window https://example.com/?a=b c");
  });
});

describe("launchFirefoxWithMeadow", () => {
  it("starts Firefox with a private Unix-socket debugger, loads the add-on once, and reloads on demand", async () => {
    const firefox = makeEnv();
    const profileDir = makeProfile();
    const extensionPath = makeExtensionDir();
    const spawns: string[][] = [];
    let fake: FakeFirefox | undefined;
    const spawnFirefox = (_binary: string, args: string[]) => {
      spawns.push(args);
      const idx = args.indexOf("--start-debugger-server");
      if (idx >= 0) {
        setTimeout(() => {
          void startFakeFirefox(args[idx + 1]!).then((f) => {
            fake = f;
          });
        }, 150);
      }
      return { exited: new Promise<void>(() => undefined) };
    };
    const base = { firefox, profileDir, extensionPath, spawnFirefox, timeoutMs: 5000 };

    try {
      expect(await launchFirefoxWithMeadow({ ...base, firefoxArgs: ["https://example.com/"] })).toBe(
        "installed"
      );
      const sock = path.join(firefox.socketDir, "abc.default.sock");
      expect(spawns).toEqual([["--start-debugger-server", sock, "https://example.com/"]]);
      expect(fs.statSync(firefox.socketDir).mode & 0o777).toBe(0o700);
      expect(fake!.installs).toEqual([extensionPath]);

      // Second start attaches to the live socket: nothing to install, nothing spawned.
      expect(await launchFirefoxWithMeadow(base)).toBe("already-loaded");
      expect(spawns).toHaveLength(1);
      // …but arguments (or a desktop-launcher click) are still handed to the running Firefox.
      expect(await launchFirefoxWithMeadow({ ...base, firefoxArgs: ["--new-window"] })).toBe(
        "already-loaded"
      );
      expect(await launchFirefoxWithMeadow({ ...base, alwaysForward: true })).toBe("already-loaded");
      expect(spawns.slice(1)).toEqual([["--new-window"], []]);

      expect(await launchFirefoxWithMeadow({ ...base, forceReload: true })).toBe("reloaded");
      expect(fake!.installs).toHaveLength(2);

      // A restarted Firefox comes back without the temporary add-on: the next run reinstalls it.
      fake!.addons.length = 0;
      expect(await launchFirefoxWithMeadow(base)).toBe("installed");
    } finally {
      await fake?.close();
    }
  });

  it("refuses to start an unprepared profile and passes --profile for explicit ones", async () => {
    const firefox = makeEnv();
    const profileDir = makeProfile(false);
    const extensionPath = makeExtensionDir();
    const spawns: string[][] = [];
    const spawnFirefox = (_b: string, args: string[]) => {
      spawns.push(args);
      return { exited: Promise.resolve() };
    };
    await expect(
      launchFirefoxWithMeadow({ firefox, profileDir, extensionPath, spawnFirefox })
    ).rejects.toThrow(/meadow firefox setup/);
    expect(spawns).toEqual([]);

    // The spawned process exits without ever opening the socket (handoff to an existing Firefox).
    applyAutoloadPrefs(profileDir);
    const logs: string[] = [];
    expect(
      await launchFirefoxWithMeadow({
        firefox,
        profileDir,
        explicitProfile: true,
        extensionPath,
        spawnFirefox,
        handoffGraceMs: 50,
        log: (l) => logs.push(l)
      })
    ).toBe("no-debugger");
    expect(spawns[0]!.slice(2)).toEqual(["--profile", profileDir]);
    expect(logs.join("\n")).toMatch(/already-running instance/);
  });

  it("does not try to attach when Firefox is already running without the socket", async () => {
    if (process.platform !== "linux") return;
    const firefox = makeEnv();
    const profileDir = makeProfile();
    fs.symlinkSync(`127.0.1.1:+${process.pid}`, path.join(profileDir, "lock"));
    const spawns: string[][] = [];
    const logs: string[] = [];
    const outcome = await launchFirefoxWithMeadow({
      firefox,
      profileDir,
      extensionPath: makeExtensionDir(),
      firefoxArgs: ["https://example.com/"],
      spawnFirefox: (_b, args) => {
        spawns.push(args);
        return { exited: Promise.resolve() };
      },
      log: (l) => logs.push(l)
    });
    expect(outcome).toBe("no-debugger");
    expect(spawns).toEqual([["https://example.com/"]]); // the URL still opens; no debugger flag
    expect(logs[0]).toMatch(/Quit Firefox completely/);
  });
});
