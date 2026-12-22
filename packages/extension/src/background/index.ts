import { MEADOW_SPACES } from "@meadow-cobrowsing/protocol";
import { type ExtensionBrowserApi, ExtensionController } from "./controller.js";

export type { ActivityFeedItem } from "./controller.js";

// One controller per space: the shared green "Meadow" container and the second, pink
// "Meadow Priv" container. Each pairs with its own meadowd and only ever touches its own tabs.
const api = browser as unknown as ExtensionBrowserApi;
for (const space of Object.values(MEADOW_SPACES)) {
  void new ExtensionController(api, space).init();
}
