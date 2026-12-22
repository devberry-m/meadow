import type { CollectResult, FeedPost, ImagesResult, MeadowTabInfo, PostsResult } from "@meadow-cobrowsing/protocol";

/**
 * Plain-text renderings of Meadow results. A model reads these on every call, so they are built
 * to cost as few tokens as possible: one line per item, no JSON punctuation, no repeated keys.
 */

export function shortUrl(url: string | undefined, max = 70): string {
  if (!url) return "";
  const trimmed = url.replace(/^https?:\/\/(www\.)?/, "");
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max - 1) + "…";
}

function clip(text: string | undefined, max: number): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : clean.slice(0, max - 1) + "…";
}

export function tabLine(tab: MeadowTabInfo): string {
  const lookOnly = tab.readOnly ? " [look-only: opening pages, scrolling and reading work; clicking and typing are off]" : "";
  return `Tab ${tab.tabId}: ${clip(tab.title, 80) || "(untitled)"} — ${shortUrl(tab.url, 90)}${lookOnly}`;
}

/** One line for a harvest that scrolled less than asked because social sites are paced. */
export function pacedNote(retryAfterSec: number | undefined): string | undefined {
  if (!retryAfterSec) return undefined;
  return `Scrolling on this site is paced to protect the account, so this call scrolled less than asked. More scrolling is allowed in about ${retryAfterSec}s; use what is listed here first.`;
}

export function renderImages(result: ImagesResult): string {
  const lines: string[] = [tabLine(result.tab)];
  if (result.handoffLocked) {
    lines.push("The human currently has control of this tab; pictures are not available until they resume the agent.");
    return lines.join("\n");
  }

  const summary = [
    `${result.images.length} picture${result.images.length === 1 ? "" : "s"}`,
    `${result.seenTotal} seen on this page so far`,
    ...(result.scrolledPages > 0 ? [`scrolled ${result.scrolledPages} screen${result.scrolledPages === 1 ? "" : "s"}`] : []),
    ...(result.reachedEnd ? ["reached the end of the page"] : [])
  ];
  lines.push(summary.join(" · "));

  for (const image of result.images) {
    const parts = [
      image.id,
      `${image.width}x${image.height}`,
      ...(image.kind === "video_thumbnail" ? ["video"] : []),
      ...(image.author ? [image.author] : []),
      ...(image.alt ? [`alt "${clip(image.alt, 90)}"`] : []),
      ...(image.context ? [`"${clip(image.context, 110)}"`] : []),
      ...(image.pageUrl ? [image.pageUrl] : [])
    ];
    lines.push(parts.join("  "));
  }

  if (result.images.length === 0) {
    lines.push(
      result.reachedEnd
        ? "No new pictures: the page has no more to load."
        : "No new pictures here. Scroll further (scrollPages), lower minSize, or try another page or search."
    );
  }
  if (result.contactSheet) {
    lines.push("Contact sheet attached: the number on each picture is its id (14 = i14).");
  }
  if (result.pageHidden) {
    lines.push("Note: this tab is in the background, where Firefox slows pages down. Bring it to the front with meadow_tabs for faster, fuller results.");
  }
  if (result.pageShape) lines.push(`Nothing recognised yet on this page. It is made of: ${result.pageShape}`);
  const paced = pacedNote(result.pacedRetryAfterSec);
  if (paced) lines.push(paced);
  if (result.abortedReason) lines.push(`Stopped early: ${result.abortedReason}.`);
  return lines.join("\n");
}

