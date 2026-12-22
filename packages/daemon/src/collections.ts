import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type CollectRequest,
  CollectRequestSchema,
  type CollectResult,
  type CollectionItem,
  type HarvestedImage,
  hashHammingDistance,
  type MeadowTabInfo
} from "@meadow-cobrowsing/protocol";

/**
 * Named sets of pictures an agent has picked out for the human ("find me 10 examples of …").
 * Each collection is a folder holding `items.json` and a self-contained `gallery.html` the human
 * can open in any browser. Thumbnails are embedded, so the gallery works offline and for
 * pictures that sit behind a login.
 */

/** Two pictures whose perceptual hashes differ by at most this many bits are "the same picture". */
export const NEAR_DUPLICATE_BITS = 6;
const MAX_ITEMS_PER_COLLECTION = 500;
const MAX_REMEMBERED_PER_TAB = 400;
/** Harvests stay usable after their tab is closed, so tabs are only forgotten oldest-first. */
const MAX_REMEMBERED_TABS = 20;

interface RememberedImage {
  image: HarvestedImage;
  foundOn: string;
}

/** `$XDG_PICTURES_DIR/Meadow` (usually ~/Pictures/Meadow), or `fallback` when there is no pictures folder. */
export function defaultCollectionsDir(
  fallback: string,
  env: NodeJS.ProcessEnv = process.env,
  /** Folder name under Pictures; each space keeps its own (`Meadow`, `Meadow Priv`). */
  folderName = "Meadow"
): string {
  if (env.MEADOW_COLLECTIONS_DIR && env.MEADOW_COLLECTIONS_DIR.trim()) {
    return path.resolve(env.MEADOW_COLLECTIONS_DIR);
  }
  const home = os.homedir();
  let pictures = path.join(home, "Pictures");
  try {
    const dirsFile = path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "user-dirs.dirs");
    const m = /^XDG_PICTURES_DIR="?([^"\n]+)"?$/m.exec(fs.readFileSync(dirsFile, "utf8"));
    if (m) pictures = m[1]!.replace(/^\$HOME/, home);
  } catch {
    // no user-dirs file: keep ~/Pictures
  }
  return fs.existsSync(pictures) ? path.join(pictures, folderName) : fallback;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHttpUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

