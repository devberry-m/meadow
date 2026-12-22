import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { DaemonClient, MeadowDaemon } from "@meadow-cobrowsing/daemon";
import { parseCliArgs, runCli } from "../packages/cli/src/cli.js";
import { ExtensionWsBridge } from "../packages/extension/src/background/ws-bridge.js";

// Firefox provides this to the add-on; Node.js has it built in only from version 22.
(globalThis as { WebSocket?: unknown }).WebSocket ??= WebSocket;

const CONTENT_BUNDLE_PATH = path.resolve(
  __dirname,
  "../packages/extension/dist/content.js"
);

function loadShippedContentBundleInJsdom(html: string, url = "https://hostile.example/") {
  const dom = new JSDOM(html, { url, runScripts: "outside-only" });
  const sentMessages: Array<{ type: string; [k: string]: unknown }> = [];
  const messageListeners: Array<(msg: unknown) => Promise<unknown> | undefined> = [];

  // Simulate non-zero layout bounds on visible elements in JSDOM
  dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
    return {
      x: 12,
      y: 24,
      width: 140,
      height: 36,
      top: 24,
      left: 12,
      right: 152,
      bottom: 60,
      toJSON: () => ({})
    } as DOMRect;
  };

  const fakeBrowser = {
    runtime: {
      sendMessage: async (msg: { type: string; [k: string]: unknown }) => {
        sentMessages.push(msg);
        if (msg.type === "content.request_initial_state") {
          return { controlState: "CO_BROWSING", userHighlighted: false };
        }
        return { ok: true };
      },
      onMessage: {
        addListener: (cb: (msg: unknown) => Promise<unknown> | undefined) => {
          messageListeners.push(cb);
        }
      }
    }
  };

  (dom.window as unknown as { browser: unknown }).browser = fakeBrowser;
  const code = fs.readFileSync(CONTENT_BUNDLE_PATH, "utf8");
  vm.runInContext(code, dom.getInternalVMContext());

  const dispatchFromBackground = async (msg: unknown) => {
    for (const listener of messageListeners) {
      const res = listener(msg);
      if (res !== undefined) return await res;
    }
    return undefined;
  };

  return { dom, sentMessages, dispatchFromBackground };
}

