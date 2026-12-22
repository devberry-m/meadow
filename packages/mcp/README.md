# @meadow-cobrowsing/mcp

`meadow-mcp` is the stdio [Model Context Protocol](https://modelcontextprotocol.io) server for [Meadow](https://github.com/devberry-m/meadow#readme). It gives an AI agent eight tools that act only inside the isolated Firefox **Meadow** container, and starts the local `meadowd` coordinator on demand.

```json
{
  "mcpServers": {
    "meadow": { "command": "meadow-mcp" }
  }
}
```

| Tool | Purpose |
| :--- | :--- |
| `meadow_tabs` | List, open, focus, reload or close Meadow tabs |
| `meadow_navigate` | Navigate a Meadow tab to an `http(s)` URL |
| `meadow_observe` | DOM refs, Markdown, screenshot, console and network errors, user activity and notes |
| `meadow_interact` | Batched clicks, typing, scrolling, key holds, drags and frame captures |
| `meadow_request_handoff` | Hand the tab to the human for a sign-in or verification step |
| `meadow_images` | List the real pictures on a page (scrolling feeds), with a numbered contact sheet |
| `meadow_collect` | Keep chosen pictures in a de-duplicated collection with a gallery page |
| `meadow_posts` | Read a social feed (X/Twitter and others) as structured posts |

## Lite profile for local models

```json
{
  "mcpServers": {
    "meadow": { "command": "meadow-mcp", "args": ["--lite"] }
  }
}
```

`--lite` (or `MEADOW_MCP_PROFILE=lite`) serves 13 small plain-text tools instead: `meadow_open`, `meadow_look`, `meadow_read`, `meadow_click`, `meadow_type`, `meadow_press`, `meadow_scroll`, `meadow_images`, `meadow_collect`, `meadow_posts`, `meadow_screenshot`, `meadow_tabs`, `meadow_ask_human`. Elements are addressed by a short number or by their visible text, every action answers with the page afterwards, and results are one line per item rather than JSON. Add `--no-images` (or `MEADOW_MCP_IMAGES=0`) for models without vision: `meadow_images` then writes its numbered contact sheet to a file (`MEADOW_SHEET_DIR`, default `<tmp>/meadow-sheets-<user id>`) and prints the path, so a separate vision tool can look at it.

`--space priv` (or `MEADOW_SPACE=priv`) makes every tool work in the second, pink **Meadow Priv** container through that space's own daemon (port 43111, `~/.config/meadow-priv`) instead of the shared green one. Pair it once with `meadow pair --space priv`.

Pair Firefox first with `meadow pair` from `@meadow-cobrowsing/cli`. Requires Node.js 20 or newer.
