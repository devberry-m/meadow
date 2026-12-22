# Meadow

**Shared, container-isolated Firefox browsing for humans and AI agents.**

Meadow lets you and your AI coding agent share a dedicated **Meadow** Firefox Container:
- **Show & Co-Browse:** Reopen any webpage inside the isolated green **Meadow** container to show your agent, highlight text, or send trusted notes from the Firefox Sidebar while your agent observes.
- **Test & Debug Web Apps:** Give your agent snapshot-scoped DOM element refs (`t<tab>s<snap>:e<n>`), background-capable CSS-1:1 visual screenshots (`tabs.captureTab` at `scale: 1`), `document_start` `console.error`/warn/exception logs, and HTTP `4xx`/`5xx` network failure logs.
- **Playtest Browser Games:** Drive `<canvas>` and DOM games with coordinate pointer clicks/drags, timed `key_hold` sequences, and `capture_frames` visual frame bursts for multimodal evaluation.
- **Human Handoff on Verification & Sign-In Gates:** Meadow never attempts to solve or bypass CAPTCHAs or anti-bot gates. When a challenge or sign-in gate appears, Meadow locks all agent operations on the tab, sends an **OS desktop notification**, and waits until you complete it and click **Done, resume** in the Meadow Sidebar.
- **Strict Firefox Container Isolation & Session Hygiene:** Personal tabs outside the **Meadow** container run zero content scripts and never share cookies or logins. The Meadow Sidebar also lists active cookie domains in the container and offers one-click **Erase all Meadow tabs and logins**.

---

> **Status: 0.1, first public version.** It is developed and tested mainly on Linux with Firefox 128 or newer. There are no npm packages or signed add-on downloads yet, so for now you build it from this repository. Expect rough edges, and please report them.

## Architecture

```text
Firefox (Meadow container only)          Your computer (127.0.0.1)            AI agents
┌──────────────────────────────┐  HMAC  ┌─────────────────────────┐         ┌──────────────────────────┐
│ Meadow extension (MV2)       │   WS   │ meadowd coordinator     │   MCP   │ Any MCP client: Claude,  │
│ • Container & lock guard     │◄──────►│ • Mutual HMAC WS + HTTP │◄───────►│ Codex, Antigravity, …    │
│ • Console & network capture  │        │ • Unread cursors        │  stdio  ├──────────────────────────┤
│ • Page & game input          │        │ • Handoff park & resume │  HTTP   │ Local models: --lite, or │
│ • Block detector, HUD        │        │ • OpenAI-style tool API │◄───────►│ the /api/tools/* API     │
│ • Sidebar                    │        └─────────────────────────┘         └──────────────────────────┘
└──────────────────────────────┘
```

### Packages

| Path | Package | Role |
| :--- | :--- | :--- |
| `packages/protocol` | `@meadow-cobrowsing/protocol` | Isomorphic Zod protocol schemas, scoped ref parser, and XDG/macOS/Windows config paths |
| `packages/daemon` | `@meadow-cobrowsing/daemon` | `meadowd` mutual-HMAC WebSocket/HTTP coordinator, origin pinning, cursors & handoff state |
| `packages/mcp` | `@meadow-cobrowsing/mcp` | `meadow-mcp` multimodal Model Context Protocol server with automatic `meadowd` startup |
| `packages/cli` | `@meadow-cobrowsing/cli` | `meadow` CLI (`pair`, `status`, `open`, `observe`, `daemon`, `install`, `doctor`) |
| `packages/extension` | `@meadow-cobrowsing/extension` | Firefox WebExtension (MV2 persistent background, `ExtensionController`, Sidebar, closed HUD) |
| `plugins/meadow` | Antigravity Plugin | Native Antigravity plugin (`plugin.json`, `mcp_config.json`, `SKILL.md`, `AGENTS.md`) |

---

## Quickstart

### 1. Install & Build

You need Node.js 20 or newer and Firefox 128 or newer.

```bash
git clone https://github.com/devberry-m/meadow.git
cd meadow
npm ci
npm run build
```

### 2. Load the Firefox Extension

1. Open Firefox and navigate to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and select `packages/extension/dist/manifest.json`.
   *(Alternatively, run `npx web-ext run --source-dir packages/extension/dist`.)*

