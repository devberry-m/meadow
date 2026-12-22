import type { BrowserTabLike, ContextualIdentityLike } from "../packages/extension/src/background/container-manager.js";

export const ORIGIN = "moz-extension://12345678-1234-1234-1234-123456789abc";

/** Just enough of the WebExtension API for two controllers to share one fake Firefox. */
export function fakeFirefox() {
  const containers = new Map<string, ContextualIdentityLike>();
  const tabs = new Map<number, BrowserTabLike>();
  const stored: Record<string, unknown> = {};
  const noListener = { addListener() {}, removeListener() {} };
  /** What the page script of a tab answers to each message type (default: nothing). */
  const pageAnswers = new Map<string, (message: Record<string, unknown>) => unknown>();
  const pageMessages: Array<Record<string, unknown>> = [];
  let seq = 1;
  const api = {
    contextualIdentities: {
      async query({ name }: { name?: string }) {
        return [...containers.values()].filter((c) => !name || c.name === name);
      },
      async create(props: { name: string; color: string; icon: string }) {
        const created = { cookieStoreId: `firefox-container-${seq++}`, ...props };
        containers.set(created.cookieStoreId, created);
        return created;
      },
      async get(id: string) {
        const found = containers.get(id);
        if (!found) throw new Error("no such container");
        return found;
      }
    },
    tabs: {
      async get(id: number) {
        const tab = tabs.get(id);
        if (!tab) throw new Error("no such tab");
        return tab;
      },
      async query(q: { cookieStoreId?: string }) {
        return [...tabs.values()].filter((t) => !q.cookieStoreId || t.cookieStoreId === q.cookieStoreId);
      },
      async sendMessage(_tabId: number, message: Record<string, unknown>) {
        pageMessages.push(message);
        if (message.type === "content.ping") return { ok: true };
        return pageAnswers.get(String(message.type))?.(message);
      },
      onUpdated: noListener,
      onRemoved: noListener
    },
    webNavigation: { onDOMContentLoaded: noListener, onCommitted: noListener },
    cookies: { async getAll() { return []; } },
    notifications: { onClicked: noListener, async create() { return ""; }, async clear() { return true; } },
    storage: {
      local: {
        async get(key: string) { return { [key]: stored[key] }; },
        async set(items: Record<string, unknown>) { Object.assign(stored, items); }
      }
    },
    runtime: {
      getURL: (p: string) => `${ORIGIN}/${p}`,
      async sendMessage() {},
      onMessage: noListener
    }
  };
  return { api, containers, tabs, stored, pageAnswers, pageMessages };
}

