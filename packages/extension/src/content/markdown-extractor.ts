import { MEADOW_HUD_HOST_ID } from "./constants.js";
import { InvalidSelectorError } from "./dom-mapper.js";

export interface ExtractedMarkdown {
  title: string;
  content: string;
  links: Array<{ text: string; href: string }>;
  truncated: boolean;
  selectorMatched?: boolean;
}

const IGNORED_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "iframe"
]);

/**
 * Walks the LIVE DOM tree (so `win.getComputedStyle` filters CSS-hidden prompt-injection
 * nodes such as `display:none`, `visibility:hidden`, `opacity:0`, and `font-size:0`),
 * with zero `innerHTML` assignments (100% AMO-clean).
 */
export function extractReadableMarkdown(
  doc: Document,
  baseUrl: string,
  maxChars = 24000,
  selector?: string,
  explicitWin?: Window
): ExtractedMarkdown {
  const win = explicitWin ?? doc.defaultView;
  const title = doc.title?.trim() || doc.querySelector("h1")?.textContent?.trim() || "";

  let rootNode: Element | null = null;
  let selectorMatched: boolean | undefined;

  if (selector) {
    try {
      rootNode = doc.querySelector(selector);
    } catch {
      throw new InvalidSelectorError(selector);
    }
    selectorMatched = rootNode !== null && !isVisuallyHidden(rootNode, win);
    if (!selectorMatched) {
      return {
        title,
        content: "",
        links: [],
        truncated: false,
        selectorMatched: false
      };
    }
  } else {
    rootNode = selectPrimaryVisibleRoot(doc, win);
  }

  const links: Array<{ text: string; href: string }> = [];
  const seenLinks = new Set<string>();

  const rawMarkdown = rootNode
    ? liveDomToMarkdown(rootNode, baseUrl, win, !selector, links, seenLinks)
    : "";

  const normalized = rawMarkdown
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const truncated = normalized.length > maxChars;
  const content = truncated ? normalized.slice(0, maxChars) + "\n\n…[truncated]" : normalized;

  return {
    title,
    content,
    links: links.slice(0, 100),
    truncated,
    ...(selectorMatched !== undefined ? { selectorMatched } : {})
  };
}

function isVisuallyHidden(el: Element, win: Window | null | undefined): boolean {
  if (el.id === MEADOW_HUD_HOST_ID) return true;
  const tag = el.tagName.toLowerCase();
  if (IGNORED_TAGS.has(tag)) return true;
  if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") {
    return true;
  }

  if (win && typeof win.getComputedStyle === "function") {
    const style = win.getComputedStyle(el);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse" ||
      style.opacity === "0"
    ) {
      return true;
    }
    const fontSize = parseFloat(style.fontSize);
    if (Number.isFinite(fontSize) && fontSize === 0) {
      return true;
    }
  }
  return false;
}

function selectPrimaryVisibleRoot(doc: Document, win: Window | null | undefined): Element | null {
  if (!doc.body) return doc.documentElement;

  const candidates = Array.from(
    doc.querySelectorAll("main, [role='main'], article, #content, #main-content, .main-content")
  );
  let bestCandidate: Element | null = null;
  let bestLen = 0;

  for (const el of candidates) {
    if (isVisuallyHidden(el, win)) continue;
    const len = visibleTextLength(el, win);
    if (len > bestLen && len >= 120) {
      bestLen = len;
      bestCandidate = el;
    }
  }

  return bestCandidate ?? doc.body;
}

function visibleTextLength(node: Node, win: Window | null | undefined): number {
  if (node.nodeType === 3) {
    return (node.nodeValue ?? "").trim().length;
  }
  if (node.nodeType !== 1) return 0;
  const el = node as Element;
  if (isVisuallyHidden(el, win)) return 0;
  let sum = 0;
  for (const child of Array.from(el.childNodes)) {
    sum += visibleTextLength(child, win);
  }
  return sum;
}

function liveDomToMarkdown(
  node: Node,
  baseUrl: string,
  win: Window | null | undefined,
  skipChromeOnBody: boolean,
  links: Array<{ text: string; href: string }>,
  seenLinks: Set<string>
): string {
  if (node.nodeType === 3) {
    return (node.nodeValue ?? "").replace(/\s+/g, " ");
  }
  if (node.nodeType !== 1) {
    return "";
  }

  const el = node as Element;
  if (isVisuallyHidden(el, win)) {
    return "";
  }

  const tag = el.tagName.toLowerCase();
  // When walking fallback `body`, skip nav/aside chrome only if body has substantial non-chrome text
  if (
    skipChromeOnBody &&
    el.parentElement === el.ownerDocument.body &&
    (tag === "nav" || tag === "aside" || el.getAttribute("role") === "navigation")
  ) {
    const bodyLen = visibleTextLength(el.ownerDocument.body, win);
    const chromeLen = visibleTextLength(el, win);
    if (bodyLen - chromeLen >= 80) {
      return "";
    }
  }

  const childrenText = () =>
    Array.from(el.childNodes)
      .map((c) => liveDomToMarkdown(c, baseUrl, win, skipChromeOnBody, links, seenLinks))
      .join("");

  switch (tag) {
    case "h1":
      return `\n\n# ${childrenText().trim()}\n\n`;
    case "h2":
      return `\n\n## ${childrenText().trim()}\n\n`;
    case "h3":
      return `\n\n### ${childrenText().trim()}\n\n`;
    case "h4":
    case "h5":
    case "h6":
      return `\n\n#### ${childrenText().trim()}\n\n`;
    case "p":
    case "section":
    case "article":
    case "header":
    case "main":
    case "div":
    case "tr":
      return `\n${childrenText().trim()}\n`;
    case "td":
    case "th":
      return ` ${childrenText().trim()} |`;
    case "br":
      return "\n";
    case "li":
      return `\n- ${childrenText().trim()}`;
    case "ul":
    case "ol":
      return `\n${childrenText().trim()}\n`;
    case "pre": {
      const codeText = collectVisiblePlainText(el, win).trim();
      return `\n\n\`\`\`\n${codeText}\n\`\`\`\n\n`;
    }
    case "code":
      return `\`${childrenText().trim()}\``;
    case "strong":
    case "b": {
      const t = childrenText().trim();
      return t ? `**${t}**` : "";
    }
    case "em":
    case "i": {
      const t = childrenText().trim();
      return t ? `*${t}*` : "";
    }
    case "a": {
      const text = childrenText().trim();
      const rawHref = el.getAttribute("href")?.trim();
      if (!rawHref || rawHref.startsWith("javascript:")) return text;
      try {
        const href = new URL(rawHref, baseUrl).href;
        if (!rawHref.startsWith("#") && !seenLinks.has(href)) {
          seenLinks.add(href);
          links.push({ text: (text || href).slice(0, 100), href });
        }
        return text ? `[${text}](${href})` : href;
      } catch {
        return text;
      }
    }
    default:
      return childrenText();
  }
}

function collectVisiblePlainText(node: Node, win: Window | null | undefined): string {
  if (node.nodeType === 3) return node.nodeValue ?? "";
  if (node.nodeType !== 1) return "";
  const el = node as Element;
  if (isVisuallyHidden(el, win)) return "";
  return Array.from(el.childNodes)
    .map((c) => collectVisiblePlainText(c, win))
    .join("");
}
