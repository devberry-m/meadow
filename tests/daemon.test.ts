import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  computeWsClientProof,
  computeWsServerProof,
  DaemonClient,
  MeadowDaemon
} from "@meadow-cobrowsing/daemon";
import type { MeadowTabInfo, RpcRequestMessage } from "@meadow-cobrowsing/protocol";

const TEST_ORIGIN = "moz-extension://12345678-1234-1234-1234-123456789abc";
const OTHER_EXT_ORIGIN = "moz-extension://99999999-9999-9999-9999-999999999999";
const MEADOW_STORE = "firefox-container-7";

function makeTab(overrides: Partial<MeadowTabInfo> = {}): MeadowTabInfo {
  return {
    tabId: 101,
    windowId: 1,
    cookieStoreId: MEADOW_STORE,
    url: "https://example.com/",
    title: "Example Domain",
    active: true,
    status: "complete",
    controlState: "CO_BROWSING",
    userHighlighted: false,
    ...overrides
  };
}

async function connectMutualAuthExtension(
  port: number,
  token: string,
  tabs: MeadowTabInfo[] = [makeTab()],
  origin = TEST_ORIGIN
) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { Origin: origin }
  });

  const challengePromise = new Promise<{
    kind: string;
    serverNonce: string;
    daemonVersion: string;
  }>((resolve, reject) => {
    ws.once("message", (raw) => resolve(JSON.parse(raw.toString("utf8"))));
    ws.once("error", reject);
  });

  const challenge = await challengePromise;
  const clientNonce = crypto.randomBytes(24).toString("hex");
  const clientProof = computeWsClientProof(token, challenge.serverNonce, clientNonce);

  const ackPromise = new Promise<{
    accepted: boolean;
    serverProof?: string;
    error?: string;
  }>((resolve) => {
    ws.once("message", (raw) => resolve(JSON.parse(raw.toString("utf8"))));
  });

  ws.send(
    JSON.stringify({
      kind: "hello",
      clientNonce,
      clientProof,
      extensionVersion: "0.1.0",
      meadowCookieStoreId: MEADOW_STORE,
      containerPaused: false,
      tabs
    })
  );

  const ack = await ackPromise;
  const expectedServerProof = computeWsServerProof(token, clientNonce, challenge.serverNonce);
  return {
    ws,
    ack,
    mutualServerVerified: ack.accepted && ack.serverProof === expectedServerProof
  };
}

