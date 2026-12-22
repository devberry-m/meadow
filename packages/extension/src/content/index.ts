import type { InteractAction, ObserveIncludeSlice, TabControlState } from "@meadow-cobrowsing/protocol";
import { detectDomBlockSignal } from "./block-detector.js";
import { extractInteractiveDom, RefRegistry } from "./dom-mapper.js";
import { createHarvestState, harvestImages, type HarvestOptions } from "./image-harvester.js";
import { executeInteractionStep } from "./interaction-engine.js";
import { extractReadableMarkdown } from "./markdown-extractor.js";
import { collectPosts, createPostsState, type PostsOptions } from "./post-extractor.js";
import { installContentTelemetryBridge } from "./telemetry-bridge.js";
import { MeadowHudPill } from "../hud/hud-pill.js";

interface ContentGlobal extends Window {
  __meadowContentEngineLoaded__?: boolean;
}

(function bootstrapMeadowContentEngine() {
  const win = window as ContentGlobal;
  if (win.__meadowContentEngineLoaded__) {
    return;
  }
  win.__meadowContentEngineLoaded__ = true;

  const refs = new RefRegistry();
  const harvestState = createHarvestState();
  const postsState = createPostsState();
  let agentExecuting = false;
  let stepAbortController: AbortController | undefined;
  let blockClearedForCurrentDocument = false;

  // 1. Install Xray console/error telemetry bridge immediately at document_start
  installContentTelemetryBridge(document, window, {
    isAgentExecuting: () => agentExecuting,
    onConsoleBatch: (entries) => {
      void browser.runtime
        .sendMessage({
          type: "content.console_batch",
          entries
        })
        .catch(() => {});
    },
    onUserActivity: (payload) => {
      void browser.runtime
        .sendMessage({
          type: "content.user_activity",
          payload
        })
        .catch(() => {});
    }
  });

  // 2. Closed-Shadow-DOM HUD Pill (strictly de-escalation only)
  const hud = new MeadowHudPill(document, {
    onTakeOver: () => {
      stepAbortController?.abort();
      hud.update({ controlState: "USER_PAUSED", statusDetail: undefined });
      void browser.runtime
        .sendMessage({
          type: "content.user_pause_agent"
        })
        .catch(() => {});
    },
    onHighlightTab: () => {
      hud.update({ userHighlighted: true });
      void browser.runtime
        .sendMessage({
          type: "content.user_highlight_tab"
        })
        .catch(() => {});
    }
  });

  // Only TRUSTED physical Escape keypresses pause an active agent batch
  window.addEventListener(
    "keydown",
    (ev) => {
      if (!ev.isTrusted) return;
      if (ev.key === "Escape" && hud.getControlState() === "AGENT_ACTIVE") {
        stepAbortController?.abort();
        hud.update({ controlState: "USER_PAUSED", statusDetail: "Paused via Escape key" });
        void browser.runtime
          .sendMessage({
            type: "content.user_pause_agent"
          })
          .catch(() => {});
      }
    },
    { capture: true }
  );

  const mountWhenBodyReady = () => {
    hud.mount();
    void browser.runtime
      .sendMessage({ type: "content.request_initial_state" })
      .then((res: unknown) => {
        if (res && typeof res === "object" && "controlState" in res) {
          const stateObj = res as {
            controlState: TabControlState;
            handoffReason?: string;
            userHighlighted?: boolean;
            blockCleared?: boolean;
            spaceLabel?: string;
            spaceColor?: string;
          };
          if (stateObj.blockCleared) {
            blockClearedForCurrentDocument = true;
          }
          const { blockCleared: _blockCleared, ...hudState } = stateObj;
          hud.update(hudState);
        }
      })
      .catch(() => {});
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountWhenBodyReady, { once: true });
  } else {
    mountWhenBodyReady();
  }

  browser.runtime.onMessage.addListener((rawMsg: unknown) => {
    if (!rawMsg || typeof rawMsg !== "object" || !("type" in rawMsg)) {
      return undefined;
    }
    const msg = rawMsg as { type: string; [key: string]: unknown };

    switch (msg.type) {
      case "content.ping":
        return Promise.resolve({ ok: true });

      case "content.check_block":
        if (blockClearedForCurrentDocument) {
          return Promise.resolve({ blockDetected: null });
        }
        return Promise.resolve({ blockDetected: detectDomBlockSignal(document) });

      case "content.mark_block_cleared":
        blockClearedForCurrentDocument = Boolean(msg.cleared ?? true);
        return Promise.resolve({ ok: true });

      case "content.cancel_step":
        stepAbortController?.abort();
        return Promise.resolve({ ok: true });

      case "content.set_hud_hidden":
        hud.setTemporarilyHidden(Boolean(msg.hidden));
        return Promise.resolve({ ok: true });

      case "content.sync_state":
        if (msg.controlState === "USER_PAUSED" || msg.controlState === "HANDOFF_WAITING") {
          stepAbortController?.abort();
        }
        if (typeof msg.blockCleared === "boolean") {
          blockClearedForCurrentDocument = msg.blockCleared;
        }
        hud.update({
          controlState: (msg.controlState as TabControlState) ?? "CO_BROWSING",
          handoffReason: msg.handoffReason as string | undefined,
          userHighlighted: msg.userHighlighted as boolean | undefined,
          statusDetail: msg.statusDetail as string | undefined
        });
        return Promise.resolve({ ok: true });

      case "content.observe": {
        const tabId = (msg.tabId as number | undefined) ?? 0;
        const include = (msg.include as ObserveIncludeSlice[] | undefined) ?? ["dom", "markdown"];
        const selector = msg.selector as string | undefined;
        const domOffset = (msg.domOffset as number | undefined) ?? 0;
        const maxChars = (msg.maxChars as number | undefined) ?? 24000;
        const compact = Boolean(msg.compact);

        const blockDetected = blockClearedForCurrentDocument
          ? undefined
          : (detectDomBlockSignal(document) ?? undefined);
        const dom = include.includes("dom")
          ? extractInteractiveDom(document, window, refs, {
              tabId,
              selector,
              offset: domOffset,
              compact,
              viewportOnly: Boolean(msg.viewportOnly),
              find: msg.find as string | undefined,
              maxElements: msg.maxElements as number | undefined
            })
          : undefined;
        const markdown = include.includes("markdown")
          ? extractReadableMarkdown(document, window.location.href, maxChars, selector, window)
          : undefined;

        return Promise.resolve({
          dom,
          markdown,
          blockDetected,
          viewport: {
            width: window.innerWidth || 1280,
            height: window.innerHeight || 720
          }
        });
      }

      case "content.harvest_images": {
        const options = msg.options as HarvestOptions;
        if (!blockClearedForCurrentDocument && detectDomBlockSignal(document)?.detected) {
          return Promise.resolve({ images: [], scrolledPages: 0, reachedEnd: false, seenTotal: 0 });
        }
        const scrolling = options.scrollPages > 0;
        if (scrolling) {
          agentExecuting = true;
          hud.update({ controlState: "AGENT_ACTIVE", statusDetail: "Collecting images…" });
        }
        stepAbortController = new AbortController();
        return harvestImages(document, window, harvestState, options, stepAbortController.signal).finally(
          () => {
            agentExecuting = false;
            stepAbortController = undefined;
          }
        );
      }

      case "content.fetch_image": {
        // Fetched here, in the page's own container and with its cookies, so the request is one
        // the page could have made itself. Only image responses within the size cap are returned.
        const url = String(msg.url ?? "");
        const maxBytes = Number(msg.maxBytes) || 0;
        const abort = new AbortController();
        const timer = window.setTimeout(() => abort.abort(), 20_000);
        return fetch(url, { credentials: "include", cache: "force-cache", signal: abort.signal })
          .then(async (res) => {
            if (!res.ok) return { ok: false, reason: `the site answered ${res.status}` };
            const declared = Number(res.headers.get("content-length") ?? 0);
            if (declared > maxBytes) return { ok: false, reason: "the file is too large to save" };
            const blob = await res.blob();
            if (blob.size > maxBytes) return { ok: false, reason: "the file is too large to save" };
            if (!blob.type.startsWith("image/")) return { ok: false, reason: "the address did not return a picture" };
            const dataUrl = await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result));
              reader.onerror = () => reject(new Error("could not read the picture"));
              reader.readAsDataURL(blob);
            });
            return { ok: true, finalUrl: res.url, mimeType: blob.type.slice(0, 64), dataBase64: dataUrl.slice(dataUrl.indexOf(",") + 1) };
          })
          .catch((err: unknown) => ({
            ok: false,
            reason: (err instanceof Error ? err.message : String(err)).slice(0, 200)
          }))
          .finally(() => window.clearTimeout(timer));
      }

      case "content.collect_posts": {
        const options = msg.options as PostsOptions;
        if (!blockClearedForCurrentDocument && detectDomBlockSignal(document)?.detected) {
          return Promise.resolve({ posts: [], scrolledPages: 0, reachedEnd: false, seenTotal: 0 });
        }
        if (options.scrollPages > 0) {
          agentExecuting = true;
          hud.update({ controlState: "AGENT_ACTIVE", statusDetail: "Reading the feed…" });
        }
        stepAbortController = new AbortController();
        return collectPosts(document, window, postsState, options, stepAbortController.signal).finally(() => {
          agentExecuting = false;
          stepAbortController = undefined;
        });
      }

      case "content.interact_step": {
        const action = msg.action as InteractAction;
        const blockBefore = blockClearedForCurrentDocument ? null : detectDomBlockSignal(document);
        if (blockBefore?.detected) {
          return Promise.resolve({
            ok: false,
            executed: false,
            blocked: blockBefore
          });
        }

        agentExecuting = true;
        stepAbortController = new AbortController();
        hud.update({
          controlState: "AGENT_ACTIVE",
          statusDetail: `Running ${action.type}…`
        });

        return executeInteractionStep(document, window, refs, action, stepAbortController.signal, {
          allowEngagement: msg.allowEngagement === true
        })
          .then((outcome) => {
            const blockAfter = blockClearedForCurrentDocument
              ? undefined
              : (detectDomBlockSignal(document) ?? undefined);
            return {
              ok: true,
              executed: true,
              detail: outcome.detail,
              blocked: blockAfter
            };
          })
          .finally(() => {
            agentExecuting = false;
            stepAbortController = undefined;
          });
      }

      default:
        return undefined;
    }
  });
})();
