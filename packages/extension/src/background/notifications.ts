import type { HandoffCategory } from "@meadow-cobrowsing/protocol";

export interface NotificationTarget {
  tabId: number;
  windowId: number;
}

export interface BrowserNotificationsLike {
  notifications: {
    create(
      notificationId: string,
      options: {
        type: "basic";
        iconUrl: string;
        title: string;
        message: string;
      }
    ): Promise<string>;
    clear(notificationId: string): Promise<boolean>;
    onClicked: {
      addListener(cb: (notificationId: string) => void): void;
    };
  };
  windows: {
    update(windowId: number, updateInfo: { focused: boolean }): Promise<unknown>;
  };
  tabs: {
    update(tabId: number, updateProperties: { active: boolean }): Promise<unknown>;
  };
  runtime: {
    getURL(path: string): string;
  };
}

/**
 * Dispatches OS desktop notifications using fixed, category-specific copy
 * so untrusted page titles or agent strings cannot spoof system messages.
 * Full details are shown clearly attributed inside the Meadow Firefox Sidebar.
 */
export class NotificationManager {
  private readonly api: BrowserNotificationsLike;
  private readonly targets = new Map<string, NotificationTarget>();

  constructor(api: BrowserNotificationsLike) {
    this.api = api;
    this.api.notifications.onClicked.addListener((notificationId) => {
      const target = this.targets.get(notificationId);
      if (!target) return;
      this.targets.delete(notificationId);
      void this.focusTarget(target);
    });
  }

  async notifyHandoffRequired(params: {
    tabId: number;
    windowId: number;
    url: string;
    category: HandoffCategory;
  }): Promise<string> {
    const id = `meadow-handoff-${params.tabId}`;
    this.targets.set(id, { tabId: params.tabId, windowId: params.windowId });

    let hostname = "current tab";
    try {
      hostname = new URL(params.url).hostname || "current tab";
    } catch {
      // Keep default label.
    }

    const copyByCategory: Record<HandoffCategory, { title: string; body: string }> = {
      captcha: {
        title: "Meadow: Human Verification Needed",
        body: `Verification prompt on ${hostname}. Click to open Firefox, complete it, then click 'Done, resume' in the Meadow Sidebar.`
      },
      bot_check: {
        title: "Meadow: Automated Browsing Blocked",
        body: `Challenge page on ${hostname}. Click to open Firefox and review in the Meadow Sidebar.`
      },
      login: {
        title: "Meadow: Sign-In Requested",
        body: `Sign-in required on ${hostname}. Click to open Firefox, then click 'Done, resume' in the Meadow Sidebar.`
      },
      review: {
        title: "Meadow: Agent Waiting for Your Review",
        body: `Your AI agent paused on ${hostname}. Click to open Firefox and see details in the Meadow Sidebar.`
      }
    };

    const copy = copyByCategory[params.category];
    await this.api.notifications.create(id, {
      type: "basic",
      iconUrl: this.api.runtime.getURL("icons/meadow.svg"),
      title: copy.title,
      message: copy.body
    });
    return id;
  }

  async clearHandoffNotification(tabId: number): Promise<void> {
    const id = `meadow-handoff-${tabId}`;
    this.targets.delete(id);
    try {
      await this.api.notifications.clear(id);
    } catch {
      // Ignore if notification already dismissed.
    }
  }

  private async focusTarget(target: NotificationTarget): Promise<void> {
    try {
      await this.api.windows.update(target.windowId, { focused: true });
      await this.api.tabs.update(target.tabId, { active: true });
    } catch {
      // Tab or window may have closed since notification fired.
    }
  }
}
