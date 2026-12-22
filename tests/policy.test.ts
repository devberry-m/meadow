import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MEADOW_SPACES } from "@meadow-cobrowsing/protocol";
import { type ExtensionBrowserApi, ExtensionController } from "../packages/extension/src/background/controller.js";
import { pacedNote, tabLine } from "../packages/mcp/src/render.js";
import { fakeFirefox, ORIGIN } from "./fake-firefox.js";

const sidebar = { url: `${ORIGIN}/sidebar/sidebar.html` };

async function setup(url: string) {
  const fake = fakeFirefox();
  const controller = new ExtensionController(fake.api as unknown as ExtensionBrowserApi, MEADOW_SPACES.meadow);
  const store = await controller.containerManager.ensureMeadowContainer();
  fake.tabs.set(1, { id: 1, windowId: 1, cookieStoreId: store, url, title: "Page", active: true });
  // The page script answers every step and reports how far a harvest scrolled.
  fake.pageAnswers.set("content.interact_step", () => ({ ok: true, executed: true, detail: "done" }));
  fake.pageAnswers.set("content.harvest_images", (m) => ({
    images: [],
    scrolledPages: (m.options as { scrollPages: number }).scrollPages,
    reachedEnd: false,
    seenTotal: 0
  }));
  const rpc = (method: string, params: unknown) => controller.handleDaemonRpc(method as never, params);
  return { ...fake, controller, rpc };
}

describe("look-only containers", () => {
  it("lets the agent scroll and read but refuses clicks, typing and keys, and says so in the tab info", async () => {
    const { controller, rpc, pageMessages, stored } = await setup("https://example.org/");
    await controller.handleRuntimeMessage({ type: "sidebar.set_read_only", readOnly: true }, sidebar);
    expect(stored["meadowSettingsV1"]).toMatchObject({ readOnly: true });

    for (const action of [
      { type: "click", selector: "button" },
      { type: "fill", selector: "input", text: "hello" },
      { type: "press", key: "Enter" }
    ]) {
      await expect(rpc("tab.interact", { tabId: 1, actions: [action] })).rejects.toMatchObject({
        code: "READ_ONLY_MODE",
        message: expect.stringContaining("look-only")
      });
    }
    // One forbidden step refuses the whole batch: nothing reaches the page.
    await expect(
      rpc("tab.interact", { tabId: 1, actions: [{ type: "scroll" }, { type: "click", selector: "a" }] })
    ).rejects.toMatchObject({ code: "READ_ONLY_MODE" });
    expect(pageMessages.some((m) => m.type === "content.interact_step")).toBe(false);

    const scrolled = (await rpc("tab.interact", { tabId: 1, actions: [{ type: "scroll" }] })) as {
      completedSteps: number;
      tab: { readOnly?: boolean };
    };
    expect(scrolled.completedSteps).toBe(1);
    expect(scrolled.tab.readOnly).toBe(true);
    expect(tabLine(scrolled.tab as never)).toContain("look-only");

    // Reading still works, and switching it off restores normal control.
    const images = (await rpc("tab.images", { tabId: 1, scrollPages: 2 })) as { scrolledPages: number };
    expect(images.scrolledPages).toBe(2);
    await controller.handleRuntimeMessage({ type: "sidebar.set_read_only", readOnly: false }, sidebar);
    const clicked = (await rpc("tab.interact", { tabId: 1, actions: [{ type: "click", selector: "a" }] })) as {
      completedSteps: number;
      tab: { readOnly?: boolean };
    };
    expect(clicked.completedSteps).toBe(1);
    expect(clicked.tab.readOnly).toBeUndefined();
  });
});

describe("scroll pacing on social sites", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-20T10:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("caps scrolled screens per minute on X, slows each screen, and frees the budget as time passes", async () => {
    const { rpc, pageMessages } = await setup("https://x.com/search?q=cat&f=media");

    const first = (await rpc("tab.images", { tabId: 1, scrollPages: 12 })) as Record<string, unknown>;
    expect(first.scrolledPages).toBe(12);
    expect(first.pacedRetryAfterSec).toBeUndefined();
    const sent = pageMessages.find((m) => m.type === "content.harvest_images")!.options as Record<string, unknown>;
    expect(sent.minStepMs).toBe(1500);

    // 8 of this minute's 20 screens are left: the call is trimmed and says when to continue.
    const second = (await rpc("tab.images", { tabId: 1, scrollPages: 12 })) as Record<string, unknown>;
    expect(second.scrolledPages).toBe(8);
    expect(second.pacedRetryAfterSec).toBe(60);
    expect(pacedNote(second.pacedRetryAfterSec as number)).toMatch(/paced to protect the account/);

    // Nothing left: harvesting still reads what is loaded, scroll batches are refused with a reason.
    const third = (await rpc("tab.posts", { tabId: 1, scrollPages: 3 })) as Record<string, unknown>;
    expect(third.scrolledPages).toBe(0);
    expect(third.pacedRetryAfterSec).toBe(60);
    await expect(rpc("tab.interact", { tabId: 1, actions: [{ type: "scroll" }] })).rejects.toMatchObject({
      code: "SCROLL_PACED"
    });

    // A minute later the budget is back.
    vi.setSystemTime(new Date("2026-12-20T10:01:01Z"));
    const later = (await rpc("tab.images", { tabId: 1, scrollPages: 5 })) as Record<string, unknown>;
    expect(later.scrolledPages).toBe(5);
    expect(later.pacedRetryAfterSec).toBeUndefined();
  });

  it("does not pace ordinary sites, and can be switched off for social ones", async () => {
    const plain = await setup("https://en.wikipedia.org/wiki/Red_kite");
    const wiki = (await plain.rpc("tab.images", { tabId: 1, scrollPages: 30 })) as Record<string, unknown>;
    expect(wiki.scrolledPages).toBe(30);
    expect(
      (plain.pageMessages.find((m) => m.type === "content.harvest_images")!.options as Record<string, unknown>).minStepMs
    ).toBeUndefined();

    const social = await setup("https://x.com/home");
    await social.controller.handleRuntimeMessage(
      { type: "sidebar.set_paced_scrolling", pacedScrolling: false },
      sidebar
    );
    const feed = (await social.rpc("tab.images", { tabId: 1, scrollPages: 30 })) as Record<string, unknown>;
    expect(feed.scrolledPages).toBe(30);
    expect(feed.pacedRetryAfterSec).toBeUndefined();
  });
});
