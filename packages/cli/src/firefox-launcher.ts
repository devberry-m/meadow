import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getMeadowConfigDir } from "@meadow-cobrowsing/protocol/node";
import { FirefoxRdpClient } from "./firefox-rdp.js";

/**
 * `meadow firefox` — start Firefox with the Meadow add-on already loaded.
 *
 * Release builds of Firefox refuse to permanently install unsigned add-ons, so an unsigned local
 * build has to be loaded as a *temporary* add-on on every start. This module automates that:
 * Firefox is started with its DevTools server bound to a Unix domain socket inside a 0700
 * directory (never a TCP port), and the add-on is installed through that socket.
 */

export const DEFAULT_MEADOW_ADDON_ID = "meadow-cobrowsing@devberry-m.github.io";

/** All three are required: without any one of them Firefox either does not open the socket or blocks on a confirmation dialog. */
export const AUTOLOAD_PREFS: ReadonlyArray<readonly [string, boolean]> = [
  ["devtools.debugger.remote-enabled", true],
  ["devtools.chrome.enabled", true],
  ["devtools.debugger.prompt-connection", false]
];

const BLOCK_START = "// >>> meadow firefox autoload (managed by `meadow firefox setup`) >>>";
const BLOCK_END = "// <<< meadow firefox autoload <<<";
const DESKTOP_MARKER = "X-Meadow-Managed=true";
/** sockaddr_un.sun_path is 108 bytes on Linux and 104 on macOS, including the trailing NUL. */
const MAX_SOCKET_PATH_BYTES = 100;

export interface FirefoxEnvironment {
  kind: "snap" | "native";
  binary: string;
  profilesRoot: string;
  socketDir: string;
}

export interface DetectOptions {
  binary?: string;
  configDir?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

// ───────────────────────────── Firefox & profile discovery ─────────────────────────────

export function detectFirefox(opts: DetectOptions = {}): FirefoxEnvironment {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();

  if (platform === "win32") {
    throw new Error(
      "`meadow firefox` needs Unix domain sockets, which Firefox's debugger does not offer on Windows. Load the add-on from about:debugging or install a signed build."
    );
  }

  const binary = opts.binary ? path.resolve(opts.binary) : findFirefoxBinary(platform, env);
  if (!binary) {
    throw new Error("Could not find a `firefox` executable on PATH. Pass --firefox-bin <path>.");
  }

  if (platform === "darwin") {
    return {
      kind: "native",
      binary,
      profilesRoot: path.join(home, "Library", "Application Support", "Firefox"),
      socketDir: path.join(getMeadowConfigDir(opts.configDir), "firefox")
    };
  }

  if (isSnapFirefox(binary)) {
    // A snap-confined Firefox can only create the socket inside its own data directory.
    const snapCommon = path.join(home, "snap", "firefox", "common");
    return {
      kind: "snap",
      binary,
      profilesRoot: path.join(snapCommon, ".mozilla", "firefox"),
      socketDir: path.join(snapCommon, "meadow")
    };
  }

  const xdgConfig = env.XDG_CONFIG_HOME || path.join(home, ".config");
  const candidates = [path.join(home, ".mozilla", "firefox"), path.join(xdgConfig, "mozilla", "firefox")];
  const profilesRoot =
    candidates.find((dir) => fs.existsSync(path.join(dir, "profiles.ini"))) ?? candidates[0]!;
  return {
    kind: "native",
    binary,
    profilesRoot,
    socketDir: path.join(getMeadowConfigDir(opts.configDir), "firefox")
  };
}

function findFirefoxBinary(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | undefined {
  if (platform === "darwin") {
    const app = "/Applications/Firefox.app/Contents/MacOS/firefox";
    if (fs.existsSync(app)) return app;
  }
  const dirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const name of ["firefox", "firefox-esr"]) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return undefined;
}

function isSnapFirefox(binary: string): boolean {
  if (binary.startsWith("/snap/")) return true;
  try {
    if (path.basename(fs.realpathSync(binary)) === "snap") return true;
    // Ubuntu's transitional /usr/bin/firefox is a small shell script that execs the snap.
    const stat = fs.statSync(binary);
    if (stat.isFile() && stat.size < 64 * 1024) {
      return fs.readFileSync(binary, "utf8").includes("/snap/bin/firefox");
    }
  } catch {
    // unreadable binary: assume a native install
  }
  return false;
}

export function parseIni(text: string): Map<string, Record<string, string>> {
  const sections = new Map<string, Record<string, string>>();
  let current: Record<string, string> | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";") || line.startsWith("#")) continue;
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      current = {};
      sections.set(header[1]!, current);
      continue;
    }
    const eq = line.indexOf("=");
    if (eq > 0 && current) {
      current[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
  }
  return sections;
}

