/**
 * Shared "scroll a feed and pick things up as they appear" machinery for the picture harvester
 * and the post extractor. Social timelines are virtualised (items are removed from the DOM once
 * scrolled away), so collection has to happen after every step, not once at the end.
 */

interface Scroller {
  top(): number;
  by(delta: number): void;
  viewport(): number;
  /** Total scrollable height: grows when a feed appends more. */
  height(): number;
}

/** The window if the document scrolls; otherwise the tallest scrollable panel (app-style layouts). */
function findScroller(doc: Document, win: Window): Scroller {
  const root = doc.scrollingElement ?? doc.documentElement;
  if (root.scrollHeight > root.clientHeight + 8) {
    return {
      top: () => win.scrollY,
      by: (delta) => win.scrollBy(0, delta),
      viewport: () => win.innerHeight || root.clientHeight,
      height: () => root.scrollHeight
    };
  }
  let best: Element | undefined;
  for (const el of Array.from(doc.querySelectorAll("main, section, div, ul")).slice(0, 4000)) {
    if (el.clientHeight < 200 || el.scrollHeight <= el.clientHeight + 8) continue;
    const overflowY = win.getComputedStyle(el).overflowY;
    if (overflowY !== "auto" && overflowY !== "scroll") continue;
    if (!best || el.scrollHeight > best.scrollHeight) best = el;
  }
  const panel = best;
  if (!panel) {
    return {
      top: () => win.scrollY,
      by: (d) => win.scrollBy(0, d),
      viewport: () => win.innerHeight || 800,
      height: () => root.scrollHeight
    };
  }
  return {
    top: () => panel.scrollTop,
    by: (delta) => {
      panel.scrollTop += delta;
    },
    viewport: () => panel.clientHeight,
    height: () => panel.scrollHeight
  };
}

/** Waits (bounded) for a feed to append more after the bottom was reached. True if it grew. */
async function waitForGrowth(
  scroller: Scroller,
  win: Window,
  signal: AbortSignal | undefined,
  maxMs: number
): Promise<boolean> {
  const started = Date.now();
  const before = scroller.height();
  while (!signal?.aborted && Date.now() - started < maxMs) {
    await sleep(win, 150, signal);
    if (scroller.height() > before + 4) return true;
  }
  return scroller.height() > before + 4;
}

function sleep(win: Window, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = win.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      win.clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Waits for the images a scroll just revealed to finish loading (bounded). */
async function waitForImagesToSettle(doc: Document, win: Window, signal: AbortSignal | undefined, maxMs: number): Promise<void> {
  const started = Date.now();
  await sleep(win, 300, signal);
  while (!signal?.aborted && Date.now() - started < maxMs) {
    const viewportH = win.innerHeight || 800;
    const pending = Array.from(doc.images).some((img) => {
      if (img.complete) return false;
      const rect = img.getBoundingClientRect();
      return rect.bottom > 0 && rect.top < viewportH * 1.5 && rect.width > 40;
    });
    if (!pending) return;
    await sleep(win, 150, signal);
  }
}

export interface ScrollCollectOptions {
  scrollPages: number;
  /** Absolute time (ms since epoch) by which the whole call must be finished. */
  deadline: number;
  signal?: AbortSignal;
  /** Called after every scroll step to pick up whatever is on the page now. */
  take: () => void;
  /** True once enough has been collected. */
  isFull: () => boolean;
  /**
   * Shortest time one screen may take, start to start (0 = as fast as the page loads). Set on
   * social sites so a harvest scrolls at a human pace instead of hammering the feed.
   */
  minStepMs?: number;
}

/** Resolves after `ms`, or at once when the signal aborts. */
function pause(win: Window, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const timer = win.setTimeout(done, ms);
    function done() {
      win.clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

export interface ScrollCollectOutcome {
  scrolledPages: number;
  reachedEnd: boolean;
  abortedReason?: string;
}

export async function scrollAndCollect(
  doc: Document,
  win: Window,
  opts: ScrollCollectOptions
): Promise<ScrollCollectOutcome> {
  let scrolledPages = 0;
  let reachedEnd = false;
  let abortedReason: string | undefined;
  if (opts.scrollPages <= 0) return { scrolledPages, reachedEnd };

  const scroller = findScroller(doc, win);
  // Firefox runs a background tab's timers once a second and delays its loading, so a hidden
  // page needs much longer before "nothing more appeared" can be believed.
  const patience = doc.visibilityState === "hidden" ? 2.5 : 1;
  while (!opts.isFull() && scrolledPages < opts.scrollPages) {
    if (opts.signal?.aborted) {
      abortedReason = "Stopped because the user took control of the tab";
      break;
    }
    if (Date.now() > opts.deadline - 1200) {
      abortedReason = "Time budget for this call ran out; call again to continue from here";
      break;
    }
    const before = scroller.top();
    const stepStarted = Date.now();
    scroller.by(Math.round(scroller.viewport() * 0.85));
    await waitForImagesToSettle(doc, win, opts.signal, 1800 * patience);
    if (opts.minStepMs) {
      // A person does not scroll like a metronome either: vary the dwell by about a third.
      const dwell = opts.minStepMs * (0.8 + Math.random() * 0.6);
      const left = Math.min(dwell - (Date.now() - stepStarted), opts.deadline - 1500 - Date.now());
      await pause(win, left, opts.signal);
    }
    if (Math.abs(scroller.top() - before) < 4) {
      // Infinite feeds append content a moment after you hit the bottom: give them one chance.
      await waitForGrowth(scroller, win, opts.signal, 1500 * patience);
      scroller.by(Math.round(scroller.viewport() * 0.85));
      await waitForImagesToSettle(doc, win, opts.signal, 1200 * patience);
      if (Math.abs(scroller.top() - before) < 4) {
        opts.take();
        reachedEnd = true;
        break;
      }
    }
    scrolledPages++;
    opts.take();
  }
  return { scrolledPages, reachedEnd, ...(abortedReason ? { abortedReason } : {}) };
}

/**
 * A short description of what a page is made of, for when a reader found nothing on it: counts
 * of the elements the readers look for, and the page's most common `data-testid` hooks. Sites
 * rename these now and then; this shows at a glance what they are called today.
 */
export function describePageShape(doc: Document): string {
  const count = (selector: string) => doc.querySelectorAll(selector).length;
  const parts = [
    `article ${count("article")}`,
    `role=article ${count('[role="article"]')}`,
    `img ${count("img")}`,
    `video ${count("video")}`,
    `time ${count("time[datetime]")}`
  ];
  const hooks = new Map<string, number>();
  for (const el of Array.from(doc.querySelectorAll("[data-testid]")).slice(0, 5000)) {
    const name = (el.getAttribute("data-testid") ?? "").replace(/\d{3,}/g, "N");
    // Attribute values are page data: keep only plain identifier characters.
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(name)) continue;
    hooks.set(name, (hooks.get(name) ?? 0) + 1);
  }
  const top = Array.from(hooks.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 14)
    .map(([name, n]) => `${name}×${n}`);
  return `${parts.join(", ")}${top.length > 0 ? `; data-testid: ${top.join(" ")}` : ""}`.slice(0, 700);
}