export function renderCollect(result: CollectResult, action: string): string {
  const lines: string[] = [];
  if (action === "collections") {
    if (!result.collections || result.collections.length === 0) return "No collections yet.";
    return ["Collections:", ...result.collections.map((c) => `${c.name} (${c.count})`)].join("\n");
  }
  if (result.added.length > 0) {
    lines.push(`Added ${result.added.map((a) => `${a.id} as #${a.n}`).join(", ")}.`);
  }
  for (const skip of result.skipped) lines.push(`Skipped ${skip.id}: ${skip.reason}.`);
  if (result.removed > 0) lines.push(`Removed ${result.removed}.`);
  lines.push(`Collection "${result.collection}" has ${result.count} picture${result.count === 1 ? "" : "s"}.`);
  if (result.items) {
    for (const item of result.items) {
      const parts = [
        `#${item.n}`,
        `${item.width}x${item.height}`,
        ...(item.author ? [item.author] : []),
        ...(item.note ? [`note "${clip(item.note, 80)}"`] : []),
        ...(item.context ? [`"${clip(item.context, 90)}"`] : []),
        item.pageUrl ?? item.src
      ];
      lines.push(parts.join("  "));
    }
  }
  if (result.saved !== undefined && result.added.length > 0) {
    lines.push(
      result.saved === result.added.length
        ? `Saved ${result.saved} original file${result.saved === 1 ? "" : "s"} to ${result.folder ?? "the collection folder"}.`
        : `Saved ${result.saved} of ${result.added.length} original files to ${result.folder ?? "the collection folder"}; the rest are links in the gallery.`
    );
  }
  if (result.galleryPath && result.count > 0) {
    lines.push(`Gallery for the human: ${result.galleryPath}`);
  }
  return lines.join("\n");
}

/** "2026-12-19T03:10:00.000Z" → "3h" (relative to `now`), or a date for anything older than a week. */
export function relativeTime(iso: string | undefined, now: number = Date.now()): string {
  if (!iso) return "";
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h`;
  if (seconds < 7 * 86_400) return `${Math.round(seconds / 86_400)}d`;
  return iso.slice(0, 10);
}

export function renderPost(post: FeedPost, now: number = Date.now(), textLimit = 600): string {
  const who = [post.author, post.name && post.name !== post.author ? `(${clip(post.name, 40)})` : ""].filter(Boolean).join(" ");
  const stats = post.stats
    ? [
        post.stats.replies ? `${post.stats.replies} replies` : "",
        post.stats.reposts ? `${post.stats.reposts} reposts` : "",
        post.stats.likes ? `${post.stats.likes} likes` : "",
        post.stats.views ? `${post.stats.views} views` : ""
      ].filter(Boolean)
    : [];
  const media = [
    post.images > 0 ? `${post.images} picture${post.images === 1 ? "" : "s"}` : "",
    post.video ? "video" : ""
  ].filter(Boolean);
  const head = [
    post.id,
    who || "(unknown author)",
    relativeTime(post.time, now),
    ...(post.flags?.length ? [`[${post.flags.join(", ")}]`] : []),
    ...stats,
    ...media
  ]
    .filter(Boolean)
    .join(" · ");
  const body = clip(post.text.replace(/\n+/g, " / "), textLimit) || "(no text)";
  const lines = [head, `  ${body}${post.truncated ? " [text cut off on the page: open the post to read all]" : ""}`];
  if (post.note) lines.push(`  (${clip(post.note, 100)})`);
  if (post.quoted) lines.push(`  quoting: ${clip(post.quoted, 200)}`);
  if (post.link) lines.push(`  link: ${shortUrl(post.link, 100)}`);
  if (post.url) lines.push(`  ${post.url}`);
  return lines.join("\n");
}

export function renderPosts(result: PostsResult, now: number = Date.now()): string {
  const lines: string[] = [tabLine(result.tab)];
  if (result.handoffLocked) {
    lines.push("The human currently has control of this tab; posts are not available until they resume the agent.");
    return lines.join("\n");
  }
  const summary = [
    `${result.posts.length} post${result.posts.length === 1 ? "" : "s"}`,
    `${result.seenTotal} seen on this page so far`,
    ...(result.scrolledPages > 0 ? [`scrolled ${result.scrolledPages} screen${result.scrolledPages === 1 ? "" : "s"}`] : []),
    ...(result.reachedEnd ? ["reached the end of the page"] : [])
  ];
  lines.push(summary.join(" · "));
  for (const post of result.posts) lines.push(renderPost(post, now));
  if (result.posts.length === 0) {
    lines.push(
      result.reachedEnd
        ? "No new posts: the page has no more to load."
        : "No new posts here. Scroll further (scrollPages) or check that this page is a feed."
    );
  }
  if (result.pageHidden) {
    lines.push("Note: this tab is in the background, where Firefox slows pages down. Bring it to the front with meadow_tabs for faster, fuller results.");
  }
  if (result.pageShape) lines.push(`Nothing recognised yet on this page. It is made of: ${result.pageShape}`);
  const paced = pacedNote(result.pacedRetryAfterSec);
  if (paced) lines.push(paced);
  if (result.abortedReason) lines.push(`Stopped early: ${result.abortedReason}.`);
  return lines.join("\n");
}