describe("Adversarial Security Regression Suite", () => {
  it("hostile page cannot inspect closed HUD shadowRoot, delete HUD permanently, unlock handoff, or pause via synthetic Escape; agent press Escape does not pause", async () => {
    const { dom, sentMessages, dispatchFromBackground } = loadShippedContentBundleInJsdom(
      `<!DOCTYPE html><html><body><button id="b">Dialog</button></body></html>`
    );

    await new Promise((r) => setTimeout(r, 15));
    await dispatchFromBackground({
      type: "content.sync_state",
      controlState: "HANDOFF_WAITING",
      handoffReason: "Solve challenge"
    });

    const host = dom.window.document.getElementById("meadow-agent-hud-host")!;
    expect(host).toBeTruthy();
    // Closed shadow root blocks page DOM access completely
    expect(host.shadowRoot).toBeNull();

    // Hostile page removes the HUD host -> MutationObserver restores it immediately
    host.remove();
    await new Promise((r) => setTimeout(r, 15));
    expect(dom.window.document.getElementById("meadow-agent-hud-host")).toBe(host);

    // Switch to CO_BROWSING and run agent `{ type: "press", key: "Escape" }` -> must NOT pause agent!
    await dispatchFromBackground({
      type: "content.sync_state",
      controlState: "CO_BROWSING"
    });
    sentMessages.length = 0;

    const stepRes = (await dispatchFromBackground({
      type: "content.interact_step",
      action: { type: "press", key: "Escape" }
    })) as { ok: boolean };
    expect(stepRes.ok).toBe(true);
    expect(sentMessages.some((m) => m.type === "content.user_pause_agent")).toBe(false);

    // Hostile page dispatches synthetic Escape while AGENT_ACTIVE -> ignored because !ev.isTrusted!
    await dispatchFromBackground({
      type: "content.sync_state",
      controlState: "AGENT_ACTIVE"
    });
    dom.window.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
    expect(sentMessages.some((m) => m.type === "content.user_pause_agent")).toBe(false);
  });

  it("hostile page cannot forge user selections without trusted gesture or forge CustomEvent console payloads", async () => {
    const { dom, sentMessages } = loadShippedContentBundleInJsdom(
      `<!DOCTYPE html><html><body><p id="p">PROMPT INJECTION PAYLOAD</p></body></html>`
    );
    await new Promise((r) => setTimeout(r, 15));
    sentMessages.length = 0;

    // 1. Forged selection from page script (no preceding trusted pointer/key event)
    const range = dom.window.document.createRange();
    range.selectNodeContents(dom.window.document.getElementById("p")!);
    const sel = dom.window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    dom.window.document.dispatchEvent(new dom.window.Event("selectionchange"));

    // 2. Forged 1MB CustomEvent("__meadow_page_telemetry__")
    dom.window.dispatchEvent(
      new dom.window.CustomEvent("__meadow_page_telemetry__", {
        detail: JSON.stringify({
          level: "error",
          message: "A".repeat(1_000_000)
        })
      })
    );

    await new Promise((r) => setTimeout(r, 350));
    expect(sentMessages).toHaveLength(0);
  });

  it("ExtensionWsBridge never sends raw token to a squatting WebSocket server and refuses unverified RPCs", async () => {
    const receivedFrames: string[] = [];
    let rpcExecuted = false;

    const squatterHttp = http.createServer();
    const squatterWs = new WebSocketServer({ server: squatterHttp });
    squatterWs.on("connection", (ws) => {
      ws.send(
        JSON.stringify({
          kind: "server_challenge",
          serverNonce: "a".repeat(64),
          daemonVersion: "0.1.0"
        })
      );

      ws.on("message", (raw) => {
        receivedFrames.push(raw.toString("utf8"));
        // Squatter replies with bogus serverProof and immediately attempts to inject an RPC!
        ws.send(
          JSON.stringify({
            kind: "hello_ack",
            accepted: true,
            daemonVersion: "0.1.0",
            serverProof: "0".repeat(64)
          })
        );
        ws.send(
          JSON.stringify({
            kind: "rpc_request",
            id: "evil-1",
            method: "tab.navigate",
            params: { url: "https://attacker.example" }
          })
        );
      });
    });

    await new Promise<void>((resolve) => squatterHttp.listen(0, "127.0.0.1", () => resolve()));
    const squatterPort = (squatterHttp.address() as { port: number }).port;
    const secretToken = "9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0";

    const states: string[] = [];
    const bridge = new ExtensionWsBridge({
      getMeadowCookieStoreId: async () => "firefox-container-1",
      getMeadowTabs: async () => [],
      isContainerPaused: () => false,
      onRpcRequest: async () => {
        rpcExecuted = true;
        return {};
      },
      onStateChange: (s) => states.push(s)
    });

    try {
      bridge.configure({
        host: "127.0.0.1",
        port: squatterPort,
        token: secretToken,
        enabled: true
      });

      await new Promise((r) => setTimeout(r, 150));

      // Raw token was NEVER transmitted over the socket!
      expect(receivedFrames.length).toBeGreaterThan(0);
      expect(receivedFrames.join(" ")).not.toContain(secretToken);

      // Bogus serverProof triggered auth_failed and blocked RPC execution!
      expect(states).toContain("auth_failed");
      expect(rpcExecuted).toBe(false);
    } finally {
      bridge.stop();
      await new Promise<void>((resolve) => squatterWs.close(() => resolve()));
      await new Promise<void>((resolve) => squatterHttp.close(() => resolve()));
    }
  });

  it("CLI `meadow pair --rotate` rotates live daemon token and CLI flag parser separates flags before positionals", async () => {
    const parsed = parseCliArgs(["open", "--config-dir", "/tmp/custom", "https://example.org"]);
    expect(parsed.positionals).toEqual(["open", "https://example.org"]);
    expect(parsed.values.get("--config-dir")).toBe("/tmp/custom");

    const parsedDaemon = parseCliArgs(["daemon", "--config-dir", "/tmp/custom", "stop"]);
    expect(parsedDaemon.positionals).toEqual(["daemon", "stop"]);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "meadow-cli-rot-"));
    const daemon = new MeadowDaemon({ port: 0, configDir: tmpDir });
    const info = await daemon.start();
    const initialToken = daemon.auth.getToken();

    try {
      const cliOut: string[] = [];
      const code = await runCli(
        ["pair", "--rotate", "--config-dir", tmpDir, "--port", String(info.port)],
        {
          stdout: (t) => cliOut.push(t),
          stderr: (t) => cliOut.push(t)
        }
      );
      expect(code).toBe(0);

      const printed = cliOut.join("");
      const match = /Pairing Token\s+:\s+([0-9a-f]{64})/.exec(printed);
      expect(match).toBeTruthy();
      const rotatedToken = match![1]!;
      expect(rotatedToken).not.toBe(initialToken);

      // Old token rejected by running daemon; newly printed token accepted!
      const staleClient = new DaemonClient({
        host: "127.0.0.1",
        port: info.port,
        token: initialToken
      });
      await expect(staleClient.getStatus()).rejects.toThrow();

      const freshClient = new DaemonClient({
        host: "127.0.0.1",
        port: info.port,
        token: rotatedToken
      });
      const status = await freshClient.getStatus();
      expect(status.ok).toBe(true);
    } finally {
      await daemon.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
