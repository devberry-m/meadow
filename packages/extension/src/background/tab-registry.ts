import type {
  HandoffCategory,
  MeadowTabInfo,
  TabControlState
} from "@meadow-cobrowsing/protocol";
import type { BrowserTabLike } from "./container-manager.js";

export interface ActiveBatchHandle {
  id: string;
  controller: AbortController;
}

export interface TabRuntimeOverlay {
  controlState: TabControlState;
  userHighlighted: boolean;
  handoffReason?: string;
  handoffCategory?: HandoffCategory;
  clearedBlockOrigin?: string;
  activeBatch?: ActiveBatchHandle;
}

/**
 * Tracks container-wide pause state and per-tab Meadow session metadata,
 * enforcing one active batch per tab with safe batch-token release.
 */
export class TabRegistry {
  private readonly overlays = new Map<number, TabRuntimeOverlay>();
  private containerPaused = false;
  private batchCounter = 0;

  isContainerPaused(): boolean {
    return this.containerPaused;
  }

  setContainerPaused(paused: boolean): void {
    this.containerPaused = paused;
    if (paused) {
      for (const tabId of this.overlays.keys()) {
        this.abortActiveBatch(tabId);
      }
    }
  }

  getOverlay(tabId: number): TabRuntimeOverlay {
    let entry = this.overlays.get(tabId);
    if (!entry) {
      entry = {
        controlState: "CO_BROWSING",
        userHighlighted: false
      };
      this.overlays.set(tabId, entry);
    }
    return entry;
  }

  setHighlighted(tabId: number, highlighted: boolean): void {
    const overlay = this.getOverlay(tabId);
    overlay.userHighlighted = highlighted;
  }

  markDocumentBlockCleared(tabId: number, url: string | undefined): void {
    const overlay = this.getOverlay(tabId);
    overlay.clearedBlockOrigin = normalizeClearScope(url);
  }

  clearDocumentBlockMemoryOnNewUrl(tabId: number, newUrl: string | undefined): void {
    const overlay = this.overlays.get(tabId);
    if (!overlay?.clearedBlockOrigin) return;
    if (normalizeClearScope(newUrl) !== overlay.clearedBlockOrigin) {
      overlay.clearedBlockOrigin = undefined;
    }
  }

  isDocumentBlockCleared(tabId: number, currentUrl: string | undefined): boolean {
    const overlay = this.overlays.get(tabId);
    if (!overlay?.clearedBlockOrigin) return false;
    return overlay.clearedBlockOrigin === normalizeClearScope(currentUrl);
  }

  setControlState(
    tabId: number,
    state: TabControlState,
    handoff?: { reason: string; category: HandoffCategory }
  ): void {
    const overlay = this.getOverlay(tabId);
    overlay.controlState = state;
    if (state === "HANDOFF_WAITING" && handoff) {
      overlay.handoffReason = handoff.reason;
      overlay.handoffCategory = handoff.category;
    } else if (state !== "HANDOFF_WAITING") {
      overlay.handoffReason = undefined;
      overlay.handoffCategory = undefined;
    }

    if (state === "USER_PAUSED" || state === "HANDOFF_WAITING") {
      this.abortActiveBatch(tabId);
    }
  }

  /**
   * Acquires exclusive batch execution on `tabId`.
   * Rejects overlapping batches instead of clobbering the active AbortController.
   */
  beginAgentBatch(tabId: number): { batchId: string; signal: AbortSignal } {
    const overlay = this.getOverlay(tabId);
    // The human may have taken over while the caller was still preparing the page: never
    // overwrite that with AGENT_ACTIVE.
    const lock = this.containerPaused
      ? { code: "CONTAINER_PAUSED_BY_USER", message: "The user paused all agent actions in this container." }
      : overlay.controlState === "USER_PAUSED"
        ? { code: "TAB_PAUSED_BY_USER", message: `User paused agent actions on Meadow tab #${tabId}.` }
        : overlay.controlState === "HANDOFF_WAITING"
          ? { code: "TAB_LOCKED_FOR_HANDOFF", message: `Meadow tab #${tabId} is locked awaiting human handoff.` }
          : undefined;
    if (lock) throw Object.assign(new Error(lock.message), { code: lock.code });

    if (overlay.activeBatch) {
      const err = new Error(`Tab #${tabId} already has an interaction batch in progress.`);
      (err as Error & { code?: string }).code = "TAB_BUSY";
      throw err;
    }
    const batchId = `batch-${++this.batchCounter}`;
    const controller = new AbortController();
    overlay.activeBatch = { id: batchId, controller };
    overlay.controlState = "AGENT_ACTIVE";
    return { batchId, signal: controller.signal };
  }

  /**
   * Releases the batch ONLY if `batchId` still matches `overlay.activeBatch.id`.
   */
  endAgentBatch(tabId: number, batchId?: string): void {
    const overlay = this.getOverlay(tabId);
    if (batchId && overlay.activeBatch && overlay.activeBatch.id !== batchId) {
      return;
    }
    overlay.activeBatch = undefined;
    if (overlay.controlState === "AGENT_ACTIVE") {
      overlay.controlState = "CO_BROWSING";
    }
  }

  /** True while the human, not the agent, controls this tab (or the whole container). */
  isLockedForAgent(tabId: number): boolean {
    const state = this.overlays.get(tabId)?.controlState;
    return this.containerPaused || state === "USER_PAUSED" || state === "HANDOFF_WAITING";
  }

  abortActiveBatch(tabId: number): void {
    const overlay = this.overlays.get(tabId);
    if (overlay?.activeBatch) {
      const prev = overlay.activeBatch;
      overlay.activeBatch = undefined;
      prev.controller.abort();
      if (overlay.controlState === "AGENT_ACTIVE") {
        overlay.controlState = "CO_BROWSING";
      }
    }
  }

  removeTab(tabId: number): void {
    this.abortActiveBatch(tabId);
    this.overlays.delete(tabId);
  }

  toMeadowTabInfo(tab: BrowserTabLike, fallbackCookieStoreId: string): MeadowTabInfo {
    const tabId = tab.id ?? -1;
    const overlay = this.getOverlay(tabId);
    return {
      tabId,
      windowId: tab.windowId ?? 1,
      cookieStoreId: tab.cookieStoreId ?? fallbackCookieStoreId,
      // The daemon rejects a whole message over one longer address.
      url: (tab.url ?? "about:blank").slice(0, 4096),
      title: (tab.title ?? "").slice(0, 512),
      active: Boolean(tab.active),
      status: tab.status === "loading" ? "loading" : "complete",
      controlState: overlay.controlState,
      userHighlighted: overlay.userHighlighted,
      handoffReason: overlay.handoffReason,
      handoffCategory: overlay.handoffCategory
    };
  }
}

function normalizeClearScope(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return rawUrl;
  }
}
