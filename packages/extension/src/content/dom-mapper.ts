import type { DomElementRef, MediaState, RangeState } from "@meadow-cobrowsing/protocol";
import { parseScopedElementRef } from "@meadow-cobrowsing/protocol/constants";
import { MEADOW_HUD_HOST_ID } from "./constants.js";

const INTERACTIVE_TAGS = new Set([
  "a",
  "button",
  "input",
  "textarea",
  "select",
  "summary",
  "canvas",
  "video",
  "audio",
  "details"
]);

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "tab",
  "menuitem",
  "checkbox",
  "radio",
  "switch",
  "combobox",
  "listbox",
  "option",
  "textbox",
  "searchbox",
  "slider"
]);

const LANDMARK_HEADINGS = new Set(["h1", "h2", "h3"]);

const SENSITIVE_AUTOCOMPLETE_TOKENS = [
  "current-password",
  "new-password",
  "one-time-code",
  "cc-number",
  "cc-csc",
  "cc-exp",
  "cc-exp-month",
  "cc-exp-year",
  "cc-name"
];

const SENSITIVE_FIELD_NAME_RE =
  /\b(password|passwd|passcode|otp|totp|2fa|mfa|cvv|cvc|csc|card[-_ ]?number|secret|api[-_ ]?key|token)\b/i;

export class InvalidSelectorError extends Error {
  readonly code = "INVALID_SELECTOR";

  constructor(selector: string) {
    super(`Invalid CSS selector "${selector}"`);
    this.name = "InvalidSelectorError";
  }
}

export class StaleRefError extends Error {
  readonly code = "STALE_ELEMENT_REF";

  constructor(message: string) {
    super(message);
    this.name = "StaleRefError";
  }
}

/**
 * Keeps snapshot-scoped element references (`t<tabId>s<snapshotSeq>:e<index>`)
 * inside the isolated content-script closure without mutating page DOM attributes.
 */
export class RefRegistry {
  private readonly map = new Map<string, Element>();
  private tabId = 0;
  private snapshotSeq = 0;
  private currentSnapshotId = "t0s0";

  beginSnapshot(tabId: number): string {
    this.tabId = tabId;
    this.snapshotSeq += 1;
    this.currentSnapshotId = `t${tabId}s${this.snapshotSeq}`;
    this.map.clear();
    return this.currentSnapshotId;
  }

  getCurrentSnapshotId(): string {
    return this.currentSnapshotId;
  }

  register(index: number, el: Element): string {
    const ref = `${this.currentSnapshotId}:e${index}`;
    this.map.set(ref, el);
    return ref;
  }

  resolve(ref: string): Element {
    const parsed = parseScopedElementRef(ref);
    if (!parsed) {
      throw new StaleRefError(
        `Invalid element ref "${ref}". Expected format "t<tabId>s<snapshot>:e<n>" from meadow_observe.`
      );
    }
    if (this.tabId !== 0 && parsed.tabId !== this.tabId) {
      throw new StaleRefError(
        `Element ref "${ref}" belongs to tab #${parsed.tabId}, not tab #${this.tabId}.`
      );
    }
    if (parsed.snapshotSeq !== this.snapshotSeq) {
      throw new StaleRefError(
        `Element ref "${ref}" is from an older snapshot (latest is ${this.currentSnapshotId}). Run meadow_observe to refresh refs.`
      );
    }

    const el = this.map.get(ref);
    if (!el || !el.isConnected) {
      throw new StaleRefError(
        `Element ref "${ref}" is no longer attached to the live document. Run meadow_observe to refresh refs.`
      );
    }
    return el;
  }
}

export interface DomMapOptions {
  tabId?: number;
  selector?: string;
  offset?: number;
  maxElements?: number;
  compact?: boolean;
  /** Keep only elements that intersect the visible viewport. */
  viewportOnly?: boolean;
  /** Keep only elements whose label, value or link contains this text (case-insensitive). */
  find?: string;
  /**
   * Test-only flag for environments without a layout engine (such as JSDOM).
   * Must remain `false` / omitted in production Firefox bundles.
   */
  includeZeroSizeForTest?: boolean;
}

