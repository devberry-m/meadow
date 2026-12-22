import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  DEFAULT_SPACE_ID,
  type ExtensionEventMessage,
  type ExtensionRpcMethod,
  EXTENSION_FEATURES,
  MEADOW_VERSION,
  type MeadowTabInfo,
  OutgoingToExtensionSchema,
  WS_CLOSE_ALREADY_CONNECTED,
  WS_CLOSE_AUTH_FAILED
} from "@meadow-cobrowsing/protocol";

export interface BridgeConnectionSettings {
  host: string;
  port: number;
  token: string;
  enabled: boolean;
}

export type ConnectionState =
  | "unpaired"
  | "disconnected"
  | "connecting"
  | "connected"
  | "auth_failed"
  | "conflict";

export type RpcHandler = (method: ExtensionRpcMethod, params: unknown) => Promise<unknown>;

export interface WsBridgeCallbacks {
  /** Space this bridge belongs to; announced in the handshake so the wrong daemon refuses it. */
  spaceId?: string;
  /** Daemon port to use until the human saves another one. */
  defaultPort?: number;
  getMeadowCookieStoreId: () => Promise<string>;
  getMeadowTabs: () => Promise<MeadowTabInfo[]>;
  isContainerPaused: () => boolean;
  onRpcRequest: RpcHandler;
  onStateChange?: (state: ConnectionState, detail?: string) => void;
}

