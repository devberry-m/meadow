export interface NavigationPolicyConfig {
  allowLocalhost: boolean;
  allowedOrigins: ReadonlySet<string>;
}

export class NavigationPolicyError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "NavigationPolicyError";
    this.code = code;
  }
}

export function isShareableHttpUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Evaluates whether an agent-initiated navigation is permitted.
 * - Only `http:` and `https:` schemes are permitted.
 * - Loopback (`localhost`, `127.0.0.1`, `[::1]`) is controlled by `allowLocalhost` (default `true` for web dev).
 * - Private LAN (RFC1918), link-local / cloud metadata (`169.254.0.0/16`), CGNAT (`100.64.0.0/10`),
 *   IPv6 ULA/link-local, and internal `.local`/`.internal`/intranet hosts are BLOCKED by default
 *   unless the user explicitly opened or allowlisted that origin in Meadow.
 */
export function assertAgentNavigationAllowed(
  rawUrl: string,
  policy: NavigationPolicyConfig
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new NavigationPolicyError("INVALID_URL", `Invalid URL "${rawUrl}".`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new NavigationPolicyError(
      "UNSUPPORTED_URL_SCHEME",
      `Only http:// and https:// URLs are permitted in Meadow (received "${parsed.protocol}").`
    );
  }

  // Origins explicitly opened/shared by the human user in Meadow are permitted
  if (policy.allowedOrigins.has(parsed.origin)) {
    return parsed;
  }

  const rawHost = parsed.hostname.toLowerCase();
  // "router." and "nas.local." are the same hosts as "router" and "nas.local".
  const host = (rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost).replace(/\.+$/, "");

  if (isLoopbackHost(host)) {
    if (!policy.allowLocalhost) {
      throw new NavigationPolicyError(
        "NAVIGATION_POLICY_BLOCKED",
        `Localhost navigation ("${parsed.origin}") is disabled in Meadow Sidebar settings.`
      );
    }
    return parsed;
  }

  if (isPrivateOrInternalHost(host)) {
    throw new NavigationPolicyError(
      "NAVIGATION_POLICY_BLOCKED",
      `Blocked agent navigation to private/internal address "${parsed.origin}". Open the page manually in the Meadow container first if you intend to share this local network service.`
    );
  }

  return parsed;
}

function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") {
    return true;
  }
  const ipv4 = parseIpv4(host);
  return ipv4 !== null && ipv4[0] === 127;
}

function isPrivateOrInternalHost(host: string): boolean {
  if (!host || host === "0.0.0.0" || host === "::") {
    return true;
  }

  const ipv4 = parseIpv4(host);
  if (ipv4) {
    const [a, b] = ipv4;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // Link-local & cloud metadata 169.254.169.254
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Tailscale
    return false;
  }

  // IPv6 private / link-local / loopback / IPv4-mapped ranges
  if (host.includes(":")) {
    const norm = host.toLowerCase();
    if (
      norm === "::1" ||
      norm.startsWith("fc") ||
      norm.startsWith("fd") ||
      norm.startsWith("fe8") ||
      norm.startsWith("fe9") ||
      norm.startsWith("fea") ||
      norm.startsWith("feb") ||
      norm.startsWith("::ffff:")
    ) {
      return true;
    }
  }

  // Single-label intranet hostnames (e.g. "router", "metadata", "nas") or reserved internal TLDs
  if (!host.includes(".")) {
    return true;
  }
  if (
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".intranet") ||
    host.endsWith(".corp")
  ) {
    return true;
  }

  return false;
}

function parseIpv4(host: string): [number, number, number, number] | null {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return null;
  }
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}
