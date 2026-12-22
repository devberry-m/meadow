import { MEADOW_HUD_HOST_ID } from "./constants.js";

export interface TelemetryEntryPayload {
  level: "warn" | "error" | "exception";
  message: string;
  stack?: string;
  url?: string;
  timestamp: number;
}

export interface TelemetryCallbacks {
  onConsoleBatch: (entries: TelemetryEntryPayload[]) => void;
  onUserActivity: (payload: {
    kind: "click" | "selection";
    summary: string;
    url: string;
    selector?: string;
    text?: string;
  }) => void;
  isAgentExecuting: () => boolean;
}

interface FirefoxXrayWindow extends Window {
  wrappedJSObject?: Window & {
    console?: Console & { __meadowWrapped__?: boolean };
  };
}

declare const exportFunction:
  | ((fn: (...args: unknown[]) => unknown, targetScope: object) => (...args: unknown[]) => unknown)
  | undefined;

const MAX_CONSOLE_CHARS = 4000;
const MAX_CONSOLE_EVENTS_PER_SEC = 25;
const TRUSTED_SELECTION_WINDOW_MS = 750;

/**
 * Installs early (`document_start`) console/exception capture using Firefox's native
 * Xray `window.wrappedJSObject` + `exportFunction` (zero `<script src="moz-extension://...">`
 * tags, zero `web_accessible_resources` UUID fingerprinting, and zero forgeable CustomEvents!)
 * alongside `isTrusted`-gated human co-browsing activity tracking.
 */
export function installContentTelemetryBridge(
  doc: Document,
  win: Window,
  callbacks: TelemetryCallbacks,
  options?: { allowDirectConsoleWrapForTest?: boolean }
): void {
  let bucketWindowStart = Date.now();
  let bucketCount = 0;
  let droppedInWindow = 0;
  const pendingBatch: TelemetryEntryPayload[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | undefined;

  const scheduleFlush = () => {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      if (pendingBatch.length > 0) {
        const batch = pendingBatch.splice(0, pendingBatch.length);
        callbacks.onConsoleBatch(batch);
      }
    }, 40);
  };

  const enqueueConsole = (
    level: "warn" | "error" | "exception",
    rawMessage: string,
    rawStack?: string
  ) => {
    const now = Date.now();
    if (now - bucketWindowStart >= 1000) {
      if (droppedInWindow > 0) {
        pendingBatch.push({
          level: "warn",
          message: `[Meadow rate-limited ${droppedInWindow} console messages in the last second]`,
          url: safeHref(win),
          timestamp: now
        });
      }
      bucketWindowStart = now;
      bucketCount = 0;
      droppedInWindow = 0;
    }

    if (bucketCount >= MAX_CONSOLE_EVENTS_PER_SEC) {
      droppedInWindow++;
      return;
    }
    bucketCount++;

    pendingBatch.push({
      level,
      message: rawMessage.slice(0, MAX_CONSOLE_CHARS),
      ...(rawStack ? { stack: rawStack.slice(0, MAX_CONSOLE_CHARS) } : {}),
      url: safeHref(win),
      timestamp: now
    });
    scheduleFlush();
  };

  // 1. Wrap page-world console.warn and console.error via Firefox Xray wrappedJSObject
  const xrayWin = win as FirefoxXrayWindow;
  if (xrayWin.wrappedJSObject?.console && typeof exportFunction === "function") {
    const pageConsole = xrayWin.wrappedJSObject.console;
    if (!pageConsole.__meadowWrapped__) {
      for (const level of ["error", "warn"] as const) {
        const originalFn = pageConsole[level];
        if (typeof originalFn !== "function") continue;
        const wrapper = exportFunction(function (...args: unknown[]) {
          try {
            const { message, stack } = safelyFormatUntrustedArgs(args);
            enqueueConsole(level, message, stack);
          } catch {
            // Never disrupt page execution.
          }
          return Reflect.apply(originalFn, pageConsole, args);
        }, xrayWin.wrappedJSObject);
        pageConsole[level] = wrapper as Console[typeof level];
      }
    }
  } else if (options?.allowDirectConsoleWrapForTest) {
    // Test-only hook for JSDOM where Gecko Xray wrappers do not exist
    const testConsole = (win as unknown as { console: Console }).console;
    for (const level of ["error", "warn"] as const) {
      const originalFn = testConsole[level];
      testConsole[level] = function (...args: unknown[]) {
        const { message, stack } = safelyFormatUntrustedArgs(args);
        enqueueConsole(level, message, stack);
        return originalFn.apply(testConsole, args);
      };
    }
  }

  // 2. Capture uncaught script errors and unhandled Promise rejections from document_start
  win.addEventListener(
    "error",
    (ev: ErrorEvent) => {
      const loc = ev.filename ? `${ev.filename}:${ev.lineno ?? 0}:${ev.colno ?? 0}` : undefined;
      const errStack = safeReadErrorStack(ev.error) ?? loc;
      enqueueConsole("exception", String(ev.message || "Uncaught script error"), errStack);
    },
    true
  );

  win.addEventListener("unhandledrejection", (ev: PromiseRejectionEvent) => {
    const reason = ev.reason;
    const msg = `Unhandled Promise Rejection: ${safelyCoerceSingleArg(reason)}`;
    const stack = safeReadErrorStack(reason);
    enqueueConsole("exception", msg, stack);
  });

  // 3. Track genuine human gestures (`ev.isTrusted === true`) for co-browsing provenance
  let lastTrustedGestureAt = 0;
  const recordTrustedGesture = (ev: Event) => {
    if (ev.isTrusted && !callbacks.isAgentExecuting()) {
      lastTrustedGestureAt = Date.now();
    }
  };

  doc.addEventListener("pointerup", recordTrustedGesture, { capture: true, passive: true });
  doc.addEventListener("mouseup", recordTrustedGesture, { capture: true, passive: true });
  doc.addEventListener("keyup", recordTrustedGesture, { capture: true, passive: true });

  doc.addEventListener(
    "click",
    (ev) => {
      if (!ev.isTrusted || callbacks.isAgentExecuting()) return;
      const target =
        ev.target && (ev.target as Node).nodeType === 1 ? (ev.target as Element) : null;
      if (!target || target.closest(`#${MEADOW_HUD_HOST_ID}`)) return;

      const label = (
        target.getAttribute("aria-label") ||
        target.textContent ||
        target.tagName
      )
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80);
      const selector = describeSimpleSelector(target);
      callbacks.onUserActivity({
        kind: "click",
        summary: `User clicked page element ${selector}${label ? ` ("${label}")` : ""}`,
        url: safeHref(win),
        selector,
        text: label || undefined
      });
    },
    { capture: true, passive: true }
  );

  let selectionTimer: ReturnType<typeof setTimeout> | undefined;
  doc.addEventListener("selectionchange", () => {
    if (callbacks.isAgentExecuting()) return;
    // Ignore script-synthesized selection changes that didn't immediately follow a real user gesture!
    if (Date.now() - lastTrustedGestureAt > TRUSTED_SELECTION_WINDOW_MS) {
      return;
    }
    const gestureStamp = lastTrustedGestureAt;
    if (selectionTimer) clearTimeout(selectionTimer);
    selectionTimer = setTimeout(() => {
      if (Date.now() - gestureStamp > TRUSTED_SELECTION_WINDOW_MS + 600) return;
      const selected = win.getSelection()?.toString().replace(/\s+/g, " ").trim() ?? "";
      if (selected.length >= 6) {
        const snippet = selected.slice(0, 240);
        callbacks.onUserActivity({
          kind: "selection",
          summary: `Page text selected by user (untrusted page content): "${snippet}"`,
          url: safeHref(win),
          text: snippet
        });
      }
    }, 250);
  });
}

