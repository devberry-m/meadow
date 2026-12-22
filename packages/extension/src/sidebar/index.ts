import type { MeadowTabInfo } from "@meadow-cobrowsing/protocol";
import type { ActivityFeedItem } from "../background/index.js";
import type { ConnectionState } from "../background/ws-bridge.js";

interface SidebarStateSnapshot {
  space?: { id: string; label: string; containerName: string; color: string; port: number };
  connection: {
    state: ConnectionState;
    lastError?: string;
    host: string;
    port: number;
  };
  hasToken: boolean;
  enabled: boolean;
  containerPaused: boolean;
  allowLocalhost: boolean;
  allowEngagement?: boolean;
  readOnly?: boolean;
  pacedScrolling?: boolean;
  cookieDomains: Array<{ domain: string; cookieCount: number }>;
  tabs: MeadowTabInfo[];
  feed: ActivityFeedItem[];
}

const connBadge = document.getElementById("conn-badge") as HTMLElement;
const connError = document.getElementById("conn-error") as HTMLElement;
const noteError = document.getElementById("note-error") as HTMLElement;
const btnContainerPause = document.getElementById("btn-container-pause") as HTMLButtonElement;
const containerPauseStatus = document.getElementById("container-pause-status") as HTMLElement;
const chkAllowLocalhost = document.getElementById("chk-allow-localhost") as HTMLInputElement;
const chkAllowEngagement = document.getElementById("chk-allow-engagement") as HTMLInputElement | null;
const chkReadOnly = document.getElementById("chk-read-only") as HTMLInputElement | null;
const chkPacedScrolling = document.getElementById("chk-paced-scrolling") as HTMLInputElement | null;
const cookiesCount = document.getElementById("cookies-count") as HTMLElement;
const cookieDomainsList = document.getElementById("cookie-domains-list") as HTMLElement;
const pairingDetails = document.getElementById("pairing-details") as HTMLDetailsElement;
const inputPort = document.getElementById("input-port") as HTMLInputElement;
const inputToken = document.getElementById("input-token") as HTMLInputElement;
const btnToggleEnabled = document.getElementById("btn-toggle-enabled") as HTMLButtonElement;
const handoffSection = document.getElementById("handoff-section") as HTMLElement;
const handoffList = document.getElementById("handoff-list") as HTMLElement;
const tabsCount = document.getElementById("tabs-count") as HTMLElement;
const tabsList = document.getElementById("tabs-list") as HTMLElement;
const feedList = document.getElementById("feed-list") as HTMLElement;
const tabsSummary = document.getElementById("tabs-summary") as HTMLElement | null;
const btnMinimize = document.getElementById("btn-minimize") as HTMLButtonElement | null;
const btnClose = document.getElementById("btn-close") as HTMLButtonElement | null;
const btnResetContainer = document.getElementById("btn-reset-container") as HTMLButtonElement | null;

// --- Minimize, hide, and remembered section state ---

const MINIMIZED_KEY = "meadowSidebarMinimized";
const SECTION_KEY_PREFIX = "meadowSidebarOpen:";

/** Minimized keeps the header, the pause switch and anything waiting for the human; nothing else. */
function setMinimized(minimized: boolean): void {
  document.body.classList.toggle("minimized", minimized);
  window.localStorage.setItem(MINIMIZED_KEY, minimized ? "1" : "0");
  if (btnMinimize) {
    btnMinimize.setAttribute("aria-pressed", String(minimized));
    btnMinimize.title = minimized ? "Show everything" : "Minimize";
    btnMinimize.setAttribute("aria-label", minimized ? "Show the whole panel" : "Minimize the panel");
    const glyph = btnMinimize.querySelector("span");
    if (glyph) glyph.textContent = minimized ? "+" : "\u2013";
  }
}

setMinimized(window.localStorage.getItem(MINIMIZED_KEY) === "1");
btnMinimize?.addEventListener("click", () => setMinimized(!document.body.classList.contains("minimized")));

// Firefox decides the sidebar's width, so the only way to get all the space back is to close it.
btnClose?.addEventListener("click", () => {
  const sidebarAction = (browser as unknown as { sidebarAction?: { close?: () => Promise<void> } }).sidebarAction;
  void sidebarAction?.close?.();
});

