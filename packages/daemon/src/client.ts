import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type BlockDetectionInfo,
  type DaemonInfo,
  DaemonInfoSchema,
  type DaemonStatusResponse,
  DEFAULT_HANDOFF_TIMEOUT_SEC,
  estimateActionsDurationMs,
  type HandoffRequestInput,
  type HandoffResolution,
  type CollectRequest,
  type CollectResult,
  type ImagesRequest,
  type ImagesResult,
  type PostsRequest,
  type PostsResult,
  type InteractRequestInput,
  InteractRequestSchema,
  type InteractResult,
  MEADOW_VERSION,
  type MeadowTabInfo,
  type NavigateRequestInput,
  type ObserveRequest,
  type ObserveResult,
  type TabsCommandInput
} from "@meadow-cobrowsing/protocol";
import {
  getDaemonInfoPath,
  getDaemonLogPath,
  getDefaultDaemonPort,
  getMeadowConfigDir,
  getMeadowSpaceId
} from "@meadow-cobrowsing/protocol/node";
import {
  AuthManager,
  computeHealthProof,
  computeHttpSignature,
  timingSafeEqualHex
} from "./auth.js";

/** IPv6 addresses need brackets inside a URL. */
function daemonBaseUrl(host: string, port: number): string {
  return `http://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;
}

/** Waits (bounded) until a process has exited, so that its port is free again. */
async function waitForExit(pid: number, maxMs: number): Promise<void> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

export interface DaemonClientOptions {
  configDir?: string;
  host?: string;
  port?: number;
  token?: string;
}

export class DaemonClient {
  private readonly host: string;
  private readonly port: number;
  private readonly baseUrl: string;
  private token: string;

  constructor(options: { host: string; port: number; token: string }) {
    this.host = options.host;
    this.port = options.port;
    this.baseUrl = daemonBaseUrl(options.host, options.port);
    this.token = options.token;
  }

  static async connectOrSpawn(options?: DaemonClientOptions): Promise<DaemonClient> {
    const configDir = getMeadowConfigDir(options?.configDir);
    const auth = new AuthManager({ configDir });
    const token = options?.token ?? auth.getToken();

    if (options?.host && options?.port) {
      const client = new DaemonClient({ host: options.host, port: options.port, token });
      await client.verifyDaemonIdentity();
      return client;
    }

    const fallbackPort = options?.port ?? getDefaultDaemonPort();
    const existing = await DaemonClient.findRunningDaemon(configDir, token, {
      port: fallbackPort
    });
    if (existing) {
      return new DaemonClient({ host: existing.host, port: existing.port, token });
    }

    const spawned = await DaemonClient.spawnBackgroundDaemon(
      configDir,
      fallbackPort,
      token
    );
    return new DaemonClient({ host: spawned.host, port: spawned.port, token });
  }

  /**
   * Locates a running `meadowd` via `daemon.json` (or via mutual-HMAC loopback probe on
   * `127.0.0.1:<port>` when sharing an `auth.json` pairing token across isolated local user zones)
   * and verifies via HMAC challenge-response on `/health?nonce=...` that the process holding
   * the port possesses our token and runs the current `MEADOW_VERSION`.
   */
  static async findRunningDaemon(
    customConfigDir?: string,
    explicitToken?: string,
    probeOptions?: { port?: number; allowPortProbe?: boolean }
  ): Promise<DaemonInfo | null> {
    const configDir = getMeadowConfigDir(customConfigDir);
    const infoPath = getDaemonInfoPath(configDir);
    const token = explicitToken ?? new AuthManager({ configDir }).getToken();

    if (fs.existsSync(infoPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(infoPath, "utf8"));
        const info = DaemonInfoSchema.parse(raw);

        const nonce = crypto.randomBytes(24).toString("hex");
        const res = await fetch(`${daemonBaseUrl(info.host, info.port)}/health?nonce=${nonce}`, {
          signal: AbortSignal.timeout(1200)
        });
        if (res.ok) {
          const health = (await res.json()) as {
            ok?: boolean;
            pid?: number;
            port?: number;
            version?: string;
            proof?: string;
          };
          if (health.ok && health.pid === info.pid && health.port === info.port) {
            const expectedProof = computeHealthProof(
              token,
              nonce,
              health.pid,
              health.port,
              health.version ?? ""
            );
            if (timingSafeEqualHex(expectedProof, health.proof)) {
              // If an older authenticated daemon is still running after an upgrade, stop it so the new version starts
              if (health.version !== MEADOW_VERSION) {
                try {
                  process.kill(info.pid, "SIGTERM");
                  await waitForExit(info.pid, 4_000);
                } catch {
                  // Ignore if already exited or owned by another local user.
                }
                return null;
              }
              return info;
            }
          }
        }
      } catch {
        // Fall through to optional loopback HMAC probe below.
      }
    }

    if (probeOptions?.allowPortProbe === false) {
      return null;
    }

    const probePort = probeOptions?.port ?? getDefaultDaemonPort();
    try {
      const nonce = crypto.randomBytes(24).toString("hex");
      const res = await fetch(`http://127.0.0.1:${probePort}/health?nonce=${nonce}`, {
        signal: AbortSignal.timeout(800)
      });
      if (!res.ok) return null;

      const health = (await res.json()) as {
        ok?: boolean;
        pid?: number;
        port?: number;
        version?: string;
        proof?: string;
      };
      const resolvedPort = health.port ?? probePort;
      if (
        !health.ok ||
        typeof health.pid !== "number" ||
        typeof health.version !== "string" ||
        health.version !== MEADOW_VERSION
      ) {
        return null;
      }
      const expectedProof = computeHealthProof(
        token,
        nonce,
        health.pid,
        resolvedPort,
        health.version
      );
      if (!timingSafeEqualHex(expectedProof, health.proof)) {
        return null;
      }
      return {
        pid: health.pid,
        host: "127.0.0.1",
        port: resolvedPort,
        startedAt: Date.now(),
        version: health.version
      };
    } catch {
      return null;
    }
  }

  /** Absolute path of the `meadowd` entry script that ships next to this client. */
  static daemonBinPath(): string {
    return path.join(path.dirname(fileURLToPath(import.meta.url)), "bin.js");
  }

  static async spawnBackgroundDaemon(
    customConfigDir?: string,
    port = getDefaultDaemonPort(),
    explicitToken?: string
  ): Promise<DaemonInfo> {
    const configDir = getMeadowConfigDir(customConfigDir);
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const logPath = getDaemonLogPath(configDir);
    const token = explicitToken ?? new AuthManager({ configDir }).getToken();

    const currentFile = fileURLToPath(import.meta.url);
    const currentDir = path.dirname(currentFile);
    const binJs = path.join(currentDir, "bin.js");

    const logFd = fs.openSync(logPath, "a", 0o600);
    let childExitedCode: number | null = null;

    let child;
    try {
      child = spawn(
        process.execPath,
        [binJs, "--space", getMeadowSpaceId(), "--port", String(port), "--config-dir", configDir],
        {
          detached: true,
          stdio: ["ignore", logFd, logFd],
          env: {
            ...process.env,
            MEADOW_CONFIG_DIR: configDir
          }
        }
      );
    } finally {
      fs.closeSync(logFd);
    }

    child.on("exit", (code) => {
      childExitedCode = code;
    });
    child.unref();

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (childExitedCode !== null && childExitedCode !== 0) {
        break;
      }
      const running = await DaemonClient.findRunningDaemon(configDir, token);
      if (running) {
        return running;
      }
      await new Promise((r) => setTimeout(r, 80));
    }

    let logTail = "";
    try {
      if (fs.existsSync(logPath)) {
        const lines = fs.readFileSync(logPath, "utf8").trim().split("\n");
        logTail = lines.slice(-5).join(" | ");
      }
    } catch {
      // Ignore log read failure.
    }

    throw new Error(
      `Failed to start or verify meadowd on 127.0.0.1:${port}${
        childExitedCode !== null ? ` (exit code ${childExitedCode})` : ""
      }${logTail ? `: ${logTail}` : ". Another process may already be using the port."}`
    );
  }

  /**
   * Verifies the remote endpoint proves possession of our token BEFORE issuing API calls.
   */
  async verifyDaemonIdentity(): Promise<{ pid: number; version: string }> {
    const nonce = crypto.randomBytes(24).toString("hex");
    const res = await fetch(`${this.baseUrl}/health?nonce=${nonce}`, {
      signal: AbortSignal.timeout(1500)
    });
    if (!res.ok) {
      throw new Error(`Daemon health check failed with HTTP ${res.status}`);
    }
    const health = (await res.json()) as {
      ok?: boolean;
      pid?: number;
      port?: number;
      version?: string;
      proof?: string;
    };
    if (!health.ok || typeof health.pid !== "number" || typeof health.version !== "string") {
      throw new Error("Endpoint on port is not a Meadow daemon");
    }
    const expected = computeHealthProof(
      this.token,
      nonce,
      health.pid,
      health.port ?? this.port,
      health.version
    );
    if (!timingSafeEqualHex(expected, health.proof)) {
      throw new Error(
        `Process listening on ${this.host}:${this.port} failed mutual HMAC verification (port conflict or mismatched token)`
      );
    }
    return { pid: health.pid, version: health.version };
  }

  async getStatus(): Promise<DaemonStatusResponse> {
    const payload = await this.signedFetch<DaemonStatusResponse>("GET", "/api/status", undefined, 10_000);
    return payload;
  }

  async rotateToken(): Promise<string> {
    const res = await this.signedFetch<{ ok: boolean; result: { token: string } }>(
      "POST",
      "/api/auth/rotate",
      {},
      10_000
    );
    this.token = res.result.token;
    return res.result.token;
  }

  async tabsCommand(cmd: TabsCommandInput): Promise<{
    tabs: MeadowTabInfo[];
    targetTab?: MeadowTabInfo;
  }> {
    return this.post("/api/tabs", cmd, 20_000);
  }

  async navigate(req: NavigateRequestInput): Promise<{
    tab: MeadowTabInfo;
    blockDetected?: BlockDetectionInfo;
    handoff?: HandoffResolution;
  }> {
    const handoffWaitMs = req.autoWaitOnBlock !== false
      ? (req.handoffTimeoutSec ?? DEFAULT_HANDOFF_TIMEOUT_SEC) * 1000
      : 0;
    return this.post("/api/navigate", req, 32_000 + handoffWaitMs);
  }

  async observe(req: Partial<ObserveRequest> = {}): Promise<ObserveResult> {
    return this.post("/api/observe", req, 25_000);
  }

  async images(req: ImagesRequest = {}): Promise<ImagesResult> {
    return this.post("/api/images", req, (req.budgetMs ?? 20_000) + 25_000);
  }

  async posts(req: PostsRequest = {}): Promise<PostsResult> {
    return this.post("/api/posts", req, (req.budgetMs ?? 20_000) + 25_000);
  }

  async collect(req: CollectRequest): Promise<CollectResult> {
    // Adding may also save the original files, which the daemon time-boxes to 45 seconds.
    return this.post("/api/collect", req, 90_000);
  }

  async interact(req: InteractRequestInput): Promise<InteractResult> {
    // Invalid requests are left for the daemon to reject with its own error message.
    const parsed = InteractRequestSchema.safeParse(req);
    const est = parsed.success ? estimateActionsDurationMs(parsed.data.actions) : 0;
    return this.post("/api/interact", req, Math.max(35_000, est + 20_000));
  }

  async requestHandoff(req: HandoffRequestInput): Promise<HandoffResolution> {
    const waitMs =
      req.waitForResume !== false
        ? (req.timeoutSec ?? DEFAULT_HANDOFF_TIMEOUT_SEC) * 1000 + 8_000
        : 10_000;
    return this.post("/api/handoff", req, waitMs);
  }

  private async post<T>(endpoint: string, body: unknown, timeoutMs: number): Promise<T> {
    const payload = await this.signedFetch<{
      ok: boolean;
      result?: T;
      error?: { code: string; message: string };
    }>("POST", endpoint, body, timeoutMs);
    return payload.result as T;
  }

  private async signedFetch<T>(
    method: "GET" | "POST",
    pathWithQuery: string,
    body: unknown,
    timeoutMs: number
  ): Promise<T> {
    const bodyText = method === "POST" ? JSON.stringify(body ?? {}) : "";
    const timestamp = String(Date.now());
    const nonce = crypto.randomBytes(20).toString("hex");
    const signature = computeHttpSignature({
      token: this.token,
      method,
      pathWithQuery,
      timestamp,
      nonce,
      bodyText
    });

    const headers: Record<string, string> = {
      "X-Meadow-Timestamp": timestamp,
      "X-Meadow-Nonce": nonce,
      "X-Meadow-Signature": signature
    };
    if (method === "POST") {
      headers["Content-Type"] = "application/json";
    }

    const res = await fetch(`${this.baseUrl}${pathWithQuery}`, {
      method,
      headers,
      ...(method === "POST" ? { body: bodyText } : {}),
      signal: AbortSignal.timeout(timeoutMs)
    });

    const payload = (await res.json()) as T & {
      ok?: boolean;
      error?: { code: string; message: string };
    };
    if (!res.ok || payload.ok === false) {
      throw new Error(payload.error?.message ?? `Daemon request to ${pathWithQuery} failed (${res.status})`);
    }
    return payload;
  }
}
