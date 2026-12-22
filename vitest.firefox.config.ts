import { defineConfig } from "vitest/config";
import path from "node:path";

// Real-Firefox end-to-end suite: starts a headless Firefox on a throwaway profile, loads a test
// build of the extension, and drives it through a meadowd of its own. Run with `npm run test:firefox`.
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
    include: ["tests-firefox/**/*.e2e.test.ts"],
    environment: "node",
    fileParallelism: false,
    testTimeout: 90_000,
    hookTimeout: 120_000
  }
});
