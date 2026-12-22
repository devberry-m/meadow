import type { InteractAction } from "@meadow-cobrowsing/protocol";
import {
  InvalidSelectorError,
  isElementContentEditable,
  type RefRegistry
} from "./dom-mapper.js";

import {
  classifyEngagementClick,
  classifyEngagementKey,
  classifyEngagementSubmit,
  EngagementBlockedError
} from "./engagement-guard.js";

export type RealmWindow = Window & typeof globalThis;

export interface StepExecutionOptions {
  /** The human allowed reactions, follows and posting from their account (default: refused). */
  allowEngagement?: boolean;
}

export interface StepExecutionOutcome {
  detail: string;
}

const NON_FILLABLE_INPUT_TYPES = new Set([
  "checkbox",
  "radio",
  "file",
  "button",
  "submit",
  "reset",
  "image",
  "range",
  "color",
  "hidden"
]);

export async function executeInteractionStep(
  doc: Document,
  win: RealmWindow,
  refs: RefRegistry,
  action: InteractAction,
  abortSignal?: AbortSignal,
  options?: StepExecutionOptions
): Promise<StepExecutionOutcome> {
  throwIfAborted(abortSignal);
  const guardHost = options?.allowEngagement ? "" : safeHostname(win);
  const refuse = (what: string | undefined) => {
    if (what) throw new EngagementBlockedError(what);
  };

  switch (action.type) {
    case "press":
    case "key_hold":
      // Models write "Space"; the DOM calls that key " ".
      if (/^space(bar)?$/i.test(action.key)) action = { ...action, key: " " };
  }

  switch (action.type) {
    case "click": {
      const { target, x, y } = resolvePointOrTarget(doc, win, refs, action);
      refuse(classifyEngagementClick(target, guardHost));
      dispatchMouseAndPointerClick(win, target, x, y, action.button, action.doubleClick);
      return {
        detail: `Clicked ${describeTarget(target)} at (${Math.round(x)}, ${Math.round(y)})`
      };
    }

    case "fill": {
      const el = resolveRequiredElement(doc, refs, action.ref, action.selector);
      if (action.submit) refuse(classifyEngagementSubmit(el, guardHost));
      scrollElementIfNeeded(el);
      if (typeof (el as HTMLElement).focus === "function") {
        (el as HTMLElement).focus();
      }
      const nextVal = action.clearFirst ? action.text : getFormValue(el) + action.text;
      setFormElementValue(win, el, nextVal);
      if (action.submit) {
        performEnterDefaultIfNeeded(doc, win, el);
      }
      return { detail: `Filled ${describeTarget(el)}` };
    }

    case "press": {
      const target = doc.activeElement ?? doc.body ?? doc.documentElement;
      refuse(classifyEngagementKey(action.key, action.modifiers, doc.activeElement, guardHost));
      const defaultDetail = dispatchKeyTapWithBrowserDefaults(
        doc,
        win,
        target,
        action.key,
        action.modifiers
      );
      return { detail: defaultDetail };
    }

    case "hover": {
      const { target, x, y } = resolvePointOrTarget(doc, win, refs, action);
      dispatchHover(win, target, x, y);
      return { detail: `Hovered ${describeTarget(target)} at (${Math.round(x)}, ${Math.round(y)})` };
    }

    case "scroll": {
      if (action.ref || action.selector) {
        const el = resolveRequiredElement(doc, refs, action.ref, action.selector);
        if (typeof el.scrollBy === "function") {
          el.scrollBy(action.deltaX, action.deltaY);
        } else {
          el.scrollTop += action.deltaY;
          el.scrollLeft += action.deltaX;
        }
        return { detail: `Scrolled ${describeTarget(el)} by (${action.deltaX}, ${action.deltaY})` };
      }
      win.scrollBy(action.deltaX, action.deltaY);
      return { detail: `Scrolled window by (${action.deltaX}, ${action.deltaY})` };
    }

    case "select": {
      const el = resolveRequiredElement(doc, refs, action.ref, action.selector);
      if (el.tagName.toLowerCase() !== "select") {
        throw new Error(`Target ${describeTarget(el)} is not a <select> element`);
      }
      const selectEl = el as HTMLSelectElement;
      const options = Array.from(selectEl.options);
      const matchingOption = options.find((opt) => opt.value === action.value);
      if (!matchingOption) {
        const validValues = options
          .slice(0, 12)
          .map((o) => JSON.stringify(o.value))
          .join(", ");
        throw new Error(
          `Option value "${action.value}" does not exist on ${describeTarget(el)} (available: ${validValues || "none"})`
        );
      }
      if (matchingOption.disabled) {
        throw new Error(`Option "${action.value}" on ${describeTarget(el)} is disabled`);
      }

      selectEl.value = action.value;
      if (selectEl.value !== action.value) {
        throw new Error(`Failed to select "${action.value}" on ${describeTarget(el)}`);
      }
      selectEl.dispatchEvent(new win.Event("input", { bubbles: true }));
      selectEl.dispatchEvent(new win.Event("change", { bubbles: true }));
      return { detail: `Selected "${action.value}" on ${describeTarget(el)}` };
    }

    case "wait": {
      await abortableSleep(action.durationMs, abortSignal);
      return { detail: `Waited ${action.durationMs}ms` };
    }

    case "key_hold": {
      const target = doc.activeElement ?? doc.body ?? doc.documentElement;
      refuse(classifyEngagementKey(action.key, undefined, doc.activeElement, guardHost));
      const keyInit = buildKeyInit(action.key);
      target.dispatchEvent(new win.KeyboardEvent("keydown", { ...keyInit, repeat: false }));
      try {
        const stepMs = 50;
        let elapsed = 0;
        while (elapsed < action.durationMs) {
          const slice = Math.min(stepMs, action.durationMs - elapsed);
          await abortableSleep(slice, abortSignal);
          elapsed += slice;
          if (elapsed < action.durationMs) {
            target.dispatchEvent(new win.KeyboardEvent("keydown", { ...keyInit, repeat: true }));
          }
        }
      } finally {
        target.dispatchEvent(new win.KeyboardEvent("keyup", { ...keyInit, repeat: false }));
      }
      return { detail: `Held key "${action.key}" for ${action.durationMs}ms` };
    }

    case "pointer_drag": {
      const pickAt = (px: number, py: number) =>
        (typeof doc.elementFromPoint === "function" ? doc.elementFromPoint(px, py) : null) ??
        doc.body ??
        doc.documentElement;

      const startEl = pickAt(action.fromX, action.fromY);
      refuse(classifyEngagementClick(startEl, guardHost));
      refuse(classifyEngagementClick(pickAt(action.toX, action.toY), guardHost));
      const steps = Math.max(1, action.steps);
      const stepDelay = Math.max(1, Math.floor(action.durationMs / steps));

      dispatchPointerMouse(win, startEl, "down", action.fromX, action.fromY, 0);
      let curX = action.fromX;
      let curY = action.fromY;
      try {
        for (let i = 1; i <= steps; i++) {
          await abortableSleep(stepDelay, abortSignal);
          curX = action.fromX + ((action.toX - action.fromX) * i) / steps;
          curY = action.fromY + ((action.toY - action.fromY) * i) / steps;
          dispatchPointerMouse(win, pickAt(curX, curY), "move", curX, curY, 0);
        }
      } finally {
        dispatchPointerMouse(win, pickAt(curX, curY), "up", curX, curY, 0);
      }
      return {
        detail: `Dragged from (${action.fromX}, ${action.fromY}) to (${action.toX}, ${action.toY})`
      };
    }

    case "capture_frames": {
      return { detail: `Captured ${action.count} frames` };
    }
  }
}

