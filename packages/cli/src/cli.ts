import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { AuthManager, DaemonClient } from "@meadow-cobrowsing/daemon";
import { DEFAULT_SPACE_ID, MEADOW_SPACES, MEADOW_VERSION, isMeadowSpaceId } from "@meadow-cobrowsing/protocol";
import {
  getAuthFilePath,
  getDaemonInfoPath,
  getDaemonLogPath,
  getDefaultDaemonPort,
  getMeadowConfigDir,
  getMeadowSpaceId
} from "@meadow-cobrowsing/protocol/node";
import { daemonServiceState, disableDaemonService, enableDaemonService, serviceName } from "./daemon-service.js";
import {
  AUTOLOAD_PREFS,
  DEFAULT_MEADOW_ADDON_ID,
  applyAutoloadPrefs,
  detectFirefox,
  findFirefoxDesktopEntry,
  hasAutoloadPrefs,
  installDesktopLauncher,
  isFirefoxRunning,
  launchFirefoxWithMeadow,
  probeAutoload,
  readAddonId,
  removeAutoloadPrefs,
  removeDesktopLauncher,
  resolveExtensionPath,
  resolveProfileDir,
  snapCanRead
} from "./firefox-launcher.js";

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const defaultIo: CliIo = {
  stdout: (t) => process.stdout.write(t),
  stderr: (t) => process.stderr.write(t)
};

interface ParsedCliArgs {
  positionals: string[];
  flags: Set<string>;
  values: Map<string, string>;
}

const VALUE_FLAGS = new Set([
  "--space",
  "--config-dir",
  "--port",
  "--workspace",
  "--tab",
  "--profile",
  "--extension",
  "--firefox-bin",
  "--timeout"
]);

/**
 * Properly separates `--flag <value>` pairs, boolean flags, and positional arguments.
 */
export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const flags = new Set<string>();
  const values = new Map<string, string>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx > 0) {
        const key = token.slice(0, eqIdx);
        const val = token.slice(eqIdx + 1);
        values.set(key, val);
        continue;
      }
      if (VALUE_FLAGS.has(token)) {
        const next = argv[i + 1];
        if (!next || next.startsWith("--")) {
          throw new Error(`Flag ${token} requires a value.`);
        }
        values.set(token, next);
        i++;
        continue;
      }
      flags.add(token);
      continue;
    }
    if (token === "-h" || token === "-v") {
      flags.add(token);
      continue;
    }
    positionals.push(token);
  }

  return { positionals, flags, values };
}

/** The integer given for `flag`, or undefined when absent. Rejects anything that is not one. */
function intValue(parsed: ParsedCliArgs, flag: string, min: number, max: number): number | undefined {
  const raw = parsed.values.get(flag);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!raw.trim() || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Flag ${flag} needs a whole number from ${min} to ${max}, not "${raw}".`);
  }
  return value;
}

export async function runCli(argv: string[], io: CliIo = defaultIo): Promise<number> {
  // Everything after a bare `--` is passed through untouched (e.g. `meadow firefox -- --new-window`).
  const dashDash = argv.indexOf("--");
  const passthrough = dashDash >= 0 ? argv.slice(dashDash + 1) : [];
  if (dashDash >= 0) argv = argv.slice(0, dashDash);

  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  // `--space priv` selects the second container: its own daemon, port, token and config directory.
  // It is set as MEADOW_SPACE so every helper (and a daemon started from here) agrees on it.
  const spaceArg = parsed.values.get("--space");
  const spaceBefore = process.env.MEADOW_SPACE;
  if (spaceArg !== undefined) {
    if (!isMeadowSpaceId(spaceArg.trim().toLowerCase())) {
      io.stderr(`Error: unknown space "${spaceArg}". Known spaces: ${Object.keys(MEADOW_SPACES).join(", ")}.\n`);
      return 1;
    }
    process.env.MEADOW_SPACE = spaceArg.trim().toLowerCase();
  }
  try {
    getMeadowSpaceId();
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  try {
    return await runParsedCli(parsed, passthrough, io);
  } finally {
    if (spaceArg !== undefined) {
      if (spaceBefore === undefined) delete process.env.MEADOW_SPACE;
      else process.env.MEADOW_SPACE = spaceBefore;
    }
  }
}

async function runParsedCli(parsed: ParsedCliArgs, passthrough: string[], io: CliIo): Promise<number> {
  const subcommand = parsed.positionals[0];
  if (parsed.flags.has("--version") || parsed.flags.has("-v")) {
    io.stdout(`meadow v${MEADOW_VERSION}\n`);
    return 0;
  }

  if (
    !subcommand ||
    parsed.flags.has("--help") ||
    parsed.flags.has("-h") ||
    subcommand === "help"
  ) {
    printHelp(io);
    return 0;
  }

  try {
    switch (subcommand) {
      case "pair":
        return await handlePair(parsed, io);
      case "status":
        return await handleStatus(parsed, io);
      case "open":
        return await handleOpen(parsed, io);
      case "observe":
        return await handleObserve(parsed, io);
      case "daemon":
        return await handleDaemon(parsed, io);
      case "doctor":
        return await handleDoctor(parsed, io);
      case "install":
        return await handleInstall(parsed, io);
      case "collections":
        return await handleCollections(parsed, io);
      case "firefox":
        return await handleFirefox(parsed, passthrough, io);
      default:
        io.stderr(`Unknown command: "${subcommand}". Run \`meadow --help\` for usage.\n`);
        return 1;
    }
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

