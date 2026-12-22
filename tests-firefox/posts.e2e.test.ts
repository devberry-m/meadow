import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findFirefoxForTests, startFirefoxHarness, type FirefoxHarness } from "./harness.js";

const firefox = findFirefoxForTests();

describe.skipIf(!firefox)("real Firefox: reading a feed as posts", () => {
  let h: FirefoxHarness;

  beforeAll(async () => {
    h = await startFirefoxHarness(firefox!);
  });

  afterAll(async () => {
    await h?.stop();
  });

  it("reads loaded posts, then scrolls a virtualised feed and returns each post once", async () => {
    const tabId = await h.open("feed.html?total=14");

    const first = await h.client.posts({ tabId, maxPosts: 5 });
    expect(first.scrolledPages).toBe(0);
    expect(first.posts.map((p) => [p.id, p.url, p.images])).toEqual([
      ["p1", `${h.baseUrl}/post/1`, 1],
      ["p2", `${h.baseUrl}/post/2`, 1],
      ["p3", `${h.baseUrl}/post/3`, 1]
    ]);
    expect(first.posts[0]!.text).toBe("Post number 1\nCaption for post 1");
    expect(first.pageHidden).toBeUndefined();

    const rest = await h.client.posts({ tabId, maxPosts: 40, scrollPages: 30 });
    expect(rest.reachedEnd).toBe(true);
    expect(rest.posts.map((p) => p.id)).toEqual(Array.from({ length: 11 }, (_, i) => `p${i + 4}`));
    expect(rest.posts.at(-1)!.url).toBe(`${h.baseUrl}/post/14`);
    expect(rest.seenTotal).toBe(14);

    const none = await h.client.posts({ tabId });
    expect(none.posts).toEqual([]);

    // Posts already returned can be asked for again, filtered by text.
    const filtered = await h.client.posts({ tabId, includeSeen: true, query: "post 14" });
    expect(filtered.posts.map((p) => p.id)).toEqual(["p14"]);
  });
});
