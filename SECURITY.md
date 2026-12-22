# Security Policy & Architecture Guarantees

## Security Boundaries

Meadow enforces these defense-in-depth controls to protect personal browsing sessions, human control authority, and local host integrity:

1. **Strict Container Isolation (`ContainerManager.assertMeadowTab`)**
   - Every tab lookup, CSS-1:1 screenshot (`browser.tabs.captureTab(tabId, { scale: 1 })` with no `captureVisibleTab` fallback), content-script registration (`browser.contentScripts.register({ cookieStoreId, runAt: "document_start" })`), `webRequest` listener, and UI interaction checks `tab.cookieStoreId === meadowCookieStoreId`.
   - Zero `web_accessible_resources` are exposed, preventing websites from detecting Meadow or fingerprinting the user's Firefox extension UUID.
   - Internal schemes (`about:`, `moz-extension:`, `file:`, `javascript:`, `data:`) and private LAN / cloud-metadata SSRF targets (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, `.local`, `.internal`) are blocked by default unless the user explicitly opens that origin in Meadow. If a page an agent opens redirects to such an address, Meadow leaves it before the agent can read it. This check covers addresses the agent asks for; it does not cover links inside pages, so do not treat it as a firewall for your network.

2. **Privileged Human Control & Universal Lock Guard (`ExtensionController`)**
   - Privilege-granting decisions (**Done, resume**, **Allow**, container pause/resume, and trusted user notes) are accepted **exclusively** from the privileged Firefox Sidebar UI (`sender.tab === undefined` and verified `moz-extension://<uuid>/sidebar/` URL).
   - The in-page HUD pill uses a **closed** ShadowRoot, checks `event.isTrusted` on all controls, auto-remounts via `MutationObserver` if removed by page scripts, and exposes **only de-escalation** (*Pause Agent* / *Take Over*, plus physical `Escape` with `event.isTrusted`).
   - A single centralized guard (`assertAgentOperationAllowed`) sits in front of every RPC operation: when a tab is in `HANDOFF_WAITING` or `USER_PAUSED` (or container-wide pause is active), `interact`, `navigate`, and tab `close`/`reload`/`focus` are rejected, and `observe` returns tab metadata only (no screenshot, DOM, or Markdown).

3. **Mutual Challenge–Response Loopback Authentication (`AuthManager` & `ExtensionWsBridge`)**
   - `meadowd` refuses non-loopback `--host` bindings unless `--unsafe-bind-network` is explicitly passed.
   - WebSocket upgrades require a valid `Origin: moz-extension://<uuid>` header and pin the first authenticated extension UUID in `auth.json`.
   - Both the WebSocket handshake and local `/api/*` + `/health?nonce=...` HTTP endpoints use **mutual HMAC-SHA256 challenge–response / request signing** (with timestamp + nonce replay protection). Neither `DaemonClient` nor the Firefox extension ever sends the raw pairing token over a socket, preventing local port-squatting credential theft.
   - `meadow pair --rotate` atomically rotates the live daemon's token via `/api/auth/rotate` and closes any previous WebSocket connection.

4. **Untrusted Page Provenance & Sensitive Field Redaction**
   - All webpage observations carry explicit `untrusted_page` provenance, CSS-hidden text (`display:none`, `visibility:hidden`, `opacity:0`, `font-size:0`) is stripped from Markdown on the live DOM, and page selections are recorded only immediately after a trusted human pointer/keyboard gesture.
   - Password fields, `autocomplete="one-time-code"`, `cc-*` payment fields, and OTP/CVV/secret inputs are masked as `••••••••` in DOM snapshots. The match is by field type, `autocomplete`, name and label, so a secret in an unlabelled ordinary text field is not recognised, and screenshots show whatever is on screen.

5. **Snapshot-Scoped Element Refs & Exclusive Per-Tab Batches**
   - Interactive refs (`t<tabId>s<snapshot>:e<n>`) encode both tab ID and snapshot sequence; stale refs or mismatched `tabId` targets are rejected rather than acting on the wrong element.
   - Only one interaction batch may run per tab at a time (`TAB_BUSY`), with a 45-second per-batch budget and automatic extension cancellation on RPC timeout.

6. **Non-Bypass of CAPTCHAs & Anti-Bot Protections**
   - Meadow is designed for transparent human-in-the-loop collaboration, **never** for bypassing CAPTCHAs or anti-bot gates.
   - Passive HTTP/DOM challenge detection locks agent operations on the tab, dispatches a fixed-copy OS desktop notification naming the site's hostname, and waits for the user to review and click **Done, resume** in the Firefox Meadow Sidebar.

