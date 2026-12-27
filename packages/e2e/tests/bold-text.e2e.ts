// Real bold text across the site (CLB-107): on the TV (lobby and game) and on the phone (join and hand),
// every piece of text at weight 700 to 900 is drawn in a real bold or heavier face. Chrome reports the
// font it actually drew each element's text with; a regular face the browser only fakes bold for fails.
import { mkdirSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { ScriptedPhone, ownNetwork } from "../helpers/client";

test.setTimeout(60_000);
const screenshots = "screenshots";
mkdirSync(screenshots, { recursive: true });

/**
 * Every visible element at weight 700+ with its own letters or digits, and the face that drew most of
 * them (a suit symbol or emoji next to them comes from a symbol font, so only the main face counts).
 */
async function boldFaces(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  const count = await page.evaluate(() => {
    let n = 0;
    for (const el of Array.from(document.body.querySelectorAll("*"))) {
      el.removeAttribute("data-bold-check");
      const style = getComputedStyle(el);
      if (Number(style.fontWeight) < 700 || style.visibility === "hidden") continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const own = Array.from(el.childNodes).filter((c) => c.nodeType === Node.TEXT_NODE).map((c) => c.textContent ?? "").join("");
      if (!/[A-Za-z0-9]/.test(own)) continue;
      el.setAttribute("data-bold-check", String(n++));
    }
    return n;
  });
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    const { root } = await cdp.send("DOM.getDocument", { depth: -1 });
    const { nodeIds } = await cdp.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector: "[data-bold-check]" });
    expect(nodeIds.length).toBe(count);
    const faces: { text: string; face: string }[] = [];
    for (const nodeId of nodeIds) {
      const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
      const { outerHTML } = await cdp.send("DOM.getOuterHTML", { nodeId });
      const main = [...fonts].sort((a, b) => b.glyphCount - a.glyphCount)[0];
      faces.push({ text: outerHTML.slice(0, 80), face: main ? `${main.familyName} ${main.postScriptName ?? ""}` : "(none)" });
    }
    return faces;
  } finally {
    await cdp.detach();
  }
}

async function expectRealBold(page: Page, where: string) {
  const faces = await boldFaces(page);
  expect(faces.length, `${where}: some bold text to check`).toBeGreaterThan(0);
  const faked = faces.filter((f) => !/bold|black|heavy/i.test(f.face));
  expect(faked, `${where}: bold text drawn in a face with no real bold`).toEqual([]);
}

test("bold text on the TV and the phone is drawn in real bold faces", async ({ browser }) => {
  const tvContext = await browser.newContext({ viewport: { width: 1920, height: 1080 }, extraHTTPHeaders: ownNetwork() });
  const tv = await tvContext.newPage();
  await tv.goto("/");
  await tv.getByTestId("create-room").click();
  const code = ((await tv.getByTestId("room-code").textContent()) ?? "").trim();

  const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, extraHTTPHeaders: ownNetwork() });
  const phone = await phoneContext.newPage();
  await phone.goto(`/play/?code=${code}`);
  await phone.getByTestId("join-nickname").fill("Ada");
  await phone.screenshot({ path: `${screenshots}/bold-phone-join.png` });
  await expectRealBold(phone, "phone join");
  await phone.getByTestId("join").click();
  await expect(phone.getByTestId("my-name")).toHaveText("Ada");
  const bob = await ScriptedPhone.join(code, "Bob");
  await expect(tv.getByTestId("player")).toHaveCount(2);

  await tv.screenshot({ path: `${screenshots}/bold-tv-lobby.png` });
  await expectRealBold(tv, "TV lobby");

  await tv.getByTestId("start").click();
  await expect(tv.getByTestId("game")).toBeVisible();
  await expect(phone.getByTestId("hand")).toBeVisible();
  await expect(phone.getByTestId("hole-card")).toHaveCount(2);
  await expect(tv.getByTestId("seat-name")).toHaveCount(2);

  await tv.screenshot({ path: `${screenshots}/bold-tv-game.png` });
  await expectRealBold(tv, "TV game");
  await phone.screenshot({ path: `${screenshots}/bold-phone-hand.png` });
  await expectRealBold(phone, "phone hand");

  bob.close();
  await phoneContext.close();
  await tvContext.close();
});
