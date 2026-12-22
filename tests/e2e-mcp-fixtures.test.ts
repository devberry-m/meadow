import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket as NodeWs } from "ws";
import { DaemonClient, MeadowDaemon } from "@meadow-cobrowsing/daemon";
import { createMeadowMcpServer } from "@meadow-cobrowsing/mcp";
import { runCli } from "../packages/cli/src/cli.js";
import type {
  BrowserCookieLike,
  BrowserTabLike,
  ContextualIdentityLike
} from "../packages/extension/src/background/container-manager.js";
import {
  type ExtensionBrowserApi,
  ExtensionController,
  type MessageSenderLike
} from "../packages/extension/src/background/controller.js";

const FIXTURES_DIR = path.resolve(__dirname, "fixtures");
const CONTENT_BUNDLE_PATH = path.resolve(
  __dirname,
  "../packages/extension/dist/content.js"
);
const EXT_UUID = "abcdef01-2345-6789-abcd-ef0123456789";
const EXT_ORIGIN = `moz-extension://${EXT_UUID}`;
const SIDEBAR_URL = `${EXT_ORIGIN}/sidebar/sidebar.html`;
const TINY_JPEG_DATA_URL =
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

interface SimulatedTabContext {
  tab: BrowserTabLike;
  dom?: JSDOM;
  contentListeners: Array<(msg: unknown) => Promise<unknown> | undefined>;
}

/**
 * Full-stack integration harness running the REAL `ExtensionController`, REAL `ExtensionWsBridge`,
 * REAL shipped `dist/content.js` bundle, REAL `MeadowDaemon`, and REAL `McpServer`.
 */
