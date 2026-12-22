import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

process.umask(0o022);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
// `npm run test:firefox` builds a throwaway variant (never `dist/`) whose background entry
// pre-seeds the daemon pairing, so a headless Firefox can connect without the Sidebar UI.
const outDirName = process.env.MEADOW_EXT_OUTDIR || "dist";
const e2ePairing = process.env.MEADOW_E2E_PAIRING;
if (e2ePairing && outDirName === "dist") {
  throw new Error("MEADOW_E2E_PAIRING must be combined with MEADOW_EXT_OUTDIR: release builds never embed a pairing token.");
}
const distDir = path.join(pkgRoot, outDirName);
const staticDir = path.join(pkgRoot, "static");

fs.rmSync(distDir, { recursive: true, force: true });
fs.cpSync(staticDir, distDir, { recursive: true });

const commonOptions = {
  bundle: true,
  format: "iife",
  target: ["firefox128"],
  sourcemap: false,
  minify: false, // Keep readable source for Mozilla AMO review transparency!
  charset: "utf8",
  logLevel: "info"
};

await Promise.all([
  esbuild.build({
    ...commonOptions,
    entryPoints: [
      path.join(pkgRoot, e2ePairing ? "src/background/index.e2e.ts" : "src/background/index.ts")
    ],
    ...(e2ePairing ? { define: { __MEADOW_E2E_PAIRING__: JSON.stringify(e2ePairing) } } : {}),
    outfile: path.join(distDir, "background.js")
  }),
  esbuild.build({
    ...commonOptions,
    entryPoints: [path.join(pkgRoot, "src/content/index.ts")],
    outfile: path.join(distDir, "content.js")
  }),
  esbuild.build({
    ...commonOptions,
    entryPoints: [path.join(pkgRoot, "src/sidebar/index.ts")],
    outfile: path.join(distDir, "sidebar/sidebar.js")
  })
]);