export function extractInteractiveDom(
  doc: Document,
  win: Window,
  registry: RefRegistry,
  options?: DomMapOptions
): {
  snapshotId: string;
  viewport: { width: number; height: number; scrollX: number; scrollY: number };
  elements: DomElementRef[];
  totalElements: number;
  pageElements?: number;
  offset: number;
  truncated: boolean;
  selectorMatched?: boolean;
} {
  const tabId = options?.tabId ?? 0;
  const snapshotId = registry.beginSnapshot(tabId);
  const maxElements = options?.maxElements ?? (options?.compact ? 80 : 160);
  const offset = Math.max(0, options?.offset ?? 0);

  let root: Element | null = null;
  let selectorMatched: boolean | undefined;

  if (options?.selector) {
    try {
      root = doc.querySelector(options.selector);
    } catch {
      throw new InvalidSelectorError(options.selector);
    }
    selectorMatched = root !== null;
    if (!root) {
      return {
        snapshotId,
        viewport: readViewport(win),
        elements: [],
        totalElements: 0,
        offset,
        truncated: false,
        selectorMatched: false
      };
    }
  } else {
    root = doc.body ?? doc.documentElement;
  }

  const allMatched: DomElementRef[] = [];
  let seq = 1;

  const visit = (node: Element) => {
    if (node.id === MEADOW_HUD_HOST_ID) return;

    const tag = node.tagName.toLowerCase();
    if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") {
      return;
    }
    if (node.getAttribute("aria-hidden") === "true" || node.hasAttribute("hidden")) {
      return;
    }

    const style = win.getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return;
    }

    if (shouldIncludeElement(node, tag, Boolean(options?.compact))) {
      const rect = node.getBoundingClientRect();
      const hasArea = rect.width > 0 && rect.height > 0;
      if (hasArea || Boolean(options?.includeZeroSizeForTest)) {
        const ref = registry.register(seq++, node);
        allMatched.push(buildElementSummary(ref, node, tag, rect, doc));
      }
    }

    if (node.shadowRoot) {
      for (const child of Array.from(node.shadowRoot.children)) {
        visit(child);
      }
    }

    for (const child of Array.from(node.children)) {
      visit(child);
    }
  };

  if (root) {
    if (options?.selector && root !== doc.body && root !== doc.documentElement) {
      visit(root);
    } else {
      for (const child of Array.from(root.children)) {
        visit(child);
      }
    }
  }

  const viewport = readViewport(win);
  const needle = options?.find?.trim().toLowerCase();
  const narrowed = options?.viewportOnly || needle;
  const filtered = narrowed
    ? allMatched.filter((el) => {
        if (options?.viewportOnly) {
          const b = el.bounds;
          const onScreen =
            b.x + b.width > 0 && b.y + b.height > 0 && b.x < viewport.width && b.y < viewport.height;
          if (!onScreen) return false;
        }
        if (needle) {
          const haystack = `${el.label} ${el.value ?? ""} ${el.href ?? ""}`.toLowerCase();
          if (!haystack.includes(needle)) return false;
        }
        return true;
      })
    : allMatched;

  const sliced = filtered.slice(offset, offset + maxElements);
  const truncated = offset + maxElements < filtered.length;

  return {
    snapshotId,
    viewport,
    elements: sliced,
    totalElements: filtered.length,
    ...(narrowed ? { pageElements: allMatched.length } : {}),
    offset,
    truncated,
    ...(selectorMatched !== undefined ? { selectorMatched } : {})
  };
}

function readViewport(win: Window) {
  return {
    width: win.innerWidth || 1280,
    height: win.innerHeight || 720,
    scrollX: win.scrollX || 0,
    scrollY: win.scrollY || 0
  };
}