function createSimulatedFirefoxEnvironment(onGameEvent?: (kind: "click" | "right") => void) {
  const storageData: Record<string, unknown> = {};
  const containers = new Map<string, ContextualIdentityLike>();
  const tabs = new Map<number, SimulatedTabContext>();
  const cookies: BrowserCookieLike[] = [];
  const notificationsFired: Array<{ id: string; title: string; message: string }> = [];

  let nextContainerSeq = 1;
  let nextTabId = 100;
  let registeredContentCookieStore: string | undefined;

  const updatedListeners = new Set<
    (tabId: number, changeInfo: { status?: string; url?: string }, tab: BrowserTabLike) => void
  >();
  const removedListeners = new Set<(tabId: number) => void>();
  const committedListeners = new Set<
    (details: { tabId: number; frameId: number; url: string; transitionType?: string }) => void
  >();
  const runtimeListeners = new Set<
    (msg: unknown, sender: MessageSenderLike) => unknown
  >();

  const dispatchRuntimeMessage = async (msg: unknown, sender: MessageSenderLike) => {
    for (const cb of runtimeListeners) {
      const res = cb(msg, sender);
      if (res !== undefined) {
        return await res;
      }
    }
    return undefined;
  };

  const injectShippedContentScriptIntoTab = (ctx: SimulatedTabContext) => {
    if (!ctx.dom) return;
    ctx.contentListeners = [];
    ctx.dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
      return {
        x: 20,
        y: 30,
        width: 200,
        height: 48,
        top: 30,
        left: 20,
        right: 220,
        bottom: 78,
        toJSON: () => ({})
      } as DOMRect;
    };

    const tabBrowser = {
      runtime: {
        sendMessage: (msg: unknown) =>
          dispatchRuntimeMessage(msg, { tab: ctx.tab, url: ctx.tab.url }),
        onMessage: {
          addListener: (cb: (msg: unknown) => Promise<unknown> | undefined) => {
            ctx.contentListeners.push(cb);
          }
        }
      }
    };

    (ctx.dom.window as unknown as { browser: unknown }).browser = tabBrowser;
    const bundleCode = fs.readFileSync(CONTENT_BUNDLE_PATH, "utf8");
    vm.runInContext(bundleCode, ctx.dom.getInternalVMContext());
  };

  const loadUrlIntoTab = async (ctx: SimulatedTabContext, url: string) => {
    ctx.tab.url = url;
    ctx.tab.status = "loading";
    for (const cb of updatedListeners) cb(ctx.tab.id!, { status: "loading", url }, ctx.tab);

    const res = await fetch(url);
    const html = await res.text();
    ctx.dom?.window.close();
    ctx.dom = new JSDOM(html, { url, runScripts: "dangerously" });
    ctx.tab.title = ctx.dom.window.document.title;

    if (url.endsWith("/canvas-game") && onGameEvent) {
      const doc = ctx.dom.window.document;
      doc.getElementById("arcade-canvas")?.addEventListener("click", () => onGameEvent("click"));
      doc.body.addEventListener("keydown", (ev) => {
        if (ev.key === "ArrowRight") onGameEvent("right");
      });
    }

    // Mirror Firefox `browser.contentScripts.register({ cookieStoreId, runAt: "document_start" })`
    if (
      registeredContentCookieStore &&
      ctx.tab.cookieStoreId === registeredContentCookieStore &&
      /^https?:\/\//i.test(url)
    ) {
      injectShippedContentScriptIntoTab(ctx);
    }

    for (const cb of committedListeners) {
      cb({ tabId: ctx.tab.id!, frameId: 0, url, transitionType: "link" });
    }

    ctx.tab.status = "complete";
    for (const cb of updatedListeners) cb(ctx.tab.id!, { status: "complete" }, ctx.tab);
  };

  const api: ExtensionBrowserApi = {
    contextualIdentities: {
      async query({ name }) {
        return Array.from(containers.values()).filter((c) => !name || c.name === name);
      },
      async create({ name, color, icon }) {
        const c: ContextualIdentityLike = {
          cookieStoreId: `firefox-container-${nextContainerSeq++}`,
          name,
          color,
          icon
        };
        containers.set(c.cookieStoreId, c);
        return c;
      },
      async get(id) {
        const c = containers.get(id);
        if (!c) throw new Error("No container");
        return c;
      },
      async remove(id) {
        const c = containers.get(id);
        if (!c) throw new Error("No container");
        containers.delete(id);
        return c;
      }
    },
    cookies: {
      async getAll({ storeId }) {
        return cookies.filter((c) => c.storeId === storeId);
      },
      async remove({ name, storeId }) {
        const i = cookies.findIndex((c) => c.name === name && c.storeId === storeId);
        if (i >= 0) cookies.splice(i, 1);
      }
    },
    contentScripts: {
      async register(opts) {
        registeredContentCookieStore = opts.cookieStoreId;
        return {
          async unregister() {
            if (registeredContentCookieStore === opts.cookieStoreId) {
              registeredContentCookieStore = undefined;
            }
          }
        };
      }
    },
    tabs: {
      async get(tabId) {
        const found = tabs.get(tabId);
        if (!found) throw new Error(`No tab ${tabId}`);
        return { ...found.tab };
      },
      async query({ cookieStoreId, active }) {
        return Array.from(tabs.values())
          .map((c) => ({ ...c.tab }))
          .filter(
            (t) =>
              (!cookieStoreId || t.cookieStoreId === cookieStoreId) &&
              (active === undefined || Boolean(t.active) === active)
          );
      },
      async create(props) {
        const id = ++nextTabId;
        const tab: BrowserTabLike = {
          id,
          windowId: props.windowId ?? 1,
          cookieStoreId: props.cookieStoreId ?? "firefox-default",
          url: props.url ?? "about:blank",
          title: "",
          active: props.active ?? false,
          status: "loading"
        };
        const ctx: SimulatedTabContext = { tab, contentListeners: [] };
        tabs.set(id, ctx);
        if (props.url && /^https?:\/\//i.test(props.url)) {
          await loadUrlIntoTab(ctx, props.url);
        } else {
          tab.status = "complete";
        }
        return { ...ctx.tab };
      },
      async update(tabId, props) {
        const ctx = tabs.get(tabId);
        if (!ctx) throw new Error(`No tab ${tabId}`);
        if (typeof props.active === "boolean") {
          ctx.tab.active = props.active;
        }
        if (props.url && props.url !== ctx.tab.url) {
          await loadUrlIntoTab(ctx, props.url);
        }
        return { ...ctx.tab };
      },
      async remove(tabId) {
        const ctx = tabs.get(tabId);
        ctx?.dom?.window.close();
        tabs.delete(tabId);
        for (const cb of removedListeners) cb(tabId);
      },
      async reload(tabId) {
        const ctx = tabs.get(tabId);
        if (ctx && ctx.tab.url) {
          await loadUrlIntoTab(ctx, ctx.tab.url);
        }
      },
      async sendMessage(tabId, message) {
        const ctx = tabs.get(tabId);
        if (!ctx || ctx.contentListeners.length === 0) {
          throw new Error("No receiving content script");
        }
        for (const cb of ctx.contentListeners) {
          const res = cb(message);
          if (res !== undefined) return await res;
        }
        return undefined;
      },
      async executeScript(tabId) {
        const ctx = tabs.get(tabId);
        if (!ctx) throw new Error("No tab");
        injectShippedContentScriptIntoTab(ctx);
        return [];
      },
      async captureTab(tabId, opts) {
        if (!tabs.has(tabId)) throw new Error("No tab");
        expect(opts?.scale).toBe(1);
        return TINY_JPEG_DATA_URL;
      },
      onUpdated: {
        addListener: (cb) => updatedListeners.add(cb),
        removeListener: (cb) => updatedListeners.delete(cb)
      },
      onRemoved: {
        addListener: (cb) => removedListeners.add(cb)
      }
    },
    windows: {
      async update() {}
    },
    notifications: {
      async create(id, opts) {
        notificationsFired.push({ id, title: opts.title, message: opts.message });
        return id;
      },
      async clear() {
        return true;
      },
      onClicked: {
        addListener() {}
      }
    },
    webNavigation: {
      onCommitted: {
        addListener: (cb) => committedListeners.add(cb)
      },
      onDOMContentLoaded: {
        addListener() {},
        removeListener() {}
      }
    },
    webRequest: {
      onCompleted: {
        addListener() {}
      },
      onErrorOccurred: {
        addListener() {}
      }
    },
    storage: {
      local: {
        async get(key) {
          return key in storageData ? { [key]: storageData[key] } : {};
        },
        async set(items) {
          Object.assign(storageData, items);
        }
      }
    },
    runtime: {
      getURL: (p) => `${EXT_ORIGIN}/${p.replace(/^\//, "")}`,
      async sendMessage() {
        return undefined;
      },
      onMessage: {
        addListener: (cb) => runtimeListeners.add(cb)
      }
    }
  };

  const sendPrivilegedSidebarMessage = (msg: Record<string, unknown>) =>
    dispatchRuntimeMessage(msg, { url: SIDEBAR_URL });

  const sendUnprivilegedTabMessage = (tabId: number, msg: Record<string, unknown>) => {
    const ctx = tabs.get(tabId);
    return dispatchRuntimeMessage(msg, { tab: ctx?.tab, url: ctx?.tab.url });
  };

  const replaceTabPageForPostChallenge = async (tabId: number, newUrl: string) => {
    const ctx = tabs.get(tabId);
    if (ctx) {
      await loadUrlIntoTab(ctx, newUrl);
    }
  };

  return {
    api,
    tabs,
    notificationsFired,
    sendPrivilegedSidebarMessage,
    sendUnprivilegedTabMessage,
    replaceTabPageForPostChallenge
  };
}

