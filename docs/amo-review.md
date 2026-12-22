# Mozilla Add-ons (AMO) Reviewer Build Guide

This document provides exact steps to reproduce the packaged Firefox extension (`web-ext-artifacts/`) from the source repository for Mozilla Add-ons review.

## Build Environment

- **Operating System:** Linux, macOS, or Windows
- **Node.js:** `>= 20.0.0` (tested on Node.js 22)
- **npm:** `>= 9.0.0`

## Reproducible Build Commands

From the repository root:

```bash
npm ci
npm run build
npm run lint:ext
npm run pack:ext
```

## Output Layout

- Unpacked extension bundle: `packages/extension/dist/`
  - `manifest.json`
  - `background.js` (bundled from `packages/extension/src/background/index.ts`, unminified)
  - `content.js` (bundled from `packages/extension/src/content/index.ts`, unminified)
  - `sidebar/sidebar.html`, `sidebar/sidebar.css`, `sidebar/sidebar.js`
  - `icons/meadow.svg`
- Packaged archive for AMO upload: `web-ext-artifacts/meadow_shared_ai_browsing-0.1.0.zip`

## Notes for Reviewers

- **Data Collection Disclosure:** `manifest.json` declares `data_collection_permissions.required: ["websiteContent", "browsingActivity"]` to accurately disclose that Meadow shares content and activity from tabs inside the isolated **Meadow** container with the user's locally paired AI agent daemon (`127.0.0.1`). Zero developer telemetry or remote analytics exist.
- **Container-Scoped Content Script & Xray Console Capture:** Content scripts are registered dynamically via `browser.contentScripts.register({ cookieStoreId, runAt: "document_start" })` strictly for the **Meadow** container. Early console errors/warnings are captured via Firefox Xray `window.wrappedJSObject` and `exportFunction`, with zero `web_accessible_resources` exposed.
- **Unminified, `innerHTML`-Free Output:** `packages/extension/scripts/build.mjs` runs `esbuild` with `minify: false` so all generated JavaScript in `dist/` remains directly human-readable, using standard DOM creation APIs (`createElement`, `textContent`) with zero `eval`, `new Function`, or `innerHTML` assignments.
- **Known linter warnings:** `web-ext lint` reports two `KEY_FIREFOX…UNSUPPORTED_BY_MIN_VERSION` warnings, because `data_collection_permissions` is newer than the minimum version, Firefox 128. Older versions ignore the key.
