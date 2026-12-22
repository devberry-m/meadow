import type { TabControlState } from "@meadow-cobrowsing/protocol";
import { MEADOW_HUD_HOST_ID } from "../content/constants.js";

export interface HudStateInput {
  controlState: TabControlState;
  statusDetail?: string;
  handoffReason?: string;
  userHighlighted?: boolean;
  /** Name of the container this tab lives in ("Meadow", "Meadow Priv"); shown in the pill. */
  spaceLabel?: string;
  /** Container colour; "pink" tints the pill so tabs of the second container are recognisable at a glance. */
  spaceColor?: string;
}

/**
 * Security boundary: The in-page HUD pill lives inside an untrusted web document.
 * Therefore it ONLY exposes de-escalation ("Pause Agent" / "Take Over") and highlight actions,
 * gated by `ev.isTrusted` inside a CLOSED ShadowRoot with a MutationObserver re-mounter.
 * Privilege-granting decisions ("Done, resume", "Allow", and trusted user notes)
 * are exclusively accepted from the privileged Firefox Sidebar UI.
 */
export interface HudCallbacks {
  onTakeOver: () => void;
  onHighlightTab: () => void;
}

const HUD_STYLES = `
:host {
  all: initial !important;
  position: fixed !important;
  right: 16px !important;
  bottom: 16px !important;
  z-index: 2147483646 !important;
  display: block !important;
  visibility: visible !important;
  opacity: 1 !important;
  pointer-events: auto !important;
  font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif !important;
  font-size: 12px !important;
  line-height: 1.4 !important;
  color: #f1faee !important;
}
.pill {
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 220px;
  max-width: 340px;
  padding: 9px 12px;
  border-radius: 12px;
  background: rgba(19, 42, 31, 0.95);
  border: 1px solid rgba(82, 183, 136, 0.45);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
  backdrop-filter: blur(8px);
}
.pill.space-pink {
  background: rgba(46, 18, 40, 0.95);
  border-color: rgba(255, 75, 218, 0.6);
}
.pill.space-pink .dot {
  background: #ff4bda;
}
.pill.state-AGENT_ACTIVE {
  background: rgba(15, 36, 57, 0.96);
  border-color: rgba(76, 201, 240, 0.65);
}
.pill.state-USER_PAUSED {
  background: rgba(43, 45, 56, 0.96);
  border-color: rgba(173, 181, 189, 0.55);
}
.pill.state-HANDOFF_WAITING {
  background: rgba(66, 39, 11, 0.97);
  border-color: rgba(244, 162, 97, 0.85);
}
.top-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.status-group {
  display: flex;
  align-items: center;
  gap: 7px;
  font-weight: 600;
}
.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #52b788;
  flex-shrink: 0;
}
.state-AGENT_ACTIVE .dot {
  background: #4cc9f0;
}
.state-USER_PAUSED .dot {
  background: #adb5bd;
}
.state-HANDOFF_WAITING .dot {
  background: #f4a261;
}
.detail {
  color: #d8f3dc;
  font-size: 11px;
  word-break: break-word;
}
.state-HANDOFF_WAITING .detail {
  color: #ffe8d6;
}
.hint {
  color: rgba(255, 255, 255, 0.72);
  font-size: 10.5px;
}
.actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
button {
  all: unset;
  cursor: pointer;
  padding: 4px 9px;
  border-radius: 7px;
  font-size: 11px;
  font-weight: 600;
  background: rgba(255, 255, 255, 0.12);
  color: #ffffff;
}
button:hover {
  background: rgba(255, 255, 255, 0.22);
}
button.primary {
  background: #52b788;
  color: #081c15;
}
button.primary:hover {
  background: #74c69d;
}
`;

export class MeadowHudPill {
  private readonly doc: Document;
  private readonly callbacks: HudCallbacks;
  private hostEl: HTMLElement | undefined;
  private shadow: ShadowRoot | undefined;
  private observer: MutationObserver | undefined;
  private temporarilyHidden = false;
  private remountScheduled = false;
  private currentState: HudStateInput = { controlState: "CO_BROWSING" };

  constructor(doc: Document, callbacks: HudCallbacks) {
    this.doc = doc;
    this.callbacks = callbacks;
  }

  mount(): void {
    if (!this.hostEl) {
      const host = this.doc.createElement("div");
      host.id = MEADOW_HUD_HOST_ID;
      // CLOSED shadow root so host.shadowRoot is strictly null to page scripts!
      const shadow = host.attachShadow({ mode: "closed" });

      const styleEl = this.doc.createElement("style");
      styleEl.textContent = HUD_STYLES;
      shadow.appendChild(styleEl);

      const container = this.doc.createElement("div");
      container.id = "hud-root";
      shadow.appendChild(container);

      this.hostEl = host;
      this.shadow = shadow;
    }

    const parent = this.doc.body || this.doc.documentElement;
    if (parent && !this.hostEl.isConnected) {
      for (const stray of Array.from(this.doc.querySelectorAll(`#${MEADOW_HUD_HOST_ID}`))) {
        if (stray !== this.hostEl) {
          stray.remove();
        }
      }
      parent.appendChild(this.hostEl);
    }

    this.ensureIntegrityObserver();
    this.applyVisibility();
    this.render();
  }

  update(next: Partial<HudStateInput>): void {
    this.currentState = {
      ...this.currentState,
      ...next
    };
    this.mount();
  }