function resolveRequiredElement(
  doc: Document,
  refs: RefRegistry,
  ref?: string,
  selector?: string
): Element {
  if (ref) {
    return refs.resolve(ref);
  }
  if (selector) {
    let found: Element | null = null;
    try {
      found = doc.querySelector(selector);
    } catch {
      throw new InvalidSelectorError(selector);
    }
    if (!found) {
      throw new Error(`No element matched selector "${selector}"`);
    }
    return found;
  }
  throw new Error("Action requires either a `ref` or `selector`.");
}

function resolvePointOrTarget(
  doc: Document,
  _win: RealmWindow,
  refs: RefRegistry,
  action: { ref?: string; selector?: string; x?: number; y?: number }
): { target: Element; x: number; y: number } {
  if (action.ref || action.selector) {
    const target = resolveRequiredElement(doc, refs, action.ref, action.selector);
    scrollElementIfNeeded(target);
    const rect = target.getBoundingClientRect();
    const x = typeof action.x === "number" ? rect.left + action.x : rect.left + rect.width / 2;
    const y = typeof action.y === "number" ? rect.top + action.y : rect.top + rect.height / 2;
    return { target, x, y };
  }
  if (typeof action.x === "number" && typeof action.y === "number") {
    const target =
      (typeof doc.elementFromPoint === "function"
        ? doc.elementFromPoint(action.x, action.y)
        : null) ??
      doc.body ??
      doc.documentElement;
    return { target, x: action.x, y: action.y };
  }
  throw new Error("Action requires `ref`, `selector`, or `{ x, y }` coordinates.");
}

