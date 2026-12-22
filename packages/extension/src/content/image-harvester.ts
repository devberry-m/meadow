import type { ContactSheet, HarvestedImage } from "@meadow-cobrowsing/protocol";
import { MEADOW_HUD_HOST_ID } from "./constants.js";
import { canonicalizeImageUrl, largestFromSrcset, type CanonicalImage } from "./image-url.js";
import { describePageShape, scrollAndCollect } from "./scroll-utils.js";

/**
 * Finds the real pictures on a page (not icons, avatars or emoji), optionally scrolling a feed to
 * load more, and returns each one once with its best URL, the post it belongs to, a perceptual
 * hash and a thumbnail, plus one labelled contact sheet so a vision model can judge a whole batch
 * from a single image.
 *
 * Pixels are read from the <img> elements the page has already loaded: no extra network requests.
 */

export interface HarvestOptions {
  maxImages: number;
  minSize: number;
  scrollPages: number;
  includeSeen: boolean;
  reset: boolean;
  query?: string;
  selector?: string;
  contactSheet: boolean;
  thumbSize: number;
  budgetMs: number;
  /** Set by the background on social sites: shortest time per scrolled screen. */
  minStepMs?: number;
}

export interface HarvestOutcome {
  images: HarvestedImage[];
  contactSheet?: ContactSheet;
  scrolledPages: number;
  reachedEnd: boolean;
  seenTotal: number;
  pageHidden?: boolean;
  pageShape?: string;
  abortedReason?: string;
}

/** Per-document memory of what has already been reported, so repeated calls return only new images. */
export interface HarvestState {
  seen: Map<string, HarvestedImage>;
  nextIndex: number;
}

export function createHarvestState(): HarvestState {
  return { seen: new Map(), nextIndex: 1 };
}

const MAX_REMEMBERED = 600;
/** Anything drawn smaller than this on screen is an avatar or icon, however large its file is. */
const MIN_RENDERED_PX = 64;
const IMAGE_FILE_RE = /\.(jpe?g|png|webp|gif|avif)(\?|$)/i;

/**
 * Whether a link goes to the picture file itself. A wiki "file page" (`/wiki/File:Kite.jpg`,
 * `Datei:…`, `Fichier:…`) ends in an image extension too, but is an HTML page about the picture.
 */
export function looksLikeImageFile(href: string): boolean {
  if (!IMAGE_FILE_RE.test(href)) return false;
  try {
    const lastSegment = new URL(href).pathname.split("/").pop() ?? "";
    return !decodeURIComponent(lastSegment).includes(":");
  } catch {
    return false;
  }
}

/**
 * A <video> cannot be drawn until it has decoded a frame, so its poster is loaded as an image of
 * our own. The first sighting starts the load; the picture is reported once it has arrived.
 */
const posterImages = new WeakMap<HTMLVideoElement, HTMLImageElement>();

function posterFor(doc: Document, video: HTMLVideoElement): HTMLImageElement {
  let image = posterImages.get(video);
  if (!image || image.src !== video.poster) {
    image = doc.createElement("img");
    image.decoding = "async";
    image.src = video.poster;
    posterImages.set(video, image);
  }
  return image;
}

/** Waits (bounded) for the posters of videos near the viewport to load. */
async function waitForPosters(doc: Document, win: Window, maxMs: number): Promise<void> {
  const viewportH = win.innerHeight || 800;
  const pending = Array.from(doc.querySelectorAll<HTMLVideoElement>("video[poster]"))
    .filter((video) => {
      const rect = video.getBoundingClientRect();
      return video.poster && rect.width >= MIN_RENDERED_PX && rect.bottom > -viewportH && rect.top < viewportH * 2;
    })
    .slice(0, 24)
    .map((video) => posterFor(doc, video))
    .filter((image) => !image.complete);
  if (pending.length === 0) return;
  await Promise.race([
    Promise.all(
      pending.map(
        (image) =>
          new Promise<void>((resolve) => {
            image.addEventListener("load", () => resolve(), { once: true });
            image.addEventListener("error", () => resolve(), { once: true });
          })
      )
    ),
    new Promise<void>((resolve) => win.setTimeout(resolve, maxMs))
  ]);
}