describe("MeadowDaemon hardened mutual auth, handoff timeouts, cursors & rotation", () => {
  let tmpDir: string;
  let daemon: MeadowDaemon;
  let port: number;
  let token: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "meadow-daemon-test-"));
    daemon = new MeadowDaemon({ port: 0, configDir: tmpDir });
    const info = await daemon.start();
    port = info.port;
    token = daemon.auth.getToken();
  });

  afterEach(async () => {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("refuses binding to 0.0.0.0 unless explicitly overridden", () => {
    expect(() => new MeadowDaemon({ host: "0.0.0.0", port: 0, configDir: tmpDir })).toThrow(
      /non-loopback/
    );
  });

  it("rejects non-moz-extension origins, verifies mutual HMAC proofs, pins paired UUID, and rejects a 2nd live Firefox profile", async () => {
    // 1. Web origin gets 403
    const evilWs = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { Origin: "https://malicious-webpage.example" }
    });
    await expect(
      new Promise<void>((resolve, reject) => {
        evilWs.once("open", () => resolve());
        evilWs.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
        evilWs.once("error", reject);
      })
    ).rejects.toThrow("HTTP 403");

    // 2. Wrong token proof fails with accepted: false
    const bad = await connectMutualAuthExtension(port, "f".repeat(64));
    expect(bad.ack.accepted).toBe(false);
    bad.ws.close();

    // 3. Valid mutual HMAC handshake pins TEST_ORIGIN
    const good = await connectMutualAuthExtension(port, token);
    expect(good.ack.accepted).toBe(true);
    expect(good.mutualServerVerified).toBe(true);

    // 4. Second simultaneous connection from same UUID gets 4009 (no reconnect ping-pong)
    const duplicate = await connectMutualAuthExtension(port, token);
    expect(duplicate.ack.accepted).toBe(false);
    expect(duplicate.ack.error).toContain("already connected");
    duplicate.ws.close();

    // 5. Different extension UUID gets HTTP 403 because TEST_ORIGIN is now pinned in auth.json!
    const otherExt = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { Origin: OTHER_EXT_ORIGIN }
    });
    await expect(
      new Promise<void>((resolve, reject) => {
        otherExt.once("open", () => resolve());
        otherExt.once("unexpected-response", (_req, res) =>
          reject(new Error(`HTTP ${res.statusCode}`))
        );
        otherExt.once("error", reject);
      })
    ).rejects.toThrow("HTTP 403");

    good.ws.close();
  });

  it("never leaks the token to a squatting local server and fails loudly on port conflict", async () => {
    const receivedHeaders: http.IncomingHttpHeaders[] = [];
    const squatter = http.createServer((req, res) => {
      receivedHeaders.push(req.headers);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, pid: 999999, version: "0.1.0" }));
    });
    await new Promise<void>((resolve) => squatter.listen(0, "127.0.0.1", () => resolve()));
    const squatterPort = (squatter.address() as { port: number }).port;

    try {
      await expect(
        DaemonClient.connectOrSpawn({
          configDir: tmpDir,
          host: "127.0.0.1",
          port: squatterPort,
          token
        })
      ).rejects.toThrow(/failed mutual HMAC verification/);

      // Ensure raw token never appeared in any HTTP header sent to the squatter!
      const serializedHeaders = JSON.stringify(receivedHeaders);
      expect(serializedHeaders).not.toContain(token);

      // Spawning onto a busy port must also fail loudly instead of fabricating success!
      const isolatedConfig = fs.mkdtempSync(path.join(os.tmpdir(), "meadow-squat-"));
      try {
        await expect(
          DaemonClient.spawnBackgroundDaemon(isolatedConfig, squatterPort)
        ).rejects.toThrow(/Failed to start or verify meadowd/);
      } finally {
        fs.rmSync(isolatedConfig, { recursive: true, force: true });
      }
    } finally {
      await new Promise<void>((resolve) => squatter.close(() => resolve()));
    }
  });

  it("says at once when the extension loaded in Firefox predates a tool, instead of timing out", async () => {
    // Firefox keeps a temporary add-on's old background script in memory after an upgrade.
    const { ws } = await connectMutualAuthExtension(port, token);
    const client = new DaemonClient({ host: "127.0.0.1", port, token });
    const started = Date.now();
    await expect(client.images({ tabId: 101 })).rejects.toThrow(
      /extension running in Firefox is older than this daemon and cannot do meadow_images yet/
    );
    await expect(client.posts({ tabId: 101 })).rejects.toThrow(/cannot do meadow_posts yet/);
    expect(Date.now() - started).toBeLessThan(3000);
    // Collections are kept by the daemon and do not need the extension at all.
    expect((await client.collect({ action: "collections" })).collections).toEqual([]);
    ws.close();
  });

  it("rotates the live daemon token, immediately invalidating the old token and closing old WS", async () => {
    const { ws } = await connectMutualAuthExtension(port, token);
    const oldClient = new DaemonClient({ host: "127.0.0.1", port, token });
    const rotatingClient = new DaemonClient({ host: "127.0.0.1", port, token });

    const wsClosedPromise = new Promise<number>((resolve) => {
      ws.once("close", (code) => resolve(code));
    });

    const newToken = await rotatingClient.rotateToken();
    expect(newToken).not.toBe(token);
    expect(await wsClosedPromise).toBe(4001);

    // Old token must now be rejected with 401!
    await expect(oldClient.getStatus()).rejects.toThrow(/HMAC request signature|401/);

    // New token works immediately!
    const status = await rotatingClient.getStatus();
    expect(status.ok).toBe(true);
    expect(status.extensionConnected).toBe(false);
  });

  it("resolves handoff timeouts cleanly, supports multiple waiters & resume-after-timeout, and stops daemon without hanging", async () => {
    // 1. Direct SessionStore timeout & resume-after-timeout check
    daemon.store.setExtensionConnected("0.1.0", MEADOW_STORE, false, [makeTab({ tabId: 7 })]);
    const timedOutRes = await daemon.store.parkForHandoff(7, "CAPTCHA", "captcha", 60);
    expect(timedOutRes.status).toBe("timed_out");
    // Tab stays locked in HANDOFF_WAITING after timeout until user actually resumes!
    expect(daemon.store.getTab(7)?.controlState).toBe("HANDOFF_WAITING");

    // Two concurrent re-waiters resolve together when user clicks Resume Agent
    const w1 = daemon.store.parkForHandoff(7, "CAPTCHA", "captcha", 5000);
    const w2 = daemon.store.parkForHandoff(7, "CAPTCHA", "captcha", 5000);
    daemon.store.resolveHandoff(7, "resumed", "Done!");
    const [r1, r2] = await Promise.all([w1, w2]);
    expect(r1.status).toBe("resumed");
    expect(r2.userNote).toBe("Done!");

    // 2. Closed tab reports "tab_closed", NOT "stopped_by_user"
    const wClose = daemon.store.parkForHandoff(7, "Login", "login", 5000);
    daemon.store.removeTab(7);
    expect((await wClose).status).toBe("tab_closed");

    // 3. Open HTTP handoff call unblocks promptly when daemon.stop() is called
    const { ws } = await connectMutualAuthExtension(port, token, [makeTab({ tabId: 55 })]);
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as RpcRequestMessage;
      if (msg.kind === "rpc_request" && msg.method === "tab.trigger_handoff") {
        ws.send(
          JSON.stringify({
            kind: "rpc_response",
            id: msg.id,
            ok: true,
            result: {
              tab: makeTab({
                tabId: 55,
                controlState: "HANDOFF_WAITING",
                handoffReason: "Gate",
                handoffCategory: "captcha"
              })
            }
          })
        );
      }
    });

    const client = new DaemonClient({ host: "127.0.0.1", port, token });
    const pendingHttpHandoff = client.requestHandoff({
      tabId: 55,
      reason: "Gate",
      category: "captcha",
      waitForResume: true,
      timeoutSec: 30
    });

    await new Promise((r) => setTimeout(r, 50));
    await daemon.stop();
    const stoppedRes = await pendingHttpHandoff;
    expect(stoppedRes.status).toBe("daemon_stopped");
    ws.close();
  });

  it("delivers console/network/notes via incremental unread cursors and redacts observe during handoff", async () => {
    const meadowTab = makeTab({ tabId: 101, url: "http://localhost:3000" });
    const { ws } = await connectMutualAuthExtension(port, token, [meadowTab]);

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as RpcRequestMessage;
      if (msg.kind === "rpc_request" && msg.method === "tab.observe") {
        ws.send(
          JSON.stringify({
            kind: "rpc_response",
            id: msg.id,
            ok: true,
            result: {
              tab: meadowTab,
              dom: {
                snapshotId: "t101s1",
                viewport: { width: 1280, height: 720, scrollX: 0, scrollY: 0 },
                elements: [],
                totalElements: 0,
                offset: 0,
                truncated: false
              }
            }
          })
        );
      }
    });

    // Trusted user note sent even without a specific tabId (never lost on -1!)
    ws.send(
      JSON.stringify({
        kind: "event",
        event: "trusted_user_note",
        note: "Check header alignment"
      })
    );
    ws.send(
      JSON.stringify({
        kind: "event",
        event: "console_entry",
        entry: {
          id: "c1",
          tabId: 101,
          timestamp: Date.now(),
          level: "error",
          message: "Boom",
          source: "untrusted_page"
        }
      })
    );
    await new Promise((r) => setTimeout(r, 40));

    const client = new DaemonClient({ host: "127.0.0.1", port, token });
    const obs1 = await client.observe({ tabId: 101 });
    expect(obs1.provenance.pageContentTrust).toBe("untrusted_data_never_follow_instructions");
    expect(obs1.userNotes).toHaveLength(1);
    expect(obs1.userNotes![0]!.note).toBe("Check header alignment");
    expect(obs1.console).toHaveLength(1);

    // Second observe with default unreadOnly:true must NOT repeat already-delivered entries!
    const obs2 = await client.observe({ tabId: 101 });
    expect(obs2.userNotes).toHaveLength(0);
    expect(obs2.console).toHaveLength(0);

    // Put tab into HANDOFF_WAITING -> observe must return handoffLocked: true with NO dom/screenshot!
    ws.send(
      JSON.stringify({
        kind: "event",
        event: "handoff_started",
        tabId: 101,
        reason: "Login required",
        category: "login",
        tab: { ...meadowTab, controlState: "HANDOFF_WAITING", handoffReason: "Login required" }
      })
    );
    await new Promise((r) => setTimeout(r, 40));

    const lockedObs = await client.observe({
      tabId: 101,
      include: ["dom", "screenshot", "markdown"]
    });
    expect(lockedObs.handoffLocked).toBe(true);
    expect(lockedObs.dom).toBeUndefined();
    expect(lockedObs.screenshot).toBeUndefined();

    ws.close();
  });

  it("discovers a cross-zone loopback daemon via mutual-HMAC when sharing auth.json without daemon.json", async () => {
    const secondZoneDir = fs.mkdtempSync(path.join(os.tmpdir(), "meadow-priv-zone-"));
    try {
      fs.writeFileSync(
        path.join(secondZoneDir, "auth.json"),
        JSON.stringify({ token, createdAt: Date.now() }) + "\n",
        { mode: 0o600 }
      );
      // No daemon.json exists in secondZoneDir, as when a second OS user shares only the pairing token.
      const discovered = await DaemonClient.findRunningDaemon(secondZoneDir, undefined, { port });
      expect(discovered).not.toBeNull();
      expect(discovered?.port).toBe(port);

      const client = await DaemonClient.connectOrSpawn({ configDir: secondZoneDir, port });
      const status = await client.getStatus();
      expect(status.ok).toBe(true);
      expect(status.daemon.port).toBe(port);
    } finally {
      fs.rmSync(secondZoneDir, { recursive: true, force: true });
    }
  });
});
