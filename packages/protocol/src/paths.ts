import os from "node:os";
import path from "node:path";
import { DEFAULT_SPACE_ID, MEADOW_SPACES, type MeadowSpaceId, isMeadowSpaceId } from "./constants.js";

/**
 * Which space this process works in: `MEADOW_SPACE` (set by `--space`), else the default.
 * An unknown name is an error rather than a silent fall back to the shared container.
 */
export function getMeadowSpaceId(explicit?: string): MeadowSpaceId {
  const raw = (explicit ?? process.env.MEADOW_SPACE ?? "").trim().toLowerCase();
  if (!raw) return DEFAULT_SPACE_ID;
  if (!isMeadowSpaceId(raw)) {
    throw new Error(`Unknown Meadow space "${raw}". Known spaces: ${Object.keys(MEADOW_SPACES).join(", ")}.`);
  }
  return raw;
}

/**
 * The space named by `--space <name>` or `--space=<name>`, or undefined when the flag is absent.
 * A flag without a name is an error: falling back would quietly pick the shared container.
 */
export function readSpaceFlag(argv: readonly string[]): MeadowSpaceId | undefined {
  const at = argv.findIndex((arg) => arg === "--space" || arg.startsWith("--space="));
  if (at < 0) return undefined;
  const raw = argv[at] === "--space" ? argv[at + 1] : argv[at]!.slice("--space=".length);
  if (!raw?.trim() || raw.startsWith("--")) {
    throw new Error(`Flag --space requires a name. Known spaces: ${Object.keys(MEADOW_SPACES).join(", ")}.`);
  }
  return getMeadowSpaceId(raw);
}

/** Port `meadowd` uses for a space unless told otherwise. */
export function getDefaultDaemonPort(space?: string): number {
  return MEADOW_SPACES[getMeadowSpaceId(space)].port;
}

/** `meadow` for the default space, `meadow-priv` for the second one. */
function configDirName(): string {
  const space = getMeadowSpaceId();
  return space === DEFAULT_SPACE_ID ? "meadow" : `meadow-${space}`;
}

/**
 * Resolves the cross-platform configuration directory for Meadow.
 * Respects `customDir` or `MEADOW_CONFIG_DIR` for isolated testing and custom setups.
 * Each space (`MEADOW_SPACE`) gets its own directory, so each has its own pairing token.
 */
export function getMeadowConfigDir(customDir?: string): string {
  if (customDir && customDir.trim().length > 0) {
    return path.resolve(customDir);
  }
  const envDir = process.env.MEADOW_CONFIG_DIR;
  if (envDir && envDir.trim().length > 0) {
    return path.resolve(envDir);
  }

  const platform = process.platform;
  const home = os.homedir();

  if (platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    return path.join(appData, configDirName());
  }
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", configDirName());
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  return path.join(xdgConfig, configDirName());
}

export function getAuthFilePath(customConfigDir?: string): string {
  return path.join(getMeadowConfigDir(customConfigDir), "auth.json");
}

export function getDaemonInfoPath(customConfigDir?: string): string {
  return path.join(getMeadowConfigDir(customConfigDir), "daemon.json");
}

export function getDaemonLogPath(customConfigDir?: string): string {
  return path.join(getMeadowConfigDir(customConfigDir), "meadowd.log");
}