/** Resolves the profile Firefox opens by default (or validates an explicit `--profile`). */
export function resolveProfileDir(profilesRoot: string, explicit?: string): string {
  if (explicit) {
    const dir = path.resolve(explicit);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw new Error(`Firefox profile directory does not exist: ${dir}`);
    }
    return dir;
  }

  const iniPath = path.join(profilesRoot, "profiles.ini");
  if (!fs.existsSync(iniPath)) {
    throw new Error(
      `No Firefox profiles found (${iniPath} is missing). Start Firefox once, or pass --profile <dir>.`
    );
  }
  const sections = parseIni(fs.readFileSync(iniPath, "utf8"));
  const toAbs = (p: string, relative: boolean) => (relative ? path.join(profilesRoot, p) : p);

  // 1. The per-installation default ([Install<hash>] Default=<path>) wins, as it does in Firefox.
  const installDefaults = new Set<string>();
  for (const [name, values] of sections) {
    if (name.startsWith("Install") && values.Default) {
      installDefaults.add(toAbs(values.Default, !path.isAbsolute(values.Default)));
    }
  }
  if (installDefaults.size === 1) {
    return [...installDefaults][0]!;
  }

  // 2. Otherwise the profile flagged Default=1, or the only profile there is.
  const profiles: { dir: string; isDefault: boolean }[] = [];
  for (const [name, values] of sections) {
    if (/^Profile\d+$/.test(name) && values.Path) {
      profiles.push({
        dir: toAbs(values.Path, values.IsRelative !== "0"),
        isDefault: values.Default === "1"
      });
    }
  }
  const flagged = profiles.filter((p) => p.isDefault);
  if (flagged.length === 1) return flagged[0]!.dir;
  if (profiles.length === 1) return profiles[0]!.dir;

  throw new Error(
    `Could not tell which of ${profiles.length} Firefox profiles is the default. Pass --profile <dir>.`
  );
}

/**
 * Reads the profile lock (Linux/BSD: a `lock` symlink to `<ip>:+<pid>`).
 * Returns `undefined` when the platform gives no cheap answer (e.g. macOS fcntl locks).
 */
