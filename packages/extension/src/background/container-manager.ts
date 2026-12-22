import { MEADOW_SPACES, type MeadowSpace } from "@meadow-cobrowsing/protocol";
import { isShareableHttpUrl } from "./url-policy.js";

export interface ContextualIdentityLike {
  cookieStoreId: string;
  name: string;
  color: string;
  icon: string;
}

export interface BrowserTabLike {
  id?: number;
  windowId?: number;
  cookieStoreId?: string;
  url?: string;
  title?: string;
  active?: boolean;
  status?: string;
}

export interface BrowserCookieLike {
  name: string;
  domain: string;
  path: string;
  secure: boolean;
  storeId: string;
}

export interface ContainerBrowserApi {
  contextualIdentities: {
    query(details: { name?: string }): Promise<ContextualIdentityLike[]>;
    create(details: {
      name: string;
      color: string;
      icon: string;
    }): Promise<ContextualIdentityLike>;
    get(cookieStoreId: string): Promise<ContextualIdentityLike>;
    remove?(cookieStoreId: string): Promise<ContextualIdentityLike>;
  };
  cookies?: {
    getAll(details: { storeId: string }): Promise<BrowserCookieLike[]>;
    remove(details: { url: string; name: string; storeId: string }): Promise<unknown>;
  };
  tabs: {
    get(tabId: number): Promise<BrowserTabLike>;
    query(queryInfo: {
      cookieStoreId?: string;
      currentWindow?: boolean;
      active?: boolean;
    }): Promise<BrowserTabLike[]>;
    create(createProperties: {
      url?: string;
      cookieStoreId?: string;
      active?: boolean;
      windowId?: number;
    }): Promise<BrowserTabLike>;
    update(
      tabId: number,
      updateProperties: { url?: string; active?: boolean }
    ): Promise<BrowserTabLike>;
    remove(tabIds: number): Promise<void>;
    reload(tabId: number): Promise<void>;
  };
}

export class ContainerIsolationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ContainerIsolationError";
    this.code = code;
  }
}

export { isShareableHttpUrl };

/**
 * Enforces strict Firefox Container isolation for Meadow, plus cookie inspection
 * and one-click container session reset.
 */
export class ContainerManager {
  private readonly api: ContainerBrowserApi;
  /** The space (container name, colour, icon) this manager guards. */
  readonly space: MeadowSpace;
  private meadowCookieStoreId: string | undefined;

  constructor(api: ContainerBrowserApi, space: MeadowSpace = MEADOW_SPACES.meadow) {
    this.api = api;
    this.space = space;
  }

  async ensureMeadowContainer(): Promise<string> {
    if (this.meadowCookieStoreId) {
      try {
        await this.api.contextualIdentities.get(this.meadowCookieStoreId);
        return this.meadowCookieStoreId;
      } catch {
        this.meadowCookieStoreId = undefined;
      }
    }

    const existing = await this.api.contextualIdentities.query({
      name: this.space.containerName
    });
    if (existing.length > 0 && existing[0]) {
      this.meadowCookieStoreId = existing[0].cookieStoreId;
      return this.meadowCookieStoreId;
    }

    const created = await this.api.contextualIdentities.create({
      name: this.space.containerName,
      color: this.space.color,
      icon: this.space.icon
    });
    this.meadowCookieStoreId = created.cookieStoreId;
    return this.meadowCookieStoreId;
  }

  getCookieStoreId(): string | undefined {
    return this.meadowCookieStoreId;
  }

  isMeadowTab(tab: Pick<BrowserTabLike, "cookieStoreId"> | undefined | null): boolean {
    return Boolean(
      tab && this.meadowCookieStoreId && tab.cookieStoreId === this.meadowCookieStoreId
    );
  }

