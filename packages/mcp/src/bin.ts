#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { DaemonClient } from "@meadow-cobrowsing/daemon";
import { getMeadowSpaceId, readSpaceFlag } from "@meadow-cobrowsing/protocol/node";
import { createMeadowLiteMcpServer } from "./lite.js";
import { createMeadowMcpServer } from "./server.js";

/**
 * `meadow-mcp` serves the full tool set. `meadow-mcp --lite` (or MEADOW_MCP_PROFILE=lite) serves
 * a dozen small plain-text tools for local models; add `--no-images` (or MEADOW_MCP_IMAGES=0)
 * when the model cannot see pictures. `--space priv` (or MEADOW_SPACE=priv) makes every tool work in
 * the second container, "Meadow Priv", through that space's own daemon instead of the shared one.
 */
async function main(): Promise<void> {
  const configDir = process.env.MEADOW_CONFIG_DIR;
  const args = process.argv.slice(2);
  // Throws on an unknown name: a typo must not quietly land the agent in the shared container.
  process.env.MEADOW_SPACE = readSpaceFlag(args) ?? getMeadowSpaceId();
  const lite = args.includes("--lite") || process.env.MEADOW_MCP_PROFILE === "lite";
  const images = !args.includes("--no-images") && !/^(0|false|no|off)$/i.test(process.env.MEADOW_MCP_IMAGES ?? "");
  const getClient = () => DaemonClient.connectOrSpawn({ configDir });
  const server = lite ? createMeadowLiteMcpServer(getClient, { images }) : createMeadowMcpServer(getClient);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(
    `meadow-mcp fatal error: ${err instanceof Error ? err.message : String(err)}\n`
  );
  process.exit(1);
});
