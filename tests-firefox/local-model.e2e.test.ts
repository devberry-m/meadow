import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMeadowLiteMcpServer, LITE_INSTRUCTIONS } from "@meadow-cobrowsing/mcp";
import { findFirefoxForTests, startFirefoxHarness, type FirefoxHarness } from "./harness.js";

/**
 * Opt-in trial: can a local model actually drive the lite tools?
 *
 *   MEADOW_E2E_LLM_URL=http://127.0.0.1:8080/v1 npm run test:firefox -- local-model
 *
 * Optional: MEADOW_E2E_LLM_MODEL (default "local"), MEADOW_E2E_LLM_VISION=0 for models without
 * vision, MEADOW_E2E_DUMP=<dir> to keep the full transcripts, MEADOW_E2E_LLM_ONLINE=1 to add a
 * real-site task, MEADOW_E2E_LLM_TASK="…" to run a task of your own (with -t "command line"). Talks to any OpenAI-compatible
 * chat-completions endpoint and, unless one of the last two is set, to fixture pages only.
 */
const llmUrl = process.env.MEADOW_E2E_LLM_URL;
const firefox = findFirefoxForTests();
const vision = process.env.MEADOW_E2E_LLM_VISION !== "0";

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: unknown;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

describe.skipIf(!llmUrl || !firefox)("a local model driving the lite tools in real Firefox", () => {
  let h: FirefoxHarness;
  let mcp: Client;
  let tools: Array<{ type: "function"; function: { name: string; description?: string; parameters: unknown } }>;
  const summary: string[] = [];

  beforeAll(async () => {
    h = await startFirefoxHarness(firefox!);
    const server = createMeadowLiteMcpServer(async () => h.client, { images: vision });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    mcp = new Client({ name: "local-model-trial", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);
    tools = (await mcp.listTools()).tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.inputSchema }
    }));
  });

  afterAll(async () => {
    console.log("LOCAL-MODEL TRIAL\n" + summary.join("\n"));
    await mcp?.close();
    await h?.stop();
  });

  async function runTask(name: string, task: string, maxSteps = 16) {
    const messages: ChatMessage[] = [
      { role: "system", content: `${LITE_INSTRUCTIONS}\nWork step by step with the tools. When the task is done, answer the human in one or two sentences.` },
      { role: "user", content: task }
    ];
    const calls: string[] = [];
    let promptTokens = 0;
    let completionTokens = 0;
    let answer = "";
    const started = Date.now();

    for (let step = 0; step < maxSteps; step++) {
      const res = await fetch(`${llmUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer local" },
        body: JSON.stringify({
          model: process.env.MEADOW_E2E_LLM_MODEL ?? "local",
          messages,
          tools,
          temperature: 0.2,
          max_tokens: 1200,
          reasoning_effort: "low"
        })
      });
      if (!res.ok) throw new Error(`LLM endpoint answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const body = (await res.json()) as {
        choices: Array<{ message: ChatMessage & { content: string | null } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      promptTokens = Math.max(promptTokens, body.usage?.prompt_tokens ?? 0);
      completionTokens += body.usage?.completion_tokens ?? 0;
      const message = body.choices[0]!.message;
      messages.push({ role: "assistant", content: message.content ?? "", tool_calls: message.tool_calls });
      if (!message.tool_calls || message.tool_calls.length === 0) {
        answer = String(message.content ?? "");
        break;
      }
      for (const call of message.tool_calls) {
        let args: Record<string, unknown> = {};
        let output: string;
        const images: Array<{ data: string; mimeType: string }> = [];
        try {
          args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
          const result = (await mcp.callTool({ name: call.function.name, arguments: args })) as {
            isError?: boolean;
            content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
          };
          output = result.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
          for (const c of result.content) if (c.type === "image") images.push({ data: c.data!, mimeType: c.mimeType! });
          if (process.env.MEADOW_E2E_DUMP) {
            fs.mkdirSync(process.env.MEADOW_E2E_DUMP, { recursive: true });
            images.forEach((image, n) =>
              fs.writeFileSync(
                `${process.env.MEADOW_E2E_DUMP}/${name}-${calls.length}-${call.function.name}-${n}.jpg`,
                Buffer.from(image.data, "base64")
              )
            );
          }
          calls.push(`${call.function.name}(${JSON.stringify(args)})${result.isError ? " → ERROR" : ""}`);
        } catch (err) {
          output = `Error: ${err instanceof Error ? err.message : String(err)}`;
          calls.push(`${call.function.name}(${call.function.arguments}) → REJECTED: ${output.slice(0, 160)}`);
        }
        messages.push({ role: "tool", tool_call_id: call.id, content: output });
        if (images.length > 0) {
          messages.push({
            role: "user",
            content: [
              { type: "text", text: "(image returned by the tool)" },
              ...images.map((i) => ({ type: "image_url", image_url: { url: `data:${i.mimeType};base64,${i.data}` } }))
            ]
          });
        }
      }
    }

    summary.push(
      `── ${name}: ${calls.length} tool calls, ${Math.round((Date.now() - started) / 1000)}s, context peaked at ${promptTokens} tokens, ${completionTokens} generated`,
      ...calls.map((c) => `   ${c.slice(0, 220)}`),
      `   ANSWER: ${answer.replace(/\s+/g, " ").slice(0, 300) || "(none: ran out of steps)"}`
    );
    if (process.env.MEADOW_E2E_DUMP) {
      fs.mkdirSync(process.env.MEADOW_E2E_DUMP, { recursive: true });
      const slim = JSON.stringify(messages, (key, value) => (key === "url" && typeof value === "string" && value.startsWith("data:") ? "data:…" : value), 1);
      fs.writeFileSync(`${process.env.MEADOW_E2E_DUMP}/transcript-${name}.json`, slim);
    }
    return { answer, calls };
  }

  it("fills in a search, presses buttons, and reports what the page says", async () => {
    const { answer } = await runTask(
      "shop",
      `Go to ${h.baseUrl}/shop.html. Search the shop for "red diamond". Then add the kite to the basket two times. Finally tell me exactly what the basket line on the page says.`
    );
    const page = await h.client.observe({ include: ["markdown"] });
    expect(page.markdown!.content).toContain("Results for: red diamond");
    expect(page.markdown!.content).toContain("Basket: 2 items");
    expect(answer).toMatch(/2 items/);
  }, 600_000);

  it("finds a fact deep in a long page without reading all of it", async () => {
    const { answer, calls } = await runTask(
      "read",
      `Open ${h.baseUrl}/shop.html. One paragraph on that page mentions a "legendary" kite. Which paragraph number is it?`
    );
    expect(answer).toMatch(/150/);
    expect(calls.length).toBeLessThanOrEqual(6);
  }, 600_000);

  it("collects different pictures from a feed until the goal is met", async () => {
    const { answer } = await runTask(
      "pictures",
      `Go to ${h.baseUrl}/feed.html?cross=1&total=14. I want 5 different pictures from this feed saved in a collection called kites. Any pictures will do. Tell me where the gallery is when you are done.`
    );
    const kept = await h.client.collect({ action: "list", collection: "kites" });
    expect(kept.count).toBeGreaterThanOrEqual(5);
    expect(answer).toMatch(/gallery\.html/);
  }, 600_000);

  // Needs the internet and a model that can see: MEADOW_E2E_LLM_ONLINE=1.
  it.skipIf(process.env.MEADOW_E2E_LLM_ONLINE !== "1" || !vision)(
    "picks pictures by what they show on a real site",
    async () => {
      const { answer } = await runTask(
        "wikipedia",
        "Open https://en.wikipedia.org/wiki/Red_kite. I want 4 different pictures that show a red kite flying in the air, " +
          'saved in a collection called "flying kites". Do not keep pictures of eggs, skulls, maps, or birds that are sitting. ' +
          "Tell me where the gallery is when you are done.",
        24
      );
      const kept = await h.client.collect({ action: "list", collection: "flying kites" });
      summary.push(
        ...(kept.items ?? []).map((i) => `   KEPT #${i.n} ${i.width}x${i.height} ${i.alt ?? ""} | ${i.context ?? ""} | ${i.src.slice(-60)}`)
      );
      if (process.env.MEADOW_E2E_DUMP && kept.galleryPath) {
        fs.copyFileSync(kept.galleryPath, `${process.env.MEADOW_E2E_DUMP}/flying-kites-gallery.html`);
      }
      expect(kept.count).toBeGreaterThanOrEqual(3);
      expect(answer).toMatch(/gallery\.html/);
    },
    900_000
  );

  // Try anything: MEADOW_E2E_LLM_TASK="Find 6 different … on …" (prints the tool calls and the answer).
  it.skipIf(!process.env.MEADOW_E2E_LLM_TASK)(
    "runs a task given on the command line",
    async () => {
      const { answer } = await runTask("custom", process.env.MEADOW_E2E_LLM_TASK!, 40);
      const { collections } = await h.client.collect({ action: "collections" });
      for (const c of collections ?? []) {
        const kept = await h.client.collect({ action: "list", collection: c.name });
        summary.push(
          `   COLLECTION "${c.name}" (${kept.count})`,
          ...(kept.items ?? []).map((i) => `   KEPT #${i.n} ${i.width}x${i.height} ${i.context ?? i.alt ?? ""} | ${i.src.slice(-70)}`)
        );
        if (process.env.MEADOW_E2E_DUMP && kept.galleryPath) {
          fs.copyFileSync(kept.galleryPath, `${process.env.MEADOW_E2E_DUMP}/gallery-${c.name.replace(/\W+/g, "-")}.html`);
        }
      }
      expect(answer).not.toBe("");
    },
    1_800_000
  );
});