  async assertMeadowTab(tabId: number): Promise<BrowserTabLike> {
    const cookieStoreId = await this.ensureMeadowContainer();
    let tab: BrowserTabLike;
    try {
      tab = await this.api.tabs.get(tabId);
    } catch {
      throw new ContainerIsolationError("TAB_NOT_FOUND", `Tab ${tabId} no longer exists.`);
    }

    if (tab.cookieStoreId !== cookieStoreId) {
      throw new ContainerIsolationError(
        "NON_MEADOW_TAB",
        `Refused access to tab ${tabId}: tab is not inside the isolated ${this.space.containerName} container.`
      );
    }
    return tab;
  }

  async listMeadowTabs(): Promise<BrowserTabLike[]> {
    const cookieStoreId = await this.ensureMeadowContainer();
    const tabs = await this.api.tabs.query({ cookieStoreId });
    return tabs.filter((t) => t.cookieStoreId === cookieStoreId && typeof t.id === "number");
  }

  async openUrlInMeadow(
    url: string,
    options?: { active?: boolean; windowId?: number }
  ): Promise<BrowserTabLike> {
    if (!isShareableHttpUrl(url)) {
      throw new ContainerIsolationError(
        "UNSUPPORTED_URL_SCHEME",
        `Only http:// and https:// URLs can be opened in the ${this.space.containerName} container (received "${url}").`
      );
    }

    const cookieStoreId = await this.ensureMeadowContainer();
    return this.api.tabs.create({
      url,
      cookieStoreId,
      active: options?.active ?? false,
      windowId: options?.windowId
    });
  }

  async showExistingTabInMeadow(sourceTab: BrowserTabLike): Promise<BrowserTabLike> {
    if (this.isMeadowTab(sourceTab)) {
      if (typeof sourceTab.id === "number") {
        await this.api.tabs.update(sourceTab.id, { active: true });
      }
      return sourceTab;
    }

    if (!isShareableHttpUrl(sourceTab.url)) {
      throw new ContainerIsolationError(
        "UNSUPPORTED_URL_SCHEME",
        `Cannot reopen internal browser or non-HTTP pages inside the ${this.space.containerName} container.`
      );
    }

    return this.openUrlInMeadow(sourceTab.url!, {
      active: true,
      windowId: sourceTab.windowId
    });
  }

  async listContainerCookieDomains(): Promise<Array<{ domain: string; cookieCount: number }>> {
    if (!this.api.cookies) return [];
    const storeId = await this.ensureMeadowContainer();
    const cookies = await this.api.cookies.getAll({ storeId });
    const counts = new Map<string, number>();
    for (const c of cookies) {
      const normalized = c.domain.startsWith(".") ? c.domain.slice(1) : c.domain;
      counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([domain, cookieCount]) => ({ domain, cookieCount }))
      .sort((a, b) => a.domain.localeCompare(b.domain));
  }

  /**
   * Closes all Meadow tabs and recreates the Meadow container identity, wiping
   * cookies and site storage accumulated inside the container.
   */
  async resetMeadowContainerData(): Promise<string> {
    const oldStoreId = await this.ensureMeadowContainer();
    const openTabs = await this.listMeadowTabs();
    for (const tab of openTabs) {
      if (typeof tab.id === "number") {
        try {
          await this.api.tabs.remove(tab.id);
        } catch {
          // Ignore if already closed.
        }
      }
    }

    if (this.api.cookies) {
      try {
        const allCookies = await this.api.cookies.getAll({ storeId: oldStoreId });
        for (const c of allCookies) {
          const cleanHost = c.domain.startsWith(".") ? c.domain.slice(1) : c.domain;
          const proto = c.secure ? "https" : "http";
          await this.api.cookies.remove({
            url: `${proto}://${cleanHost}${c.path}`,
            name: c.name,
            storeId: oldStoreId
          });
        }
      } catch {
        // Proceed to contextualIdentity removal below.
      }
    }

    if (typeof this.api.contextualIdentities.remove === "function") {
      try {
        await this.api.contextualIdentities.remove(oldStoreId);
        this.meadowCookieStoreId = undefined;
      } catch {
        // Keep existing container if removal unsupported in fake API.
      }
    }

    return this.ensureMeadowContainer();
  }
}
