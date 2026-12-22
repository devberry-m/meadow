#!/usr/bin/env node
import path from "node:path";
import { DEFAULT_DAEMON_HOST, MEADOW_SPACES } from "@meadow-cobrowsing/protocol";
import { getDefaultDaemonPort, getMeadowConfigDir, getMeadowSpaceId, readSpaceFlag } from "@meadow-cobrowsing/protocol/node";
import { defaultCollectionsDir } from "./collections.js";
import { MeadowDaemon } from "./daemon.js";

process.umask(0o022);

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes when idle with no connected Firefox

function numberArg(flag: string, raw: string, max: number): number {
  const value = Number(raw);
  if (!raw.trim() || !Number.isFinite(value) || value < 0 || value > max) {
    throw new Error(`Flag ${flag} needs a number from 0 to ${max}, not "${raw}".`);
  }
  return value;
}

function parseArgs(rawArgv: string[]): {
  host: string;
  port: number;
  configDir?: string;
  allowUnsafeNetworkBind: boolean;
  idleTimeoutMs: number;
} {
  // `--space` has to be known before the defaults that depend on it (port, config directory).
  const space = readSpaceFlag(rawArgv);
  if (space) process.env.MEADOW_SPACE = space;
  // `--flag=value` means the same as `--flag value`.
  const argv = rawArgv.flatMap((arg) => {
    const m = /^(--[a-z-]+)=(.*)$/s.exec(arg);
    return m ? [m[1]!, m[2]!] : [arg];
  });
  let host = DEFAULT_DAEMON_HOST;
  let port = getDefaultDaemonPort();
  let configDir: string | undefined;
  let allowUnsafeNetworkBind = false;
  let idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--host" && argv[i + 1]) {
      host = argv[++i]!;
    } else if (arg === "--port" && argv[i + 1]) {
      port = numberArg(arg, argv[++i]!, 65_535);
    } else if (arg === "--config-dir" && argv[i + 1]) {
      configDir = argv[++i]!;
    } else if (arg === "--idle-timeout-sec" && argv[i + 1]) {
      idleTimeoutMs = numberArg(arg, argv[++i]!, 2_000_000) * 1000;
    } else if (arg === "--unsafe-bind-network") {
      allowUnsafeNetworkBind = true;
    }
  }
  return { host, port, configDir, allowUnsafeNetworkBind, idleTimeoutMs };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const daemon = new MeadowDaemon({
    ...opts,
    // Collections are for the human to look at, so they go to ~/Pictures/Meadow rather than the
    // hidden config directory (which a snap-confined Firefox also could not open).
    collectionsDir: defaultCollectionsDir(
      path.join(getMeadowConfigDir(opts.configDir), "collections"),
      process.env,
      MEADOW_SPACES[getMeadowSpaceId()].label
    ),
    onIdleShutdown: () => {
      void daemon.stop().then(() => process.exit(0));
    }
  });
  const info = await daemon.start();

  const shutdown = async () => {
    await daemon.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  if (process.stdout.isTTY) {
    process.stdout.write(
      `meadowd v${info.version} listening on http://${info.host}:${info.port} (PID ${info.pid})\n`
    );
  }
}

main().catch((err) => {
  process.stderr.write(`meadowd failed to start: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
