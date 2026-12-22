import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashHammingDistance } from "@meadow-cobrowsing/protocol";
import { findFirefoxForTests, startFirefoxHarness, type FirefoxHarness } from "./harness.js";

const firefox = findFirefoxForTests();

function jpegSize(base64: string): { width: number; height: number } {
  const buf = Buffer.from(base64, "base64");
  expect(buf[0]).toBe(0xff);
  expect(buf[1]).toBe(0xd8);
  let o = 2;
  while (o < buf.length) {
    const marker = buf[o + 1]!;
    const len = buf.readUInt16BE(o + 2);
    if (marker >= 0xc0 && marker <= 0xc3) {
      return { height: buf.readUInt16BE(o + 5), width: buf.readUInt16BE(o + 7) };
    }
    o += 2 + len;
  }
  throw new Error("no SOF marker");
}

describe.skipIf(!firefox)("real Firefox: image harvesting and collections", () => {
  let h: FirefoxHarness;

  beforeAll(async () => {
    h = await startFirefoxHarness(firefox!);
  });

  afterAll(async () => {
    await h?.stop();
  });

  it("finds post pictures (not avatars), scrolls a virtualised feed, and reports each picture once", async () => {
    const tabId = await h.open("feed.html?cross=1&total=14");

    // Without scrolling: only what is loaded. Avatars are 400px files drawn at 40px and are skipped.
    const first = await h.client.images({ tabId, maxImages: 5 });
    expect(first.images.map((i) => i.id)).toEqual(["i1", "i2", "i3"]);
    expect(first.scrolledPages).toBe(0);
    const one = first.images[0]!;
    expect(one).toMatchObject({ width: 640, height: 480, kind: "image", context: "Post number 1" });
    expect(one.src).toMatch(/^http:\/\/localhost:\d+\/img\/1\.png/);
    expect(one.pageUrl).toBe(`${h.baseUrl}/post/1`);
    expect(first.images[2]!.alt).toBe("a red kite over hills");
    // Cross-origin pixels were readable: every picture has a hash and a thumbnail.
    for (const image of first.images) {
      expect(image.hash).toMatch(/^[0-9a-f]{16}$/);
      expect(jpegSize(image.thumb!)).toEqual({ width: 192, height: 192 });
    }
    expect(first.contactSheet).toMatchObject({ columns: 3, rows: 1, cellSize: 192, ids: ["i1", "i2", "i3"] });
    expect(jpegSize(first.contactSheet!.dataBase64)).toEqual({ width: 3 * 192 + 4 * 4, height: 192 + 8 });

    if (process.env.MEADOW_E2E_DUMP) {
      fs.mkdirSync(process.env.MEADOW_E2E_DUMP, { recursive: true });
      const sheet = await h.client.images({ tabId, maxImages: 12, scrollPages: 0, includeSeen: true, thumbSize: 256 });
      fs.writeFileSync(`${process.env.MEADOW_E2E_DUMP}/contact-sheet.jpg`, Buffer.from(sheet.contactSheet!.dataBase64, "base64"));
    }

    // Scrolling: only pictures not reported before come back, numbering continues.
    const more = await h.client.images({ tabId, maxImages: 6, scrollPages: 12, contactSheet: false });
    expect(more.images.map((i) => i.id)).toEqual(["i4", "i5", "i6", "i7", "i8", "i9"]);
    expect(more.scrolledPages).toBeGreaterThan(0);
    expect(more.contactSheet).toBeUndefined();
    expect(more.seenTotal).toBe(9);

    // Post 4 is post 2's file at another size: same identity, so it is never reported twice.
    expect(more.images[0]!.context).toBe("Post number 5");
    // Post 6 reposts post 3's pixels under another URL: a new identity, but a (near-)identical hash.
    const repost = more.images[1]!;
    const original = first.images[2]!;
    expect(repost.context).toBe("Post number 6");
    expect(repost.key).not.toBe(original.key);
    expect(hashHammingDistance(repost.hash!, original.hash!)).toBeLessThanOrEqual(2);
    expect(hashHammingDistance(first.images[0]!.hash!, first.images[2]!.hash!)).toBeGreaterThan(10);

    // Run to the end of the feed.
    const rest = await h.client.images({ tabId, maxImages: 40, scrollPages: 30, contactSheet: false });
    expect(rest.reachedEnd).toBe(true);
    const everything = [...first.images, ...more.images, ...rest.images];
    // 14 posts, post 4 is the same file as post 2 → 13 distinct pictures.
    expect(new Set(everything.map((i) => i.key)).size).toBe(13);
    expect(everything).toHaveLength(13);

    // A text filter narrows by alt text / caption; includeSeen re-reports what is still on the page.
    const kites = await h.client.images({ tabId, query: "red kite", includeSeen: true, maxImages: 40 });
    expect(kites.images.length).toBeGreaterThan(0);
    expect(kites.images.every((i) => i.alt === "a red kite over hills")).toBe(true);
  });

  it("collects picks into a gallery, refusing reposts and unknown ids", async () => {
    const tabId = await h.open("feed.html?total=6");
    const found = await h.client.images({ tabId, maxImages: 6, scrollPages: 10 });
    // Posts 1, 2, 3, (4 is the same file as 2), 5, 6 (a repost of 3 under another URL)
    expect(found.images.map((i) => i.context)).toEqual([
      "Post number 1",
      "Post number 2",
      "Post number 3",
      "Post number 5",
      "Post number 6"
    ]);

    const ids = found.images.map((i) => i.id);
    const add = await h.client.collect({ collection: "kites", ids: [ids[0]!, ids[1]!, "i99"], note: "clear sky" });
    expect(add.added).toEqual([
      { id: ids[0], n: 1 },
      { id: ids[1], n: 2 }
    ]);
    expect(add.skipped).toEqual([{ id: "i99", reason: expect.stringMatching(/unknown image id/) }]);
    expect(add.count).toBe(2);

    // The original files are saved next to the gallery, fetched by the page's own tab.
    expect(add.saved).toBe(2);
    const savedFiles = fs.readdirSync(add.folder!).filter((f) => /\.png$/.test(f)).sort();
    expect(savedFiles).toEqual(["01-post-number-1.png", "02-post-number-2.png"]);
    const original = fs.readFileSync(`${add.folder}/${savedFiles[0]}`);
    expect(original.subarray(1, 4).toString("latin1")).toBe("PNG");
    expect(original.readUInt32BE(16)).toBe(640); // the full-size file, not the 192px thumbnail
    expect(fs.readFileSync(add.galleryPath!, "utf8")).toContain('<a href="01-post-number-1.png">saved file</a>');

    const again = await h.client.collect({ collection: "kites", ids: [ids[1]!.slice(1), ids[2]!] });
    expect(again.skipped).toEqual([{ id: ids[1], reason: "already in the collection as #2" }]);
    expect(again.count).toBe(3);

    // "Different examples": a repost of something already collected is refused unless asked for.
    const repost = await h.client.collect({ collection: "kites", ids: [ids[4]!] });
    expect(repost.skipped).toEqual([{ id: ids[4], reason: "looks the same as #3 (repost or resized copy)" }]);
    expect(repost.count).toBe(3);

    const html = fs.readFileSync(again.galleryPath!, "utf8");
    expect(html).toContain("kites");
    expect(html).toContain("clear sky");
    expect(html.match(/<figure>/g)).toHaveLength(3);
    expect(html).toContain('src="data:image/jpeg;base64,');
    expect(html).not.toContain("<script");

    const list = await h.client.collect({ action: "list", collection: "kites" });
    expect(list.items!.map((i) => i.n)).toEqual([1, 2, 3]);
    expect(list.items![0]).not.toHaveProperty("thumb");

    const removed = await h.client.collect({ action: "remove", collection: "kites", ids: ["1"] });
    expect(removed).toMatchObject({ removed: 1, count: 2 });
    expect((await h.client.collect({ action: "collections" })).collections).toEqual([{ name: "kites", count: 2 }]);
    expect((await h.client.collect({ action: "clear", collection: "kites" })).removed).toBe(2);
  });

  it("shows a video by its poster, not as a blank frame", async () => {
    const tabId = await h.open("video-poster.html");
    const found = await h.client.images({ tabId, thumbSize: 96 });
    expect(found.images.map((i) => [i.kind, i.context, i.width, i.height])).toEqual([
      ["image", "A still picture", 640, 480],
      ["video_thumbnail", "A clip", 640, 360]
    ]);
    const clip = found.images[1]!;
    expect(clip.hash).toMatch(/^[0-9a-f]{16}$/);
    // A frame that was never decoded draws as flat black, whose difference hash is all zeros.
    expect(clip.hash).not.toBe("0000000000000000");
    expect(hashHammingDistance(clip.hash!, found.images[0]!.hash!)).toBeGreaterThan(8);
  });
});