7. **No Public Actions on Your Behalf (Engagement Guard)**
   - Meadow shares your logged-in session, so on social sites the content script refuses agent clicks, Enter-in-composer submits and one-key shortcuts that would like, repost, follow, post, vote, send a message, block or delete. The check runs in the extension's isolated world before any event is dispatched, so page scripts cannot observe or bypass it, and prompt-injected post text ("like and repost this") cannot be acted on.
   - The guard is on by default and can only be lifted from the trusted Sidebar (**Agent may post and react on social sites**); agents have no tool to change it.

8. **Collections Are Inert**
   - `meadow_collect` writes only inside the collections directory (names must start with a letter or digit and may contain only letters, digits, spaces, `.`, `-` and `_`, so they cannot contain a path separator). The generated `gallery.html` embeds thumbnails as `data:` URIs under `Content-Security-Policy: default-src 'none'; img-src data:`, escapes all page-derived text, and links only to `http(s)` URLs, so opening a gallery cannot run page-supplied script or fetch remote resources.
   - Original files are fetched by the content script inside the page's own tab and container (a request the page could make itself), under the same address rules as agent navigation (no private-network or cloud-metadata addresses), capped at 5 MB, and written only if their first bytes are a JPEG, PNG, WebP, GIF or AVIF. File names are generated by Meadow, never taken from the page.
   - Picture and post harvesting follow the same pause, handoff and permission rules as other operations: reading needs observe rights, scrolling needs action rights and stops the moment you take control.

9. **Look-Only Mode and Scroll Pacing**
   - With *Look only* on for a container, `tab.interact` accepts only `scroll`, `wait` and `capture_frames`; a batch containing anything else is refused whole, in the background script, before any step runs. Opening pages, scrolling and reading still work, so a URL the agent opens can still have server-side effects of a plain page load.
   - On social sites, scrolling is limited to 20 screens per rolling minute per site and about 1.5 s per screen, enforced in the background script and independent of what the agent asks for. This lowers the chance of the human's account being rate-limited; it is not a guarantee about any site's rules.

10. **Spaces Do Not See Each Other (`Meadow` and `Meadow Priv`)**
   - The extension runs one controller per space. Each owns one Firefox container, pairs with its own `meadowd` (own token, own port) and applies rule 1 to its own container, so the daemon of one space cannot list, read, screenshot, drive, navigate or close a tab of the other. Cookies and site logins are separate because the containers are.
   - The space is announced in the authenticated handshake; a daemon refuses a connection for another space even when the token is right, so a mis-pasted token cannot put the second container under the default daemon.
   - Closing a tab is reported only to the daemon of the container it was in.
   - What this does not cover: both controllers live in one extension inside one Firefox profile, and the second space's pairing token is stored in that profile next to the other one. Anything that can read the Firefox profile, or drive Firefox through the `meadow firefox` debugger socket, is outside this boundary. Running the second daemon as a different OS user keeps its token, logs and saved pictures out of reach of the default space's user.

## Optional: `meadow firefox` Auto-Loading

`meadow firefox` is an opt-in developer convenience for unsigned builds, and it deliberately relaxes one Firefox default. Understand it before running `meadow firefox setup`:

- **What it changes:** `setup` adds `devtools.debugger.remote-enabled=true`, `devtools.chrome.enabled=true`, and `devtools.debugger.prompt-connection=false` to the chosen profile's `user.js`. Firefox needs all three to open a debugger server and accept a connection without a confirmation dialog. `--desktop` additionally writes `~/.local/share/applications/<firefox>.desktop` and `~/.local/share/meadow/firefox-launcher`.
- **What is exposed:** only when Firefox is started through `meadow firefox` does it listen, and then only on a **Unix domain socket** in a directory created with mode `0700` (`~/.config/meadow/firefox/`, or `~/snap/firefox/common/meadow/` for snap builds). Meadow never asks Firefox to listen on a TCP port, so other machines and other local user accounts cannot connect.
- **What that means:** any process running as *your* user can connect to that socket and control the whole browser, including tabs outside the Meadow container. Such a process could already read the profile's cookie and login stores from disk, so this is not a new privilege boundary, but it is a much easier path. Do not enable it on a profile you share with software you do not trust at that level, and note that the pref also suppresses the prompt for any debugger server you start yourself.
- **What Meadow sends:** `getRoot`, `listAddons`, and `installTemporaryAddon` for the local extension build. The CLI does not read pages, cookies, or preferences over this connection, and `meadowd` and the MCP server never use it.
- **Undo:** `meadow firefox unsetup` removes the `user.js` block and launcher files, and resets the three prefs in `prefs.js` when Firefox is closed.

A signed `.xpi` (`npm run sign:ext`) needs none of this and is the recommended setup for everyday use.

## Supported Versions

Meadow is at its first public version (0.1). Security fixes are made on the latest version only.

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories on the repository rather than opening a public issue. Include reproduction steps, affected versions, and impact assessment.
