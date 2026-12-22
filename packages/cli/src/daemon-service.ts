import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MEADOW_SPACES, type MeadowSpaceId } from "@meadow-cobrowsing/protocol";

/**
 * `meadow daemon enable`: a systemd user service that starts this space's meadowd at login and
 * keeps it running, so the Firefox Sidebar connects without waiting for an agent to ask first.
 */

export type CommandRunner = (
  file: string,
  args: string[],
  env?: NodeJS.ProcessEnv
) => Promise<{ code: number; stdout: string; stderr: string }>;

export const runCommand: CommandRunner = (file, args, env) =>
  new Promise((resolve) => {
    execFile(file, args, { env: env ?? process.env, timeout: 20_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && code === 1 ? err.message : "")) });
    });
  });

export function serviceName(space: MeadowSpaceId): string {
  return space === "meadow" ? "meadowd.service" : `meadowd-${space}.service`;
}

export function serviceUnitDir(env: NodeJS.ProcessEnv = process.env): string {
  const config = env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
  return path.join(config, "systemd", "user");
}

/** systemd splits ExecStart on spaces unless an argument is quoted; `%` starts a specifier. */
function quoteArg(arg: string): string {
  return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
}

export function renderServiceUnit(opts: {
  space: MeadowSpaceId;
  nodePath: string;
  daemonBin: string;
  port?: number;
  configDir?: string;
}): string {
  const space = MEADOW_SPACES[opts.space];
  const args = [opts.nodePath, opts.daemonBin, "--space", opts.space, "--idle-timeout-sec", "0"];
  if (opts.port) args.push("--port", String(opts.port));
  if (opts.configDir) args.push("--config-dir", opts.configDir);
  return [
    "# Written by `meadow daemon enable`. Remove with `meadow daemon disable`.",
    "[Unit]",
    `Description=Meadow daemon for the ${space.containerName} Firefox container`,
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${args.map(quoteArg).join(" ")}`,
    "Restart=on-failure",
    "RestartSec=3",
    "",
    "[Install]",
    "WantedBy=default.target",
    ""
  ].join("\n");
}

/**
 * `systemctl --user` needs the user's runtime directory. A shell entered with `sudo -iu <user>`
 * does not have it set even when that user's service manager is running.
 */
export function systemdUserEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv | undefined {
  if (env.XDG_RUNTIME_DIR) return env;
  const runtimeDir = `/run/user/${os.userInfo().uid}`;
  if (!fs.existsSync(runtimeDir)) return undefined;
  return { ...env, XDG_RUNTIME_DIR: runtimeDir, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtimeDir}/bus` };
}

export const NO_USER_SESSION_HELP = (user: string) =>
  `This user has no running systemd session, so a login service cannot be managed from here.\n` +
  `For a user that never logs in on the desktop, an administrator can keep its services running with:\n` +
  `  sudo loginctl enable-linger ${user}\n` +
  `then run this command again as ${user}.`;

export interface ServiceResult {
  ok: boolean;
  unitPath: string;
  message: string;
}

export async function enableDaemonService(opts: {
  space: MeadowSpaceId;
  nodePath: string;
  daemonBin: string;
  port?: number;
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  run?: CommandRunner;
}): Promise<ServiceResult> {
  const run = opts.run ?? runCommand;
  const name = serviceName(opts.space);
  const unitPath = path.join(serviceUnitDir(opts.env), name);
  if (process.platform !== "linux") {
    return { ok: false, unitPath, message: "Starting at login is only set up on Linux (systemd user services)." };
  }
  const env = systemdUserEnv(opts.env);
  if (!env) return { ok: false, unitPath, message: NO_USER_SESSION_HELP(os.userInfo().username) };

  fs.mkdirSync(path.dirname(unitPath), { recursive: true });
  fs.writeFileSync(unitPath, renderServiceUnit(opts), { mode: 0o644 });
  for (const args of [["--user", "daemon-reload"], ["--user", "enable", "--now", name]]) {
    const res = await run("systemctl", args, env);
    if (res.code !== 0) {
      return {
        ok: false,
        unitPath,
        message: `systemctl ${args.join(" ")} failed: ${(res.stderr || res.stdout).trim() || `exit ${res.code}`}`
      };
    }
  }
  return { ok: true, unitPath, message: `Enabled ${name}: meadowd now starts when you log in.` };
}

export async function disableDaemonService(opts: {
  space: MeadowSpaceId;
  env?: NodeJS.ProcessEnv;
  run?: CommandRunner;
}): Promise<ServiceResult> {
  const run = opts.run ?? runCommand;
  const name = serviceName(opts.space);
  const unitPath = path.join(serviceUnitDir(opts.env), name);
  if (!fs.existsSync(unitPath)) {
    return { ok: true, unitPath, message: `${name} was not set up; nothing to remove.` };
  }
  const env = systemdUserEnv(opts.env);
  if (!env) return { ok: false, unitPath, message: NO_USER_SESSION_HELP(os.userInfo().username) };
  const stopped = await run("systemctl", ["--user", "disable", "--now", name], env);
  fs.rmSync(unitPath, { force: true });
  await run("systemctl", ["--user", "daemon-reload"], env);
  return {
    ok: true,
    unitPath,
    message:
      stopped.code === 0
        ? `Disabled ${name}: meadowd no longer starts at login and has been stopped.`
        : `Removed ${name} (systemctl reported: ${(stopped.stderr || stopped.stdout).trim()}).`
  };
}

/** "enabled", "disabled", or undefined when there is no unit or no systemd session. */
export async function daemonServiceState(
  space: MeadowSpaceId,
  env: NodeJS.ProcessEnv = process.env,
  run: CommandRunner = runCommand
): Promise<string | undefined> {
  const name = serviceName(space);
  if (!fs.existsSync(path.join(serviceUnitDir(env), name))) return undefined;
  const sysEnv = systemdUserEnv(env);
  if (!sysEnv) return undefined;
  const res = await run("systemctl", ["--user", "is-enabled", name], sysEnv);
  return res.stdout.trim() || undefined;
}