async function webCryptoHmacSha256Hex(keyText: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    "raw",
    enc.encode(keyText),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await globalThis.crypto.subtle.sign("HMAC", cryptoKey, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function randomHexNonce(byteLength = 24): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function constantTimeHexEquals(a: string, b: string | undefined): boolean {
  if (!b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Persistent WebSocket client using mutual HMAC-SHA256 challenge-response.
 * Never sends the raw pairing token over the socket and refuses to execute RPCs
 * unless the server proves possession of the token first.
 */
export class ExtensionWsBridge {
  private settings: BridgeConnectionSettings = {
    host: DEFAULT_DAEMON_HOST,
    port: DEFAULT_DAEMON_PORT,
    token: "",
    enabled: true
  };
  private readonly callbacks: WsBridgeCallbacks;
  private ws: WebSocket | undefined;
  private state: ConnectionState = "unpaired";
  private lastError: string | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private backoffMs = 1000;
  private stopped = false;
  /** Bumped whenever the current attempt is abandoned, so an older connect() still in flight gives up. */
  private generation = 0;

  constructor(callbacks: WsBridgeCallbacks) {
    this.callbacks = callbacks;
    if (callbacks.defaultPort) {
      this.settings = { ...this.settings, port: callbacks.defaultPort };
    }
  }

  isConnected(): boolean {
    return this.state === "connected" && Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  getState(): { state: ConnectionState; lastError?: string; host: string; port: number } {
    return {
      state: this.state,
      lastError: this.lastError,
      host: this.settings.host,
      port: this.settings.port
    };
  }

  configure(next: Partial<BridgeConnectionSettings>): void {
    const host = next.host ?? this.settings.host;
    if (host !== "127.0.0.1" && host !== "localhost") {
      throw new Error("Meadow only connects to a local daemon on 127.0.0.1 or localhost.");
    }
    this.settings = {
      ...this.settings,
      ...next,
      host
    };
    this.backoffMs = 1000;
    this.reconnectNow();
  }

  reconnectNow(): void {
    this.stopped = false;
    this.clearReconnectTimer();
    this.closeCurrentSocket();

    if (!this.settings.token || this.settings.token.trim().length < 32) {
      this.setState("unpaired", "Paste your `meadow pair` token to connect.");
      return;
    }
    if (!this.settings.enabled) {
      this.setState("disconnected", "Paused by user.");
      return;
    }

    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearReconnectTimer();
    this.closeCurrentSocket();
    this.setState("disconnected");
  }

  sendEvent(eventMsg: ExtensionEventMessage): boolean {
    if (this.isConnected()) {
      this.ws!.send(JSON.stringify(eventMsg));
      return true;
    }
    return false;
  }

  private async connect(): Promise<void> {
    const generation = ++this.generation;
    this.setState("connecting");

    // Pre-fetch container & tabs BEFORE opening the socket so handshake never stalls >5s
    let prefetchedStoreId: string;
    let prefetchedTabs: MeadowTabInfo[];
    try {
      prefetchedStoreId = await this.callbacks.getMeadowCookieStoreId();
      prefetchedTabs = await this.callbacks.getMeadowTabs();
    } catch (err) {
      if (generation !== this.generation) return;
      this.scheduleReconnect(err instanceof Error ? err.message : "Container initialization failed");
      return;
    }

    if (this.stopped || generation !== this.generation) return;

    const wsUrl = `ws://${this.settings.host}:${this.settings.port}/ws`;
    let socket: WebSocket;
    try {
      socket = new WebSocket(wsUrl);
    } catch (err) {
      this.scheduleReconnect(err instanceof Error ? err.message : "WebSocket creation failed");
      return;
    }

    this.ws = socket;
    let serverNonce: string | undefined;
    let clientNonce: string | undefined;
    let mutuallyVerified = false;

    socket.addEventListener("message", (ev) => {
      if (this.ws !== socket) return;
      void this.handleIncomingMessage(
        socket,
        String(ev.data),
        prefetchedStoreId,
        prefetchedTabs,
        {
          getServerNonce: () => serverNonce,
          setServerNonce: (n) => {
            serverNonce = n;
          },
          getClientNonce: () => clientNonce,
          setClientNonce: (n) => {
            clientNonce = n;
          },
          isVerified: () => mutuallyVerified,
          markVerified: () => {
            mutuallyVerified = true;
          }
        }
      );
    });

    socket.addEventListener("close", (ev) => {
      if (this.ws !== socket) return;
      this.ws = undefined;
      if (ev.code === WS_CLOSE_AUTH_FAILED) {
        this.setState("auth_failed", ev.reason || "Invalid pairing token");
        return;
      }
      if (ev.code === WS_CLOSE_ALREADY_CONNECTED) {
        this.setState(
          "conflict",
          ev.reason || "Another Firefox profile is already connected to meadowd."
        );
        return;
      }
      if (!this.stopped) {
        this.scheduleReconnect("Connection to meadowd closed");
      }
    });

    socket.addEventListener("error", () => {
      // Handled by following `close` event.
    });
  }

  private async handleIncomingMessage(
    socket: WebSocket,
    raw: string,
    prefetchedStoreId: string,
    prefetchedTabs: MeadowTabInfo[],
    handshake: {
      getServerNonce: () => string | undefined;
      setServerNonce: (n: string) => void;
      getClientNonce: () => string | undefined;
      setClientNonce: (n: string) => void;
      isVerified: () => boolean;
      markVerified: () => void;
    }
  ): Promise<void> {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return;
    }

    const parsed = OutgoingToExtensionSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return;
    }
    const msg = parsed.data;

    if (msg.kind === "server_challenge") {
      if (handshake.isVerified()) return;
      const token = this.settings.token.trim();
      const cNonce = randomHexNonce(24);
      handshake.setServerNonce(msg.serverNonce);
      handshake.setClientNonce(cNonce);

      const clientProof = await webCryptoHmacSha256Hex(
        token,
        `meadow-ws-client:${msg.serverNonce}:${cNonce}`
      );

      if (socket.readyState === WebSocket.OPEN) {
        socket.send(
          JSON.stringify({
            kind: "hello",
            clientNonce: cNonce,
            clientProof,
            extensionVersion: MEADOW_VERSION,
            features: EXTENSION_FEATURES,
            space: this.callbacks.spaceId ?? DEFAULT_SPACE_ID,
            meadowCookieStoreId: prefetchedStoreId,
            containerPaused: this.callbacks.isContainerPaused(),
            tabs: prefetchedTabs
          })
        );
      }
      return;
    }

    if (msg.kind === "hello_ack") {
      if (!msg.accepted) {
        this.setState("auth_failed", msg.error ?? "Pairing rejected by meadowd");
        socket.close();
        return;
      }

      const sNonce = handshake.getServerNonce();
      const cNonce = handshake.getClientNonce();
      if (!sNonce || !cNonce) {
        this.setState("auth_failed", "Server skipped mutual challenge handshake");
        socket.close();
        return;
      }

      const expectedServerProof = await webCryptoHmacSha256Hex(
        this.settings.token.trim(),
        `meadow-ws-server:${cNonce}:${sNonce}`
      );
      if (!constantTimeHexEquals(expectedServerProof, msg.serverProof)) {
        this.setState(
          "auth_failed",
          "Process on port failed mutual authentication (not your paired meadowd)"
        );
        socket.close();
        return;
      }

      handshake.markVerified();
      this.backoffMs = 1000;
      this.setState("connected");
      return;
    }

    // Refuse ALL RPC commands unless server has completed mutual HMAC verification!
    if (msg.kind === "rpc_request") {
      if (!handshake.isVerified()) {
        socket.close();
        return;
      }

      try {
        const result = await this.callbacks.onRpcRequest(msg.method, msg.params);
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(
            JSON.stringify({
              kind: "rpc_response",
              id: msg.id,
              ok: true,
              result
            })
          );
        }
      } catch (err) {
        const code =
          err && typeof err === "object" && "code" in err && typeof err.code === "string"
            ? err.code
            : "EXTENSION_ERROR";
        const message = err instanceof Error ? err.message : String(err);
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(
            JSON.stringify({
              kind: "rpc_response",
              id: msg.id,
              ok: false,
              error: { code: code.slice(0, 128), message: message.slice(0, 2048) }
            })
          );
        }
      }
    }
  }

  private scheduleReconnect(detail?: string): void {
    if (
      this.stopped ||
      this.state === "auth_failed" ||
      this.state === "unpaired" ||
      this.state === "conflict"
    ) {
      return;
    }
    this.setState("disconnected", detail);
    this.clearReconnectTimer();
    const waitMs = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 10_000);
    this.reconnectTimer = setTimeout(() => {
      if (!this.stopped) {
        void this.connect();
      }
    }, waitMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private closeCurrentSocket(): void {
    this.generation++;
    if (this.ws) {
      const prev = this.ws;
      this.ws = undefined;
      try {
        prev.close(1000, "Reconfiguring");
      } catch {
        // Ignore.
      }
    }
  }

  private setState(state: ConnectionState, detail?: string): void {
    this.state = state;
    this.lastError = detail;
    this.callbacks.onStateChange?.(state, detail);
  }
}