async function handlePair(parsed: ParsedCliArgs, io: CliIo): Promise<number> {
  const rotate = parsed.flags.has("--rotate");
  const configDir = parsed.values.get("--config-dir");
  const port = intValue(parsed, "--port", 1, 65_535) ?? getDefaultDaemonPort();

  const auth = new AuthManager({ configDir });
  let currentToken = auth.getToken();
  let running = await DaemonClient.findRunningDaemon(configDir, currentToken);

  if (rotate) {
    if (running) {
      // Rotate through the live running daemon so its in-memory token updates atomically!
      const client = new DaemonClient({
        host: running.host,
        port: running.port,
        token: currentToken
      });
      currentToken = await client.rotateToken();
    } else {
      currentToken = auth.rotateToken();
      running = await DaemonClient.spawnBackgroundDaemon(configDir, port, currentToken);
    }
  } else if (!running) {
    running = await DaemonClient.spawnBackgroundDaemon(configDir, port, currentToken);
  }

  const space = MEADOW_SPACES[getMeadowSpaceId()];
  const isDefaultSpace = space.id === "meadow";
  io.stdout(`${space.label} Local Pairing (v${MEADOW_VERSION})\n`);
  io.stdout(`────────────────────────────────────────────────────────\n`);
  io.stdout(`Daemon Address : 127.0.0.1:${running.port} (PID ${running.pid})\n`);
  io.stdout(`Pairing Token  : ${currentToken}\n`);
  io.stdout(`────────────────────────────────────────────────────────\n`);
  io.stdout(`Next steps in Firefox:\n`);
  io.stdout(`  1. Open the Meadow Sidebar (View → Sidebar → Meadow).\n`);
  if (isDefaultSpace) {
    io.stdout(`  2. Expand "Connection" and paste the Pairing Token above.\n`);
    io.stdout(`  3. Click "Save & connect" — tabs opened in the green Meadow container are now shared!\n`);
  } else {
    io.stdout(`  2. Switch the Sidebar to "${space.label}" (the ${space.color} button at the top).\n`);
    io.stdout(`  3. Expand "Connection", paste the Pairing Token above and check the port is ${running.port}.\n`);
    io.stdout(`  4. Click "Save & connect" — tabs in the ${space.color} ${space.containerName} container are now shared with this space only.\n`);
  }
  return 0;
}

/** `meadow collections [name]`: the picture collections agents have built, and where their galleries are. */
async function handleCollections(parsed: ParsedCliArgs, io: CliIo): Promise<number> {
  const configDir = parsed.values.get("--config-dir");
  const client = await DaemonClient.connectOrSpawn({ configDir });
  const name = parsed.positionals[1];

  if (!name) {
    const { collections } = await client.collect({ action: "collections" });
    if (parsed.flags.has("--json")) {
      io.stdout(JSON.stringify(collections ?? [], null, 2) + "\n");
      return 0;
    }
    if (!collections || collections.length === 0) {
      io.stdout("No collections yet. Ask an agent to find pictures (meadow_images + meadow_collect).\n");
      return 0;
    }
    io.stdout("Meadow Collections\n");
    for (const entry of collections) {
      const detail = await client.collect({ action: "list", collection: entry.name });
      io.stdout(`  ${entry.name} (${entry.count})${detail.galleryPath ? `  ${detail.galleryPath}` : ""}\n`);
    }
    io.stdout("\nShow one with `meadow collections <name>`; open its gallery.html in any browser.\n");
    return 0;
  }

  const detail = await client.collect({ action: "list", collection: name });
  if (parsed.flags.has("--json")) {
    io.stdout(JSON.stringify(detail, null, 2) + "\n");
    return 0;
  }
  io.stdout(`Collection "${detail.collection}": ${detail.count} picture(s)\n`);
  for (const item of detail.items ?? []) {
    const about = (item.note ?? item.context ?? item.alt ?? "").replace(/\s+/g, " ").slice(0, 70);
    io.stdout(`  #${item.n}  ${item.width}x${item.height}  ${item.author ?? ""}  ${about}\n      ${item.pageUrl ?? item.src}\n`);
  }
  if (detail.galleryPath && detail.count > 0) io.stdout(`\nGallery: ${detail.galleryPath}\n`);
  return 0;
}

