import { describe, expect, it } from "vitest";
import {
  type BrowserCookieLike,
  type BrowserTabLike,
  type ContainerBrowserApi,
  ContainerIsolationError,
  ContainerManager,
  type ContextualIdentityLike
} from "../packages/extension/src/background/container-manager.js";
import { TabRegistry } from "../packages/extension/src/background/tab-registry.js";
import { assertAgentNavigationAllowed } from "../packages/extension/src/background/url-policy.js";

function createFakeBrowserApi() {
  const containers = new Map<string, ContextualIdentityLike>();
  const tabs = new Map<number, BrowserTabLike>();
  const cookies: BrowserCookieLike[] = [];
  let nextContainerSeq = 1;
  let nextTabId = 10;

  const api: ContainerBrowserApi = {
    contextualIdentities: {
      async query({ name }) {
        return Array.from(containers.values()).filter((c) => !name || c.name === name);
      },
      async create({ name, color, icon }) {
        const created: ContextualIdentityLike = {
          cookieStoreId: `firefox-container-${nextContainerSeq++}`,
          name,
          color,
          icon
        };
        containers.set(created.cookieStoreId, created);
        return created;
      },
      async get(cookieStoreId) {
        const found = containers.get(cookieStoreId);
        if (!found) throw new Error("Not found");
        return found;
      },
      async remove(cookieStoreId) {
        const found = containers.get(cookieStoreId);
        if (!found) throw new Error("Not found");
        containers.delete(cookieStoreId);
        return found;
      }
    },
    cookies: {
      async getAll({ storeId }) {
        return cookies.filter((c) => c.storeId === storeId);
      },
      async remove({ name, storeId }) {
        const idx = cookies.findIndex((c) => c.name === name && c.storeId === storeId);
        if (idx >= 0) cookies.splice(idx, 1);
      }
    },
    tabs: {
      async get(tabId) {
        const found = tabs.get(tabId);
        if (!found) throw new Error("No tab");
        return found;
      },
      async query({ cookieStoreId }) {
        return Array.from(tabs.values()).filter(
          (t) => !cookieStoreId || t.cookieStoreId === cookieStoreId
        );
      },
      async create(props) {
        const id = nextTabId++;
        const tab: BrowserTabLike = {
          id,
          windowId: props.windowId ?? 1,
          cookieStoreId: props.cookieStoreId ?? "firefox-default",
          url: props.url ?? "about:blank",
          title: props.url ?? "",
          active: props.active ?? false,
          status: "complete"
        };
        tabs.set(id, tab);
        return tab;
      },
      async update(tabId, props) {
        const existing = tabs.get(tabId);
        if (!existing) throw new Error("No tab");
        const updated = { ...existing, ...props };
        tabs.set(tabId, updated);
        return updated;
      },
      async remove(tabId) {
        tabs.delete(tabId);
      },
      async reload() {}
    }
  };

  return { api, containers, tabs, cookies };
}

describe("ContainerManager, Navigation SSRF Policy & TabRegistry Concurrency", () => {
  it("provisions the green Meadow container, rejects non-Meadow tabs, and resets container cookies/identity", async () => {
    const { api, tabs, cookies } = createFakeBrowserApi();
    const manager = new ContainerManager(api);

    const storeId = await manager.ensureMeadowContainer();
    expect(storeId).toBe("firefox-container-1");

    tabs.set(1, {
      id: 1,
      windowId: 1,
      cookieStoreId: "firefox-default",
      url: "https://mail.personal.example",
      title: "Personal Inbox",
      active: true
    });

    await expect(manager.assertMeadowTab(1)).rejects.toBeInstanceOf(ContainerIsolationError);
    await expect(manager.assertMeadowTab(1)).rejects.toMatchObject({ code: "NON_MEADOW_TAB" });

    const meadowTab = await manager.openUrlInMeadow("http://localhost:5173/game");
    expect(meadowTab.cookieStoreId).toBe(storeId);
    expect(meadowTab.active).toBe(false); // Defaults to false for agent-opened tabs

    cookies.push({
      name: "session_id",
      domain: ".github.com",
      path: "/",
      secure: true,
      storeId
    });
    expect(await manager.listContainerCookieDomains()).toEqual([
      { domain: "github.com", cookieCount: 1 }
    ]);

    const newStoreId = await manager.resetMeadowContainerData();
    expect(newStoreId).toBe("firefox-container-2");
    expect(await manager.listMeadowTabs()).toHaveLength(0);
    expect(await manager.listContainerCookieDomains()).toHaveLength(0);
  });

  it("blocks private LAN, router, and cloud metadata IPs while permitting localhost dev servers and user-shared origins", () => {
    const allowedOrigins = new Set(["http://192.168.1.50:8080"]);

    expect(
      assertAgentNavigationAllowed("http://localhost:3000/app", {
        allowLocalhost: true,
        allowedOrigins
      }).origin
    ).toBe("http://localhost:3000");

    expect(() =>
      assertAgentNavigationAllowed("http://localhost:3000/app", {
        allowLocalhost: false,
        allowedOrigins
      })
    ).toThrow(/Localhost navigation/);

    // Cloud metadata & private LAN SSRF targets must be blocked!
    for (const blocked of [
      "http://169.254.169.254/latest/meta-data/",
      "http://192.168.1.1/admin",
      "http://10.0.0.5/",
      "http://172.16.4.2/",
      "http://100.100.100.200/",
      "http://router/",
      "http://printer.local/"
    ]) {
      expect(() =>
        assertAgentNavigationAllowed(blocked, { allowLocalhost: true, allowedOrigins })
      ).toThrow(/Blocked agent navigation/);
    }

    // Explicitly user-shared LAN origin is permitted
    expect(
      assertAgentNavigationAllowed("http://192.168.1.50:8080/dashboard", {
        allowLocalhost: true,
        allowedOrigins
      }).origin
    ).toBe("http://192.168.1.50:8080");
  });

  it("rejects overlapping batches on the same tab (TAB_BUSY) and protects active batch tokens", () => {
    const registry = new TabRegistry();
    const { batchId, signal } = registry.beginAgentBatch(42);
    expect(signal.aborted).toBe(false);

    expect(() => registry.beginAgentBatch(42)).toThrow(/already has an interaction batch/);

    // Stale batchId must NOT clear the active batch!
    registry.endAgentBatch(42, "stale-batch-id");
    expect(registry.getOverlay(42).controlState).toBe("AGENT_ACTIVE");

    registry.setControlState(42, "USER_PAUSED");
    expect(signal.aborted).toBe(true);
    expect(registry.getOverlay(42).controlState).toBe("USER_PAUSED");
    registry.endAgentBatch(42, batchId);
  });
});
