export const DEFAULT_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_DAEMON_PORT = 43110;
export const MEADOW_CONTAINER_NAME = "Meadow";
export const MEADOW_VERSION = "0.1.0";

/**
 * A space is one isolated Firefox container together with the `meadowd` that drives it.
 * `meadow` is the default, shared with any agent. `priv` is a second container (pink) with its
 * own daemon, port, pairing token and config directory, so nothing in it is reachable through
 * the default daemon.
 */
export const MEADOW_SPACES = {
  meadow: { id: "meadow", label: "Meadow", containerName: "Meadow", color: "green", icon: "tree", port: 43110 },
  priv: { id: "priv", label: "Meadow Priv", containerName: "Meadow Priv", color: "pink", icon: "fence", port: 43111 }
} as const;
export type MeadowSpaceId = keyof typeof MEADOW_SPACES;
export type MeadowSpace = (typeof MEADOW_SPACES)[MeadowSpaceId];
export const DEFAULT_SPACE_ID: MeadowSpaceId = "meadow";

export function isMeadowSpaceId(value: unknown): value is MeadowSpaceId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(MEADOW_SPACES, value);
}

/**
 * Default single-call handoff wait (45s) stays safely below the 60s default
 * MCP client tool-call timeout while allowing immediate re-wait if needed.
 */
export const DEFAULT_HANDOFF_TIMEOUT_SEC = 45;
export const MAX_HANDOFF_TIMEOUT_SEC = 55;
export const MAX_BATCH_DURATION_MS = 45_000;

// WebSocket close codes with distinct semantics for extension retry behavior
export const WS_CLOSE_AUTH_FAILED = 4001;
export const WS_CLOSE_PROTOCOL_ERROR = 4002;
export const WS_CLOSE_HANDSHAKE_TIMEOUT = 4008;
export const WS_CLOSE_ALREADY_CONNECTED = 4009;

/**
 * Parses a snapshot-scoped element ref formatted as `t<tabId>s<snapSeq>:e<index>`.
 * Placed in zero-dependency `constants.ts` so content scripts stay ultra-small.
 */
export function parseScopedElementRef(
  ref: string
): { tabId: number; snapshotSeq: number; elementIndex: number } | null {
  const m = /^t(\d+)s(\d+):e(\d+)$/.exec(ref);
  if (!m) return null;
  return {
    tabId: Number(m[1]),
    snapshotSeq: Number(m[2]),
    elementIndex: Number(m[3])
  };
}

/**
 * Hamming distance between two 64-bit perceptual hashes written as 16 hex digits.
 * Around 0–6 means "the same picture, re-encoded or resized".
 */
export function hashHammingDistance(a: string, b: string): number {
  let distance = 0;
  for (let i = 0; i < 16; i++) {
    let x = parseInt(a[i] ?? "0", 16) ^ parseInt(b[i] ?? "0", 16);
    while (x) {
      distance += x & 1;
      x >>= 1;
    }
  }
  return distance;
}

/**
 * Optional abilities an extension build announces when it connects. A Firefox that is still
 * running an older temporary add-on has none of the newer ones, which lets the daemon say so
 * at once instead of waiting for an answer that will never come.
 */
export const EXTENSION_FEATURES = ["images", "posts", "observe_filters", "engagement_guard", "fetch_image"] as const;
export type ExtensionFeature = (typeof EXTENSION_FEATURES)[number];