function shouldIncludeElement(el: Element, tag: string, compact: boolean): boolean {
  if (INTERACTIVE_TAGS.has(tag)) {
    if (tag === "input" && (el as HTMLInputElement).type === "hidden") {
      return false;
    }
    return true;
  }
  const role = el.getAttribute("role")?.toLowerCase();
  if (role && INTERACTIVE_ROLES.has(role)) {
    return true;
  }
  if (isElementContentEditable(el)) {
    return true;
  }
  const tabIndexAttr = el.getAttribute("tabindex");
  if (tabIndexAttr !== null && Number(tabIndexAttr) >= 0) {
    return true;
  }
  if (!compact && LANDMARK_HEADINGS.has(tag)) {
    return true;
  }
  return false;
}

export function isElementContentEditable(el: Element): boolean {
  if ((el as HTMLElement).isContentEditable === true) {
    return true;
  }
  const attr = el.getAttribute("contenteditable");
  if (attr === null) return false;
  const norm = attr.trim().toLowerCase();
  return norm === "" || norm === "true" || norm === "plaintext-only";
}

function isSensitiveInputField(el: Element, label: string): boolean {
  const input = el as HTMLInputElement;
  if ((input.type || "").toLowerCase() === "password") {
    return true;
  }

  const auto = (el.getAttribute("autocomplete") ?? "").toLowerCase();
  if (
    auto &&
    (SENSITIVE_AUTOCOMPLETE_TOKENS.some((tok) => auto.includes(tok)) || auto.includes("cc-"))
  ) {
    return true;
  }

  const combinedIdentity = `${el.id ?? ""} ${el.getAttribute("name") ?? ""} ${label}`;
  // `\b` sees no boundary inside "user_password" or "accessToken": split such names into words too.
  const asWords = combinedIdentity.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ");
  return SENSITIVE_FIELD_NAME_RE.test(combinedIdentity) || SENSITIVE_FIELD_NAME_RE.test(asWords);
}

function buildElementSummary(
  ref: string,
  el: Element,
  tag: string,
  rect: DOMRect,
  doc: Document
): DomElementRef {
  const role = el.getAttribute("role") ?? undefined;
  const type = tag === "input" ? (el as HTMLInputElement).type || "text" : undefined;
  const href =
    tag === "a" ? (el as HTMLAnchorElement).href || el.getAttribute("href") || undefined : undefined;
  const disabled =
    "disabled" in el && typeof (el as HTMLButtonElement).disabled === "boolean"
      ? (el as HTMLButtonElement).disabled
      : el.getAttribute("aria-disabled") === "true" || undefined;

  const label = computeAccessibleLabel(el, tag, doc);

  let value: string | undefined;
  if (tag === "input" || tag === "textarea" || tag === "select") {
    const rawVal = (el as HTMLInputElement).value ?? "";
    if (isSensitiveInputField(el, label)) {
      value = rawVal ? "••••••••" : "";
    } else {
      value = truncateText(rawVal, 80);
    }
  }

  const media =
    tag === "video" || tag === "audio" ? readMediaState(el as HTMLMediaElement) : undefined;
  const range = readRangeState(el, tag, role, type);

  return {
    ref,
    tag,
    ...(role ? { role: truncateText(role, 64) } : {}),
    ...(type ? { type: truncateText(type, 64) } : {}),
    label,
    ...(value !== undefined && value.length > 0 ? { value } : {}),
    ...(href ? { href: href.slice(0, 4096) } : {}),
    ...(disabled ? { disabled } : {}),
    ...(media ? { media } : {}),
    ...(range ? { range } : {}),
    bounds: {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    }
  };
}

const roundTenth = (n: number) => Math.round(n * 10) / 10;

/**
 * Lets agents time playback ("has this clip finished?") from a DOM snapshot instead of polling
 * screenshots for a progress bar. Content scripts read these through Xray wrappers, so a page
 * cannot spoof them by redefining the properties.
 */
function readMediaState(el: HTMLMediaElement): MediaState | undefined {
  if (typeof el.paused !== "boolean") return undefined;
  const currentTime = Number.isFinite(el.currentTime) ? roundTenth(Math.max(0, el.currentTime)) : 0;
  const duration = Number.isFinite(el.duration) && el.duration > 0 ? roundTenth(el.duration) : 0;
  return {
    currentTime,
    ...(duration > 0 ? { duration } : {}),
    paused: el.paused,
    muted: Boolean(el.muted) || el.volume === 0,
    ...(el.ended ? { ended: true } : {}),
    ...(el.loop ? { loop: true } : {})
  };
}