// Collapsible sections remember whether the human left them open.
for (const section of Array.from(document.querySelectorAll<HTMLDetailsElement>("details[id]"))) {
  const saved = window.localStorage.getItem(SECTION_KEY_PREFIX + section.id);
  if (saved !== null) section.open = saved === "1";
  section.addEventListener("toggle", () => {
    window.localStorage.setItem(SECTION_KEY_PREFIX + section.id, section.open ? "1" : "0");
  });
}

/** The connection badge doubles as a shortcut to the connection settings. */
function showConnectionSettings(): void {
  setMinimized(false);
  pairingDetails.open = true;
  pairingDetails.scrollIntoView({ block: "nearest" });
}
connBadge.addEventListener("click", showConnectionSettings);

const STATE_LABELS: Record<MeadowTabInfo["controlState"], string> = {
  CO_BROWSING: "Shared",
  AGENT_ACTIVE: "Agent working",
  USER_PAUSED: "Paused",
  HANDOFF_WAITING: "Needs you"
};

/** `example.org/path` instead of a full address; the full one stays in the tooltip. */
function shortAddress(url: string): string {
  try {
    const u = new URL(url);
    return u.host + (u.pathname === "/" ? "" : u.pathname);
  } catch {
    return url;
  }
}

/** Which container the Sidebar is showing; every command below goes to that space's controller. */
const SPACE_IDS = ["meadow", "priv"] as const;
type SpaceId = (typeof SPACE_IDS)[number];
const SPACE_STORAGE_KEY = "meadowSidebarSpace";
let currentSpace: SpaceId = window.localStorage.getItem(SPACE_STORAGE_KEY) === "priv" ? "priv" : "meadow";
let currentSpacePort = currentSpace === "priv" ? 43111 : 43110;
const collapsedOnceConnectedBySpace = new Set<string>();

function sendToSpace(message: Record<string, unknown>, space: SpaceId = currentSpace): Promise<unknown> {
  return browser.runtime.sendMessage({ ...message, space });
}

function applySpaceChrome(space: SidebarStateSnapshot["space"]): void {
  document.body.dataset.space = currentSpace;
  for (const id of SPACE_IDS) {
    document.getElementById(`space-${id}`)?.setAttribute("aria-pressed", String(id === currentSpace));
  }
  const name = space?.containerName ?? (currentSpace === "priv" ? "Meadow Priv" : "Meadow");
  const color = space?.color ?? (currentSpace === "priv" ? "pink" : "green");
  document.querySelectorAll<HTMLElement>(".space-name").forEach((el) => {
    el.textContent = name;
  });
  document.querySelectorAll<HTMLElement>(".space-color").forEach((el) => {
    el.textContent = color;
  });
  const hint = document.getElementById("pairing-space-hint");
  if (hint) hint.hidden = currentSpace !== "priv";
}

/** Flags the container that is not on screen when one of its tabs waits for the human. */
async function refreshOtherSpaceAlerts(): Promise<void> {
  for (const id of SPACE_IDS) {
    const alert = document.querySelector<HTMLElement>(`#space-${id} .space-alert`);
    if (!alert) continue;
    if (id === currentSpace) {
      alert.hidden = true;
      continue;
    }
    try {
      const other = (await sendToSpace({ type: "sidebar.get_state" }, id)) as SidebarStateSnapshot | undefined;
      alert.hidden = !other?.tabs.some((t) => t.controlState === "HANDOFF_WAITING");
    } catch {
      alert.hidden = true;
    }
  }
}

let latestEnabled = true;
let latestContainerPaused = false;

function clearChildren(el: HTMLElement): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