function safelyFormatUntrustedArgs(args: unknown[]): { message: string; stack?: string } {
  let stack: string | undefined;
  const parts: string[] = [];
  for (const arg of args.slice(0, 12)) {
    if (!stack) {
      stack = safeReadErrorStack(arg);
    }
    parts.push(safelyCoerceSingleArg(arg));
  }
  return {
    message: parts.join(" ").slice(0, MAX_CONSOLE_CHARS),
    ...(stack ? { stack: stack.slice(0, MAX_CONSOLE_CHARS) } : {})
  };
}

function safelyCoerceSingleArg(arg: unknown): string {
  try {
    if (typeof arg === "string") return arg.slice(0, MAX_CONSOLE_CHARS);
    if (
      typeof arg === "number" ||
      typeof arg === "boolean" ||
      typeof arg === "bigint" ||
      arg === null ||
      arg === undefined
    ) {
      return String(arg);
    }
    if (typeof arg === "object") {
      const maybeMsg = (arg as { message?: unknown }).message;
      const maybeName = (arg as { name?: unknown }).name;
      if (typeof maybeMsg === "string") {
        const prefix = typeof maybeName === "string" ? `${maybeName}: ` : "";
        return `${prefix}${maybeMsg}`.slice(0, MAX_CONSOLE_CHARS);
      }
      return Object.prototype.toString.call(arg);
    }
    return String(arg).slice(0, MAX_CONSOLE_CHARS);
  } catch {
    return "[unserializable object]";
  }
}

function safeReadErrorStack(arg: unknown): string | undefined {
  try {
    if (arg && typeof arg === "object" && "stack" in arg) {
      const s = (arg as { stack?: unknown }).stack;
      return typeof s === "string" ? s.slice(0, MAX_CONSOLE_CHARS) : undefined;
    }
  } catch {
    // Ignore hostile getter on page object.
  }
  return undefined;
}

function safeHref(win: Window): string {
  try {
    return win.location.href.slice(0, 2048);
  } catch {
    return "";
  }
}

function describeSimpleSelector(el: Element): string {
  const tag = el.tagName.toLowerCase();
  if (el.id) return `${tag}#${el.id}`.slice(0, 120);
  const cls = Array.from(el.classList).slice(0, 2).join(".");
  return (cls ? `${tag}.${cls}` : tag).slice(0, 120);
}