export interface ImageCandidate {
  el: HTMLImageElement | HTMLVideoElement;
  /** What to draw: the element itself, or the loaded poster of a video. */
  source: HTMLImageElement | HTMLVideoElement;
  canonical: CanonicalImage;
  alt?: string;
  width: number;
  height: number;
  pageUrl?: string;
  author?: string;
  context?: string;
}

function clean(text: string | null | undefined, max: number): string | undefined {
  const normalized = (text ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  return normalized.length <= max ? normalized : normalized.slice(0, max - 1) + "…";
}

function isXHost(hostname: string): boolean {
  return /(^|\.)(x|twitter)\.com$/i.test(hostname);
}

function absoluteHttpUrl(href: string | null | undefined, base: string): string | undefined {
  if (!href) return undefined;
  try {
    const url = new URL(href, base);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Where the picture lives (post permalink), who posted it, and the text that goes with it. */
function describeSurroundings(
  el: Element,
  doc: Document,
  pageHref: string
): { pageUrl?: string; author?: string; context?: string; linkedFile?: string } {
  let hostname = "";
  try {
    hostname = new URL(pageHref).hostname;
  } catch {
    // keep generic behaviour
  }

  if (isXHost(hostname)) {
    const tweet = el.closest('article[data-testid="tweet"], article[role="article"]');
    const statusLink =
      el.closest('a[href*="/status/"]') ??
      tweet?.querySelector('a[href*="/status/"] time')?.closest("a") ??
      tweet?.querySelector('a[href*="/status/"]');
    const statusHref = absoluteHttpUrl(statusLink?.getAttribute("href"), pageHref);
    const permalink = statusHref?.replace(/\/(photo|video)\/\d+.*$/, "").replace(/\/analytics$/, "");
    const handleFromUrl = permalink ? /^https?:\/\/[^/]+\/([A-Za-z0-9_]{1,15})\/status\//.exec(permalink)?.[1] : undefined;
    const handleFromName = /@([A-Za-z0-9_]{1,15})/.exec(
      tweet?.querySelector('[data-testid="User-Name"]')?.textContent ?? ""
    )?.[1];
    const handle = handleFromUrl ?? handleFromName;
    return {
      pageUrl: permalink,
      author: handle ? `@${handle}` : undefined,
      context: clean(tweet?.querySelector('[data-testid="tweetText"]')?.textContent, 280)
    };
  }

  const link = el.closest("a[href]");
  const linkHref = absoluteHttpUrl(link?.getAttribute("href"), pageHref);
  const linksToFile = linkHref !== undefined && looksLikeImageFile(linkHref);
  const figure = el.closest("figure");
  const post = el.closest('article, [role="article"], [role="listitem"], li, figure');
  const caption =
    clean(figure?.querySelector("figcaption")?.textContent, 280) ??
    clean(post?.querySelector("h1, h2, h3, h4, [class*='title' i], [class*='caption' i]")?.textContent, 280) ??
    clean(link?.getAttribute("title") ?? link?.getAttribute("aria-label"), 280);
  // A permalink for the post beats the enclosing link when that link is just the image file.
  const postLink = absoluteHttpUrl(
    post?.querySelector("a[href][rel~='bookmark'], h1 a[href], h2 a[href], h3 a[href]")?.getAttribute("href"),
    pageHref
  );
  return {
    pageUrl: linksToFile ? (postLink ?? undefined) : (linkHref ?? postLink),
    author: clean(post?.querySelector("[rel~='author'], [class*='author' i], [itemprop='author']")?.textContent, 80),
    context: caption,
    linkedFile: linksToFile ? linkHref : undefined
  };
}

function* allImagesAndPosters(root: ParentNode): Generator<HTMLImageElement | HTMLVideoElement> {
  for (const el of Array.from(root.querySelectorAll("img, video[poster]"))) {
    yield el as HTMLImageElement | HTMLVideoElement;
  }
  // Open shadow roots (web-component sites) are searched too.
  for (const host of Array.from(root.querySelectorAll("*"))) {
    if (host.shadowRoot) yield* allImagesAndPosters(host.shadowRoot);
  }
}

/** Pure DOM pass: everything on the page right now that qualifies as a picture. */
export function collectImageCandidates(
  doc: Document,
  win: Window,
  opts: { minSize: number; selector?: string; query?: string; requireRendered?: boolean }
): ImageCandidate[] {
  const pageHref = win.location.href;
  let roots: ParentNode[] = [doc];
  if (opts.selector) {
    try {
      roots = Array.from(doc.querySelectorAll(opts.selector));
    } catch {
      roots = [];
    }
  }
  const needle = opts.query?.trim().toLowerCase();
  const requireRendered = opts.requireRendered !== false;
  const out: ImageCandidate[] = [];
  const inThisPass = new Set<string>();

  for (const root of roots) {
    for (const el of allImagesAndPosters(root)) {
      if (el.closest(`#${MEADOW_HUD_HOST_ID}`)) continue;

      const isVideo = el.tagName === "VIDEO";
      const img = el as HTMLImageElement;
      const video = el as HTMLVideoElement;
      const rawSrc = isVideo ? video.poster : img.currentSrc || img.src;
      if (!rawSrc) continue;
      if (!isVideo && !(img.complete && img.naturalWidth > 0)) continue;

      const rect = el.getBoundingClientRect();
      const poster = isVideo && requireRendered ? posterFor(doc, video) : undefined;
      if (poster && !(poster.complete && poster.naturalWidth > 0)) continue; // still loading: next pass
      const width = poster?.naturalWidth ?? (isVideo ? video.videoWidth || Math.round(rect.width) : img.naturalWidth);
      const height = poster?.naturalHeight ?? (isVideo ? video.videoHeight || Math.round(rect.height) : img.naturalHeight);
      const longSide = Math.max(width, height);
      const shortSide = Math.min(width, height);
      if (longSide < opts.minSize || shortSide < opts.minSize * 0.5) continue;
      // Large files drawn tiny are tracking pixels, sprites or avatars.
      if (requireRendered && (rect.width < MIN_RENDERED_PX || rect.height < MIN_RENDERED_PX)) continue;

      let canonical = canonicalizeImageUrl(rawSrc, pageHref);
      if (!canonical) continue;
      if (isVideo) canonical = { ...canonical, kind: "video_thumbnail" };

      const around = describeSurroundings(el, doc, pageHref);
      // Prefer a bigger rendition when the page offers one (srcset, or a link to the file itself).
      if (canonical.full === new URL(rawSrc, pageHref).toString()) {
        const bigger = around.linkedFile ?? largestFromSrcset(isVideo ? null : img.getAttribute("srcset"));
        const biggerCanonical = bigger ? canonicalizeImageUrl(bigger, pageHref) : null;
        if (biggerCanonical) canonical = { ...canonical, full: biggerCanonical.full };
      }
      if (inThisPass.has(canonical.key)) continue;

      const rawAlt = isVideo ? video.getAttribute("aria-label") : img.alt;
      const alt = rawAlt && !/^(image|photo|embedded video)$/i.test(rawAlt.trim()) ? clean(rawAlt, 300) : undefined;
      if (needle) {
        const haystack = `${alt ?? ""} ${around.context ?? ""} ${around.author ?? ""}`.toLowerCase();
        if (!haystack.includes(needle)) continue;
      }

      inThisPass.add(canonical.key);
      out.push({
        el,
        source: poster ?? el,
        canonical,
        alt,
        width,
        height,
        pageUrl: around.pageUrl,
        author: around.author,
        context: around.context
      });
    }
  }
  return out;
}

// ───────────────────────────── Pixels: thumbnails, hashes, contact sheet ─────────────────────────────

type Drawable = HTMLImageElement | HTMLVideoElement | HTMLCanvasElement | ImageBitmap;

function makeCanvas(doc: Document, width: number, height: number): HTMLCanvasElement {
  const canvas = doc.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function drawContained(ctx: CanvasRenderingContext2D, source: Drawable, srcW: number, srcH: number, size: number): void {
  ctx.fillStyle = "#16181c";
  ctx.fillRect(0, 0, size, size);
  const scale = Math.min(size / srcW, size / srcH);
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));
  ctx.drawImage(source, Math.round((size - w) / 2), Math.round((size - h) / 2), w, h);
}

/** 64-bit difference hash: robust to resizing and recompression, so reposts of a picture match. */
function differenceHash(doc: Document, source: Drawable): string | undefined {
  const canvas = makeCanvas(doc, 9, 8);
  const ctx = canvas.getContext("2d");
  if (!ctx) return undefined;
  ctx.drawImage(source, 0, 0, 9, 8);
  const { data } = ctx.getImageData(0, 0, 9, 8);
  const luma = (x: number, y: number) => {
    const o = (y * 9 + x) * 4;
    return data[o]! * 0.299 + data[o + 1]! * 0.587 + data[o + 2]! * 0.114;
  };
  let hex = "";
  for (let y = 0; y < 8; y++) {
    let byte = 0;
    for (let x = 0; x < 8; x++) {
      byte = (byte << 1) | (luma(x, y) > luma(x + 1, y) ? 1 : 0);
    }
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

interface RenderedThumb {
  canvas: HTMLCanvasElement;
  thumb: string;
  hash?: string;
}

/**
 * Draws the already-loaded element into a square thumbnail. Reading a canvas that holds
 * cross-origin pixels is allowed for extensions with host permissions; if a browser refuses,
 * the picture is still reported, just without thumbnail and hash.
 */
function renderThumb(doc: Document, candidate: ImageCandidate, size: number): RenderedThumb | undefined {
  try {
    const canvas = makeCanvas(doc, size, size);
    const ctx = canvas.getContext("2d");
    if (!ctx) return undefined;
    drawContained(ctx, candidate.source, candidate.width, candidate.height, size);
    const thumb = canvas.toDataURL("image/jpeg", 0.72).replace(/^data:image\/jpeg;base64,/, "");
    return { canvas, thumb, hash: differenceHash(doc, candidate.source) };
  } catch {
    return undefined;
  }
}

async function thumbToDrawable(win: Window, base64: string): Promise<ImageBitmap | undefined> {
  try {
    const bytes = Uint8Array.from(win.atob(base64), (c) => c.charCodeAt(0));
    return await win.createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
  } catch {
    return undefined;
  }
}

/** One grid image of every returned thumbnail, each stamped with its id number. */
async function buildContactSheet(
  doc: Document,
  win: Window,
  images: HarvestedImage[],
  fresh: Map<string, HTMLCanvasElement>,
  cellSize: number
): Promise<ContactSheet | undefined> {
  if (images.length === 0) return undefined;
  const columns = Math.min(6, Math.max(1, Math.ceil(Math.sqrt(images.length * 1.4))));
  const rows = Math.ceil(images.length / columns);
  const gap = 4;
  const sheet = makeCanvas(doc, columns * cellSize + (columns + 1) * gap, rows * cellSize + (rows + 1) * gap);
  const ctx = sheet.getContext("2d");
  if (!ctx) return undefined;
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, sheet.width, sheet.height);

  const fontPx = Math.max(14, Math.round(cellSize * 0.15));
  ctx.font = `bold ${fontPx}px sans-serif`;
  ctx.textBaseline = "top";

  for (let i = 0; i < images.length; i++) {
    const image = images[i]!;
    const x = gap + (i % columns) * (cellSize + gap);
    const y = gap + Math.floor(i / columns) * (cellSize + gap);
    const source: Drawable | undefined =
      fresh.get(image.id) ?? (image.thumb ? await thumbToDrawable(win, image.thumb) : undefined);
    if (source) {
      ctx.drawImage(source, x, y, cellSize, cellSize);
    } else {
      ctx.fillStyle = "#333";
      ctx.fillRect(x, y, cellSize, cellSize);
    }
    const label = image.id.replace(/^i/, "");
    const pad = Math.round(fontPx * 0.3);
    const boxW = Math.ceil(ctx.measureText(label).width) + pad * 2;
    const boxH = fontPx + pad * 2;
    ctx.fillStyle = "#000";
    ctx.fillRect(x, y, boxW, boxH);
    ctx.strokeStyle = "#ffd400";
    ctx.lineWidth = 2;
    ctx.strokeRect(x + 1, y + 1, boxW - 2, boxH - 2);
    ctx.fillStyle = "#fff";
    ctx.fillText(label, x + pad, y + pad);
  }

  try {
    return {
      mimeType: "image/jpeg",
      dataBase64: sheet.toDataURL("image/jpeg", 0.8).replace(/^data:image\/jpeg;base64,/, ""),
      columns,
      rows,
      cellSize,
      ids: images.map((image) => image.id)
    };
  } catch {
    return undefined;
  }
}

// ───────────────────────────── Orchestration ─────────────────────────────

export async function harvestImages(
  doc: Document,
  win: Window,
  state: HarvestState,
  opts: HarvestOptions,
  signal?: AbortSignal
): Promise<HarvestOutcome> {
  if (opts.reset) {
    state.seen.clear();
    state.nextIndex = 1;
  }
  const deadline = Date.now() + opts.budgetMs;
  const reported: HarvestedImage[] = [];
  const reportedKeys = new Set<string>();
  const freshCanvases = new Map<string, HTMLCanvasElement>();
  let freshCount = 0;

  const take = () => {
    const candidates = collectImageCandidates(doc, win, {
      minSize: opts.minSize,
      selector: opts.selector,
      query: opts.query
    });
    for (const candidate of candidates) {
      if (reported.length >= opts.maxImages) return;
      const key = candidate.canonical.key;
      if (reportedKeys.has(key)) continue;
      const known = state.seen.get(key);
      if (known) {
        if (opts.includeSeen) {
          reportedKeys.add(key);
          reported.push(known);
        }
        continue;
      }
      const rendered = renderThumb(doc, candidate, opts.thumbSize);
      const image: HarvestedImage = {
        id: `i${state.nextIndex++}`,
        src: candidate.canonical.full.slice(0, 4096),
        key: key.slice(0, 1024),
        kind: candidate.canonical.kind,
        ...(candidate.alt ? { alt: candidate.alt } : {}),
        width: candidate.width,
        height: candidate.height,
        ...(candidate.pageUrl ? { pageUrl: candidate.pageUrl.slice(0, 4096) } : {}),
        ...(candidate.author ? { author: candidate.author } : {}),
        ...(candidate.context ? { context: candidate.context } : {}),
        ...(rendered?.hash ? { hash: rendered.hash } : {}),
        ...(rendered ? { thumb: rendered.thumb } : {})
      };
      if (rendered) freshCanvases.set(image.id, rendered.canvas);
      state.seen.set(key, image);
      reportedKeys.add(key);
      reported.push(image);
      freshCount++;
    }
  };

  await waitForPosters(doc, win, 1500);
  take();

  const { scrolledPages, reachedEnd, abortedReason } = await scrollAndCollect(doc, win, {
    scrollPages: opts.scrollPages,
    deadline,
    signal,
    take,
    isFull: () => reported.length >= opts.maxImages,
    minStepMs: opts.minStepMs
  });
  if (scrolledPages > 0 && reported.length < opts.maxImages && !signal?.aborted) {
    // Video posters first seen on the last screen are still loading: give them a moment.
    await waitForPosters(doc, win, 1500);
    take();
  }

  // Keep memory bounded on very long sessions: forget thumbnails first, then oldest entries.
  if (state.seen.size > MAX_REMEMBERED) {
    for (const key of Array.from(state.seen.keys()).slice(0, state.seen.size - MAX_REMEMBERED)) {
      state.seen.delete(key);
    }
  }

  const contactSheet = opts.contactSheet
    ? await buildContactSheet(doc, win, reported, freshCanvases, opts.thumbSize)
    : undefined;

  return {
    images: reported,
    ...(contactSheet ? { contactSheet } : {}),
    scrolledPages,
    reachedEnd,
    seenTotal: state.seen.size,
    ...(doc.visibilityState === "hidden" ? { pageHidden: true } : {}),
    ...(state.seen.size === 0 ? { pageShape: describePageShape(doc) } : {}),
    ...(abortedReason ? { abortedReason } : {})
  };
}
