/**
 * Site-aware image URL normalisation: one stable identity per picture (so the same image served
 * at several sizes is reported once) plus the best full-resolution URL we can derive.
 * Dependency-free and DOM-free so it can be unit-tested and reused outside the content script.
 */

export interface CanonicalImage {
  /** Identity used for de-duplication. */
  key: string;
  /** Best-quality URL for the same picture. */
  full: string;
  kind: "image" | "video_thumbnail";
}

/** Query parameters that only select a rendition (size, quality, format), not a different picture. */
const RENDITION_PARAMS = new Set([
  "w",
  "h",
  "width",
  "height",
  "size",
  "resize",
  "fit",
  "crop",
  "q",
  "quality",
  "dpr",
  "auto",
  "fm",
  "format",
  "name",
  "s",
  "sig",
  "signature",
  "token",
  "expires",
  "cb",
  "v"
]);

const X_SKIPPED_PATHS = /^\/(profile_images|profile_banners|emoji|hashflags|sticky|semantic_core_img|community_banner_img|list_banner_img)\//;
const X_VIDEO_THUMB_PATHS = /^\/(ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\//;

/**
 * Returns `null` for things that are never worth reporting as a picture
 * (inline data, site chrome such as avatars and emoji).
 */
export function canonicalizeImageUrl(rawUrl: string, baseUrl?: string): CanonicalImage | null {
  if (!rawUrl || rawUrl.startsWith("data:")) return null;
  if (rawUrl.startsWith("blob:")) return { key: rawUrl, full: rawUrl, kind: "image" };

  let url: URL;
  try {
    url = new URL(rawUrl, baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.hash = "";
  const host = url.hostname.toLowerCase();
  const path = url.pathname;

  // ── X / Twitter ──
  if (host === "pbs.twimg.com") {
    if (X_SKIPPED_PATHS.test(path)) return null;
    const media = /^\/(media|card_img\/\d+|tweet_video_thumb)\/([A-Za-z0-9_-]+)(?:\.(jpe?g|png|webp|gif))?$/.exec(path);
    if (media) {
      const bucket = media[1]!;
      const id = media[2]!;
      const format = (url.searchParams.get("format") ?? media[3] ?? "jpg").toLowerCase();
      return {
        key: `x:${bucket.startsWith("card_img") ? "card:" : ""}${id}`,
        full: `https://pbs.twimg.com/${bucket}/${id}?format=${format}&name=orig`,
        kind: bucket === "tweet_video_thumb" ? "video_thumbnail" : "image"
      };
    }
    if (X_VIDEO_THUMB_PATHS.test(path)) {
      return { key: `x:${path}`, full: `https://pbs.twimg.com${path}`, kind: "video_thumbnail" };
    }
    return { key: `x:${path}`, full: `https://pbs.twimg.com${path}${url.search}`, kind: "image" };
  }
  if (host === "abs.twimg.com" || host === "abs-0.twimg.com") return null;

  // ── Reddit: preview.redd.it/<name>?width=…&s=… is a resized copy of i.redd.it/<name> ──
  if (host === "preview.redd.it" || host === "i.redd.it") {
    const name = path.slice(1);
    if (/^[A-Za-z0-9_-]+\.(jpe?g|png|webp|gif)$/i.test(name)) {
      return { key: `reddit:${name}`, full: `https://i.redd.it/${name}`, kind: "image" };
    }
  }

  // ── Pinterest: /236x/ab/cd/ef/<hash>.jpg → /originals/ab/cd/ef/<hash>.jpg ──
  if (host === "i.pinimg.com") {
    const pin = /^\/(?:originals|\d+x(?:\d+)?(?:_RS)?)\/((?:[0-9a-f]{2}\/){3}[0-9a-f]+\.(?:jpe?g|png|webp|gif))$/i.exec(path);
    if (pin) {
      return { key: `pin:${pin[1]!}`, full: `https://i.pinimg.com/originals/${pin[1]!}`, kind: "image" };
    }
  }

  // ── Wikimedia: …/thumb/a/ab/File.jpg/220px-File.jpg → upload.wikimedia.org/…/a/ab/File.jpg ──
  // (thumbnails are served from thumb.wikimedia.org since 2026, originals from upload.wikimedia.org)
  if (host === "upload.wikimedia.org" || host === "thumb.wikimedia.org") {
    const thumb = /^(\/wikipedia\/[^/]+)\/thumb\/([0-9a-f]\/[0-9a-f]{2}\/[^/]+)\/[^/]+$/.exec(path);
    if (thumb) {
      const full = `https://upload.wikimedia.org${thumb[1]!}/${thumb[2]!}`;
      return { key: full, full, kind: "image" };
    }
  }

  // ── Generic: ignore rendition-only query parameters when comparing ──
  const kept: [string, string][] = [];
  for (const [name, value] of url.searchParams) {
    const lower = name.toLowerCase();
    // Sizing and campaign-tracking parameters do not change which picture it is.
    if (!RENDITION_PARAMS.has(lower) && !lower.startsWith("utm_")) kept.push([name, value]);
  }
  kept.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const query = kept.map(([n, v]) => `${n}=${v}`).join("&");
  return {
    key: `${host}${path}${query ? `?${query}` : ""}`,
    full: url.toString(),
    kind: "image"
  };
}

/** Picks the largest candidate from a `srcset` attribute, or `undefined` if it has none. */
export function largestFromSrcset(srcset: string | null | undefined): string | undefined {
  if (!srcset) return undefined;
  let best: { url: string; score: number } | undefined;
  for (const part of srcset.split(",")) {
    const [url, descriptor] = part.trim().split(/\s+/, 2);
    if (!url) continue;
    const m = /^(\d+(?:\.\d+)?)(w|x)$/.exec(descriptor ?? "1x");
    const score = m ? Number(m[1]) * (m[2] === "x" ? 1000 : 1) : 1;
    if (!best || score > best.score) best = { url, score };
  }
  return best?.url;
}