export function isFirefoxRunning(profileDir: string): boolean | undefined {
  let target: string;
  try {
    target = fs.readlinkSync(path.join(profileDir, "lock"));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" && process.platform === "linux"
      ? false
      : undefined;
  }
  const match = /:\+?(\d+)$/.exec(target);
  if (!match) return undefined;
  try {
    process.kill(Number(match[1]), 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function socketPathFor(env: FirefoxEnvironment, profileDir: string): string {
  const name = path.basename(profileDir).replace(/[^A-Za-z0-9._-]/g, "_") || "default";
  const socketPath = path.join(env.socketDir, `${name}.sock`);
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) {
    throw new Error(`Debugger socket path is too long for a Unix socket: ${socketPath}`);
  }
  return socketPath;
}

/** The socket Firefox creates is world-writable (0666); the 0700 directory is what protects it. */
function ensurePrivateSocketDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

// ───────────────────────────── user.js preference block ─────────────────────────────

function renderPrefBlock(): string {
  const lines = AUTOLOAD_PREFS.map(([name, value]) => `user_pref("${name}", ${String(value)});`);
  return [
    BLOCK_START,
    "// Lets `meadow firefox` load the Meadow add-on through a private Unix-socket debugger",
    "// connection when Firefox starts. Remove with `meadow firefox unsetup`.",
    ...lines,
    BLOCK_END
  ].join("\n");
}

function stripPrefBlock(text: string): string {
  const start = text.indexOf(BLOCK_START);
  if (start < 0) return text;
  const end = text.indexOf(BLOCK_END, start);
  if (end < 0) return text;
  const before = text.slice(0, start).replace(/\n+$/, "\n");
  const after = text.slice(end + BLOCK_END.length).replace(/^\n+/, "");
  return before + after;
}

function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.meadow-tmp-${process.pid}`;
  const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600;
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode });
  fs.renameSync(tmp, file);
}

/** Adds (or refreshes) the managed pref block in the profile's user.js. Returns true if the file changed. */
export function applyAutoloadPrefs(profileDir: string): boolean {
  const file = path.join(profileDir, "user.js");
  const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const base = stripPrefBlock(existing);
  const separator = base.length === 0 ? "" : base.endsWith("\n") ? "\n" : "\n\n";
  const next = `${base}${separator}${renderPrefBlock()}\n`;
  if (next === existing) return false;
  writeFileAtomic(file, next);
  return true;
}

/**
 * Removes the managed block. Firefox copies user.js values into prefs.js, so when Firefox is not
 * running the three prefs are stripped from prefs.js as well (restoring Firefox's defaults).
 */
export function removeAutoloadPrefs(profileDir: string): {
  userJsChanged: boolean;
  prefsJsCleaned: boolean;
  firefoxRunning: boolean | undefined;
} {
  const file = path.join(profileDir, "user.js");
  let userJsChanged = false;
  if (fs.existsSync(file)) {
    const existing = fs.readFileSync(file, "utf8");
    const next = stripPrefBlock(existing);
    if (next !== existing) {
      writeFileAtomic(file, next);
      userJsChanged = true;
    }
  }

  let prefsJsCleaned = false;
  const prefsFile = path.join(profileDir, "prefs.js");
  if (isFirefoxRunning(profileDir) === false && fs.existsSync(prefsFile)) {
    const names = new Set(AUTOLOAD_PREFS.map(([name]) => name));
    const lines = fs.readFileSync(prefsFile, "utf8").split("\n");
    const kept = lines.filter((line) => {
      const m = /^user_pref\("([^"]+)"/.exec(line);
      return !(m && names.has(m[1]!));
    });
    if (kept.length !== lines.length) {
      writeFileAtomic(prefsFile, kept.join("\n"));
      prefsJsCleaned = true;
    }
  }
  return { userJsChanged, prefsJsCleaned, firefoxRunning: isFirefoxRunning(profileDir) };
}

/** True when user.js (or, failing that, prefs.js) already carries all three prefs with the needed values. */
export function hasAutoloadPrefs(profileDir: string): boolean {
  for (const name of ["user.js", "prefs.js"]) {
    const file = path.join(profileDir, name);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    const ok = AUTOLOAD_PREFS.every(([pref, value]) => {
      const re = new RegExp(
        `^\\s*user_pref\\("${pref.replace(/\./g, "\\.")}",\\s*${String(value)}\\s*\\);`,
        "m"
      );
      return re.test(text);
    });
    if (ok) return true;
  }
  return false;
}

// ───────────────────────────── Extension location ─────────────────────────────

export function resolveExtensionPath(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = explicit
    ? [path.resolve(explicit)]
    : [
        ...(env.MEADOW_EXTENSION_DIR ? [path.resolve(env.MEADOW_EXTENSION_DIR)] : []),
        // Monorepo checkout: packages/cli/{dist,src} → packages/extension/dist
        path.resolve(here, "..", "..", "extension", "dist")
      ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const stat = fs.statSync(candidate);
    if (stat.isDirectory() && fs.existsSync(path.join(candidate, "manifest.json"))) return candidate;
    if (stat.isFile() && /\.(xpi|zip)$/i.test(candidate)) return candidate;
  }
  throw new Error(
    explicit
      ? `Not a Meadow extension build (expected a folder with manifest.json, or an .xpi/.zip): ${explicit}`
      : "Could not find a built Meadow extension. Run `npm run build`, or pass --extension <dir-or-xpi>."
  );
}

export function readAddonId(extensionPath: string): string {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(extensionPath, "manifest.json"), "utf8")) as {
      browser_specific_settings?: { gecko?: { id?: unknown } };
      applications?: { gecko?: { id?: unknown } };
    };
    const id = manifest.browser_specific_settings?.gecko?.id ?? manifest.applications?.gecko?.id;
    if (typeof id === "string" && id.length > 0) return id;
  } catch {
    // packed archives and unreadable manifests fall back to the published ID
  }
  return DEFAULT_MEADOW_ADDON_ID;
}

/** A snap-confined Firefox can read the home directory, but not hidden top-level folders in it. */
export function snapCanRead(extensionPath: string, home: string = os.homedir()): boolean {
  const rel = path.relative(home, extensionPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return !rel.split(path.sep)[0]!.startsWith(".");
}

// ───────────────────────────── Launch & install ─────────────────────────────

export type AutoloadOutcome = "installed" | "reloaded" | "already-loaded" | "no-debugger";

export interface SpawnedFirefox {
  /** Resolves when the spawned launcher process exits (it exits early when it hands off to a running Firefox). */
  exited: Promise<void>;
}

export interface LaunchOptions {
  firefox: FirefoxEnvironment;
  profileDir: string;
  /** Pass `--profile <dir>` to Firefox (only when the user chose a non-default profile). */
  explicitProfile?: boolean;
  extensionPath: string;
  firefoxArgs?: string[];
  /** Hand off to the running Firefox even with no arguments (a bare `firefox` opens a new window). */
  alwaysForward?: boolean;
  forceReload?: boolean;
  timeoutMs?: number;
  /** How long to keep waiting for the socket after the spawned process has exited. */
  handoffGraceMs?: number;
  log?: (line: string) => void;
  spawnFirefox?: (binary: string, args: string[]) => SpawnedFirefox;
}

function defaultSpawnFirefox(binary: string, args: string[]): SpawnedFirefox {
  const child = spawn(binary, args, { detached: true, stdio: "ignore" });
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  child.unref();
  return { exited };
}

async function tryConnect(socketPath: string): Promise<FirefoxRdpClient | undefined> {
  if (!fs.existsSync(socketPath)) return undefined;
  try {
    return await FirefoxRdpClient.connect(socketPath, 3000);
  } catch {
    return undefined;
  }
}

async function ensureAddonLoaded(
  client: FirefoxRdpClient,
  extensionPath: string,
  forceReload: boolean
): Promise<AutoloadOutcome> {
  const addonId = readAddonId(extensionPath);
  const existing = (await client.listAddons()).find((a) => a.id === addonId);
  if (existing && !forceReload) return "already-loaded";
  await client.installTemporaryAddon(extensionPath);
  return existing ? "reloaded" : "installed";
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Starts Firefox (or attaches to one already started by this command) and makes sure the Meadow
 * add-on is loaded. Safe to run repeatedly.
 */
export async function launchFirefoxWithMeadow(opts: LaunchOptions): Promise<AutoloadOutcome> {
  const log = opts.log ?? (() => undefined);
  const spawnFirefox = opts.spawnFirefox ?? defaultSpawnFirefox;
  const firefoxArgs = opts.firefoxArgs ?? [];
  const profileArgs = opts.explicitProfile ? ["--profile", opts.profileDir] : [];
  const socketPath = socketPathFor(opts.firefox, opts.profileDir);
  const forward = () => {
    if (firefoxArgs.length > 0 || opts.alwaysForward) {
      spawnFirefox(opts.firefox.binary, [...profileArgs, ...firefoxArgs]);
    }
  };

  // 1. Firefox is already up with our socket: (re)load the add-on, then forward any URL/flags.
  const live = await tryConnect(socketPath);
  if (live) {
    try {
      const outcome = await ensureAddonLoaded(live, opts.extensionPath, opts.forceReload === true);
      forward();
      return outcome;
    } finally {
      live.close();
    }
  }

  // 2. Firefox is running but was not started through this command: we cannot attach.
  if (isFirefoxRunning(opts.profileDir) === true) {
    log(
      "Firefox is already running without Meadow's debugger socket. Quit Firefox completely and start it with `meadow firefox` to auto-load the add-on."
    );
    forward();
    return "no-debugger";
  }

  if (!hasAutoloadPrefs(opts.profileDir)) {
    throw new Error(
      `Firefox profile ${opts.profileDir} is not set up for auto-loading. Run \`meadow firefox setup\` first.`
    );
  }

  // 3. Fresh start.
  ensurePrivateSocketDir(opts.firefox.socketDir);
  fs.rmSync(socketPath, { force: true });
  const child = spawnFirefox(opts.firefox.binary, [
    "--start-debugger-server",
    socketPath,
    ...profileArgs,
    ...firefoxArgs
  ]);
  let exitedAt: number | undefined;
  void child.exited.then(() => {
    exitedAt = Date.now();
  });

  const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
  while (Date.now() < deadline) {
    const client = await tryConnect(socketPath);
    if (client) {
      try {
        return await ensureAddonLoaded(client, opts.extensionPath, opts.forceReload === true);
      } finally {
        client.close();
      }
    }
    // The launcher process exiting without a socket means it handed off to an existing Firefox.
    if (exitedAt !== undefined && Date.now() - exitedAt > (opts.handoffGraceMs ?? 3000)) {
      log(
        "Firefox exited or handed off to an already-running instance before opening Meadow's debugger socket. Quit Firefox completely and run `meadow firefox` again."
      );
      return "no-debugger";
    }
    await sleep(250);
  }
  throw new Error(
    `Firefox did not open the debugger socket within ${Math.round((opts.timeoutMs ?? 60_000) / 1000)}s (${socketPath}). Check that it started with the profile set up by \`meadow firefox setup\`.`
  );
}