function scrollElementIfNeeded(el: Element): void {
  if (typeof el.scrollIntoView === "function") {
    try {
      el.scrollIntoView({ block: "center", inline: "center" });
    } catch {
      el.scrollIntoView();
    }
  }
}

function dispatchMouseAndPointerClick(
  win: RealmWindow,
  target: Element,
  x: number,
  y: number,
  buttonName: "left" | "middle" | "right",
  doubleClick: boolean
): void {
  const button = buttonName === "right" ? 2 : buttonName === "middle" ? 1 : 0;
  dispatchHover(win, target, x, y);
  dispatchPointerMouse(win, target, "down", x, y, button);
  if (typeof (target as HTMLElement).focus === "function") {
    (target as HTMLElement).focus();
  }
  dispatchPointerMouse(win, target, "up", x, y, button);

  const clickEvent = new win.MouseEvent(button === 2 ? "contextmenu" : "click", {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    button,
    buttons: 0
  });
  target.dispatchEvent(clickEvent);

  if (doubleClick && button === 0) {
    const dbl = new win.MouseEvent("dblclick", {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
      button: 0,
      detail: 2
    });
    target.dispatchEvent(dbl);
  }
}

function dispatchHover(win: RealmWindow, target: Element, x: number, y: number): void {
  dispatchPointerMouse(win, target, "move", x, y, 0);
  target.dispatchEvent(
    new win.MouseEvent("mouseover", {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y
    })
  );
}

function dispatchPointerMouse(
  win: RealmWindow,
  target: Element,
  phase: "down" | "move" | "up",
  x: number,
  y: number,
  button: number
): void {
  const buttons = phase === "up" ? 0 : button === 2 ? 2 : button === 1 ? 4 : 1;
  const init: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    button,
    buttons
  };

  if (typeof win.PointerEvent === "function") {
    const pType =
      phase === "down" ? "pointerdown" : phase === "move" ? "pointermove" : "pointerup";
    target.dispatchEvent(
      new win.PointerEvent(pType, {
        ...init,
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true
      })
    );
  }

  const mType = phase === "down" ? "mousedown" : phase === "move" ? "mousemove" : "mouseup";
  target.dispatchEvent(new win.MouseEvent(mType, init));
}

function setFormElementValue(win: RealmWindow, el: Element, nextValue: string): void {
  const tag = el.tagName.toLowerCase();
  if (tag === "input") {
    const inputEl = el as HTMLInputElement;
    const inputType = (inputEl.type || "text").toLowerCase();
    if (NON_FILLABLE_INPUT_TYPES.has(inputType)) {
      throw new Error(
        `Input ${describeTarget(el)} has type="${inputType}" and cannot be filled with text; use click instead.`
      );
    }
    if (inputEl.disabled || inputEl.readOnly) {
      throw new Error(`Input ${describeTarget(el)} is disabled or read-only`);
    }
    const proto = win.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) {
      setter.call(inputEl, nextValue);
    } else {
      inputEl.value = nextValue;
    }
  } else if (tag === "textarea") {
    const textEl = el as HTMLTextAreaElement;
    if (textEl.disabled || textEl.readOnly) {
      throw new Error(`Textarea ${describeTarget(el)} is disabled or read-only`);
    }
    const proto = win.HTMLTextAreaElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) {
      setter.call(textEl, nextValue);
    } else {
      textEl.value = nextValue;
    }
  } else if (isElementContentEditable(el)) {
    el.textContent = nextValue;
  } else {
    throw new Error(`Element ${describeTarget(el)} does not accept text input`);
  }

  el.dispatchEvent(new win.Event("input", { bubbles: true }));
  el.dispatchEvent(new win.Event("change", { bubbles: true }));
}

function getFormValue(el: Element): string {
  const tag = el.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea") {
    return (el as HTMLInputElement).value ?? "";
  }
  return el.textContent ?? "";
}

