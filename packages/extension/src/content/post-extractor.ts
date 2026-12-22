import type { FeedPost } from "@meadow-cobrowsing/protocol";
import { MEADOW_HUD_HOST_ID } from "./constants.js";
import { describePageShape, scrollAndCollect } from "./scroll-utils.js";

/**
 * Reads a social feed as structured posts (who, when, what, how popular, link) instead of a wall
 * of page text. X / Twitter gets precise handling via its stable `data-testid` hooks; any other
 * site built from <article> / role="article" elements gets a generic reading.
 */

export interface PostsOptions {
  maxPosts: number;
  scrollPages: number;
  includeSeen: boolean;
  reset: boolean;
  query?: string;
  skipAds: boolean;
  budgetMs: number;
  /** Set by the background on social sites: shortest time per scrolled screen. */
  minStepMs?: number;
}

export interface PostsOutcome {
  posts: FeedPost[];
  scrolledPages: number;
  reachedEnd: boolean;
  seenTotal: number;
  pageHidden?: boolean;
  pageShape?: string;
  abortedReason?: string;
}

export interface PostsState {
  seen: Map<string, FeedPost>;
  nextIndex: number;
}

export function createPostsState(): PostsState {
  return { seen: new Map(), nextIndex: 1 };
}

type RawPost = Omit<FeedPost, "id">;

function clip(text: string, max: number): string {
  const clean = text.replace(/[ \t\f\v]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
  return clean.length <= max ? clean : clean.slice(0, max - 1) + "…";
}

/** Text as the reader sees it: emoji rendered as <img alt="…"> are kept, layout whitespace is not. */
function visibleText(el: Element | null | undefined): string {
  if (!el) return "";
  let out = "";
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      out += node.nodeValue ?? "";
    } else if (node.nodeType === 1) {
      const element = node as Element;
      const tag = element.tagName;
      if (tag === "IMG") {
        out += element.getAttribute("alt") ?? "";
      } else if (tag === "BR") {
        out += "\n";
      } else if (tag !== "SCRIPT" && tag !== "STYLE") {
        for (const child of Array.from(element.childNodes)) walk(child);
      }
    }
  };
  walk(el);
  return out;
}

function absoluteUrl(href: string | null | undefined, base: string): string | undefined {
  if (!href) return undefined;
  try {
    const url = new URL(href, base);
    const absolute = url.toString();
    // The daemon refuses the whole answer over one longer address.
    return (url.protocol === "http:" || url.protocol === "https:") && absolute.length <= 4096 ? absolute : undefined;
  } catch {
    return undefined;
  }
}

export function isXHost(hostname: string): boolean {
  return /(^|\.)(x|twitter)\.com$/i.test(hostname);
}

/** "12 Replies. Reply" → "12"; falls back to the number shown on the button ("5.1K"). */
function countFrom(el: Element | null): string | undefined {
  if (!el) return undefined;
  const shown = (el.textContent ?? "").trim();
  if (/^[\d.,]{1,12}\s?[KMB]?$/i.test(shown)) return shown;
  // Real labels read "0 Replies. Reply" / "1.2K Likes. Like": keep the number, drop the space after it.
  const fromLabel = /^([\d.,]+(?:\s?[KMB]\b)?)/i.exec(el.getAttribute("aria-label") ?? "")?.[1]?.trim();
  return fromLabel && fromLabel !== "0" ? fromLabel : undefined;
}

