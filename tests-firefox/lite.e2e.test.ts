import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMeadowLiteMcpServer } from "@meadow-cobrowsing/mcp";
import { findFirefoxForTests, startFirefoxHarness, type FirefoxHarness } from "./harness.js";

const firefox = findFirefoxForTests();

describe.skipIf(!firefox)("real Firefox: the lite tool profile for local models", () => {
  let h: FirefoxHarness;
  let mcp: Client;

  async function call(name: string, args: Record<string, unknown> = {}) {
    const res = (await mcp.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    };
    return {
      isError: Boolean(res.isError),
      text: res.content.filter((c) => c.type === "text").map((c) => c.text).join("\n"),
      images: res.content.filter((c) => c.type === "image")
    };
  }

  beforeAll(async () => {
    h = await startFirefoxHarness(firefox!);
    const server = createMeadowLiteMcpServer(async () => h.client);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    mcp = new Client({ name: "small-local-model", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);
  });

  afterAll(async () => {
    await mcp?.close();
    await h?.stop();
  });

  it("offers a small tool list that costs few tokens", async () => {
    const { tools } = await mcp.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      "meadow_open",
      "meadow_look",
      "meadow_read",
      "meadow_click",
      "meadow_type",
      "meadow_press",
      "meadow_scroll",
      "meadow_images",
      "meadow_collect",
      "meadow_posts",
      "meadow_screenshot",
      "meadow_tabs",
      "meadow_ask_human"
    ]);
    const size = JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema }))).length;
    expect(size).toBeLessThan(6500); // about 1,700 tokens for all thirteen tools
    for (const tool of tools) {
      // Flat arguments only: nothing nested for a small model to get wrong.
      const props = (tool.inputSchema.properties ?? {}) as Record<string, { type?: string; properties?: unknown }>;
      expect(Object.keys(props).length).toBeLessThanOrEqual(4);
      for (const prop of Object.values(props)) expect(prop.properties).toBeUndefined();
    }
  });

  it("opens a page, acts by number or by visible text, and always answers with the page afterwards", async () => {
    const opened = await call("meadow_open", { url: `${h.baseUrl}/shop.html` });
    expect(opened.isError).toBe(false);
    const lines = opened.text.split("\n");
    expect(lines[0]).toMatch(/^Tab \d+: Kite Shop — 127\.0\.0\.1:\d+\/shop\.html$/);
    expect(lines[1]).toBe("On screen:");
    expect(opened.text).toContain("# Kite Shop");
    expect(opened.text).toMatch(/\[\d+\] link "About us" → \/shop\.html\?page=about$/m);
    expect(opened.text).toMatch(/\[\d+\] searchbox "Search kites"/);
    expect(opened.text).toMatch(/\[\d+\] button "Sold out" \(disabled\)/);
    expect(opened.text).not.toContain("Pay now"); // far below the fold
    expect(opened.text).toMatch(/more elsewhere on the page: use meadow_scroll, or meadow_look with find/);
    expect(opened.text).toContain("Text starts:");
    expect(opened.text).toMatch(/characters in all: meadow_read gives the rest/);
    expect(opened.text.length).toBeLessThan(2500);

    // Type by visible label, submitting with Enter; numbers sent as strings are fine too.
    const typed = await call("meadow_type", { target: "Search kites", text: "red diamond", enter: "true" });
    expect(typed.isError).toBe(false);
    expect(typed.text.split("\n")[0]).toMatch(/^Typed and pressed Enter in \[\d+\] searchbox "Search kites"\.$/);
    expect(typed.text).toMatch(/searchbox "Search kites" = "red diamond"/);
    // The effect of an action is reported with it: no second call needed to check.
    expect(typed.text).toContain("New text on the page:\n+ Results for: red diamond");
    expect(typed.text).not.toContain("Text starts:");
    const status = await call("meadow_read", { find: "Results for" });
    expect(status.text).toContain("Results for: red diamond");

    // Click by number; the page then replaces that button, and the same number keeps working.
    const add = /\[(\d+)\] button "Add to basket"/.exec(typed.text)![1]!;
    const clicked = await call("meadow_click", { target: add });
    expect(clicked.text.split("\n")[0]).toBe(`Clicked [${add}] button "Add to basket".`);
    expect(clicked.text).toContain("+ Basket: 1 items");
    const stale = /\[(\d+)\] button "Add to basket"/.exec(clicked.text)![1]!;
    await h.client.observe({ include: ["dom"] }); // someone else looked: the model's numbers are now stale
    const again = await call("meadow_click", { target: Number(stale) });
    expect(again.isError).toBe(false);
    expect(again.text.split("\n")[0]).toMatch(/the page had changed, found it again/);
    expect((await call("meadow_read", { find: "Basket" })).text).toContain("Basket: 2 items");

    // Things off screen are reachable by text without scrolling first.
    const paid = await call("meadow_click", { target: "pay now" });
    expect(paid.text.split("\n")[0]).toMatch(/^Clicked \[\d+\] button "Pay now"\.$/);
    expect((await call("meadow_read", { find: "Thank you" })).text).toContain("Thank you!");

    // Following a link reports the new page, with its opening text.
    const about = await call("meadow_click", { target: "About us" });
    expect(about.text.split("\n")[0]).toMatch(/^Clicked \[\d+\] link "About us"\. The page changed\.$/);
    expect(about.text).toContain("# Kite Shop: about");
    expect(about.text).toContain("Text starts:");

    const missing = await call("meadow_click", { target: "Buy a yacht" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toMatch(/^Error: Nothing on the page matches "Buy a yacht"\.\nTab \d+: /);
    const badNumber = await call("meadow_click", { target: 9999 });
    expect(badNumber.text).toMatch(/^Error: There is no \[9999\] in the latest view of the page\./);
  });

  it("reads long pages in parts and finds lines, scrolls, and takes screenshots", async () => {
    await call("meadow_open", { url: `${h.baseUrl}/shop.html` });
    const first = await call("meadow_read");
    expect(first.text.split("\n")[0]).toMatch(/^Kite Shop — .* — part 1 of [3-9]$/);
    expect(first.text).toContain("Paragraph 1:");
    expect(first.text.length).toBeLessThan(6300);
    expect(first.text).toMatch(/\(more: meadow_read part 2\)$/);
    const second = await call("meadow_read", { part: "2" });
    expect(second.text).not.toContain("Paragraph 1:");
    expect(second.text).toMatch(/Paragraph \d+:/);

    const found = await call("meadow_read", { find: "legendary" });
    expect(found.text).toContain('1 line contains "legendary"');
    expect(found.text).toContain("Paragraph 149:");
    expect(found.text).toContain("Paragraph 150: our legendary diamond kite");
    expect(found.text.length).toBeLessThan(600);

    const bottom = await call("meadow_scroll", { direction: "bottom" });
    expect(bottom.text.split("\n")[0]).toBe("Scrolled bottom.");
    expect(bottom.text).toMatch(/\[\d+\] button "Pay now"/);
    expect(bottom.text).not.toContain("Search kites");
    const up = await call("meadow_scroll", { direction: "top" });
    expect(up.text).toMatch(/searchbox "Search kites"/);

    const looked = await call("meadow_look", { find: "pay" });
    expect(looked.text).toMatch(/Matching "pay" \(1 on the whole page\):\n\[\d+\] button "Pay now"/);

    const shot = await call("meadow_screenshot");
    expect(shot.images).toHaveLength(1);
    expect(shot.images[0]!.mimeType).toBe("image/jpeg");
  });

  it("finds pictures and keeps different ones until the goal is reached", async () => {
    await call("meadow_open", { url: `${h.baseUrl}/feed.html?cross=1&total=14` });
    const first = await call("meadow_images");
    expect(first.images).toHaveLength(1);
    expect(first.text).toMatch(/^Tab \d+: .*\n3 pictures · 3 seen on this page so far\ni1  640x480  /);
    const kept = await call("meadow_collect", { ids: "i1, i2", goal: "4", note: "kites" });
    expect(kept.text).toContain("Added i1 as #1, i2 as #2.");
    expect(kept.text).toContain("2 more needed to reach 4. Keep looking: meadow_images with scroll.");

    const more = await call("meadow_images", { scroll: 3 });
    expect(more.text).toMatch(/pictures · \d+ seen on this page so far · scrolled \d screens?/);
    const ids = Array.from(more.text.matchAll(/^(i\d+) {2}/gm)).map((m) => m[1]!);
    expect(ids.slice(0, 2)).toEqual(["i4", "i5"]);
    const done = await call("meadow_collect", { ids: ["i3", ...ids] });
    expect(done.text).toMatch(/Skipped i5: looks the same as #3/);
    expect(done.text).toMatch(/Goal reached: \d+ of 4\. Tell the human where the gallery is\./);
    expect(done.text).toMatch(/Gallery for the human: .*gallery\.html/);

    const posts = await call("meadow_posts", { find: "post 2" });
    expect(posts.text).toMatch(/1 post · /);
    expect(posts.text).toContain("Post number 2 / Caption for post 2");

    const tabs = await call("meadow_tabs");
    expect(tabs.text).toMatch(/\(current\)/);
  });

  it("gives a model that cannot see a contact-sheet file to hand to a vision tool", async () => {
    const sheetDir = fs.mkdtempSync(path.join(os.tmpdir(), "meadow-sheets-test-"));
    const server = createMeadowLiteMcpServer(async () => h.client, { images: false, sheetDir });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const blind = new Client({ name: "text-only-model", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), blind.connect(clientTransport)]);
    try {
      await blind.callTool({ name: "meadow_open", arguments: { url: `${h.baseUrl}/feed.html` } });
      const res = (await blind.callTool({ name: "meadow_images", arguments: {} })) as {
        content: Array<{ type: string; text?: string }>;
      };
      // No picture in the answer itself, but a path to the numbered sheet and what to do with it.
      expect(res.content.some((c) => c.type === "image")).toBe(false);
      const text = res.content.map((c) => c.text ?? "").join("\n");
      const file = /labelled with its number: (\S+\.jpg)/.exec(text)?.[1];
      expect(file).toBeTruthy();
      expect(text).toContain("vision_analyze");
      const bytes = fs.readFileSync(file!);
      expect(path.dirname(file!)).toBe(sheetDir);
      expect(bytes.subarray(0, 3).toString("hex")).toBe("ffd8ff"); // a real JPEG
      expect(bytes.length).toBeGreaterThan(3000);
    } finally {
      await blind.close();
      fs.rmSync(sheetDir, { recursive: true, force: true });
    }
  });
});