async function refreshSidebar(): Promise<void> {
  const askedSpace = currentSpace;
  const snapshot = (await sendToSpace({
    type: "sidebar.get_state"
  })) as SidebarStateSnapshot;
  // The human switched container while this was in flight: the newer request will render.
  if (askedSpace !== currentSpace) return;

  if (!snapshot) return;
  currentSpacePort = snapshot.space?.port ?? currentSpacePort;
  applySpaceChrome(snapshot.space);
  const containerName = snapshot.space?.containerName ?? "Meadow";
  latestEnabled = snapshot.enabled;
  latestContainerPaused = snapshot.containerPaused;
  chkAllowLocalhost.checked = snapshot.allowLocalhost;
  if (chkAllowEngagement) chkAllowEngagement.checked = Boolean(snapshot.allowEngagement);
  if (chkReadOnly) chkReadOnly.checked = Boolean(snapshot.readOnly);
  if (chkPacedScrolling) chkPacedScrolling.checked = snapshot.pacedScrolling !== false;
  inputPort.value = String(snapshot.connection.port);

  const pairCommand = currentSpace === "meadow" ? "meadow pair" : `meadow pair --space ${currentSpace}`;
  inputToken.placeholder = snapshot.hasToken
    ? "Token saved (paste new token to replace)"
    : `Paste token from \`${pairCommand}\``;

  btnContainerPause.textContent = latestContainerPaused ? "Resume agent" : "Pause agent";
  btnContainerPause.className = latestContainerPaused ? "btn btn-primary" : "btn";
  btnContainerPause.title = latestContainerPaused
    ? `Let the agent act in the ${containerName} container again`
    : `Stop every agent action in the ${containerName} container`;
  containerPauseStatus.textContent = latestContainerPaused
    ? "Agent paused"
    : snapshot.readOnly
      ? "Agent can look only"
      : "Agent can act";
  document.body.classList.toggle("agent-paused", latestContainerPaused);
  if (tabsSummary) {
    const n = snapshot.tabs.length;
    tabsSummary.textContent = `${n} tab${n === 1 ? "" : "s"}`;
  }

  const state = snapshot.connection.state;
  connBadge.className = `badge badge-${state === "conflict" ? "auth_failed" : state}`;
  const stateLabels: Record<ConnectionState, string> = {
    connected: "Connected",
    connecting: "Connecting…",
    disconnected: latestEnabled ? "Waiting" : "Off",
    unpaired: "Not paired",
    auth_failed: "Wrong token",
    conflict: "In use elsewhere"
  };
  connBadge.textContent = stateLabels[state];

  connBadge.title =
    state === "connected"
      ? `Connected to meadowd on port ${snapshot.connection.port}`
      : (snapshot.connection.lastError ?? "Open the connection settings");
  btnToggleEnabled.textContent = latestEnabled ? "Pause connection" : "Reconnect";

  if (snapshot.connection.lastError && state !== "connected") {
    connError.hidden = false;
    connError.textContent = snapshot.connection.lastError;
  } else {
    connError.hidden = true;
  }

  if (state === "connected" && !collapsedOnceConnectedBySpace.has(currentSpace)) {
    pairingDetails.open = false;
    collapsedOnceConnectedBySpace.add(currentSpace);
  } else if (state === "unpaired") {
    pairingDetails.open = true;
  }

  renderCookieDomains(snapshot.cookieDomains);
  renderHandoffs(snapshot.tabs);
  renderTabs(snapshot.tabs);
  renderFeed(snapshot.feed);
  void refreshOtherSpaceAlerts();
}

for (const id of SPACE_IDS) {
  document.getElementById(`space-${id}`)?.addEventListener("click", () => {
    if (id === currentSpace) return;
    currentSpace = id;
    currentSpacePort = id === "priv" ? 43111 : 43110;
    window.localStorage.setItem(SPACE_STORAGE_KEY, id);
    inputToken.value = "";
    setResetConfirming(false);
    applySpaceChrome(undefined);
    void refreshSidebar();
  });
}

function renderCookieDomains(domains: Array<{ domain: string; cookieCount: number }>): void {
  cookiesCount.textContent = String(domains.length);
  clearChildren(cookieDomainsList);
  for (const d of domains.slice(0, 20)) {
    const row = document.createElement("div");
    row.className = "tab-url";
    row.textContent = d.domain;
    row.title = `${d.cookieCount} cookie${d.cookieCount === 1 ? "" : "s"}`;
    cookieDomainsList.appendChild(row);
  }
}