async function handleStatus(parsed: ParsedCliArgs, io: CliIo): Promise<number> {
  const asJson = parsed.flags.has("--json");
  const configDir = parsed.values.get("--config-dir");
  // Looking at a non-default space must not start anything: its daemon may belong to another
  // user, and a daemon started from here would take that user's port.
  const spaceId = getMeadowSpaceId();
  if (spaceId !== "meadow") {
    const label = MEADOW_SPACES[spaceId].label;
    const paired = fs.existsSync(getAuthFilePath(configDir));
    const running = paired ? await DaemonClient.findRunningDaemon(configDir) : null;
    if (!running) {
      const why = paired
        ? `No ${label} daemon of this user is running.`
        : `This user has not set up the ${label} space (no ${getMeadowConfigDir(configDir)}).`;
      if (asJson) {
        io.stdout(JSON.stringify({ ok: false, space: spaceId, running: false, reason: why }, null, 2) + "\n");
      } else {
        io.stdout(`${label} Status\n  ${why}\n`);
        io.stdout(`  If it runs under another user, check it there. To start it here: meadow pair --space ${spaceId}\n`);
      }
      return 0;
    }
  }

  const client = await DaemonClient.connectOrSpawn({ configDir });
  const status = await client.getStatus();

  if (asJson) {
    io.stdout(JSON.stringify(status, null, 2) + "\n");
    return 0;
  }

  const space = MEADOW_SPACES[getMeadowSpaceId()];
  io.stdout(`${space.label} Status\n`);
  io.stdout(`  Space           : ${space.id} (${space.color} "${space.containerName}" container)\n`);
  io.stdout(`  Daemon          : running on ${status.daemon.host}:${status.daemon.port} (PID ${status.daemon.pid})\n`);
  io.stdout(
    `  Firefox Ext     : ${
      status.extensionConnected
        ? `connected (v${status.extensionVersion ?? "?"}, container: ${status.meadowCookieStoreId ?? "?"})`
        : `disconnected (open Firefox and run \`meadow pair${space.id === "meadow" ? "" : ` --space ${space.id}`}\`)`
    }\n`
  );
  io.stdout(`  Container Pause : ${status.containerPaused ? "PAUSED (agent locked)" : "active"}\n`);
  io.stdout(`  Meadow Tabs     : ${status.tabs.length}\n`);
  for (const tab of status.tabs) {
    const flag = tab.userHighlighted ? " [shown]" : "";
    io.stdout(`    • #${tab.tabId} [${tab.controlState}]${flag} ${tab.title || "(untitled)"} — ${tab.url}\n`);
  }
  if (status.pendingHandoffs.length > 0) {
    io.stdout(`  Pending Human Handoffs (${status.pendingHandoffs.length}):\n`);
    for (const h of status.pendingHandoffs) {
      io.stdout(`    ! Tab #${h.tabId} (${h.category}): ${h.reason}\n`);
    }
  }
  return 0;
}

async function handleOpen(parsed: ParsedCliArgs, io: CliIo): Promise<number> {
  const url = parsed.positionals[1];
  if (!url) {
    io.stderr("Usage: meadow open <http-or-https-url>\n");
    return 1;
  }
  const configDir = parsed.values.get("--config-dir");
  const client = await DaemonClient.connectOrSpawn({ configDir });
  const res = await client.tabsCommand({ action: "open", url, active: true });
  io.stdout(
    `Opened in Meadow container: #${res.targetTab?.tabId ?? "?"} (${res.targetTab?.url ?? url})\n`
  );
  return 0;
}

