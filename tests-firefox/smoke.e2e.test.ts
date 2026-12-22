import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findFirefoxForTests, startFirefoxHarness, type FirefoxHarness } from "./harness.js";
import { decodePng } from "./png.js";

const firefox = findFirefoxForTests();

describe.skipIf(!firefox)("real Firefox: observe and interact", () => {
  let h: FirefoxHarness;

  beforeAll(async () => {
    h = await startFirefoxHarness(firefox!);
  });

  afterAll(async () => {
    await h?.stop();
  });

  it("reads untamperable media state, slider positions, and a screenshot from a live page", async () => {
    const tabId = await h.open("media.html");
    let obs = await h.client.observe({ tabId, include: ["dom", "screenshot"] });
    const byLabel = (label: string) => obs.dom!.elements.find((e) => e.label.startsWith(label))!;
    for (let i = 0; i < 20 && byLabel("Start").label !== "Start (playing)"; i++) {
      await new Promise((r) => setTimeout(r, 250));
      obs = await h.client.observe({ tabId, include: ["dom", "screenshot"] });
    }
    expect(byLabel("Start").label).toBe("Start (playing)");

    const video = byLabel("Canvas clip");
    // The page lies about `paused` and `muted`; Xray wrappers give the content script the truth.
    expect(video.media).toMatchObject({ paused: false, muted: true, loop: true });
    expect(byLabel("Seek slider").range).toEqual({ now: 63.5, min: 0, max: 212, text: "1:03 of 3:32" });
    expect(byLabel("Volume").range).toEqual({ now: 7, min: 0, max: 10 });
    expect(obs.screenshot?.dataBase64.length).toBeGreaterThan(1000);

    const res = await h.client.interact({
      tabId,
      actions: [{ type: "click", ref: byLabel("Start").ref }],
      captureAfter: false
    });
    expect(res.completedSteps).toBe(1);
    expect(res.tab.title).toBe("clicked");
  });

  it("keeps Meadow's own corner pill out of the screenshots it gives the agent", async () => {
    const tabId = await h.open("cookie.html");
    const obs = await h.client.observe({ tabId, include: ["screenshot"], screenshotFormat: "png" });
    const png = decodePng(Buffer.from(obs.screenshot!.dataBase64, "base64"));
    // The pill sits in the bottom-right corner of the page; on this plain page that corner is white.
    let darkest = 255;
    for (let y = png.height - 90; y < png.height - 10; y += 4) {
      for (let x = png.width - 260; x < png.width - 10; x += 4) {
        const at = (y * png.width + x) * png.channels;
        darkest = Math.min(darkest, png.pixels[at]!, png.pixels[at + 1]!, png.pixels[at + 2]!);
      }
    }
    expect(darkest).toBeGreaterThan(235);

    // …while the human still sees it: it is back the moment the capture is done.
    const after = await h.client.observe({ tabId, include: ["dom"] });
    expect(after.tab.controlState).toBe("CO_BROWSING");
  });
});
