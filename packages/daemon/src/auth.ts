import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getAuthFilePath, getMeadowConfigDir } from "@meadow-cobrowsing/protocol/node";

export interface AuthFileData {
  token: string;
  createdAt: number;
  pairedOrigin?: string;
}

const HTTP_CLOCK_SKEW_MS = 60_000;
const MAX_NONCE_CACHE_SIZE = 2048;

export function hmacSha256Hex(key: string, payload: string): string {
  return crypto.createHmac("sha256", Buffer.from(key, "utf8")).update(payload, "utf8").digest("hex");
}

export function sha256Hex(payload: string): string {
  return crypto.createHash("sha256").update(payload, "utf8").digest("hex");
}

export function computeWsClientProof(
  token: string,
  serverNonce: string,
  clientNonce: string
): string {
  return hmacSha256Hex(token, `meadow-ws-client:${serverNonce}:${clientNonce}`);
}

export function computeWsServerProof(
  token: string,
  clientNonce: string,
  serverNonce: string
): string {
  return hmacSha256Hex(token, `meadow-ws-server:${clientNonce}:${serverNonce}`);
}

export function computeHealthProof(
  token: string,
  clientNonce: string,
  pid: number,
  port: number,
  version: string
): string {
  return hmacSha256Hex(token, `meadow-health:${clientNonce}:${pid}:${port}:${version}`);
}

export function computeHttpSignature(params: {
  token: string;
  method: string;
  pathWithQuery: string;
  timestamp: string;
  nonce: string;
  bodyText: string;
}): string {
  const bodyHash = sha256Hex(params.bodyText);
  return hmacSha256Hex(
    params.token,
    `meadow-http:${params.method.toUpperCase()}:${params.pathWithQuery}:${params.timestamp}:${params.nonce}:${bodyHash}`
  );
}

export function timingSafeEqualHex(expectedHex: string, candidateHex: string | undefined): boolean {
  if (!candidateHex || typeof candidateHex !== "string") {
    return false;
  }
  const a = Buffer.from(expectedHex, "utf8");
  const b = Buffer.from(candidateHex, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

export class AuthManager {
  private readonly configDir: string;
  private readonly authFilePath: string;
  private token: string;
  private createdAt = Date.now();
  private pairedOrigin: string | undefined;
  private readonly allowTestOrigin: boolean;
  private readonly seenNonces = new Map<string, number>();

  constructor(options?: { configDir?: string; allowTestOrigin?: boolean }) {
    this.configDir = getMeadowConfigDir(options?.configDir);
    this.authFilePath = getAuthFilePath(this.configDir);
    this.allowTestOrigin = Boolean(options?.allowTestOrigin);
    this.token = this.loadOrCreateToken();
  }

  private loadOrCreateToken(): string {
    fs.mkdirSync(this.configDir, { recursive: true, mode: 0o700 });

    if (fs.existsSync(this.authFilePath)) {
      try {
        const raw = fs.readFileSync(this.authFilePath, "utf8");
        const parsed = JSON.parse(raw) as Partial<AuthFileData>;
        if (typeof parsed.token === "string" && parsed.token.length >= 32) {
          this.createdAt = typeof parsed.createdAt === "number" ? parsed.createdAt : Date.now();
          this.pairedOrigin =
            typeof parsed.pairedOrigin === "string" ? parsed.pairedOrigin : undefined;
          return parsed.token;
        }
      } catch {
        // Regenerate corrupted auth file below.
      }
    }

    return this.writeState(crypto.randomBytes(32).toString("hex"), undefined);
  }

  private writeState(token: string, pairedOrigin: string | undefined): string {
    this.token = token;
    this.createdAt = Date.now();
    this.pairedOrigin = pairedOrigin;

    const payload: AuthFileData = {
      token,
      createdAt: this.createdAt,
      ...(pairedOrigin ? { pairedOrigin } : {})
    };
    const tmpPath = path.join(this.configDir, `auth.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600
    });
    fs.renameSync(tmpPath, this.authFilePath);
    return token;
  }

  getToken(): string {
    return this.token;
  }

  getPairedOrigin(): string | undefined {
    return this.pairedOrigin;
  }

  rotateToken(): string {
    this.seenNonces.clear();
    return this.writeState(crypto.randomBytes(32).toString("hex"), undefined);
  }

  verifyToken(candidate: string | undefined): boolean {
    if (!candidate) return false;
    return timingSafeEqualHex(this.token, candidate);
  }

  isValidExtensionOriginFormat(originHeader: string | undefined): boolean {
    if (this.allowTestOrigin && originHeader === "moz-extension://meadow-test") {
      return true;
    }
    if (!originHeader || typeof originHeader !== "string") {
      return false;
    }
    return /^moz-extension:\/\/[0-9a-fA-F-]{8,}$/.test(originHeader);
  }

  isAllowedExtensionOrigin(originHeader: string | undefined): boolean {
    if (!this.isValidExtensionOriginFormat(originHeader)) {
      return false;
    }
    if (this.pairedOrigin && this.pairedOrigin !== originHeader) {
      return false;
    }
    return true;
  }

  pinExtensionOrigin(originHeader: string): void {
    if (!this.isValidExtensionOriginFormat(originHeader)) {
      return;
    }
    if (this.pairedOrigin !== originHeader) {
      this.writeState(this.token, originHeader);
    }
  }

  verifyWsClientProof(serverNonce: string, clientNonce: string, clientProof: string): boolean {
    const expected = computeWsClientProof(this.token, serverNonce, clientNonce);
    return timingSafeEqualHex(expected, clientProof);
  }

  createWsServerProof(clientNonce: string, serverNonce: string): string {
    return computeWsServerProof(this.token, clientNonce, serverNonce);
  }

  createHealthProof(clientNonce: string, pid: number, port: number, version: string): string {
    return computeHealthProof(this.token, clientNonce, pid, port, version);
  }

  verifySignedHttpRequest(params: {
    method: string;
    pathWithQuery: string;
    timestampHeader: string | undefined;
    nonceHeader: string | undefined;
    signatureHeader: string | undefined;
    bodyText: string;
  }): boolean {
    const { timestampHeader, nonceHeader, signatureHeader } = params;
    if (!timestampHeader || !nonceHeader || !signatureHeader) {
      return false;
    }
    if (nonceHeader.length < 16 || nonceHeader.length > 128) {
      return false;
    }

    const ts = Number(timestampHeader);
    const now = Date.now();
    if (!Number.isFinite(ts) || Math.abs(now - ts) > HTTP_CLOCK_SKEW_MS) {
      return false;
    }

    this.pruneExpiredNonces(now);
    if (this.seenNonces.has(nonceHeader)) {
      return false;
    }

    const expected = computeHttpSignature({
      token: this.token,
      method: params.method,
      pathWithQuery: params.pathWithQuery,
      timestamp: timestampHeader,
      nonce: nonceHeader,
      bodyText: params.bodyText
    });
    if (!timingSafeEqualHex(expected, signatureHeader)) {
      return false;
    }

    if (this.seenNonces.size >= MAX_NONCE_CACHE_SIZE) {
      const oldestKey = this.seenNonces.keys().next().value;
      if (oldestKey) this.seenNonces.delete(oldestKey);
    }
    this.seenNonces.set(nonceHeader, now);
    return true;
  }

  private pruneExpiredNonces(now: number): void {
    for (const [nonce, seenAt] of this.seenNonces.entries()) {
      if (now - seenAt > HTTP_CLOCK_SKEW_MS * 2) {
        this.seenNonces.delete(nonce);
      }
    }
  }
}
