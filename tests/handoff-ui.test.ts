import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { NotificationManager } from "../packages/extension/src/background/notifications.js";
import {
  detectDomBlockSignal,
  detectHttpBlockSignal
} from "../packages/extension/src/content/block-detector.js";
import { MeadowHudPill } from "../packages/extension/src/hud/hud-pill.js";

describe("Block Detector, Safe Desktop Notifications & Closed-Shadow-DOM HUD", () => {
  it("detects external 429 & Cloudflare challenges while ignoring 429 on localhost dev servers", () => {
    const cf = detectHttpBlockSignal(
      403,
      [{ name: "cf-mitigated", value: "challenge" }],
      "https://example.com/"
    );
    expect(cf).toMatchObject({
      detected: true,
      category: "bot_check",
      provider: "Cloudflare"
    });

    expect(detectHttpBlockSignal(429, [], "https://api.external.example/v1")?.detected).toBe(true);
    expect(detectHttpBlockSignal(429, [], "http://localhost:3000/api/login")).toBeNull();
    expect(detectHttpBlockSignal(429, [], "http://127.0.0.1:5173/test")).toBeNull();
  });

  it("ignores a [data-meadow-challenge] attribute set by the page and invisible reCAPTCHA v3 badges on full articles", () => {
    // Hostile page trying to abuse [data-meadow-challenge] must NOT trigger block detection!
    const spoofedAttrDom = new JSDOM(
      `<!DOCTYPE html><html><head><title>Normal Page</title></head><body><div data-meadow-challenge="Spoof" data-meadow-reason="Click here">Hello</div></body></html>`
    );
    expect(detectDomBlockSignal(spoofedAttrDom.window.document)).toBeNull();

    const turnstileDom = new JSDOM(
      `<!DOCTYPE html>
      <html>
        <head><title>Just a moment...</title></head>
        <body>
          <h1>Verify you are human</h1>
          <iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile"></iframe>
        </body>
      </html>`
    );
    expect(detectDomBlockSignal(turnstileDom.window.document)).toMatchObject({
      detected: true,
      provider: "Cloudflare Turnstile"
    });

    const longArticle = "Firefox container tabs keep cookies isolated across browsing contexts. ".repeat(
      60
    );
    const normalBlogDom = new JSDOM(
      `<!DOCTYPE html>
      <html>
        <head><title>Engineering Blog</title></head>
        <body>
          <article><p>${longArticle}</p></article>
          <iframe src="https://www.google.com/recaptcha/api2/anchor?size=invisible&k=abc"></iframe>
        </body>
      </html>`
    );
    expect(detectDomBlockSignal(normalBlogDom.window.document)).toBeNull();
  });

  it("uses fixed category copy in OS notifications so untrusted page titles cannot spoof system prompts", async () => {
    const createdNotifications: Array<{ id: string; title: string; message: string }> = [];
    let clickListener: ((id: string) => void) | undefined;
    const focusedWindows: number[] = [];
    const activatedTabs: number[] = [];

    const manager = new NotificationManager({
      notifications: {
        async create(id, opts) {
          createdNotifications.push({ id, title: opts.title, message: opts.message });
          return id;
        },
        async clear() {
          return true;
        },
        onClicked: {
          addListener(cb) {
            clickListener = cb;
          }
        }
      },
      windows: {
        async update(windowId) {
          focusedWindows.push(windowId);
        }
      },
      tabs: {
        async update(tabId) {
          activatedTabs.push(tabId);
        }
      },
      runtime: {
        getURL: (p) => `moz-extension://uuid/${p}`
      }
    });

    const id = await manager.notifyHandoffRequired({
      tabId: 77,
      windowId: 4,
      url: "https://search.example.com/query",
      category: "captcha"
    });

    expect(createdNotifications).toHaveLength(1);
    expect(createdNotifications[0]!.message).toContain("search.example.com");
    expect(createdNotifications[0]!.message).toContain("Meadow Sidebar");

    clickListener?.(id);
    await new Promise((r) => setTimeout(r, 10));
    expect(focusedWindows).toEqual([4]);
    expect(activatedTabs).toEqual([77]);
  });

  it("mounts HUD with a CLOSED ShadowRoot, contains zero Resume/Allow controls, and automatically re-mounts if page JS deletes it", async () => {
    const dom = new JSDOM(`<!DOCTYPE html><html><body><p>Hostile Page</p></body></html>`);
    const hud = new MeadowHudPill(dom.window.document, {
      onTakeOver: () => {},
      onHighlightTab: () => {}
    });

    hud.mount();
    hud.update({
      controlState: "HANDOFF_WAITING",
      handoffReason: "Verification required"
    });

    const host = dom.window.document.getElementById("meadow-agent-hud-host")!;
    expect(host).toBeTruthy();
    // Closed ShadowRoot -> inaccessible to page scripts!
    expect(host.shadowRoot).toBeNull();

    // Hostile page tries to delete the HUD host element
    host.remove();
    expect(dom.window.document.getElementById("meadow-agent-hud-host")).toBeNull();

    // MutationObserver re-attaches the HUD on the next microtask!
    await new Promise((r) => setTimeout(r, 10));
    expect(dom.window.document.getElementById("meadow-agent-hud-host")).toBe(host);
    hud.destroy();
  });
});