/** Reports whether a Firefox started by `meadow firefox` is reachable and has the add-on loaded. */
export async function probeAutoload(
  firefox: FirefoxEnvironment,
  profileDir: string,
  addonId: string
): Promise<{ socketPath: string; reachable: boolean; addonLoaded: boolean; temporary: boolean }> {
  const socketPath = socketPathFor(firefox, profileDir);
  const client = await tryConnect(socketPath);
  if (!client) return { socketPath, reachable: false, addonLoaded: false, temporary: false };
  try {
    const addon = (await client.listAddons()).find((a) => a.id === addonId);
    return {
      socketPath,
      reachable: true,
      addonLoaded: Boolean(addon),
      temporary: addon?.temporarilyInstalled === true
    };
  } finally {
    client.close();
  }
}

// ───────────────────────────── Desktop launcher (Linux) ─────────────────────────────

function splitExec(value: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === "\\" && quoted && i + 1 < value.length) {
      current += ch + value[++i]!;
    } else if (ch === '"') {
      quoted = !quoted;
      current += ch;
    } else if (/\s/.test(ch) && !quoted) {
      if (current) tokens.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function quoteExecArg(arg: string): string {
  if (/^[A-Za-z0-9_\-.,:/@=+]+$/.test(arg)) return arg;
  return `"${arg.replace(/(["`$\\])/g, "\\$1").replace(/%/g, "%%")}"`;
}