async function handleObserve(parsed: ParsedCliArgs, io: CliIo): Promise<number> {
  const compact = parsed.flags.has("--compact");
  const configDir = parsed.values.get("--config-dir");
  const tabId = intValue(parsed, "--tab", 0, Number.MAX_SAFE_INTEGER);
  const client = await DaemonClient.connectOrSpawn({ configDir });
  const obs = await client.observe({
    tabId,
    compact,
    include: ["dom", "markdown", "console", "network", "user_activity"]
  });
  io.stdout(JSON.stringify(obs, null, 2) + "\n");
  return 0;
}

async function handleDaemon(parsed: ParsedCliArgs, io: CliIo): Promise<number> {
  const action = parsed.positionals[1] ?? "status";
  const configDir = parsed.values.get("--config-dir");
  const explicitPort = intValue(parsed, "--port", 1, 65_535);
  const port = explicitPort ?? getDefaultDaemonPort();

  if (action === "status") {
    const running = await DaemonClient.findRunningDaemon(configDir);
    if (!running) {
      io.stdout("meadowd is not running.\n");
      return 0;
    }
    io.stdout(`meadowd running on ${running.host}:${running.port} (PID ${running.pid})\n`);
    const service = await daemonServiceState(getMeadowSpaceId());
    io.stdout(`Start at login: ${service === "enabled" ? "on" : "off (turn on with `meadow daemon enable`)"}\n`);
    return 0;
  }

  if (action === "enable") {
    const space = getMeadowSpaceId();
    // A daemon started by hand holds the port; hand it over to the service.
    const running = await DaemonClient.findRunningDaemon(configDir);
    if (running) {
      try {
        process.kill(running.pid, "SIGTERM");
      } catch {
        // already gone
      }
      for (let i = 0; i < 40 && (await DaemonClient.findRunningDaemon(configDir)); i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const result = await enableDaemonService({
      space,
      nodePath: process.execPath,
      daemonBin: DaemonClient.daemonBinPath(),
      ...(explicitPort !== undefined ? { port } : {}),
      ...(configDir ? { configDir: path.resolve(configDir) } : {})
    });
    if (!result.ok) {
      io.stderr(`${result.message}\n`);
      return 1;
    }
    io.stdout(`${result.message}\n  Service file: ${result.unitPath}\n`);
    let started = await DaemonClient.findRunningDaemon(configDir);
    for (let i = 0; i < 50 && !started; i++) {
      await new Promise((r) => setTimeout(r, 100));
      started = await DaemonClient.findRunningDaemon(configDir);
    }
    if (started) {
      io.stdout(`  meadowd running on ${started.host}:${started.port} (PID ${started.pid})\n`);
    } else {
      io.stdout(`  It has not answered yet; check \`systemctl --user status ${serviceName(space)}\`.\n`);
    }
    io.stdout(`  Undo with: meadow daemon disable${space === "meadow" ? "" : ` --space ${space}`}\n`);
    return 0;
  }

  if (action === "disable") {
    const result = await disableDaemonService({ space: getMeadowSpaceId() });
    (result.ok ? io.stdout : io.stderr)(`${result.message}\n`);
    return result.ok ? 0 : 1;
  }

  if (action === "start") {
    const existing = await DaemonClient.findRunningDaemon(configDir);
    if (existing) {
      io.stdout(`meadowd is already running on ${existing.host}:${existing.port} (PID ${existing.pid})\n`);
      return 0;
    }
    const started = await DaemonClient.spawnBackgroundDaemon(configDir, port);
    io.stdout(`Started meadowd on ${started.host}:${started.port} (PID ${started.pid})\n`);
    return 0;
  }

  if (action === "stop") {
    // findRunningDaemon verifies mutual HMAC health proof AND matching PID before signaling!
    const running = await DaemonClient.findRunningDaemon(configDir);
    if (!running) {
      io.stdout("meadowd is not running.\n");
      return 0;
    }
    try {
      process.kill(running.pid, "SIGTERM");
      io.stdout(`Sent SIGTERM to verified meadowd (PID ${running.pid}).\n`);
    } catch (err) {
      io.stderr(`Could not stop PID ${running.pid}: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
    return 0;
  }

  io.stderr(`Unknown daemon action "${action}". Expected start, stop, status, enable, or disable.\n`);
  return 1;
}

async function handleDoctor(parsed: ParsedCliArgs, io: CliIo): Promise<number> {
  const configDir = getMeadowConfigDir(parsed.values.get("--config-dir"));
  const authPath = getAuthFilePath(configDir);
  const daemonPath = getDaemonInfoPath(configDir);
  const logPath = getDaemonLogPath(configDir);

  io.stdout(`Meadow Doctor (v${MEADOW_VERSION})\n`);
  io.stdout(`  Node.js     : ${process.version}\n`);
  io.stdout(`  Config Dir  : ${configDir}\n`);
  io.stdout(`  Log File    : ${logPath}\n`);

  const auth = new AuthManager({ configDir });
  const hasToken = auth.getToken().length >= 32;
  let modeOk = true;
  if (process.platform !== "win32" && fs.existsSync(authPath)) {
    const mode = fs.statSync(authPath).mode & 0o777;
    modeOk = mode === 0o600;
  }
  io.stdout(
    `  Auth File   : ${hasToken ? "present" : "missing"} (${modeOk ? "permissions ok" : "check 0600 permissions"})${
      auth.getPairedOrigin() ? `, pinned to ${auth.getPairedOrigin()}` : ""
    }\n`
  );

  const running = await DaemonClient.findRunningDaemon(configDir);
  io.stdout(
    `  Daemon      : ${
      running
        ? `healthy & HMAC-verified on ${running.host}:${running.port} (PID ${running.pid})`
        : `not running (${daemonPath})`
    }\n`
  );

  if (running) {
    const client = new DaemonClient({
      host: running.host,
      port: running.port,
      token: auth.getToken()
    });
    const status = await client.getStatus();
    io.stdout(
      `  Firefox Ext : ${
        status.extensionConnected
          ? `paired & connected (${status.tabs.length} Meadow tab(s))`
          : "not connected yet — open Firefox Meadow sidebar and paste `meadow pair` token"
      }\n`
    );
  }
  return 0;
}

async function handleInstall(parsed: ParsedCliArgs, io: CliIo): Promise<number> {
  const target = parsed.positionals[1] ?? "antigravity";
  const usePortablePathBin = parsed.flags.has("--portable-bin");
  const workspaceDir = parsed.values.get("--workspace");

  const templatePluginDir = resolvePluginTemplateDir();
  const resolvedMcpBin = resolveInstalledMcpBinPath();

  // The agent must land in the container that was asked for, not quietly in the shared one.
  const space = getMeadowSpaceId();
  const spaceArgs = space === DEFAULT_SPACE_ID ? [] : ["--space", space];

  const mcpCommandSpec =
    !usePortablePathBin && resolvedMcpBin
      ? {
          command: process.execPath,
          args: [resolvedMcpBin, ...spaceArgs]
        }
      : {
          command: "meadow-mcp",
          args: spaceArgs
        };

  if (target === "antigravity") {
    if (!templatePluginDir || !fs.existsSync(templatePluginDir)) {
      io.stderr("Could not locate bundled Meadow plugin template.\n");
      return 1;
    }

    const destBase = workspaceDir
      ? path.resolve(workspaceDir, ".agents", "plugins")
      : path.join(os.homedir(), ".gemini", "config", "plugins");
    const destPluginDir = path.join(destBase, "meadow");

    fs.mkdirSync(destBase, { recursive: true });
    fs.rmSync(destPluginDir, { recursive: true, force: true });
    fs.cpSync(templatePluginDir, destPluginDir, { recursive: true });

    fs.writeFileSync(
      path.join(destPluginDir, "mcp_config.json"),
      JSON.stringify({ mcpServers: { meadow: mcpCommandSpec } }, null, 2) + "\n",
      "utf8"
    );

    io.stdout(`Installed Meadow Antigravity plugin to:\n  ${destPluginDir}\n`);
    io.stdout(
      `MCP Server: ${mcpCommandSpec.command}${
        mcpCommandSpec.args.length ? " " + mcpCommandSpec.args.join(" ") : ""
      }\n`
    );
    return 0;
  }

  if (target === "codex") {
    // JSON strings and arrays of strings are valid TOML as they are.
    io.stdout(`Add this to ~/.codex/config.toml:\n\n`);
    io.stdout(`[mcp_servers.meadow]\n`);
    io.stdout(`command = ${JSON.stringify(mcpCommandSpec.command)}\n`);
    io.stdout(`args = [${mcpCommandSpec.args.map((a) => JSON.stringify(a)).join(", ")}]\n`);
    return 0;
  }

  if (target === "claude") {
    io.stdout(`MCP configuration snippet for ${target}:\n`);
    io.stdout(JSON.stringify({ mcpServers: { meadow: mcpCommandSpec } }, null, 2) + "\n");
    return 0;
  }

  if (target === "local-llm") {
    io.stdout(`Local LLM / llama.cpp HTTP Tool Bridge:\n`);
    io.stdout(`  Tool Schema (GET) : http://127.0.0.1:${getDefaultDaemonPort()}/api/tools/openai\n`);
    io.stdout(`  Tool Call  (POST) : http://127.0.0.1:${getDefaultDaemonPort()}/api/tools/call\n`);
    io.stdout(`  Auth              : HMAC-SHA256 signed requests via X-Meadow-Timestamp / X-Meadow-Nonce / X-Meadow-Signature\n`);
    return 0;
  }

  io.stderr(`Unknown install target "${target}". Supported: antigravity, claude, codex, local-llm.\n`);
  return 1;
}

function notifyDesktop(message: string): void {
  try {
    const child = spawn("notify-send", ["--app-name=Meadow", "Meadow", message], {
      detached: true,
      stdio: "ignore"
    });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // Notifications are best-effort.
  }
}

/** Returns true the first time it is called for the Firefox process currently holding the profile lock. */
function shouldNotifyOnce(stateDir: string, profileDir: string): boolean {
  try {
    const lockTarget = fs.readlinkSync(path.join(profileDir, "lock"));
    const stamp = path.join(stateDir, "no-debugger-notified");
    if (fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8") === lockTarget) return false;
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(stamp, lockTarget, { mode: 0o600 });
  } catch {
    // No readable lock (e.g. macOS): fall through and notify.
  }
  return true;
}

async function handleFirefox(parsed: ParsedCliArgs, passthrough: string[], io: CliIo): Promise<number> {
  const action = parsed.positionals[1] ?? "launch";
  if (!["launch", "setup", "unsetup", "reload", "status"].includes(action)) {
    io.stderr(`Unknown firefox action "${action}". Expected launch, setup, unsetup, reload, or status.\n`);
    return 1;
  }

  const explicitBinary = parsed.values.get("--firefox-bin");
  const explicitProfile = parsed.values.get("--profile");
  const explicitExtension = parsed.values.get("--extension");
  // Started from the desktop launcher: there is no terminal, so problems are reported as
  // notifications and Firefox must still open even when auto-loading cannot work.
  const desktopMode = parsed.flags.has("--notify");

  const firefox = detectFirefox({
    binary: explicitBinary,
    configDir: parsed.values.get("--config-dir")
  });

  let spawned = false;
  const spawnDetached = (binary: string, args: string[]) => {
    spawned = true;
    const child = spawn(binary, args, { detached: true, stdio: "ignore" });
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
    });
    child.unref();
    return { exited };
  };

  if (action === "launch") {
    try {
      const profileDir = resolveProfileDir(firefox.profilesRoot, explicitProfile);
      const extensionPath = resolveExtensionPath(explicitExtension);
      const timeoutSec = Number(parsed.values.get("--timeout") ?? 60);
      const outcome = await launchFirefoxWithMeadow({
        firefox,
        profileDir,
        explicitProfile: Boolean(explicitProfile),
        extensionPath,
        firefoxArgs: passthrough,
        alwaysForward: desktopMode,
        forceReload: parsed.flags.has("--reload"),
        timeoutMs: Number.isFinite(timeoutSec) && timeoutSec > 0 ? timeoutSec * 1000 : 60_000,
        log: (line) => io.stderr(`${line}\n`),
        spawnFirefox: spawnDetached
      });
      if (outcome === "no-debugger") {
        if (desktopMode) {
          // Every link click goes through the launcher, so only say this once per Firefox process.
          if (shouldNotifyOnce(firefox.socketDir, profileDir)) {
            notifyDesktop(
              "Meadow add-on was not auto-loaded: Firefox was already running without Meadow's launcher. Quit Firefox completely and open it again."
            );
          }
          // Exit 0 tells the launcher script that Firefox itself was started or handed off.
          return spawned ? 0 : 1;
        }
        return 1;
      }
      io.stdout(
        outcome === "already-loaded"
          ? "Meadow add-on is already loaded in Firefox.\n"
          : `Meadow add-on ${outcome === "reloaded" ? "reloaded" : "loaded"} from ${extensionPath}\n`
      );
      return 0;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (desktopMode) {
        // Never leave the user without a browser: open plain Firefox and report the problem.
        if (!spawned) spawnDetached(firefox.binary, passthrough);
        notifyDesktop(`Meadow add-on was not auto-loaded: ${message}`);
        io.stderr(`Error: ${message}\n`);
        return 0;
      }
      throw err;
    }
  }

  const profileDir = resolveProfileDir(firefox.profilesRoot, explicitProfile);

  if (action === "setup") {
    const extensionPath = resolveExtensionPath(explicitExtension);
    const changed = applyAutoloadPrefs(profileDir);
    io.stdout(`Firefox        : ${firefox.binary} (${firefox.kind})\n`);
    io.stdout(`Profile        : ${profileDir}\n`);
    io.stdout(`Extension      : ${extensionPath}\n`);
    io.stdout(
      `user.js        : ${changed ? "added" : "already has"} ${AUTOLOAD_PREFS.map(([n, v]) => `${n}=${String(v)}`).join(", ")}\n`
    );
    if (firefox.kind === "snap" && !snapCanRead(extensionPath)) {
      io.stderr(
        `Warning: snap-confined Firefox cannot read ${extensionPath}. Keep the extension build in a non-hidden folder under your home directory.\n`
      );
    }
    if (parsed.flags.has("--desktop")) {
      const binPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "bin.js");
      const launcherCommand = [
        process.execPath,
        binPath,
        "firefox",
        "launch",
        "--notify",
        ...(explicitBinary ? ["--firefox-bin", firefox.binary] : []),
        ...(explicitProfile ? ["--profile", profileDir] : []),
        ...(explicitExtension ? ["--extension", extensionPath] : [])
      ];
      const dest = installDesktopLauncher({
        firefox,
        launcherCommand,
        force: parsed.flags.has("--force")
      });
      io.stdout(`Desktop entry  : ${dest}\n`);
    }
    io.stdout(
      `\nQuit Firefox completely, then start it with ${
        parsed.flags.has("--desktop") ? "its usual launcher or " : ""
      }\`meadow firefox\`. The Meadow add-on loads automatically on every start.\n`
    );
    if (isFirefoxRunning(profileDir) === true) {
      io.stdout("Firefox is running right now; the new preferences take effect on its next start.\n");
    }
    return 0;
  }

  if (action === "unsetup") {
    const prefs = removeAutoloadPrefs(profileDir);
    const removed = removeDesktopLauncher();
    io.stdout(`user.js        : ${prefs.userJsChanged ? "removed Meadow preference block" : "no Meadow block found"}\n`);
    for (const file of removed) io.stdout(`Desktop entry  : removed ${file}\n`);
    if (prefs.prefsJsCleaned) {
      io.stdout(`prefs.js       : reset ${AUTOLOAD_PREFS.map(([n]) => n).join(", ")}\n`);
    } else if (prefs.firefoxRunning !== false) {
      io.stdout(
        `Firefox is running (or its state is unknown), so values it already copied into prefs.js remain. Quit Firefox and run \`meadow firefox unsetup\` again, or reset these in about:config: ${AUTOLOAD_PREFS.map(([n]) => n).join(", ")}\n`
      );
    }
    return 0;
  }

  if (action === "reload") {
    const extensionPath = resolveExtensionPath(explicitExtension);
    const probe = await probeAutoload(firefox, profileDir, readAddonId(extensionPath));
    if (!probe.reachable) {
      io.stderr(
        "No Firefox started by `meadow firefox` is running for this profile, so there is nothing to reload.\n"
      );
      return 1;
    }
    await launchFirefoxWithMeadow({
      firefox,
      profileDir,
      explicitProfile: Boolean(explicitProfile),
      extensionPath,
      forceReload: true,
      spawnFirefox: spawnDetached
    });
    io.stdout(`Meadow add-on reloaded from ${extensionPath}\n`);
    return 0;
  }

  // status
  let extensionPath: string | undefined;
  try {
    extensionPath = resolveExtensionPath(explicitExtension);
  } catch {
    extensionPath = undefined;
  }
  const probe = await probeAutoload(
    firefox,
    profileDir,
    extensionPath ? readAddonId(extensionPath) : DEFAULT_MEADOW_ADDON_ID
  );
  const running = isFirefoxRunning(profileDir);
  const desktopSource = findFirefoxDesktopEntry(firefox);
  const desktopDest = desktopSource
    ? path.join(
        process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"),
        "applications",
        path.basename(desktopSource)
      )
    : undefined;
  const desktopManaged =
    desktopDest !== undefined &&
    fs.existsSync(desktopDest) &&
    fs.readFileSync(desktopDest, "utf8").includes("X-Meadow-Managed=true");
  io.stdout(`Meadow Firefox Auto-Load\n`);
  io.stdout(`  Firefox        : ${firefox.binary} (${firefox.kind})\n`);
  io.stdout(`  Profile        : ${profileDir}\n`);
  io.stdout(`  Extension      : ${extensionPath ?? "not found (run `npm run build` or pass --extension)"}\n`);
  io.stdout(`  Preferences    : ${hasAutoloadPrefs(profileDir) ? "set" : "missing (run `meadow firefox setup`)"}\n`);
  io.stdout(`  Desktop entry  : ${desktopManaged ? `managed (${desktopDest})` : "not installed"}\n`);
  io.stdout(
    `  Firefox        : ${running === true ? "running" : running === false ? "not running" : "unknown"}${
      probe.reachable ? ", debugger socket reachable" : running === true ? ", started WITHOUT Meadow's debugger socket" : ""
    }\n`
  );
  io.stdout(
    `  Meadow add-on  : ${
      probe.reachable
        ? probe.addonLoaded
          ? `loaded (${probe.temporary ? "temporary" : "permanently installed"})`
          : "not loaded (run `meadow firefox`)"
        : "unknown (cannot ask this Firefox; see `meadow status` for the live connection)"
    }\n`
  );
  return 0;
}

function resolvePluginTemplateDir(): string | undefined {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  // 1. Packaged inside packages/cli/dist/plugin-template/meadow (works in standalone npm installs)
  const bundled = path.join(currentDir, "plugin-template", "meadow");
  if (fs.existsSync(path.join(bundled, "plugin.json"))) {
    return bundled;
  }
  // 2. Monorepo root fallback (`plugins/meadow`)
  const repoCandidate = path.resolve(currentDir, "..", "..", "..", "plugins", "meadow");
  if (fs.existsSync(path.join(repoCandidate, "plugin.json"))) {
    return repoCandidate;
  }
  return undefined;
}

function resolveInstalledMcpBinPath(): string | undefined {
  try {
    const req = createRequire(import.meta.url);
    const mcpEntry = req.resolve("@meadow-cobrowsing/mcp");
    const binPath = path.join(path.dirname(mcpEntry), "bin.js");
    if (fs.existsSync(binPath)) {
      return binPath;
    }
  } catch {
    // Fallback to monorepo sibling path if running unbuilt via vitest/tsx
  }
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const sibling = path.resolve(currentDir, "..", "..", "mcp", "dist", "bin.js");
  return fs.existsSync(sibling) ? sibling : undefined;
}

function printHelp(io: CliIo): void {
  io.stdout(`Meadow CLI v${MEADOW_VERSION} — Shared Firefox Container Browsing for Humans & AI Agents\n\n`);
  io.stdout(`Usage:\n`);
  io.stdout(`  meadow pair [--rotate]              Start meadowd and print Firefox pairing token\n`);
  io.stdout(`  meadow status [--json]              Show daemon, Firefox container & tab status\n`);
  io.stdout(`  meadow open <url>                   Open a URL in the Firefox Meadow container\n`);
  io.stdout(`  meadow observe [--compact]          Print structured observation of active Meadow tab\n`);
  io.stdout(`  meadow daemon <start|stop|status>   Manage the background meadowd process\n`);
  io.stdout(`  meadow daemon <enable|disable>      Start meadowd at login (systemd user service), or stop doing so\n`);
  io.stdout(`  meadow install <target>             Install plugin (antigravity, claude, codex, local-llm)\n`);
  io.stdout(`  meadow collections [name] [--json]  List picture collections and their gallery paths\n`);
  io.stdout(`  meadow doctor                       Diagnose local setup, permissions & pairing\n`);
  io.stdout(`  meadow firefox [-- <firefox args>]  Start Firefox with the Meadow add-on loaded automatically\n`);
  io.stdout(`  meadow firefox setup [--desktop]    One-time setup: profile prefs (+ make Firefox's launcher use it)\n`);
  io.stdout(`  meadow firefox reload               Reload the add-on after rebuilding (no Firefox restart)\n`);
  io.stdout(`  meadow firefox status | unsetup     Show auto-load state, or undo the setup\n`);
  io.stdout(`\nOptions:\n`);
  io.stdout(`  --space priv                        Work in the second (pink) "Meadow Priv" container instead: its own\n`);
  io.stdout(`                                      daemon (port ${MEADOW_SPACES.priv.port}), pairing token and picture folder.\n`);
  io.stdout(`                                      Same as setting MEADOW_SPACE=priv. Example: meadow pair --space priv\n`);
}
