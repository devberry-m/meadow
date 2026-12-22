import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { computeWsClientProof, MeadowDaemon } from "@meadow-cobrowsing/daemon";
import { MEADOW_SPACES } from "@meadow-cobrowsing/protocol";
import { getDefaultDaemonPort, getMeadowConfigDir, getMeadowSpaceId } from "@meadow-cobrowsing/protocol/node";
import { runCli } from "../packages/cli/src/cli.js";
import { type ContainerBrowserApi, ContainerManager } from "../packages/extension/src/background/container-manager.js";
import { type ExtensionBrowserApi, ExtensionController } from "../packages/extension/src/background/controller.js";
import { fakeFirefox, ORIGIN } from "./fake-firefox.js";


describe("spaces: the shared Meadow container and the second container, Meadow Priv", () => {
  const envBefore = { ...process.env };
  afterEach(() => {
    for (const key of ["MEADOW_SPACE", "MEADOW_CONFIG_DIR", "XDG_CONFIG_HOME"]) {
      if (envBefore[key] === undefined) delete process.env[key];
      else process.env[key] = envBefore[key];
    }
  });

  it("gives each space its own config directory and port, and rejects unknown names", () => {
    delete process.env.MEADOW_CONFIG_DIR;
    process.env.XDG_CONFIG_HOME = "/tmp/xdg";
    delete process.env.MEADOW_SPACE;
    expect(getMeadowSpaceId()).toBe("meadow");
    expect(getDefaultDaemonPort()).toBe(43110);
    if (process.platform === "linux") expect(getMeadowConfigDir()).toBe("/tmp/xdg/meadow");

    process.env.MEADOW_SPACE = "priv";
    expect(getMeadowSpaceId()).toBe("priv");
    expect(getDefaultDaemonPort()).toBe(43111);
    if (process.platform === "linux") expect(getMeadowConfigDir()).toBe("/tmp/xdg/meadow-priv");
    // An explicit directory always wins, whatever the space.
    expect(getMeadowConfigDir("/tmp/explicit")).toBe("/tmp/explicit");

    // A typo must never fall back to the shared container.
    process.env.MEADOW_SPACE = "prive";
    expect(() => getMeadowSpaceId()).toThrow(/Unknown Meadow space "prive"/);
    expect(MEADOW_SPACES.priv).toMatchObject({ containerName: "Meadow Priv", color: "pink", port: 43111 });
  });

  it("makes the CLI refuse an unknown --space instead of using the shared container", async () => {
    const err: string[] = [];
    const code = await runCli(["status", "--space", "prive"], { stdout: () => {}, stderr: (t) => err.push(t) });
    expect(code).toBe(1);
    expect(err.join("")).toMatch(/unknown space "prive"/);
    expect(process.env.MEADOW_SPACE).toBe(envBefore.MEADOW_SPACE);
  });

  it("has each daemon refuse an extension connection that belongs to the other container", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meadow-space-test-"));
    const daemon = new MeadowDaemon({ port: 0, configDir: dir, space: "meadow" });
    const { port } = await daemon.start();
    const token = daemon.auth.getToken();
    try {
      const hello = async (space: string | undefined) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: ORIGIN } });
        const next = () =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            ws.once("message", (raw) => resolve(JSON.parse(raw.toString("utf8"))));
            ws.once("error", reject);
          });
        const challenge = await next();
        const clientNonce = crypto.randomBytes(24).toString("hex");
        const ack = next();
        ws.send(
          JSON.stringify({
            kind: "hello",
            clientNonce,
            clientProof: computeWsClientProof(token, String(challenge.serverNonce), clientNonce),
            extensionVersion: "0.1.0",
            ...(space ? { space } : {}),
            meadowCookieStoreId: "firefox-container-9",
            containerPaused: false,
            tabs: []
          })
        );
        const result = await ack;
        ws.close();
        return result;
      };

      // Right token, wrong container: refused, and nothing about that container is recorded.
      const wrong = await hello("priv");
      expect(wrong.accepted).toBe(false);
      expect(String(wrong.error)).toMatch(/serves the "Meadow" container/);
      expect(daemon.getStatus().extensionConnected).toBe(false);

      // The matching space (or an older build that predates spaces) is accepted.
      expect((await hello("meadow")).accepted).toBe(true);
      expect(daemon.getStatus().space).toBe("meadow");
    } finally {
      await daemon.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates a pink Meadow Priv container whose tabs the shared manager refuses", async () => {
    const { api, tabs, containers } = fakeFirefox();
    const shared = new ContainerManager(api as unknown as ContainerBrowserApi, MEADOW_SPACES.meadow);
    const priv = new ContainerManager(api as unknown as ContainerBrowserApi, MEADOW_SPACES.priv);
    const sharedStore = await shared.ensureMeadowContainer();
    const privStore = await priv.ensureMeadowContainer();

    expect(privStore).not.toBe(sharedStore);
    expect(containers.get(privStore)).toMatchObject({ name: "Meadow Priv", color: "pink", icon: "fence" });
    expect(containers.get(sharedStore)).toMatchObject({ name: "Meadow", color: "green", icon: "tree" });

    tabs.set(1, { id: 1, windowId: 1, cookieStoreId: sharedStore, url: "https://example.org/", title: "Shared" });
    tabs.set(2, { id: 2, windowId: 1, cookieStoreId: privStore, url: "https://second.example/", title: "Second" });

    await expect(shared.assertMeadowTab(2)).rejects.toThrow(/not inside the isolated Meadow container/);
    await expect(priv.assertMeadowTab(1)).rejects.toThrow(/not inside the isolated Meadow Priv container/);
    expect((await shared.listMeadowTabs()).map((t) => t.id)).toEqual([1]);
    expect((await priv.listMeadowTabs()).map((t) => t.id)).toEqual([2]);
    expect(shared.isMeadowTab(tabs.get(2))).toBe(false);
    expect(priv.isMeadowTab(tabs.get(2))).toBe(true);
  });

  it("routes Sidebar commands and page messages only to the controller of their own container", async () => {
    const { api, tabs, stored } = fakeFirefox();
    const shared = new ExtensionController(api as unknown as ExtensionBrowserApi, MEADOW_SPACES.meadow);
    const priv = new ExtensionController(api as unknown as ExtensionBrowserApi, MEADOW_SPACES.priv);
    const sharedStore = await shared.containerManager.ensureMeadowContainer();
    const privStore = await priv.containerManager.ensureMeadowContainer();
    tabs.set(1, { id: 1, windowId: 1, cookieStoreId: sharedStore, url: "https://example.org/", title: "Shared" });
    tabs.set(2, { id: 2, windowId: 1, cookieStoreId: privStore, url: "https://second.example/", title: "Second" });
    const sidebar = { url: `${ORIGIN}/sidebar/sidebar.html` };

    // A command for the second container is ignored by the shared controller and vice versa.
    expect(shared.handleRuntimeMessage({ type: "sidebar.get_state", space: "priv" }, sidebar)).toBeUndefined();
    expect(priv.handleRuntimeMessage({ type: "sidebar.get_state" }, sidebar)).toBeUndefined();

    const privState = (await priv.handleRuntimeMessage({ type: "sidebar.get_state", space: "priv" }, sidebar)) as {
      space: { id: string; color: string; port: number };
      tabs: Array<{ tabId: number }>;
      connection: { port: number };
    };
    expect(privState.space).toMatchObject({ id: "priv", color: "pink", port: 43111 });
    expect(privState.tabs.map((t) => t.tabId)).toEqual([2]);
    expect(privState.connection.port).toBe(43111);
    const sharedState = (await shared.handleRuntimeMessage({ type: "sidebar.get_state" }, sidebar)) as {
      tabs: Array<{ tabId: number }>;
    };
    expect(sharedState.tabs.map((t) => t.tabId)).toEqual([1]);

    // Each space stores its pairing under its own key, so one token never replaces the other.
    const token = "a".repeat(64);
    await priv.handleRuntimeMessage(
      { type: "sidebar.save_pairing", space: "priv", port: 43111, token, enabled: false },
      sidebar
    );
    expect(stored["meadowSettingsV1:priv"]).toMatchObject({ token, port: 43111 });
    expect(stored["meadowSettingsV1"]).toBeUndefined();

    // A page in the second container is answered by the second controller only.
    const fromPrivTab = { tab: tabs.get(2) };
    expect(shared.handleRuntimeMessage({ type: "content.request_initial_state" }, fromPrivTab)).toBeUndefined();
    expect(await priv.handleRuntimeMessage({ type: "content.request_initial_state" }, fromPrivTab)).toMatchObject({
      controlState: "CO_BROWSING"
    });
  });
});
