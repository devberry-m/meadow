import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findFirefoxForTests, startFirefoxHarness, type FirefoxHarness } from "./harness.js";

const firefox = findFirefoxForTests();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Two spaces in one Firefox: the shared green "Meadow" container and the second, pink
 * "Meadow Priv" container, each paired with its own daemon. Nothing of one may be visible or
 * controllable through the other.
 */
describe.skipIf(!firefox)("real Firefox: Meadow and Meadow Priv are separate spaces", () => {
  let h: FirefoxHarness;

  beforeAll(async () => {
    h = await startFirefoxHarness(firefox!, { priv: true });
  });

  afterAll(async () => {
    await h?.stop();
  });

  const shownLogin = async (client: NonNullable<FirefoxHarness["privClient"]>, tabId: number) => {
    const obs = await client.observe({ tabId, include: ["dom", "markdown"] });
    const text = JSON.stringify(obs.markdown ?? {});
    return /Stored login:[\s*_]*([^\s*_"\\]+)/.exec(text)?.[1];
  };

  it("pairs each container with its own daemon and creates the second one in pink", async () => {
    const main = await h.client.getStatus();
    const priv = await h.privClient!.getStatus();
    expect(main.space).toBe("meadow");
    expect(priv.space).toBe("priv");
    expect(main.extensionConnected && priv.extensionConnected).toBe(true);
    expect(priv.meadowCookieStoreId).toBeTruthy();
    expect(priv.meadowCookieStoreId).not.toBe(main.meadowCookieStoreId);

    // Firefox writes its container list lazily; wait for both identities to land on disk.
    const file = path.join(h.profileDir, "containers.json");
    let identities: Array<{ name?: string; color?: string; icon?: string }> = [];
    for (let i = 0; i < 60; i++) {
      try {
        identities = JSON.parse(fs.readFileSync(file, "utf8")).identities ?? [];
      } catch {
        identities = [];
      }
      if (identities.some((c) => c.name === "Meadow Priv") && identities.some((c) => c.name === "Meadow")) break;
      await sleep(500);
    }
    expect(identities.find((c) => c.name === "Meadow Priv")).toMatchObject({ color: "pink", icon: "fence" });
    expect(identities.find((c) => c.name === "Meadow")).toMatchObject({ color: "green", icon: "tree" });
  });

  it("keeps tabs, control and logins of one space out of the other", async () => {
    const mainTab = await h.open("cookie.html?set=green");
    const privNav = await h.privClient!.navigate({ url: `${h.baseUrl}/cookie.html`, active: true });
    const privTab = privNav.tab!.tabId;
    expect(privNav.tab!.cookieStoreId).toBe((await h.privClient!.getStatus()).meadowCookieStoreId);

    // Each daemon lists only its own container's tabs.
    const mainTabs = (await h.client.tabsCommand({ action: "list" })).tabs.map((t) => t.tabId);
    const privTabs = (await h.privClient!.tabsCommand({ action: "list" })).tabs.map((t) => t.tabId);
    expect(mainTabs).toContain(mainTab);
    expect(mainTabs).not.toContain(privTab);
    expect(privTabs).toContain(privTab);
    expect(privTabs).not.toContain(mainTab);
    expect((await h.client.getStatus()).tabs.some((t) => t.tabId === privTab)).toBe(false);

    // Logins do not cross: the second container never saw the cookie set in the shared one.
    expect(await shownLogin(h.client, mainTab)).toBe("green");
    expect(await shownLogin(h.privClient!, privTab)).toBe("(none)");
    await h.privClient!.navigate({ tabId: privTab, url: `${h.baseUrl}/cookie.html?set=pink` });
    await h.client.navigate({ tabId: mainTab, url: `${h.baseUrl}/cookie.html` });
    expect(await shownLogin(h.privClient!, privTab)).toBe("pink");
    expect(await shownLogin(h.client, mainTab)).toBe("green");

    // MEADOW_E2E_DUMP=<dir> saves what a tab of the second container looks like (pink "Meadow Priv" pill).
    if (process.env.MEADOW_E2E_DUMP) {
      const shot = await h.privClient!.observe({ tabId: privTab, include: ["screenshot"] });
      fs.writeFileSync(
        path.join(process.env.MEADOW_E2E_DUMP, "priv-tab.jpg"),
        Buffer.from(shot.screenshot!.dataBase64, "base64")
      );
    }

    // The shared daemon cannot read, screenshot, drive, navigate or close a tab of the second one…
    const refused = /not inside the isolated Meadow container/;
    await expect(h.client.observe({ tabId: privTab, include: ["dom"] })).rejects.toThrow(refused);
    await expect(h.client.observe({ tabId: privTab, include: ["screenshot"] })).rejects.toThrow(refused);
    await expect(h.client.images({ tabId: privTab })).rejects.toThrow(refused);
    await expect(
      h.client.interact({ tabId: privTab, actions: [{ type: "press", key: "Tab" }] })
    ).rejects.toThrow(refused);
    await expect(h.client.navigate({ tabId: privTab, url: `${h.baseUrl}/shop.html` })).rejects.toThrow(refused);
    await expect(h.client.tabsCommand({ action: "close", tabId: privTab })).rejects.toThrow(refused);
    // …and the second daemon is held to the same rule in the other direction.
    await expect(h.privClient!.observe({ tabId: mainTab, include: ["dom"] })).rejects.toThrow(
      /not inside the isolated Meadow Priv container/
    );

    // Closing a tab of the second container is not announced to the shared daemon, and the tab really was untouched.
    expect(await shownLogin(h.privClient!, privTab)).toBe("pink");
    await h.privClient!.tabsCommand({ action: "close", tabId: privTab });
    await sleep(500);
    expect((await h.privClient!.tabsCommand({ action: "list" })).tabs.map((t) => t.tabId)).not.toContain(privTab);
    expect((await h.client.tabsCommand({ action: "list" })).tabs.map((t) => t.tabId)).toContain(mainTab);
  });
});