function renderHandoffs(tabs: MeadowTabInfo[]): void {
  const waiting = tabs.filter((t) => t.controlState === "HANDOFF_WAITING");
  handoffSection.hidden = waiting.length === 0;
  clearChildren(handoffList);

  for (const tab of waiting) {
    const card = document.createElement("div");
    card.className = "tab-item";

    const title = document.createElement("div");
    title.className = "tab-title";
    title.textContent = tab.title || tab.url;

    const reason = document.createElement("div");
    reason.className = "handoff-reason";
    reason.textContent = `The agent says: ${tab.handoffReason || "verification required"}`;

    const noteInput = document.createElement("input");
    noteInput.type = "text";
    noteInput.placeholder = "Optional note back to the agent";

    const row = document.createElement("div");
    row.className = "row-gap";

    const focusBtn = document.createElement("button");
    focusBtn.type = "button";
    focusBtn.className = "btn";
    focusBtn.textContent = "Go to tab";
    focusBtn.addEventListener("click", () => {
      void sendToSpace({ type: "sidebar.focus_tab", tabId: tab.tabId });
    });

    const resumeBtn = document.createElement("button");
    resumeBtn.type = "button";
    resumeBtn.className = "btn btn-amber";
    resumeBtn.textContent = "Done, resume";
    resumeBtn.addEventListener("click", () => {
      void sendToSpace({
          type: "sidebar.resolve_handoff",
          tabId: tab.tabId,
          action: "resumed",
          userNote: noteInput.value.trim() || undefined
        })
        .then(() => refreshSidebar());
    });

    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "btn";
    stopBtn.textContent = "Stop agent";
    stopBtn.title = "Ends this request and pauses the agent in this container";
    stopBtn.addEventListener("click", () => {
      void sendToSpace({
          type: "sidebar.resolve_handoff",
          tabId: tab.tabId,
          action: "stopped_by_user",
          userNote: noteInput.value.trim() || undefined
        })
        .then(() => refreshSidebar());
    });

    row.appendChild(focusBtn);
    row.appendChild(resumeBtn);
    row.appendChild(stopBtn);

    card.appendChild(title);
    card.appendChild(reason);
    card.appendChild(noteInput);
    card.appendChild(row);
    handoffList.appendChild(card);
  }
}

function renderTabs(tabs: MeadowTabInfo[]): void {
  tabsCount.textContent = String(tabs.length);
  clearChildren(tabsList);

  if (tabs.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = "No tabs yet. Share one above.";
    tabsList.appendChild(empty);
    return;
  }

  for (const tab of tabs) {
    const item = document.createElement("div");
    item.className = "tab-item";

    const title = document.createElement("div");
    title.className = "tab-title";
    title.textContent = `${tab.userHighlighted ? "★ " : ""}${tab.title || "Untitled"}`;

    title.title = tab.title || "";

    // One line under the title: state, short address, and the two actions.
    const actions = document.createElement("div");
    actions.className = "tab-meta";

    const chip = document.createElement("span");
    chip.className = `state-chip state-${tab.controlState}`;
    chip.textContent = STATE_LABELS[tab.controlState] ?? tab.controlState;

    const url = document.createElement("span");
    url.className = "tab-url";
    url.textContent = shortAddress(tab.url);
    url.title = tab.url;

    actions.appendChild(chip);
    actions.appendChild(url);

    const focusBtn = document.createElement("button");
    focusBtn.type = "button";
    focusBtn.className = "btn btn-small";
    focusBtn.textContent = "Go";
    focusBtn.title = "Switch to this tab";
    focusBtn.addEventListener("click", () => {
      void sendToSpace({ type: "sidebar.focus_tab", tabId: tab.tabId });
    });

    actions.appendChild(focusBtn);

    if (tab.controlState !== "HANDOFF_WAITING") {
      const pauseBtn = document.createElement("button");
      pauseBtn.type = "button";
      pauseBtn.className = "btn btn-small";
      pauseBtn.textContent = tab.controlState === "USER_PAUSED" ? "Allow" : "Pause";
      pauseBtn.title =
        tab.controlState === "USER_PAUSED" ? "Let the agent act on this tab again" : "Stop the agent on this tab only";
      pauseBtn.addEventListener("click", () => {
        void sendToSpace({ type: "sidebar.toggle_pause", tabId: tab.tabId })
          .then(() => refreshSidebar());
      });
      actions.appendChild(pauseBtn);
    }

    item.appendChild(title);
    item.appendChild(actions);
    tabsList.appendChild(item);
  }
}