const RANGE_ROLES = new Set(["slider", "scrollbar", "spinbutton", "progressbar", "meter"]);

function readRangeState(
  el: Element,
  tag: string,
  role: string | undefined,
  type: string | undefined
): RangeState | undefined {
  const num = (raw: string | null | undefined): number | undefined => {
    if (raw === null || raw === undefined || raw.trim() === "") return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };

  let now: number | undefined;
  let min: number | undefined;
  let max: number | undefined;
  let text: string | undefined;

  if (role && RANGE_ROLES.has(role)) {
    now = num(el.getAttribute("aria-valuenow"));
    min = num(el.getAttribute("aria-valuemin"));
    max = num(el.getAttribute("aria-valuemax"));
    const valueText = el.getAttribute("aria-valuetext")?.trim();
    if (valueText) text = truncateText(valueText, 80);
  } else if (tag === "input" && type === "range") {
    const input = el as HTMLInputElement;
    now = num(input.value);
    min = num(input.min) ?? 0;
    max = num(input.max) ?? 100;
  } else {
    return undefined;
  }

  if (now === undefined && min === undefined && max === undefined && text === undefined) {
    return undefined;
  }
  return {
    ...(now !== undefined ? { now } : {}),
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(text !== undefined ? { text } : {})
  };
}

function computeAccessibleLabel(el: Element, tag: string, doc: Document): string {
  const ariaLabel = el.getAttribute("aria-label")?.trim();
  if (ariaLabel) return truncateText(ariaLabel, 120);

  const labelledBy = el.getAttribute("aria-labelledby")?.trim();
  if (labelledBy) {
    const parts = labelledBy
      .split(/\s+/)
      .map((id) => doc.getElementById(id)?.textContent?.trim() ?? "")
      .filter(Boolean);
    if (parts.length > 0) return truncateText(parts.join(" "), 120);
  }

  if (el.id) {
    const escapedId =
      typeof CSS !== "undefined" && CSS.escape ? CSS.escape(el.id) : el.id.replace(/"/g, "");
    const associatedLabel = doc.querySelector(`label[for="${escapedId}"]`)?.textContent?.trim();
    if (associatedLabel) return truncateText(associatedLabel, 120);
  }

  const parentLabel = el.closest("label")?.textContent?.trim();
  if (parentLabel && (tag === "input" || tag === "select" || tag === "textarea")) {
    return truncateText(parentLabel, 120);
  }

  const placeholder = el.getAttribute("placeholder")?.trim();
  if (placeholder) return truncateText(placeholder, 120);

  const alt = el.getAttribute("alt")?.trim();
  if (alt) return truncateText(alt, 120);

  // A tooltip (`title`) names a form field, but on links and buttons it is only a hint: what the
  // human sees, and would ask the agent to click, is the text ("Log in", not "You're encouraged to…").
  const title = el.getAttribute("title")?.trim();
  const isFormField = tag === "input" || tag === "select" || tag === "textarea";
  if (title && isFormField) return truncateText(title, 120);

  if (tag === "canvas") {
    const idPart = el.id ? `#${el.id}` : "";
    const w = el.getAttribute("width") ?? "";
    const h = el.getAttribute("height") ?? "";
    const dims = w && h ? ` (${w}x${h})` : "";
    return `canvas${idPart}${dims}`;
  }

  const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
  if (text && !isFormField) return truncateText(text, 120);

  // Icon-only links and buttons: named by the picture inside them.
  const inner = el.querySelector("img[alt]:not([alt='']), [aria-label]:not([aria-label=''])");
  const innerName = (inner?.getAttribute("alt") ?? inner?.getAttribute("aria-label"))?.trim();
  if (innerName) return truncateText(innerName, 120);

  if (title) return truncateText(title, 120);
  if (text) return truncateText(text, 120);

  return el.id ? `${tag}#${el.id}` : tag;
}

function truncateText(input: string, maxLen: number): string {
  const normalized = input.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  return normalized.slice(0, maxLen - 1) + "…";
}
