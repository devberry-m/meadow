// Background entry for the real-Firefox end-to-end suite (`npm run test:firefox`) ONLY.
// scripts/build.mjs selects this file when MEADOW_E2E_PAIRING is set and refuses to write it
// into the release `dist/` folder; the shipped add-on is built from ./index.ts.
import { MEADOW_SPACES } from "@meadow-cobrowsing/protocol";
import { type ExtensionBrowserApi, ExtensionController } from "./controller.js";

declare const __MEADOW_E2E_PAIRING__: string;

interface Seed {
  host?: string;
  port: number;
  token: string;
}

void (async () => {
  // `priv` is optional: when present, the second container is paired with a second test daemon.
  const seed = JSON.parse(__MEADOW_E2E_PAIRING__) as Seed & { priv?: Seed };
  const stored = (s: Seed) => ({ host: s.host ?? "127.0.0.1", port: s.port, token: s.token, enabled: true });
  await browser.storage.local.set({
    meadowSettingsV1: stored(seed),
    ...(seed.priv ? { "meadowSettingsV1:priv": stored(seed.priv) } : {})
  });
  const api = browser as unknown as ExtensionBrowserApi;
  for (const space of Object.values(MEADOW_SPACES)) {
    await new ExtensionController(api, space).init();
  }
})();