  setTemporarilyHidden(hidden: boolean): void {
    this.temporarilyHidden = hidden;
    this.applyVisibility();
  }

  getControlState(): TabControlState {
    return this.currentState.controlState;
  }

  destroy(): void {
    this.observer?.disconnect();
    this.observer = undefined;
    this.hostEl?.remove();
  }

  private applyVisibility(): void {
    // Hide from INSIDE the closed shadow root. The host itself cannot be hidden with an inline
    // style: `:host { display: block !important }` (there so a page cannot hide the pill) outranks
    // any important declaration made from outside the shadow tree, including our own.
    const root = this.shadow?.getElementById("hud-root");
    if (!root) return;
    if (this.temporarilyHidden) {
      root.style.setProperty("display", "none", "important");
    } else {
      root.style.removeProperty("display");
    }
  }

  private ensureIntegrityObserver(): void {
    if (this.observer || !this.doc.documentElement) return;
    const MutationObs =
      this.doc.defaultView?.MutationObserver ??
      (typeof MutationObserver !== "undefined" ? MutationObserver : undefined);
    if (!MutationObs) return;

    this.observer = new MutationObs(() => {
      if (!this.hostEl || this.hostEl.isConnected || this.remountScheduled) {
        return;
      }
      this.remountScheduled = true;
      queueMicrotask(() => {
        this.remountScheduled = false;
        const parent = this.doc.body || this.doc.documentElement;
        if (parent && this.hostEl && !this.hostEl.isConnected) {
          parent.appendChild(this.hostEl);
          this.applyVisibility();
        }
      });
    });

    this.observer.observe(this.doc.documentElement, {
      childList: true,
      subtree: true
    });
  }

  private render(): void {
    if (!this.shadow) return;
    const root = this.shadow.getElementById("hud-root");
    if (!root) return;

    while (root.firstChild) {
      root.removeChild(root.firstChild);
    }

    const { controlState, statusDetail, handoffReason, userHighlighted } = this.currentState;

    const pill = this.doc.createElement("div");
    const spacePink = this.currentState.spaceColor === "pink" && controlState === "CO_BROWSING";
    pill.className = `pill state-${controlState}${spacePink ? " space-pink" : ""}`;

    const topRow = this.doc.createElement("div");
    topRow.className = "top-row";

    const statusGroup = this.doc.createElement("div");
    statusGroup.className = "status-group";

    const dot = this.doc.createElement("span");
    dot.className = "dot";

    const titleSpan = this.doc.createElement("span");
    titleSpan.textContent = formatStateLabel(
      controlState,
      Boolean(userHighlighted),
      this.currentState.spaceLabel ?? "Meadow"
    );

    statusGroup.appendChild(dot);
    statusGroup.appendChild(titleSpan);
    topRow.appendChild(statusGroup);
    pill.appendChild(topRow);

    const detailText =
      controlState === "HANDOFF_WAITING"
        ? handoffReason || "Verification or sign-in required on this page."
        : statusDetail;

    if (detailText) {
      const detailEl = this.doc.createElement("div");
      detailEl.className = "detail";
      detailEl.textContent = detailText;
      pill.appendChild(detailEl);
    }

    if (controlState === "CO_BROWSING") {
      const actions = this.doc.createElement("div");
      actions.className = "actions";

      const highlightBtn = this.doc.createElement("button");
      highlightBtn.textContent = userHighlighted ? "Highlighted" : "Show Agent";
      highlightBtn.addEventListener("click", (ev) => {
        if (!ev.isTrusted) return;
        this.callbacks.onHighlightTab();
      });

      const pauseBtn = this.doc.createElement("button");
      pauseBtn.textContent = "Pause Agent";
      pauseBtn.addEventListener("click", (ev) => {
        if (!ev.isTrusted) return;
        this.callbacks.onTakeOver();
      });

      actions.appendChild(highlightBtn);
      actions.appendChild(pauseBtn);
      pill.appendChild(actions);
    } else if (controlState === "AGENT_ACTIVE") {
      const actions = this.doc.createElement("div");
      actions.className = "actions";

      const takeOverBtn = this.doc.createElement("button");
      takeOverBtn.className = "primary";
      takeOverBtn.textContent = "Take Over (Esc)";
      takeOverBtn.addEventListener("click", (ev) => {
        if (!ev.isTrusted) return;
        this.callbacks.onTakeOver();
      });

      actions.appendChild(takeOverBtn);
      pill.appendChild(actions);
    } else if (controlState === "USER_PAUSED") {
      const hint = this.doc.createElement("div");
      hint.className = "hint";
      hint.textContent = "Agent locked. Use the Meadow Sidebar in Firefox to re-enable.";
      pill.appendChild(hint);
    } else if (controlState === "HANDOFF_WAITING") {
      const hint = this.doc.createElement("div");
      hint.className = "hint";
      hint.textContent = "Complete this step, then click 'Done, resume' in the Meadow Sidebar.";
      pill.appendChild(hint);
    }

    root.appendChild(pill);
  }
}

function formatStateLabel(state: TabControlState, highlighted: boolean, space: string): string {
  switch (state) {
    case "CO_BROWSING":
      return highlighted ? `${space} · Shown to Agent` : `${space} · Co-browsing`;
    case "AGENT_ACTIVE":
      return `${space} · Agent Active`;
    case "USER_PAUSED":
      return `${space} · Paused (Your Control)`;
    case "HANDOFF_WAITING":
      return `${space} · Needs Your Help`;
  }
}