/**
 * Rewrites every `Exec=` line that runs Firefox so it runs `<launcher> <original args>` instead,
 * and marks the entry as Meadow-managed.
 */
export function rewriteDesktopEntry(source: string, launcher: string): string {
  const prefix = quoteExecArg(launcher);
  const out: string[] = [];
  for (const line of source.split("\n")) {
    if (line.trim() === DESKTOP_MARKER) continue;
    if (line.startsWith("Exec=")) {
      const tokens = splitExec(line.slice("Exec=".length));
      const idx = tokens.findIndex((t) =>
        /^firefox(-esr|-bin)?$/.test(path.basename(t.replace(/^"|"$/g, "")))
      );
      if (idx >= 0) {
        const rest = tokens.slice(idx + 1).join(" ");
        out.push(`Exec=${prefix}${rest ? ` ${rest}` : ""}`);
        continue;
      }
    }
    out.push(line);
    if (line.trim() === "[Desktop Entry]") out.push(DESKTOP_MARKER);
  }
  return out.join("\n");
}

export function findFirefoxDesktopEntry(
  firefox: FirefoxEnvironment,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const dataDirs = (env.XDG_DATA_DIRS || "/usr/local/share:/usr/share").split(":").filter(Boolean);
  const candidates =
    firefox.kind === "snap"
      ? ["/var/lib/snapd/desktop/applications/firefox_firefox.desktop"]
      : dataDirs.flatMap((dir) =>
          ["firefox.desktop", "firefox-esr.desktop", "org.mozilla.firefox.desktop"].map((name) =>
            path.join(dir, "applications", name)
          )
        );
  return candidates.find((file) => fs.existsSync(file));
}

