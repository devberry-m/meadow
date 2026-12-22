import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@meadow-cobrowsing/protocol/node": path.resolve(__dirname, "packages/protocol/src/paths.ts"),
      "@meadow-cobrowsing/protocol/constants": path.resolve(__dirname, "packages/protocol/src/constants.ts"),
      "@meadow-cobrowsing/protocol": path.resolve(__dirname, "packages/protocol/src/index.ts"),
      "@meadow-cobrowsing/daemon": path.resolve(__dirname, "packages/daemon/src/index.ts"),
      "@meadow-cobrowsing/mcp": path.resolve(__dirname, "packages/mcp/src/index.ts")
    }
  },
  test: {
    include: ["tests/**/*.test.ts", "packages/**/*.test.ts"],
    environment: "node"
  }
});