function normalizeImageId(raw: string): string {
  const m = /^[#iI]?(\d+)$/.exec(raw.trim());
  return m ? `i${Number(m[1])}` : raw.trim();
}

export function renderGalleryHtml(name: string, items: CollectionItem[]): string {
  const cards = items
    .map((item) => {
      const full = safeHttpUrl(item.src);
      const page = safeHttpUrl(item.pageUrl);
      const picture = item.thumb
        ? `<img src="data:image/jpeg;base64,${item.thumb.replace(/[^A-Za-z0-9+/=]/g, "")}" alt="${escapeHtml(item.alt ?? "")}">`
        : `<div class="missing">no preview</div>`;
      const caption = [item.note, item.context].filter(Boolean).map((t) => `<p>${escapeHtml(t!)}</p>`).join("");
      const meta = [
        item.author ? escapeHtml(item.author) : "",
        `${item.width}×${item.height}`,
        item.kind === "video_thumbnail" ? "video" : ""
      ]
        .filter(Boolean)
        .join(" · ");
      return `<figure>
  <div class="n">${item.n}</div>
  ${full ? `<a href="${escapeHtml(full)}" target="_blank" rel="noopener noreferrer">${picture}</a>` : picture}
  <figcaption>
    <div class="meta">${meta}</div>
    ${caption}
    <div class="links">${
      item.file && SAVED_FILE_RE.test(item.file) ? `<a href="${escapeHtml(encodeURIComponent(item.file))}">saved file</a>` : ""
    }${full ? `<a href="${escapeHtml(full)}" target="_blank" rel="noopener noreferrer">full size</a>` : ""}${
      page ? `<a href="${escapeHtml(page)}" target="_blank" rel="noopener noreferrer">source</a>` : ""
    }</div>
  </figcaption>
</figure>`;
    })
    .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>${escapeHtml(name)} — Meadow collection</title>
<style>
  body { margin: 0; padding: 24px; background: #101214; color: #e7e9ea; font: 15px/1.45 system-ui, sans-serif; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .sub { color: #8b98a5; margin-bottom: 20px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 16px; }
  figure { margin: 0; background: #1a1d21; border-radius: 10px; overflow: hidden; position: relative; }
  figure img, .missing { display: block; width: 100%; aspect-ratio: 1; object-fit: contain; background: #16181c; }
  .missing { display: grid; place-items: center; color: #8b98a5; }
  .n { position: absolute; top: 8px; left: 8px; background: #000c; border: 2px solid #ffd400; border-radius: 6px; padding: 0 8px; font-weight: 700; }
  figcaption { padding: 10px 12px 12px; }
  figcaption p { margin: 6px 0 0; overflow-wrap: anywhere; }
  .meta { color: #8b98a5; font-size: 13px; }
  .links { margin-top: 8px; display: flex; gap: 14px; }
  a { color: #6cb6ff; }
</style>
</head>
<body>
<h1>${escapeHtml(name)}</h1>
<div class="sub">${items.length} picture${items.length === 1 ? "" : "s"} collected with Meadow. Previews are saved in this file; “full size” and “source” open the original site.</div>
<div class="grid">
${cards}
</div>
</body>
</html>
`;
}

/** Names Meadow gives saved originals: `03-kiteflyer.jpg`. Nothing else is ever linked or deleted. */
const SAVED_FILE_RE = /^\d{2,4}-[a-z0-9-]{1,48}\.(jpg|png|webp|gif|avif)$/;

/** The real type of a downloaded file, from its first bytes (never from what the server claimed). */
export function sniffImageExtension(bytes: Uint8Array): "jpg" | "png" | "webp" | "gif" | "avif" | undefined {
  const b = bytes;
  if (b.length < 12) return undefined;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return "gif";
  const tag = (from: number) => String.fromCharCode(b[from]!, b[from + 1]!, b[from + 2]!, b[from + 3]!);
  if (tag(0) === "RIFF" && tag(8) === "WEBP") return "webp";
  if (tag(4) === "ftyp" && (tag(8) === "avif" || tag(8) === "avis")) return "avif";
  return undefined;
}

export class CollectionStore {
  /** tabId → image id → what the last harvests on that tab returned (needed to resolve `i14`). */
  private readonly remembered = new Map<number, Map<string, RememberedImage>>();

  constructor(private readonly rootDir: string) {}

  get directory(): string {
    return this.rootDir;
  }

  rememberHarvest(tab: MeadowTabInfo, images: HarvestedImage[]): void {
    if (images.length === 0) return;
    let forTab = this.remembered.get(tab.tabId);
    forTab ??= new Map();
    this.remembered.delete(tab.tabId);
    this.remembered.set(tab.tabId, forTab);
    while (this.remembered.size > MAX_REMEMBERED_TABS) {
      this.remembered.delete(this.remembered.keys().next().value as number);
    }
    for (const image of images) {
      // A new document restarts ids at i1; re-inserting keeps the newest meaning of each id last.
      forTab.delete(image.id);
      forTab.set(image.id, { image, foundOn: tab.url });
    }
    while (forTab.size > MAX_REMEMBERED_PER_TAB) {
      forTab.delete(forTab.keys().next().value as string);
    }
  }

  private folder(name: string): string {
    return path.join(this.rootDir, name);
  }

  private read(name: string): CollectionItem[] {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.folder(name), "items.json"), "utf8")) as {
        items?: CollectionItem[];
      };
      return Array.isArray(raw.items) ? raw.items : [];
    } catch {
      return [];
    }
  }

  /** Keeps an unreadable `items.json` under another name instead of overwriting it. */
  private setAsideDamagedIndex(dir: string): void {
    const index = path.join(dir, "items.json");
    if (!fs.existsSync(index)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(index, "utf8")) as { items?: unknown };
      if (Array.isArray(raw.items)) return;
    } catch {
      // damaged: fall through
    }
    fs.renameSync(index, path.join(dir, `items.damaged-${Date.now()}.json`));
  }

  /** Deletes only what Meadow wrote, and the folder itself only when nothing else is left in it. */
  private deleteOwnFiles(name: string, items: CollectionItem[]): void {
    const dir = this.folder(name);
    const files = ["items.json", "gallery.html"];
    for (const item of items) {
      if (item.file && SAVED_FILE_RE.test(item.file)) files.push(item.file);
    }
    for (const file of files) fs.rmSync(path.join(dir, file), { force: true });
    try {
      fs.rmdirSync(dir);
    } catch {
      // not empty (the human keeps something there) or already gone
    }
  }

  private write(name: string, items: CollectionItem[]): string {
    const dir = this.folder(name);
    fs.mkdirSync(dir, { recursive: true });
    this.setAsideDamagedIndex(dir);
    const numbered = items.map((item, index) => ({ ...item, n: index + 1 }));
    const galleryPath = path.join(dir, "gallery.html");
    for (const [file, content] of [
      ["items.json", JSON.stringify({ name, updatedAt: Date.now(), items: numbered }, null, 1)],
      ["gallery.html", renderGalleryHtml(name, numbered)]
    ] as const) {
      const tmp = path.join(dir, `.${file}.tmp`);
      fs.writeFileSync(tmp, content, "utf8");
      fs.renameSync(tmp, path.join(dir, file));
    }
    return galleryPath;
  }

  /** The folder a collection lives in. */
  folderOf(name: string): string {
    return this.folder(name);
  }

  /** The item at 1-based position `n`, or undefined. */
  itemAt(name: string, n: number): CollectionItem | undefined {
    return this.read(name)[n - 1];
  }

  /**
   * Writes the original file of item `n` next to the gallery and records its name.
   * Returns the file name, or undefined when the bytes are not a picture.
   */
  saveOriginal(name: string, n: number, bytes: Uint8Array): string | undefined {
    const extension = sniffImageExtension(bytes);
    const items = this.read(name);
    const item = items[n - 1];
    if (!extension || !item) return undefined;
    const label =
      (item.author ?? item.context ?? item.alt ?? "picture")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40) || "picture";
    const dir = this.folder(name);
    fs.mkdirSync(dir, { recursive: true });
    // Positions are reused after a removal, so never overwrite a file another item still points to.
    let file = `${String(n).padStart(2, "0")}-${label}.${extension}`;
    for (let attempt = 2; fs.existsSync(path.join(dir, file)) && attempt < 50; attempt++) {
      file = `${String(n).padStart(2, "0")}-${label}-${attempt}.${extension}`;
    }
    const tmp = path.join(dir, `.${file}.tmp`);
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, path.join(dir, file));
    items[n - 1] = { ...item, file };
    this.write(name, items);
    return file;
  }

  private listNames(): { name: string; count: number }[] {
    try {
      return fs
        .readdirSync(this.rootDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(this.rootDir, entry.name, "items.json")))
        .map((entry) => ({ name: entry.name, count: this.read(entry.name).length }))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return [];
    }
  }

  collect(rawReq: CollectRequest, defaultTabId?: number): CollectResult {
    const req = CollectRequestSchema.parse(rawReq ?? {});
    const name = req.collection.trim();
    const withoutThumbs = (items: CollectionItem[]) => items.map(({ thumb: _thumb, ...rest }) => rest);

    if (req.action === "collections") {
      return { collection: name, count: this.read(name).length, added: [], skipped: [], removed: 0, collections: this.listNames() };
    }

    let items = this.read(name);
    const galleryFile = path.join(this.folder(name), "gallery.html");

    if (req.action === "list") {
      return {
        collection: name,
        count: items.length,
        added: [],
        skipped: [],
        removed: 0,
        items: withoutThumbs(items),
        ...(items.length > 0 ? { galleryPath: galleryFile } : {})
      };
    }

    if (req.action === "clear") {
      const removed = items.length;
      this.deleteOwnFiles(name, items);
      return { collection: name, count: 0, added: [], skipped: [], removed };
    }

    if (req.action === "remove") {
      const positions = new Set(
        req.ids.map((id) => Number(/^[#n]?(\d+)$/i.exec(id.trim())?.[1] ?? NaN)).filter((n) => Number.isInteger(n))
      );
      const kept = items.filter((item) => !positions.has(item.n));
      const removed = items.length - kept.length;
      for (const gone of items.filter((item) => positions.has(item.n))) {
        if (gone.file && SAVED_FILE_RE.test(gone.file)) {
          fs.rmSync(path.join(this.folder(name), gone.file), { force: true });
        }
      }
      const galleryPath = removed > 0 ? this.write(name, kept) : galleryFile;
      return { collection: name, count: kept.length, added: [], skipped: [], removed, galleryPath };
    }

    // add
    const tabId = req.tabId ?? defaultTabId;
    const forTab = typeof tabId === "number" ? this.remembered.get(tabId) : undefined;
    const added: { id: string; n: number }[] = [];
    const skipped: { id: string; reason: string }[] = [];

    for (const rawId of req.ids) {
      const id = normalizeImageId(rawId);
      const found = forTab?.get(id);
      if (!found) {
        skipped.push({ id, reason: "unknown image id; call meadow_images on this tab first" });
        continue;
      }
      if (items.length >= MAX_ITEMS_PER_COLLECTION) {
        skipped.push({ id, reason: `collection is full (${MAX_ITEMS_PER_COLLECTION})` });
        continue;
      }
      const { image } = found;
      if (!req.allowDuplicates) {
        const same = items.find((item) => item.key === image.key);
        if (same) {
          skipped.push({ id, reason: `already in the collection as #${same.n}` });
          continue;
        }
        const lookalike = image.hash
          ? items.find((item) => item.hash && hashHammingDistance(item.hash, image.hash!) <= NEAR_DUPLICATE_BITS)
          : undefined;
        if (lookalike) {
          skipped.push({ id, reason: `looks the same as #${lookalike.n} (repost or resized copy)` });
          continue;
        }
      }
      const { id: _id, ...rest } = image;
      const n = items.length + 1;
      items = [
        ...items,
        { ...rest, n, ...(req.note ? { note: req.note } : {}), addedAt: Date.now(), foundOn: found.foundOn }
      ];
      added.push({ id, n });
    }

    const galleryPath = added.length > 0 ? this.write(name, items) : galleryFile;
    return {
      collection: name,
      count: items.length,
      added,
      skipped,
      removed: 0,
      ...(items.length > 0 ? { galleryPath } : {})
    };
  }
}