describe("Full-Stack End-to-End Integration: MCP <-> Daemon <-> Real ExtensionController <-> Shipped Content Bundle", () => {
  const originalGlobalWs = globalThis.WebSocket;
  let tmpDir: string;
  let fixtureServer: http.Server;
  let fixtureBaseUrl: string;
  let daemon: MeadowDaemon;
  let daemonPort: number;
  let token: string;
  let controller: ExtensionController;
  let firefoxEnv: ReturnType<typeof createSimulatedFirefoxEnvironment>;
  let mcpClient: Client;
  let gameState = { x: 0, clicks: 0 };

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "meadow-fullstack-"));
    gameState = { x: 0, clicks: 0 };

    // Emulate Firefox attaching its `Origin: moz-extension://<uuid>` header on extension WebSockets
    class FirefoxExtensionWebSocket extends NodeWs {
      constructor(address: string | URL, protocols?: string | string[]) {
        super(address, protocols, { headers: { Origin: EXT_ORIGIN } });
      }
    }
    globalThis.WebSocket = FirefoxExtensionWebSocket as unknown as typeof globalThis.WebSocket;

    // 1. Local HTTP fixture server
    fixtureServer = http.createServer((req, res) => {
      if (req.url === "/dev-app") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(fs.readFileSync(path.join(FIXTURES_DIR, "dev-app.html"), "utf8"));
      } else if (req.url === "/canvas-game") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(fs.readFileSync(path.join(FIXTURES_DIR, "canvas-game.html"), "utf8"));
      } else if (req.url === "/mock-challenge") {
        res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" });
        res.end(fs.readFileSync(path.join(FIXTURES_DIR, "mock-challenge.html"), "utf8"));
      } else {
        res.writeHead(404);
        res.end("Not found");
      }
    });
    await new Promise<void>((resolve) => fixtureServer.listen(0, "127.0.0.1", () => resolve()));
    fixtureBaseUrl = `http://127.0.0.1:${(fixtureServer.address() as { port: number }).port}`;

    // 2. Start real MeadowDaemon (strict Origin enforcement — allowTestOrigin: false!)
    daemon = new MeadowDaemon({ port: 0, configDir: tmpDir });
    const info = await daemon.start();
    daemonPort = info.port;
    token = daemon.auth.getToken();

    // 3. Start REAL ExtensionController and pair via privileged Sidebar message!
    firefoxEnv = createSimulatedFirefoxEnvironment((ev) => {
      if (ev === "click") gameState.clicks += 1;
      if (ev === "right") gameState.x += 10;
    });
    controller = new ExtensionController(firefoxEnv.api);
    await controller.init();

    await firefoxEnv.sendPrivilegedSidebarMessage({
      type: "sidebar.save_pairing",
      host: "127.0.0.1",
      port: daemonPort,
      token,
      enabled: true
    });

    // Wait for mutual HMAC WebSocket handshake to complete
    const deadline = Date.now() + 3000;
    while (!daemon.store.isExtensionConnected() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(daemon.store.isExtensionConnected()).toBe(true);

    // 4. Connect real MCP Client <-> Meadow MCP Server
    const daemonClient = new DaemonClient({ host: "127.0.0.1", port: daemonPort, token });
    const mcpServer = createMeadowMcpServer(async () => daemonClient);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    mcpClient = new Client({ name: "antigravity-gemini-e2e", version: "1.0.0" });
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);
  });

  afterEach(async () => {
    await mcpClient.close();
    controller.wsBridge.stop();
    for (const ctx of firefoxEnv.tabs.values()) {
      ctx.dom?.window.close();
    }
    await daemon.stop();
    await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
    globalThis.WebSocket = originalGlobalWs;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("drives a web app via real ExtensionController with snapshot-scoped refs & explicit tabId", async () => {
    const navRes = await mcpClient.callTool({
      name: "meadow_navigate",
      arguments: { url: `${fixtureBaseUrl}/dev-app` }
    });
    const navJson = JSON.parse((navRes.content as Array<{ text: string }>)[0]!.text);
    const tabId: number = navJson.tab.tabId;

    const obsRes = await mcpClient.callTool({
      name: "meadow_observe",
      arguments: { tabId, include: ["dom", "markdown", "screenshot"] }
    });

    const blocks = obsRes.content as Array<{ type: string; text?: string; data?: string }>;
    expect(blocks.some((b) => b.type === "image")).toBe(true);

    const parsedObs = JSON.parse(blocks[0]!.text!);
    expect(parsedObs.screenshotAttached.scale).toBe(1);
    const inputRef: string = parsedObs.dom.elements.find(
      (e: { tag: string }) => e.tag === "input"
    ).ref;
    const btnRef: string = parsedObs.dom.elements.find(
      (e: { tag: string }) => e.tag === "button"
    ).ref;
    expect(inputRef).toMatch(new RegExp(`^t${tabId}s\\d+:e\\d+$`));

    // Calling meadow_interact with a ref WITHOUT tabId must be rejected!
    const missingTabRes = await mcpClient.callTool({
      name: "meadow_interact",
      arguments: {
        actions: [{ type: "fill", ref: inputRef, text: "MEADOW50" }]
      }
    });
    expect(missingTabRes.isError).toBe(true);

    // Passing explicit matching tabId succeeds!
    const actRes = await mcpClient.callTool({
      name: "meadow_interact",
      arguments: {
        tabId,
        actions: [
          { type: "fill", ref: inputRef, text: "MEADOW50" },
          { type: "click", ref: btnRef }
        ]
      }
    });
    expect(actRes.isError).toBeFalsy();

    const afterObs = await mcpClient.callTool({
      name: "meadow_observe",
      arguments: { tabId, include: ["markdown"] }
    });
    const afterJson = JSON.parse((afterObs.content as Array<{ text: string }>)[0]!.text);
    expect(afterJson.markdown.content).toContain("Applied: MEADOW50");
  });

  it("playtests a <canvas> browser game with key_hold and CSS-1:1 burst frame capture", async () => {
    const navRes = await mcpClient.callTool({
      name: "meadow_navigate",
      arguments: { url: `${fixtureBaseUrl}/canvas-game` }
    });
    const tabId: number = JSON.parse((navRes.content as Array<{ text: string }>)[0]!.text).tab
      .tabId;

    const obs = await mcpClient.callTool({
      name: "meadow_observe",
      arguments: { tabId, include: ["dom"] }
    });
    const obsJson = JSON.parse((obs.content as Array<{ text: string }>)[0]!.text);
    const canvasRef: string = obsJson.dom.elements.find(
      (e: { tag: string }) => e.tag === "canvas"
    ).ref;

    const playRes = await mcpClient.callTool({
      name: "meadow_interact",
      arguments: {
        tabId,
        actions: [
          { type: "click", ref: canvasRef },
          { type: "key_hold", key: "ArrowRight", durationMs: 120 },
          { type: "capture_frames", count: 3, intervalMs: 50 }
        ]
      }
    });

    const blocks = playRes.content as Array<{ type: string }>;
    expect(blocks.filter((b) => b.type === "image")).toHaveLength(3);
    expect(gameState.clicks).toBe(1);
    expect(gameState.x).toBeGreaterThanOrEqual(20);
  });

  it("locks every tool during a challenge handoff and resumes only from the privileged Sidebar UI", async () => {
    const navPromise = mcpClient.callTool({
      name: "meadow_navigate",
      arguments: {
        url: `${fixtureBaseUrl}/mock-challenge`,
        autoWaitOnBlock: true,
        handoffTimeoutSec: 15
      }
    });

    const deadline = Date.now() + 2000;
    while (firefoxEnv.notificationsFired.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(firefoxEnv.notificationsFired).toHaveLength(1);

    const openTabs = daemon.store.listTabs();
    expect(openTabs).toHaveLength(1);
    const tabId = openTabs[0]!.tabId;

    // While in HANDOFF_WAITING, interact, navigate, AND tab close/reload are ALL locked!
    const lockedInteract = await mcpClient.callTool({
      name: "meadow_interact",
      arguments: { tabId, actions: [{ type: "click", x: 30, y: 30 }] }
    });
    expect(lockedInteract.isError).toBe(true);

    const lockedReload = await mcpClient.callTool({
      name: "meadow_tabs",
      arguments: { action: "reload", tabId }
    });
    expect(lockedReload.isError).toBe(true);

    const lockedNavigate = await mcpClient.callTool({
      name: "meadow_navigate",
      arguments: { tabId, url: `${fixtureBaseUrl}/dev-app` }
    });
    expect(lockedNavigate.isError).toBe(true);

    // Observe during handoff returns metadata ONLY (`handoffLocked: true`, zero DOM/screenshot)!
    const lockedObserve = await mcpClient.callTool({
      name: "meadow_observe",
      arguments: { tabId, include: ["dom", "screenshot", "markdown"] }
    });
    const lockedObsJson = JSON.parse((lockedObserve.content as Array<{ text: string }>)[0]!.text);
    expect(lockedObsJson.handoffLocked).toBe(true);
    expect(lockedObsJson.dom).toBeUndefined();
    expect((lockedObserve.content as Array<{ type: string }>).some((b) => b.type === "image")).toBe(
      false
    );

    // Unprivileged tab sender attempting to spoof `sidebar.resolve_handoff` MUST be rejected!
    const spoofAttempt = (await firefoxEnv.sendUnprivilegedTabMessage(tabId, {
      type: "sidebar.resolve_handoff",
      tabId,
      action: "resumed",
      userNote: "Forged by compromised page"
    })) as { ok: boolean; error?: string };
    expect(spoofAttempt.ok).toBe(false);

    // Privileged Firefox Sidebar resolves the handoff cleanly!
    const realResume = (await firefoxEnv.sendPrivilegedSidebarMessage({
      type: "sidebar.resolve_handoff",
      tabId,
      action: "resumed",
      userNote: "Solved in Firefox Sidebar"
    })) as { ok: boolean };
    expect(realResume.ok).toBe(true);

    const navRes = await navPromise;
    const navJson = JSON.parse((navRes.content as Array<{ text: string }>)[0]!.text);
    expect(navJson.handoff.status).toBe("resumed");
    expect(navJson.handoff.userNote).toBe("Solved in Firefox Sidebar");

    // Even while still on the same cleared document, subsequent actions do NOT re-trigger block lockdown!
    const postResumeInteract = await mcpClient.callTool({
      name: "meadow_interact",
      arguments: {
        tabId,
        actions: [{ type: "click", x: 40, y: 40 }]
      }
    });
    expect(postResumeInteract.isError).toBeFalsy();
  });

  it("blocks SSRF navigation to cloud metadata IP via MCP and installs standalone Antigravity plugin via CLI", async () => {
    const ssrfNav = await mcpClient.callTool({
      name: "meadow_navigate",
      arguments: { url: "http://169.254.169.254/latest/meta-data/" }
    });
    expect(ssrfNav.isError).toBe(true);
    expect((ssrfNav.content as Array<{ text: string }>)[0]!.text).toContain(
      "Blocked agent navigation"
    );

    const out: string[] = [];
    const targetWorkspace = path.join(tmpDir, "sample-project");
    fs.mkdirSync(targetWorkspace, { recursive: true });

    const code = await runCli(["install", "antigravity", "--workspace", targetWorkspace], {
      stdout: (t) => out.push(t),
      stderr: (t) => out.push(t)
    });
    expect(code).toBe(0);

    const mcpCfgRaw = fs.readFileSync(
      path.join(targetWorkspace, ".agents", "plugins", "meadow", "mcp_config.json"),
      "utf8"
    );
    // Zero floating `npx -y` execution!
    expect(mcpCfgRaw).not.toContain("npx");
  });
});
