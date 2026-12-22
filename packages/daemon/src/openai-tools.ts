import { zodToJsonSchema } from "zod-to-json-schema";
import { z } from "zod";
import {
  CollectRequestSchema,
  HandoffRequestSchema,
  ImagesRequestSchema,
  PostsRequestSchema,
  NavigateRequestSchema,
  ObserveRequestSchema
} from "@meadow-cobrowsing/protocol";

function toParametersSchema(schema: Parameters<typeof zodToJsonSchema>[0]): Record<string, unknown> {
  const generated = zodToJsonSchema(schema, { target: "openApi3" }) as Record<string, unknown>;
  const { $schema: _ignored, ...rest } = generated;
  return rest;
}

const FlatTabsSchema = z.object({
  action: z.enum(["list", "open", "focus", "close", "reload"]),
  tabId: z.number().int().optional(),
  url: z.string().max(4096).optional(),
  active: z.boolean().default(false)
});

const FlatInteractSchema = z.object({
  tabId: z.number().int().optional(),
  actions: z
    .array(
      z.object({
        type: z.enum([
          "click",
          "fill",
          "press",
          "hover",
          "scroll",
          "select",
          "wait",
          "key_hold",
          "pointer_drag",
          "capture_frames"
        ]),
        ref: z.string().max(64).optional(),
        selector: z.string().max(512).optional(),
        x: z.number().optional(),
        y: z.number().optional(),
        button: z.enum(["left", "middle", "right"]).optional(),
        doubleClick: z.boolean().optional(),
        text: z.string().max(8192).optional(),
        clearFirst: z.boolean().optional(),
        submit: z.boolean().optional(),
        key: z.string().max(64).optional(),
        modifiers: z.array(z.enum(["Alt", "Control", "Meta", "Shift"])).optional(),
        deltaX: z.number().optional(),
        deltaY: z.number().optional(),
        value: z.string().max(1024).optional(),
        durationMs: z.number().int().min(0).max(20000).optional(),
        fromX: z.number().optional(),
        fromY: z.number().optional(),
        toX: z.number().optional(),
        toY: z.number().optional(),
        steps: z.number().int().min(1).max(120).optional(),
        count: z.number().int().min(1).max(8).optional(),
        intervalMs: z.number().int().min(50).max(5000).optional(),
        format: z.enum(["jpeg", "png"]).optional(),
        quality: z.number().int().min(10).max(100).optional()
      })
    )
    .min(1)
    .max(40),
  captureAfter: z.boolean().default(false)
});

/**
 * OpenAI-compatible function-calling tool definitions without top-level `oneOf`/`anyOf`
 * union incompatibilities, backed at execution time by `@meadow-cobrowsing/protocol` Zod validation.
 */
export const OPENAI_TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "meadow_tabs",
      description:
        "Manage tabs strictly inside the isolated Firefox Meadow container (list, open, focus, close, reload).",
      parameters: toParametersSchema(FlatTabsSchema)
    }
  },
  {
    type: "function",
    function: {
      name: "meadow_navigate",
      description:
        "Navigate a Meadow container tab to an http(s) URL. Passively detects verification challenges and waits for human handoff when blocked.",
      parameters: toParametersSchema(NavigateRequestSchema)
    }
  },
  {
    type: "function",
    function: {
      name: "meadow_observe",
      description:
        "Observe a Meadow container tab: snapshot-scoped DOM element refs, readable markdown, CSS-1:1 screenshot, unread console/network errors, and trusted user notes.",
      parameters: toParametersSchema(ObserveRequestSchema)
    }
  },
  {
    type: "function",
    function: {
      name: "meadow_interact",
      description:
        "Execute batched UI or browser-game actions (click, fill, press, hover, scroll, select, wait, key_hold, pointer_drag, capture_frames) in a Meadow tab.",
      parameters: toParametersSchema(FlatInteractSchema)
    }
  },
  {
    type: "function",
    function: {
      name: "meadow_request_handoff",
      description:
        "Lock automated inputs, send a desktop notification to the user, and wait for the user to click 'Done, resume' in the Meadow Firefox Sidebar.",
      parameters: toParametersSchema(HandoffRequestSchema)
    }
  }
  ,
  {
    type: "function",
    function: {
      name: "meadow_images",
      description:
        "List the real pictures on a Meadow tab (optionally scrolling for more), each once, with ids, sizes, captions, post links and a labelled contact sheet.",
      parameters: toParametersSchema(ImagesRequestSchema)
    }
  },
  {
    type: "function",
    function: {
      name: "meadow_collect",
      description:
        "Add picture ids from meadow_images to a named collection (duplicates and reposts are refused), or list, remove from, or clear it. Writes a gallery page for the human.",
      parameters: toParametersSchema(CollectRequestSchema)
    }
  }
  ,
  {
    type: "function",
    function: {
      name: "meadow_posts",
      description:
        "Read a social feed (X/Twitter timeline, search, profile, replies; or any page of articles) as structured posts: author, time, text, counts, link. Optionally scrolls for more; each post is returned once.",
      parameters: toParametersSchema(PostsRequestSchema)
    }
  }
] as const;