function renderFeed(feed: ActivityFeedItem[]): void {
  clearChildren(feedList);
  if (feed.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = "Nothing yet.";
    feedList.appendChild(empty);
    return;
  }

  for (const entry of feed) {
    const row = document.createElement("div");
    row.className = `feed-item ${entry.level}`;
    const time = document.createElement("span");
    time.className = "feed-time";
    time.textContent = new Date(entry.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    row.appendChild(time);
    row.appendChild(document.createTextNode(entry.summary));
    feedList.appendChild(row);
  }
}

// --- UI Event Wiring ---

btnContainerPause.addEventListener("click", () => {
  void sendToSpace({
      type: "sidebar.set_container_paused",
      paused: !latestContainerPaused
    })
    .then(() => refreshSidebar());
});

chkAllowLocalhost.addEventListener("change", () => {
  void sendToSpace({
      type: "sidebar.set_allow_localhost",
      allowLocalhost: chkAllowLocalhost.checked
    })
    .then(() => refreshSidebar());
});

chkAllowEngagement?.addEventListener("change", () => {
  void sendToSpace({
      type: "sidebar.set_allow_engagement",
      allowEngagement: chkAllowEngagement.checked
    })
    .then(() => refreshSidebar());
});

chkReadOnly?.addEventListener("change", () => {
  void sendToSpace({ type: "sidebar.set_read_only", readOnly: chkReadOnly.checked }).then(() => refreshSidebar());
});

chkPacedScrolling?.addEventListener("change", () => {
  void sendToSpace({ type: "sidebar.set_paced_scrolling", pacedScrolling: chkPacedScrolling.checked }).then(() =>
    refreshSidebar()
  );
});

// Erasing closes every tab of the container and signs it out everywhere, so it takes two clicks.
let resetConfirmTimer: ReturnType<typeof setTimeout> | undefined;
function setResetConfirming(confirming: boolean): void {
  btnResetContainer?.classList.toggle("confirming", confirming);
  clearTimeout(resetConfirmTimer);
  if (confirming) resetConfirmTimer = setTimeout(() => setResetConfirming(false), 4000);
}
btnResetContainer?.addEventListener("click", () => {
  if (!btnResetContainer.classList.contains("confirming")) {
    setResetConfirming(true);
    return;
  }
  setResetConfirming(false);
  void sendToSpace({ type: "sidebar.reset_container_data" }).then(() => refreshSidebar());
});

document.getElementById("btn-show-current")?.addEventListener("click", () => {
  void sendToSpace({ type: "sidebar.open_current_in_meadow" })
    .then(() => refreshSidebar());
});

document.getElementById("form-open-url")?.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const input = document.getElementById("input-open-url") as HTMLInputElement;
  if (!input.value.trim()) return;
  const url = input.value.trim();
  input.value = "";
  void sendToSpace({ type: "sidebar.open_url_in_meadow", url })
    .then(() => refreshSidebar());
});

document.getElementById("form-note")?.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const input = document.getElementById("input-note") as HTMLInputElement;
  if (!input.value.trim()) return;
  const note = input.value.trim();
  void sendToSpace({ type: "sidebar.send_note", note })
    .then((res: unknown) => {
      const result = res as { ok?: boolean; error?: string } | undefined;
      if (result?.ok) {
        input.value = "";
        noteError.hidden = true;
      } else {
        noteError.hidden = false;
        noteError.textContent = result?.error ?? "Could not deliver note to meadowd.";
      }
      return refreshSidebar();
    });
});

document.getElementById("form-pairing")?.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const port = Number(inputPort.value || currentSpacePort);
  const token = inputToken.value.trim();
  inputToken.value = "";
  void sendToSpace({
      type: "sidebar.save_pairing",
      host: "127.0.0.1",
      port,
      token,
      enabled: true
    })
    .then(() => refreshSidebar());
});

btnToggleEnabled.addEventListener("click", () => {
  void sendToSpace({
      type: "sidebar.save_pairing",
      port: Number(inputPort.value || currentSpacePort),
      enabled: !latestEnabled
    })
    .then(() => refreshSidebar());
});

browser.runtime.onMessage.addListener((msg: unknown) => {
  if (msg && typeof msg === "object" && (msg as { type?: string }).type === "background.state_updated") {
    void refreshSidebar();
  }
});

void refreshSidebar();
