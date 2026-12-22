import type {
  ConsoleEntry,
  HandoffCategory,
  HandoffResolution,
  MeadowTabInfo,
  NetworkErrorEntry,
  TrustedUserNote,
  UserActivityEntry
} from "@meadow-cobrowsing/protocol";
import { RingBuffer } from "./ring-buffer.js";

const MAX_BUFFER_ITEMS_PER_TAB = 150;
const MAX_ACTIVITY_ITEMS = 200;
const MAX_TRUSTED_NOTES = 100;

interface PendingHandoff {
  tabId: number;
  reason: string;
  category: HandoffCategory;
  startedAt: number;
  resolvers: Array<(res: HandoffResolution) => void>;
  timers: Set<NodeJS.Timeout>;
}

export class SessionStore {
  private extensionConnected = false;
  private extensionVersion: string | undefined;
  private extensionFeatures = new Set<string>();
  private meadowCookieStoreId: string | undefined;
  private containerPaused = false;
  private nextSeq = 1;

  private readonly tabs = new Map<number, MeadowTabInfo>();
  private readonly consoleBuffers = new Map<number, RingBuffer<ConsoleEntry>>();
  private readonly networkBuffers = new Map<number, RingBuffer<NetworkErrorEntry>>();
  private readonly unreadConsoleCounts = new Map<number, number>();
  private readonly unreadNetworkCounts = new Map<number, number>();

  private readonly lastReadConsoleSeq = new Map<number, number>();
  private readonly lastReadNetworkSeq = new Map<number, number>();
  private readonly lastReadActivitySeq = new Map<number, number>();
  private lastReadNoteSeq = 0;

  private readonly userActivity = new RingBuffer<UserActivityEntry>(MAX_ACTIVITY_ITEMS);
  private readonly trustedUserNotes = new RingBuffer<TrustedUserNote>(MAX_TRUSTED_NOTES);
  private readonly pendingHandoffs = new Map<number, PendingHandoff>();

  setExtensionConnected(
    version: string,
    cookieStoreId: string,
    containerPaused: boolean,
    initialTabs: MeadowTabInfo[],
    features: readonly string[] = []
  ): void {
    this.extensionConnected = true;
    this.extensionVersion = version;
    this.extensionFeatures = new Set(features);
    this.meadowCookieStoreId = cookieStoreId;
    this.containerPaused = containerPaused;
    this.syncTabs(cookieStoreId, initialTabs);
  }

  setExtensionDisconnected(
    reasonStatus: "extension_disconnected" | "daemon_stopped" = "extension_disconnected"
  ): void {
    this.extensionConnected = false;
    for (const [tabId, pending] of this.pendingHandoffs.entries()) {
      for (const timer of pending.timers) {
        clearTimeout(timer);
      }
      const resolution: HandoffResolution = {
        status: reasonStatus,
        tabId,
        reason: pending.reason,
        category: pending.category
      };
      for (const resolve of pending.resolvers) {
        resolve(resolution);
      }
    }
    this.pendingHandoffs.clear();
  }

  isExtensionConnected(): boolean {
    return this.extensionConnected;
  }

  getExtensionVersion(): string | undefined {
    return this.extensionVersion;
  }

  /** Whether the connected extension build announced an optional ability. */
  extensionSupports(feature: string): boolean {
    return this.extensionFeatures.has(feature);
  }

  getMeadowCookieStoreId(): string | undefined {
    return this.meadowCookieStoreId;
  }

  isContainerPaused(): boolean {
    return this.containerPaused;
  }

  setContainerPaused(paused: boolean): void {
    this.containerPaused = paused;
  }

  syncTabs(cookieStoreId: string, tabsList: MeadowTabInfo[]): void {
    this.meadowCookieStoreId = cookieStoreId;
    const seenIds = new Set<number>();
    for (const tab of tabsList) {
      if (tab.cookieStoreId !== cookieStoreId) {
        continue;
      }
      seenIds.add(tab.tabId);
      this.tabs.set(tab.tabId, this.withUnreadCounts(tab));
    }
    for (const existingId of Array.from(this.tabs.keys())) {
      if (!seenIds.has(existingId)) {
        this.removeTab(existingId);
      }
    }
  }

  upsertTab(tab: MeadowTabInfo): void {
    if (this.meadowCookieStoreId && tab.cookieStoreId !== this.meadowCookieStoreId) {
      return;
    }
    this.tabs.set(tab.tabId, this.withUnreadCounts(tab));
  }

  removeTab(tabId: number): void {
    this.tabs.delete(tabId);
    this.consoleBuffers.delete(tabId);
    this.networkBuffers.delete(tabId);
    this.unreadConsoleCounts.delete(tabId);
    this.unreadNetworkCounts.delete(tabId);
    this.lastReadConsoleSeq.delete(tabId);
    this.lastReadNetworkSeq.delete(tabId);
    this.lastReadActivitySeq.delete(tabId);

    const pending = this.pendingHandoffs.get(tabId);
    if (pending) {
      for (const timer of pending.timers) {
        clearTimeout(timer);
      }
      const resolution: HandoffResolution = {
        status: "tab_closed",
        tabId,
        reason: pending.reason,
        category: pending.category
      };
      for (const resolve of pending.resolvers) {
        resolve(resolution);
      }
      this.pendingHandoffs.delete(tabId);
    }
  }