#### Load it automatically on every Firefox start (Linux, macOS)

Temporary add-ons disappear when Firefox quits, and release builds of Firefox will not permanently install an unsigned build. Until you have a signed `.xpi` (see [Signing a personal build](#signing-a-personal-build)), `meadow firefox` removes the manual step:

```bash
# One-time: add three DevTools prefs to your default profile's user.js and make
# Firefox's own launcher (dock icon, links from other apps) go through Meadow
node packages/cli/dist/bin.js firefox setup --desktop

# Quit Firefox completely, then start it from its usual launcher — or from a terminal:
node packages/cli/dist/bin.js firefox
```

| Command | What it does |
| :--- | :--- |
| `meadow firefox [-- <firefox args>]` | Starts Firefox and loads the add-on from `packages/extension/dist`. Run it again at any time to load the add-on if it is missing. |
| `meadow firefox setup [--desktop]` | Writes the prefs (`devtools.debugger.remote-enabled`, `devtools.chrome.enabled`, `devtools.debugger.prompt-connection=false`). `--desktop` also installs a per-user launcher override. |
| `meadow firefox reload` | Reloads the add-on after `npm run build`, without restarting Firefox. |
| `meadow firefox status` | Shows the detected Firefox, profile, prefs, launcher and whether the add-on is loaded. |
| `meadow firefox unsetup` | Removes the prefs block and the launcher override. |

All of them accept `--profile <dir>`, `--extension <dir-or-xpi>` and `--firefox-bin <path>`.

How it works: Firefox is started with `--start-debugger-server <socket>`, where the socket is a **Unix domain socket inside a `0700` directory** (never a TCP port), and the CLI asks Firefox over that socket to install the temporary add-on. Your pairing survives restarts because the add-on keeps its ID and storage. Read the trade-off in [SECURITY.md](./SECURITY.md#optional-meadow-firefox-auto-loading) before enabling it: the three prefs let any process running as your user drive that Firefox without a confirmation prompt. Snap and regular Firefox builds are supported; Flatpak and Windows are not.

### 3. Pair Firefox with `meadowd`

```bash
node packages/cli/dist/bin.js pair
```

1. In Firefox, open the **Meadow Sidebar** (`View → Sidebar → Meadow`).
2. Paste the Pairing Token printed by `meadow pair` into **Connection** and click **Save & connect**.
3. Use `meadow pair --rotate` anytime to atomically rotate the live daemon's token and revoke prior pairings. The daemon also remembers which add-on it was paired with, so do this once after installing Meadow in another Firefox profile or switching to a build with a different add-on ID.

### 4. Connect Your Agent

The `install` command prints (or, for Antigravity, installs) a configuration that points at this checkout:

```bash
node packages/cli/dist/bin.js install claude        # JSON for Claude Code / Claude Desktop
node packages/cli/dist/bin.js install codex         # TOML for ~/.codex/config.toml
node packages/cli/dist/bin.js install antigravity   # writes ~/.gemini/config/plugins/meadow
node packages/cli/dist/bin.js install antigravity --workspace /path/to/project
node packages/cli/dist/bin.js install local-llm     # addresses of the local HTTP tool API
```

Any other MCP client works too: run `node /path/to/meadow/packages/mcp/dist/bin.js` as a stdio server, and add `--lite` for small local models. `plugins/meadow/skills/meadow/SKILL.md` teaches an agent how to use the tools well.

The rest of this page writes `meadow` and `meadow-mcp` for short. To have both as commands, run `npm link --workspace @meadow-cobrowsing/cli --workspace @meadow-cobrowsing/mcp` in the checkout.

---

## MCP Tool Surface

Meadow exposes **8 multimodal MCP tools** (and a smaller [lite profile](#lite-profile-for-local-models) for local models):

1. **`meadow_tabs`** — `list`, `open`, `focus`, `reload`, or `close` tabs strictly inside the Firefox **Meadow** container.
2. **`meadow_navigate`** — Open or navigate a Meadow tab to an `http(s)` URL (blocking private LAN & cloud-metadata SSRF addresses by default while allowing localhost dev servers); passively detects verification gates, sends a desktop notification, and waits up to `handoffTimeoutSec` (default 45s) for Sidebar **Done, resume**.
3. **`meadow_observe`** — Single round-trip multimodal inspection returning requested slices: `dom` (snapshot-scoped `t<tab>s<snap>:e<n>` refs + `<canvas>` bounds + `domOffset` paging), CSS-visible `markdown`, CSS-1:1 `screenshot`, incremental unread `console` and `network` errors, `userActivity`, and trusted Sidebar `userNotes`. Automatically redacts page contents while a tab is paused or in human handoff.
4. **`meadow_interact`** — Exclusive per-tab batched web UI & browser game actions (up to 45s per call): `click`, `fill`, `press`, `hover`, `scroll`, `select`, `wait`, `key_hold`, `pointer_drag`, and `capture_frames`. Immediately aborts if you press physical `Esc` or click **Take Over**.
5. **`meadow_request_handoff`** — Explicitly notifies you on your desktop and locks all automated operations on the tab until you complete a login, verification challenge, or manual check and click **Done, resume** in the Meadow Sidebar.
6. **`meadow_images`** — Lists the real pictures on a page (icons, avatars and emoji skipped), optionally scrolling a feed to load more. Each picture is returned once, with an id, size, caption, author, post link and best-quality URL, plus one numbered **contact sheet** so a vision model can judge a dozen candidates from a single image. Knows X/Twitter, Reddit, Pinterest and Wikimedia image URLs.
7. **`meadow_collect`** — Keeps chosen pictures in a named collection, refusing exact duplicates and near-identical reposts (perceptual hash), saves the original-quality files (up to 5 MB each, fetched by the page's own tab) and writes a self-contained `gallery.html` for you to open. Collections live in `~/Pictures/Meadow/` (override with `MEADOW_COLLECTIONS_DIR`); list them with `meadow collections`.
8. **`meadow_posts`** — Reads a social feed (X/Twitter timelines, searches, profiles, replies; any `<article>`-based page) as structured posts: author, time, text, counts, link, flags. Scrolls virtualised timelines and returns each post once.

Together these cover requests like *"find me 10 different examples of a red kite in flight on X"*: search, `meadow_images` with scrolling, `meadow_collect` the matches, repeat, then hand over the gallery path.

### Lite Profile for Local Models

`meadow-mcp --lite` (or `MEADOW_MCP_PROFILE=lite`) serves the same browser as **13 small plain-text tools** built for local models with small context windows:

| | Full profile | Lite profile |
| :--- | :--- | :--- |
| Tool definitions | ~11,400 chars | ~6,300 chars |
| Looking at a Wikipedia article | ~59,000 chars (`meadow_observe` defaults) | ~4,900 chars (`meadow_open`) |
| Arguments | nested action batches, scoped refs | 1 to 3 flat arguments; numbers-as-strings accepted |
| Element targets | `t12s4:e7` + matching `tabId` | `7`, or the visible text (`"Sign in"`) |

`meadow_open`, `meadow_look`, `meadow_read`, `meadow_click`, `meadow_type`, `meadow_press`, `meadow_scroll`, `meadow_images`, `meadow_collect`, `meadow_posts`, `meadow_screenshot`, `meadow_tabs`, `meadow_ask_human`. Every action answers with what the page looks like afterwards, a stale element number is re-found by its label, and long pages are read in parts or searched (`meadow_read {find}`). Add `--no-images` (or `MEADOW_MCP_IMAGES=0`) for models without vision.

### Engagement Guard

Because Meadow shares your logged-in session, agent clicks and keys that would **like, repost, follow, post, vote, send a message, block or delete** on social sites (X/Twitter, Reddit, Instagram, YouTube, Bluesky and others) are refused before any event reaches the page. Reading, searching and scrolling are unaffected. You can lift it in the Sidebar under *Settings* → **Agent may post and react on social sites**.

---

### Look-Only Mode and Scroll Pacing

Two more switches under *Settings* in the Sidebar, each kept per container:

- **Look only** (off by default): the agent may open pages, scroll and read, including `meadow_images` and `meadow_posts`, but every click, keystroke, form fill, drag and selection is refused before it reaches the page. Tab information carries `readOnly: true`, so agents are told up front.
- **Scroll social sites at a human pace** (on by default): on social sites a scrolling harvest takes about 1.5 s per screen and at most 20 screens per minute. A call that hits the limit scrolls less than asked and returns `pacedRetryAfterSec`.

### Starting the Daemon at Login

```bash
meadow daemon enable     # systemd user service; add --space priv for the second container's daemon
meadow daemon disable
```

Without it, `meadowd` starts the first time an agent or `meadow` command needs it, and the Sidebar shows "Waiting" until then. A user that never logs in on the desktop also needs `sudo loginctl enable-linger <user>` once.

### A Second Container: Meadow Priv

Meadow can run two separate spaces in the same Firefox. Each space is one container plus its own `meadowd`:

| Space | Container | Daemon port | Config directory | Pictures folder |
| --- | --- | --- | --- | --- |
| `meadow` (default) | green **Meadow** | 43110 | `~/.config/meadow` | `~/Pictures/Meadow` |
| `priv` | pink **Meadow Priv** | 43111 | `~/.config/meadow-priv` | `~/Pictures/Meadow Priv` |

Use it to keep two sets of agents apart, for example for two projects or two accounts on the same site, so that they don't share tabs, logins or saved pictures. Each space can also run as its own OS user. The two spaces have separate cookies, separate pairing tokens and separate daemons; a daemon only ever lists, reads and controls tabs of its own container, and refuses a Sidebar connection that belongs to the other one.

```bash
meadow pair --space priv          # run as the user whose agents should use the second container
meadow status --space priv
meadow-mcp --space priv --lite    # MCP server for those agents (MEADOW_SPACE=priv works too)
```

Then switch the Meadow Sidebar to **Meadow Priv** (pink button at the top), paste that token and check the port is 43111. Tabs in the second container carry a pink "Meadow Priv" pill. An unknown space name is an error, never a silent fall back to the shared container.

## Signing a Personal Build

A signed `.xpi` installs permanently in any Firefox and needs no launcher tricks. Mozilla signs self-distributed ("unlisted") add-ons automatically, usually within minutes:

1. Create API credentials at <https://addons.mozilla.org/developers/addon/api/key/> (requires a Mozilla account).
2. Run:

   ```bash
   export WEB_EXT_API_KEY="user:12345678:123"   # "JWT issuer"
   export WEB_EXT_API_SECRET="…"                # "JWT secret"
   npm run sign:ext
   ```

3. In Firefox, open `about:addons` → gear menu → **Install Add-on From File…** and choose the `.xpi` written to `web-ext-artifacts/`. If you used `meadow firefox setup`, run `meadow firefox unsetup` afterwards.

Things to know first:
- This **uploads the built extension and a source archive to Mozilla** (`npm run pack:source` shows exactly which files).
- The add-on ID in `packages/extension/static/manifest.json` (`meadow-cobrowsing@devberry-m.github.io`) belongs to this project. To sign your own build, first change it to an ID of your own, since Mozilla ties an ID to the account that first signs it.
- Mozilla rejects a version number it has already seen, so bump `version` in the manifest for every build you sign.

## Verification & Packaging

```bash
# Run full unit, adversarial security & full-stack ExtensionController test suite
npm test

# Drive a real headless Firefox with the built extension (auto-skips when Firefox is missing)
npm run test:firefox

# Optional: let a local model drive the lite tools (any OpenAI-compatible endpoint)
MEADOW_E2E_LLM_URL=http://127.0.0.1:8080/v1 npm run test:firefox -- local-model

# Validate Firefox extension against Mozilla AMO linter (0 errors; two known warnings, see docs/amo-review.md)
npm run lint:ext

# Build distributable Firefox extension archive in web-ext-artifacts/
npm run pack:ext

# Build the source archive Mozilla Add-ons asks for (git-tracked files only)
npm run pack:source
```

See [PRIVACY.md](./PRIVACY.md), [SECURITY.md](./SECURITY.md), and [docs/amo-review.md](./docs/amo-review.md) for privacy disclosures, security invariants, and Mozilla AMO reviewer build instructions.

## License

[MIT](./LICENSE)
