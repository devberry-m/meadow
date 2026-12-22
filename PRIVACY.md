# Meadow Privacy Policy

**Last updated:** December 2026

Meadow is an open-source Firefox extension and local coordinator daemon that lets you browse in an isolated Firefox Container alongside your own AI agent tools.

## 1. Zero Developer Telemetry or External Meadow Servers

- Meadow collects **no** analytics, crash telemetry, or usage metrics for Meadow's authors.
- Neither the Meadow Firefox extension nor the `meadowd` local daemon ever transmits your browsing data to any Meadow-operated server.
- In Firefox's manifest consent framework, Meadow declares `data_collection_permissions.required: ["websiteContent", "browsingActivity"]` because the extension's explicit function is to share website content (DOM summaries, readable Markdown, screenshots, console/network errors) and co-browsing activity from your **Meadow** container tabs with your locally paired AI agent daemon.

## 2. Localhost-Only Mutual-Auth Bridge (`127.0.0.1`)

- The Firefox extension communicates exclusively with your own local `meadowd` process over loopback (`ws://127.0.0.1`).
- Connections remain inactive until you explicitly paste your local `meadow pair` token into the Meadow Firefox Sidebar, and both directions verify possession of that token via HMAC-SHA256 challenge–response without transmitting the raw token over the socket.
- Meadow exposes zero `web_accessible_resources`, preventing websites inside the Meadow container from fingerprinting your Firefox extension UUID.
- You can pause or disconnect local sharing, or wipe all Meadow container cookies and storage in one click, at any time from the Meadow Sidebar.

## 3. Strict Firefox Container Isolation

- Meadow creates a dedicated green **Meadow** Firefox Container (`browser.contextualIdentities`).
- Content scripts (`browser.contentScripts.register({ cookieStoreId, runAt: "document_start" })`), DOM/Markdown snapshots, screenshots (`tabs.captureTab`), console logs, and network error telemetry run **exclusively** on tabs inside the **Meadow** container and, if you use it, the separate pink **Meadow Priv** container.
- Your default browser tabs and other Firefox containers never run Meadow content scripts, and their cookies, sessions, and storage are never accessible to Meadow.
- Clicking **"Share this tab"** reopens the tab's URL inside the isolated Meadow container without copying cookies or login state from your personal profile.

## 4. What Is Stored on Your Computer

- **In Firefox:** the pairing token, your Sidebar settings and the origins you opened yourself in Meadow.
- **In Meadow's config folder** (`~/.config/meadow` on Linux): the pairing token, the daemon's address and a log of connections and errors. Page content is held only in memory.
- **In your pictures folder** (`~/Pictures/Meadow`): picture collections your agent saved for you, with captions, authors and links. Delete them like any other files.
- **In the temporary folder:** numbered contact sheets, only when an agent uses the lite tools without vision. The newest 12 are kept.

## 5. Your Chosen AI Agent Platform

- When you connect an AI agent (such as Google Antigravity with Gemini, Claude, Codex, or a locally hosted `llama.cpp` model) to `meadowd` via MCP or local HTTP tools, Meadow container observations requested by your agent are delivered locally to that agent tool.
- Processing of those tool results by cloud or local AI models is governed by the privacy policy of the AI agent platform and model provider you choose to run.