  getTab(tabId: number): MeadowTabInfo | undefined {
    const tab = this.tabs.get(tabId);
    return tab ? this.withUnreadCounts(tab) : undefined;
  }

  getDefaultTargetTab(requestedTabId?: number): MeadowTabInfo | undefined {
    if (typeof requestedTabId === "number") {
      return this.getTab(requestedTabId);
    }
    const all = this.listTabs();
    return (
      all.find((t) => t.userHighlighted && t.active) ||
      all.find((t) => t.active) ||
      all.find((t) => t.userHighlighted) ||
      all[all.length - 1]
    );
  }

  listTabs(): MeadowTabInfo[] {
    return Array.from(this.tabs.values()).map((tab) => this.withUnreadCounts(tab));
  }

  addConsoleEntry(entry: ConsoleEntry): void {
    if (!this.tabs.has(entry.tabId)) {
      return;
    }
    let buf = this.consoleBuffers.get(entry.tabId);
    if (!buf) {
      buf = new RingBuffer<ConsoleEntry>(MAX_BUFFER_ITEMS_PER_TAB);
      this.consoleBuffers.set(entry.tabId, buf);
    }
    const seq = this.nextSeq++;
    buf.push({
      ...entry,
      seq,
      message: entry.message.slice(0, 4096),
      stack: entry.stack ? entry.stack.slice(0, 4096) : undefined,
      source: "untrusted_page"
    });
    if (entry.level === "error" || entry.level === "exception") {
      this.unreadConsoleCounts.set(
        entry.tabId,
        (this.unreadConsoleCounts.get(entry.tabId) ?? 0) + 1
      );
    }
  }

  consumeConsoleEntries(tabId: number, unreadOnly = true): ConsoleEntry[] {
    this.unreadConsoleCounts.set(tabId, 0);
    const all = this.consoleBuffers.get(tabId)?.toArray() ?? [];
    const lastRead = unreadOnly ? (this.lastReadConsoleSeq.get(tabId) ?? 0) : 0;
    const filtered = all.filter((item) => (item.seq ?? 0) > lastRead);
    const maxSeq = all.length > 0 ? (all[all.length - 1]!.seq ?? lastRead) : lastRead;
    this.lastReadConsoleSeq.set(tabId, maxSeq);
    return filtered;
  }

  addNetworkError(entry: NetworkErrorEntry): void {
    if (!this.tabs.has(entry.tabId)) {
      return;
    }
    let buf = this.networkBuffers.get(entry.tabId);
    if (!buf) {
      buf = new RingBuffer<NetworkErrorEntry>(MAX_BUFFER_ITEMS_PER_TAB);
      this.networkBuffers.set(entry.tabId, buf);
    }
    const seq = this.nextSeq++;
    buf.push({
      ...entry,
      seq,
      errorText: entry.errorText.slice(0, 1024),
      source: "untrusted_page"
    });
    this.unreadNetworkCounts.set(
      entry.tabId,
      (this.unreadNetworkCounts.get(entry.tabId) ?? 0) + 1
    );
  }

  consumeNetworkErrors(tabId: number, unreadOnly = true): NetworkErrorEntry[] {
    this.unreadNetworkCounts.set(tabId, 0);
    const all = this.networkBuffers.get(tabId)?.toArray() ?? [];
    const lastRead = unreadOnly ? (this.lastReadNetworkSeq.get(tabId) ?? 0) : 0;
    const filtered = all.filter((item) => (item.seq ?? 0) > lastRead);
    const maxSeq = all.length > 0 ? (all[all.length - 1]!.seq ?? lastRead) : lastRead;
    this.lastReadNetworkSeq.set(tabId, maxSeq);
    return filtered;
  }

  addUserActivity(entry: UserActivityEntry): void {
    const seq = this.nextSeq++;
    this.userActivity.push({
      ...entry,
      seq,
      summary: entry.summary.slice(0, 512),
      text: entry.text ? entry.text.slice(0, 1024) : undefined
    });
  }

  consumeUserActivity(tabId: number, unreadOnly = true): UserActivityEntry[] {
    const forTab = this.userActivity.filter((item) => item.tabId === tabId);
    const lastRead = unreadOnly ? (this.lastReadActivitySeq.get(tabId) ?? 0) : 0;
    const filtered = forTab.filter((item) => (item.seq ?? 0) > lastRead);
    const maxSeq = forTab.length > 0 ? (forTab[forTab.length - 1]!.seq ?? lastRead) : lastRead;
    this.lastReadActivitySeq.set(tabId, maxSeq);
    return filtered;
  }