function dispatchKeyTapWithBrowserDefaults(
  doc: Document,
  win: RealmWindow,
  target: Element,
  key: string,
  modifiers?: Array<"Alt" | "Control" | "Meta" | "Shift">
): string {
  const init = buildKeyInit(key, modifiers);
  const notCancelled = target.dispatchEvent(new win.KeyboardEvent("keydown", init));
  let extra = "";

  if (notCancelled && (!modifiers || modifiers.length === 0 || (modifiers.length === 1 && modifiers[0] === "Shift"))) {
    if (key === "Enter" && (!modifiers || modifiers.length === 0)) {
      extra = performEnterDefaultIfNeeded(doc, win, target);
    } else if (key === " " && (!modifiers || modifiers.length === 0)) {
      const tag = target.tagName.toLowerCase();
      if (tag === "button" || tag === "summary" || target.getAttribute("role") === "button") {
        (target as HTMLElement).click?.();
        extra = ` (activated ${describeTarget(target)})`;
      }
    } else if (key === "Tab") {
      const reverse = Boolean(modifiers?.includes("Shift"));
      const movedTo = advanceTabFocus(doc, target, reverse);
      if (movedTo) {
        extra = ` (moved focus to ${describeTarget(movedTo)})`;
      }
    }
  }

  target.dispatchEvent(new win.KeyboardEvent("keyup", init));
  return `Pressed key "${key}" on ${describeTarget(target)}${extra}`;
}

function performEnterDefaultIfNeeded(doc: Document, _win: RealmWindow, target: Element): string {
  const tag = target.tagName.toLowerCase();
  if (tag === "button" || tag === "a" || tag === "summary" || target.getAttribute("role") === "button") {
    (target as HTMLElement).click?.();
    return ` (activated ${describeTarget(target)})`;
  }
  if (tag === "input") {
    const form = target.closest("form");
    if (form) {
      if (typeof form.requestSubmit === "function") {
        form.requestSubmit();
      } else {
        const submitBtn = form.querySelector('button[type="submit"], input[type="submit"]') as
          | HTMLElement
          | null;
        if (submitBtn && typeof submitBtn.click === "function") {
          submitBtn.click();
        } else {
          form.submit();
        }
      }
      return " (submitted enclosing form)";
    }
  }
  void doc;
  return "";
}

function advanceTabFocus(doc: Document, current: Element, reverse: boolean): Element | null {
  const candidates = Array.from(
    doc.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )
  ).filter((el) => !el.hasAttribute("hidden") && el.getAttribute("aria-hidden") !== "true");

  if (candidates.length === 0) return null;
  const idx = candidates.indexOf(current);
  const nextIdx =
    idx === -1
      ? 0
      : reverse
        ? (idx - 1 + candidates.length) % candidates.length
        : (idx + 1) % candidates.length;
  const next = candidates[nextIdx] ?? null;
  if (next && typeof (next as HTMLElement).focus === "function") {
    (next as HTMLElement).focus();
  }
  return next;
}

function buildKeyInit(
  key: string,
  modifiers?: Array<"Alt" | "Control" | "Meta" | "Shift">
): KeyboardEventInit {
  const modSet = new Set(modifiers ?? []);
  return {
    key,
    code: inferKeyCode(key),
    bubbles: true,
    cancelable: true,
    altKey: modSet.has("Alt"),
    ctrlKey: modSet.has("Control"),
    metaKey: modSet.has("Meta"),
    shiftKey: modSet.has("Shift")
  };
}

function inferKeyCode(key: string): string {
  if (key === " ") return "Space";
  if (key.length === 1 && /^[a-zA-Z]$/.test(key)) {
    return `Key${key.toUpperCase()}`;
  }
  if (key.length === 1 && /^[0-9]$/.test(key)) {
    return `Digit${key}`;
  }
  return key;
}

function describeTarget(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const id = el.id ? `#${el.id}` : "";
  return `${tag}${id}`;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error("Interaction aborted because user took control of the tab");
    (err as Error & { code?: string }).code = "ABORTED_BY_USER";
    throw err;
  }
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  throwIfAborted(signal);

  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error("Interaction aborted because user took control of the tab");
      (err as Error & { code?: string }).code = "ABORTED_BY_USER";
      reject(err);
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function safeHostname(win: Window): string {
  try {
    return win.location.hostname;
  } catch {
    return "";
  }
}