function userDataDir(env: NodeJS.ProcessEnv, home: string): string {
  return env.XDG_DATA_HOME || path.join(home, ".local", "share");
}

function userApplicationsDir(env: NodeJS.ProcessEnv, home: string): string {
  return path.join(userDataDir(env, home), "applications");
}

export function launcherScriptPath(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return path.join(userDataDir(env, home), "meadow", "firefox-launcher");
}

const shQuote = (arg: string) => `'${arg.replace(/'/g, `'\\''`)}'`;

/**
 * The desktop entry points at this small shell script rather than straight at Node, so the
 * browser still opens if Node or the Meadow CLI is moved, removed, or mid-rebuild: the CLI exits
 * 0 whenever it started (or handed off to) Firefox, and anything else falls through to plain Firefox.
 */
export function renderLauncherScript(launcherCommand: string[], firefoxBinary: string): string {
  const [program, ...args] = launcherCommand;
  return [
    "#!/bin/sh",
    "# Managed by `meadow firefox setup --desktop`; remove with `meadow firefox unsetup`.",
    `if [ -x ${shQuote(program ?? "")} ]; then`,
    `  ${[program ?? "", ...args].map(shQuote).join(" ")} -- "$@" && exit 0`,
    "fi",
    `exec ${shQuote(firefoxBinary)} "$@"`,
    ""
  ].join("\n");
}

export interface DesktopLauncherOptions {
  firefox: FirefoxEnvironment;
  launcherCommand: string[];
  sourceEntry?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  force?: boolean;
}

/**
 * Writes a per-user copy of Firefox's desktop entry (same file name, so it takes precedence over
 * the system one) whose Exec lines go through the Meadow launcher script.
 */
export function installDesktopLauncher(opts: DesktopLauncherOptions): string {
  const env = opts.env ?? process.env;
  const source = opts.sourceEntry ?? findFirefoxDesktopEntry(opts.firefox, env);
  if (!source) {
    throw new Error("Could not find Firefox's .desktop entry to override.");
  }
  const sourceText = fs.readFileSync(source, "utf8");
  if (sourceText.includes(DESKTOP_MARKER)) {
    throw new Error(`${source} is already a Meadow-managed entry; refusing to wrap it twice.`);
  }
  const destDir = userApplicationsDir(env, opts.home ?? os.homedir());
  const dest = path.join(destDir, path.basename(source));
  if (fs.existsSync(dest) && !opts.force && !fs.readFileSync(dest, "utf8").includes(DESKTOP_MARKER)) {
    throw new Error(
      `${dest} already exists and was not created by Meadow. Re-run with --force to replace it.`
    );
  }
  const script = launcherScriptPath(env, opts.home ?? os.homedir());
  fs.mkdirSync(path.dirname(script), { recursive: true });
  writeFileAtomic(script, renderLauncherScript(opts.launcherCommand, opts.firefox.binary));
  fs.chmodSync(script, 0o755);

  fs.mkdirSync(destDir, { recursive: true });
  writeFileAtomic(dest, rewriteDesktopEntry(sourceText, script));
  fs.chmodSync(dest, 0o644);
  return dest;
}

/** Deletes Meadow-managed Firefox desktop entries. Entries Meadow did not write are left alone. */
export function removeDesktopLauncher(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir()
): string[] {
  const dir = userApplicationsDir(env, home);
  const removed: string[] = [];
  for (const name of [
    "firefox_firefox.desktop",
    "firefox.desktop",
    "firefox-esr.desktop",
    "org.mozilla.firefox.desktop"
  ]) {
    const file = path.join(dir, name);
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(DESKTOP_MARKER)) {
      fs.rmSync(file);
      removed.push(file);
    }
  }
  const script = launcherScriptPath(env, home);
  if (fs.existsSync(script) && fs.readFileSync(script, "utf8").includes("meadow firefox setup --desktop")) {
    fs.rmSync(script);
    removed.push(script);
  }
  return removed;
}