function readXPost(article: Element, pageHref: string): RawPost | undefined {
  const inQuote = (el: Element) => {
    const quote = el.closest('div[role="link"]');
    return Boolean(quote && quote !== article && article.contains(quote));
  };
  const texts = Array.from(article.querySelectorAll('[data-testid="tweetText"]'));
  const mainText = texts.find((el) => !inQuote(el));
  const quotedText = texts.find((el) => inQuote(el));

  const timeEl = Array.from(article.querySelectorAll("time[datetime]")).find((el) => !inQuote(el));
  const permalink = absoluteUrl(timeEl?.closest("a")?.getAttribute("href"), pageHref);
  const userName = Array.from(article.querySelectorAll('[data-testid="User-Name"]')).find((el) => !inQuote(el));
  const userText = visibleText(userName);
  const handle =
    /@([A-Za-z0-9_]{1,15})/.exec(userText)?.[1] ??
    (permalink ? /^https?:\/\/[^/]+\/([A-Za-z0-9_]{1,15})\/status\//.exec(permalink)?.[1] : undefined);
  const displayName = clip(userText.split("@")[0] ?? "", 80);

  const photos = Array.from(article.querySelectorAll('[data-testid="tweetPhoto"] img')).filter((el) => !inQuote(el));
  const hasVideo = Boolean(
    article.querySelector('[data-testid="videoPlayer"], [data-testid="videoComponent"], video')
  );
  const card = article.querySelector('[data-testid="card.wrapper"] a[href]');
  const social = clip(visibleText(article.querySelector('[data-testid="socialContext"]')), 120);
  const whole = article.textContent ?? "";

  const flags: NonNullable<FeedPost["flags"]> = [];
  // X wraps a promoted post in `placementTracking` and labels it "Ad". The same wrapper also
  // sits *inside* ordinary posts around every video player, so only the outer one counts.
  const isAd =
    Boolean(article.closest('[data-testid="placementTracking"]')) ||
    Array.from(article.querySelectorAll("span")).some((span) => {
      if (span.childElementCount > 0 || inQuote(span)) return false;
      if (span.closest('[data-testid="tweetText"], [data-testid="User-Name"]')) return false;
      return /^(Ad|Promoted)$/.test((span.textContent ?? "").trim());
    });
  if (isAd) flags.push("ad");
  if (/\breposted\b/i.test(social)) flags.push("repost");
  if (/\bpinned\b/i.test(social)) flags.push("pinned");
  if (/Replying to\s*@/.test(whole)) flags.push("reply");

  const stats = {
    replies: countFrom(article.querySelector('[data-testid="reply"]')),
    reposts: countFrom(article.querySelector('[data-testid="retweet"], [data-testid="unretweet"]')),
    likes: countFrom(article.querySelector('[data-testid="like"], [data-testid="unlike"]')),
    views:
      countFrom(article.querySelector('a[href$="/analytics"]')) ??
      // Timelines no longer link the view count; the action bar's summary label still states it.
      /([\d.,]+(?:\s?[KMB])?)\s+views\b/i.exec(
        article.querySelector('[role="group"][aria-label*="views" i]')?.getAttribute("aria-label") ?? ""
      )?.[1]
  };
  const hasStats = Object.values(stats).some(Boolean);

  const text = clip(visibleText(mainText), 2000);
  if (!text && photos.length === 0 && !hasVideo && !permalink) return undefined;

  return {
    ...(permalink ? { url: permalink } : {}),
    ...(handle ? { author: `@${handle}` } : {}),
    ...(displayName ? { name: displayName } : {}),
    ...(timeEl?.getAttribute("datetime") ? { time: timeEl.getAttribute("datetime")!.slice(0, 40) } : {}),
    text,
    ...(article.querySelector('[data-testid="tweet-text-show-more-link"]') ? { truncated: true } : {}),
    images: photos.length,
    ...(hasVideo ? { video: true } : {}),
    ...(quotedText ? { quoted: clip(visibleText(quotedText), 400) } : {}),
    ...(card ? { link: absoluteUrl(card.getAttribute("href"), pageHref) } : {}),
    ...(hasStats ? { stats: Object.fromEntries(Object.entries(stats).filter(([, v]) => v)) } : {}),
    ...(flags.length > 0 ? { flags } : {}),
    ...(social ? { note: social } : {})
  };
}

function readGenericPost(article: Element, pageHref: string): RawPost | undefined {
  const timeEl = article.querySelector("time[datetime]");
  const link =
    timeEl?.closest("a[href]") ??
    article.querySelector("a[rel~='bookmark'], h1 a[href], h2 a[href], h3 a[href]");
  const authorEl = article.querySelector("[rel~='author'], [itemprop='author'], [class*='author' i], [class*='username' i]");
  const body =
    article.querySelector("[itemprop='articleBody'], [class*='content' i], [class*='body' i], p") ?? article;
  const heading = clip(visibleText(article.querySelector("h1, h2, h3")), 200);
  const bodyText = clip(visibleText(body), 1200);
  const text = heading && !bodyText.startsWith(heading) ? `${heading}\n${bodyText}` : bodyText;
  if (text.length < 3) return undefined;
  const pictures = Array.from(article.querySelectorAll("img")).filter((img) => {
    const rect = img.getBoundingClientRect();
    return rect.width >= 64 && rect.height >= 64;
  });
  const author = clip(visibleText(authorEl), 80);
  return {
    ...(absoluteUrl(link?.getAttribute("href"), pageHref) ? { url: absoluteUrl(link?.getAttribute("href"), pageHref) } : {}),
    ...(author ? { author } : {}),
    ...(timeEl?.getAttribute("datetime") ? { time: timeEl.getAttribute("datetime")!.slice(0, 40) } : {}),
    text: clip(text, 2000),
    images: pictures.length,
    ...(article.querySelector("video") ? { video: true } : {})
  };
}

/** Pure DOM pass: every post on the page right now, in reading order. */
export function readPosts(doc: Document, win: Window): RawPost[] {
  const pageHref = win.location.href;
  let hostname = "";
  try {
    hostname = new URL(pageHref).hostname;
  } catch {
    // generic reading
  }
  const onX = isXHost(hostname);
  const selector = onX ? 'article[data-testid="tweet"]' : 'article, [role="article"]';
  const out: RawPost[] = [];
  for (const article of Array.from(doc.querySelectorAll(selector))) {
    if (article.closest(`#${MEADOW_HUD_HOST_ID}`)) continue;
    // Only outermost posts: a quoted or nested article belongs to its parent.
    if (article.parentElement?.closest(selector)) continue;
    const post = onX ? readXPost(article, pageHref) : readGenericPost(article, pageHref);
    if (post) out.push(post);
  }
  return out;
}

function identity(post: RawPost): string {
  return post.url ?? `${post.author ?? ""}|${post.text.slice(0, 160)}`;
}

export async function collectPosts(
  doc: Document,
  win: Window,
  state: PostsState,
  opts: PostsOptions,
  signal?: AbortSignal
): Promise<PostsOutcome> {
  if (opts.reset) {
    state.seen.clear();
    state.nextIndex = 1;
  }
  const needle = opts.query?.trim().toLowerCase();
  const reported: FeedPost[] = [];
  const reportedKeys = new Set<string>();

  const take = () => {
    for (const raw of readPosts(doc, win)) {
      if (reported.length >= opts.maxPosts) return;
      if (opts.skipAds && raw.flags?.includes("ad")) continue;
      if (needle && !`${raw.text} ${raw.author ?? ""} ${raw.name ?? ""} ${raw.quoted ?? ""}`.toLowerCase().includes(needle)) {
        continue;
      }
      const key = identity(raw);
      if (reportedKeys.has(key)) continue;
      const known = state.seen.get(key);
      if (known) {
        if (opts.includeSeen) {
          reportedKeys.add(key);
          // Counts and "show more" state may have changed since it was first seen.
          reported.push({ ...raw, id: known.id });
        }
        continue;
      }
      const post: FeedPost = { ...raw, id: `p${state.nextIndex++}` };
      state.seen.set(key, post);
      reportedKeys.add(key);
      reported.push(post);
    }
  };

  take();
  const scrolled = await scrollAndCollect(doc, win, {
    scrollPages: opts.scrollPages,
    deadline: Date.now() + opts.budgetMs,
    signal,
    take,
    isFull: () => reported.length >= opts.maxPosts,
    minStepMs: opts.minStepMs
  });

  if (state.seen.size > 2000) {
    for (const key of Array.from(state.seen.keys()).slice(0, state.seen.size - 2000)) state.seen.delete(key);
  }

  return {
    posts: reported,
    scrolledPages: scrolled.scrolledPages,
    reachedEnd: scrolled.reachedEnd,
    seenTotal: state.seen.size,
    ...(doc.visibilityState === "hidden" ? { pageHidden: true } : {}),
    ...(state.seen.size === 0 ? { pageShape: describePageShape(doc) } : {}),
    ...(scrolled.abortedReason ? { abortedReason: scrolled.abortedReason } : {})
  };
}