  addTrustedUserNote(note: string, tabId?: number): void {
    const trimmed = note.trim().slice(0, 1024);
    if (!trimmed) return;
    const seq = this.nextSeq++;
    this.trustedUserNotes.push({
      id: `note-${seq}-${Date.now()}`,
      seq,
      timestamp: Date.now(),
      ...(typeof tabId === "number" && tabId >= 0 ? { tabId } : {}),
      note: trimmed,
      source: "trusted_user_ui"
    });
  }

  consumeTrustedUserNotes(unreadOnly = true): TrustedUserNote[] {
    const all = this.trustedUserNotes.toArray();
    const lastRead = unreadOnly ? this.lastReadNoteSeq : 0;
    const filtered = all.filter((item) => (item.seq ?? 0) > lastRead);
    if (all.length > 0) {
      this.lastReadNoteSeq = all[all.length - 1]!.seq ?? this.lastReadNoteSeq;
    }
    return filtered;
  }

  markHandoffStarted(
    tabId: number,
    reason: string,
    category: HandoffCategory,
    updatedTab?: MeadowTabInfo
  ): void {
    if (updatedTab) {
      this.upsertTab(updatedTab);
    } else {
      const current = this.tabs.get(tabId);
      if (current) {
        this.tabs.set(tabId, {
          ...current,
          controlState: "HANDOFF_WAITING",
          handoffReason: reason,
          handoffCategory: category
        });
      }
    }

    const existing = this.pendingHandoffs.get(tabId);
    if (existing) {
      existing.reason = reason;
      existing.category = category;
    } else {
      this.pendingHandoffs.set(tabId, {
        tabId,
        reason,
        category,
        startedAt: Date.now(),
        resolvers: [],
        timers: new Set()
      });
    }
  }

  parkForHandoff(
    tabId: number,
    reason: string,
    category: HandoffCategory,
    timeoutMs: number
  ): Promise<HandoffResolution> {
    this.markHandoffStarted(tabId, reason, category);
    const pending = this.pendingHandoffs.get(tabId)!;

    return new Promise<HandoffResolution>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        const idx = pending.resolvers.indexOf(wrappedResolve);
        if (idx !== -1) {
          pending.resolvers.splice(idx, 1);
        }
        pending.timers.delete(timer);
        wrappedResolve({
          status: "timed_out",
          tabId,
          reason: pending.reason,
          category: pending.category,
          tab: this.getTab(tabId)
        });
      }, timeoutMs);

      const wrappedResolve = (res: HandoffResolution) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pending.timers.delete(timer);
        resolve(res);
      };

      pending.resolvers.push(wrappedResolve);
      pending.timers.add(timer);
    });
  }

  resolveHandoff(
    tabId: number,
    action: "resumed" | "stopped_by_user",
    userNote?: string,
    containerPaused?: boolean,
    updatedTab?: MeadowTabInfo
  ): void {
    if (typeof containerPaused === "boolean") {
      this.containerPaused = containerPaused;
    } else if (action === "stopped_by_user") {
      this.containerPaused = true;
    }

    if (updatedTab) {
      this.upsertTab(updatedTab);
    } else {
      const current = this.tabs.get(tabId);
      if (current) {
        this.tabs.set(tabId, {
          ...current,
          controlState: action === "resumed" ? "CO_BROWSING" : "USER_PAUSED",
          handoffReason: undefined,
          handoffCategory: undefined
        });
      }
    }

    if (userNote && userNote.trim().length > 0) {
      this.addTrustedUserNote(userNote, tabId);
    }

    const pending = this.pendingHandoffs.get(tabId);
    if (!pending) {
      return;
    }
    this.pendingHandoffs.delete(tabId);

    for (const timer of pending.timers) {
      clearTimeout(timer);
    }
    pending.timers.clear();

    const resolution: HandoffResolution = {
      status: action,
      tabId,
      reason: pending.reason,
      category: pending.category,
      ...(userNote && userNote.trim() ? { userNote: userNote.trim().slice(0, 1024) } : {}),
      tab: this.getTab(tabId)
    };
    const waiters = [...pending.resolvers];
    pending.resolvers.length = 0;
    for (const waiter of waiters) {
      waiter(resolution);
    }
  }

  listPendingHandoffs(): Array<{
    tabId: number;
    reason: string;
    category: HandoffCategory;
    startedAt: number;
  }> {
    return Array.from(this.pendingHandoffs.values()).map((h) => ({
      tabId: h.tabId,
      reason: h.reason,
      category: h.category,
      startedAt: h.startedAt
    }));
  }

  private withUnreadCounts(tab: MeadowTabInfo): MeadowTabInfo {
    return {
      ...tab,
      unreadConsoleErrors: this.unreadConsoleCounts.get(tab.tabId) ?? tab.unreadConsoleErrors ?? 0,
      unreadNetworkErrors: this.unreadNetworkCounts.get(tab.tabId) ?? tab.unreadNetworkErrors ?? 0
    };
  }
}
