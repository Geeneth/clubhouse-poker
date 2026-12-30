// Card effects (CLB-109) in a real browser: the deal, the board flips and the showdown flips on the
// TV, and the hole-card flip on a phone. Every other spec runs with reduced motion (see
// playwright.config.ts); the first test here turns motion back on to check the effects run and end
// in the right place, and the second checks the reduced-motion path: cards are in place at once.
import { expect, test, type Browser, type Page } from "@playwright/test";
import { ScriptedPhone, ownNetwork } from "../helpers/client";

/** A real table page (the host), a real phone page for Ada, and scripted phones for Bob and Cy. */
async function setUp(browser: Browser) {
  const tvContext = await browser.newContext({ viewport: { width: 1920, height: 1080 }, extraHTTPHeaders: ownNetwork() });
  const tv = await tvContext.newPage();
  await tv.goto("/");
  await tv.getByTestId("create-room").click();
  const code = ((await tv.getByTestId("room-code").textContent()) ?? "").trim();

  const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, extraHTTPHeaders: ownNetwork() });
  const ada = await phoneContext.newPage();
  await ada.goto(`/play/?code=${code}`);
  await ada.getByTestId("join-nickname").fill("Ada");
  await ada.getByTestId("join").click();
  await expect(ada.getByTestId("my-name")).toHaveText("Ada");

  const bots = [await ScriptedPhone.join(code, "Bob"), await ScriptedPhone.join(code, "Cy")];
  await expect(tv.getByTestId("player")).toHaveCount(3);
  await tv.getByTestId("start").click();
  await expect(tv.getByTestId("game")).toBeVisible();
  const observer = bots[0]!;
  await observer.waitFor(() => observer.playerView !== null, "the first deal");
  const close = async () => {
    for (const bot of bots) bot.close();
    await tvContext.close();
    await phoneContext.close();
  };
  return { tv, ada, bots, observer, close };
}

/** Play until `until()`: Ada folds when it's her turn (tapping her phone), the bots check or call. */
async function drive(ada: Page, bots: ScriptedPhone[], observer: ScriptedPhone, until: () => boolean) {
  const table = () => observer.playerView!.view.table;
  const adaId = () => table().players.find((p) => p.nickname === "Ada")!.id;
  for (let step = 0; step < 40 && !until(); step++) {
    const bot = bots.find((b) => (b.playerView?.view.legalActions.length ?? 0) > 0);
    if (bot) {
      const legal = bot.playerView!.view.legalActions;
      const turn = bot.playerView!.view.table.turnId;
      await bot.act(legal.some((a) => a.type === "check") ? { type: "check" } : { type: "call" });
      await observer.waitFor(() => until() || table().turnId !== turn, "the next turn");
    } else if (table().toAct === adaId()) {
      const turn = table().turnId;
      await ada.getByTestId("act-fold").click();
      await observer.waitFor(() => until() || table().turnId !== turn, "Ada's fold");
    } else {
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  expect(until(), "the hand reached the wanted point").toBe(true);
}

/** Each matching element's class list, running animation's name and delay, opacity and transform. */
const styles = (page: Page, selector: string) =>
  page.locator(selector).evaluateAll((els) =>
    els.map((el) => {
      const s = getComputedStyle(el);
      return { classes: el.className, name: s.animationName, delay: s.animationDelay, opacity: s.opacity, transform: s.transform };
    }),
  );

/** Wait for every running animation on the page to end. */
const animationsDone = (page: Page) => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)).then(() => undefined));

/** Every card is face up: what is on top of it is its front face, and it is at rest. */
async function expectFaceUp(page: Page, testid: string, front: string, count: number) {
  await expect(page.getByTestId(testid)).toHaveCount(count);
  const faces = await page.getByTestId(testid).evaluateAll(
    (els, frontClass) =>
      els.map((el) => {
        const r = el.getBoundingClientRect();
        // A quarter of the way down: clear of the hand-name banner across a showdown hand.
        const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 4);
        return { front: top?.closest(`.${frontClass}`) !== null, transform: getComputedStyle(el).transform, text: el.textContent?.trim() ?? "" };
      }),
    front,
  );
  for (const face of faces) {
    expect(face.front, "front face on top").toBe(true);
    expect(face.transform).toBe("none");
    expect(face.text).not.toBe("");
  }
}

/** Every card back is at rest, in place and fully shown. */
async function expectBacksInPlace(page: Page, count: number) {
  const backs = await styles(page, '[data-testid="seat-card-back"]');
  expect(backs).toHaveLength(count);
  for (const back of backs) expect([back.transform, back.opacity]).toEqual(["none", "1"]);
}

test.describe("with motion", () => {
  test.use({ reducedMotion: "no-preference" });

  test("cards deal, flip and end face up; a reload mid-hand doesn't replay them", async ({ browser }) => {
    const { tv, ada, bots, observer, close } = await setUp(browser);
    try {
      const table = () => observer.playerView!.view.table;

      // The deal: every seat's two backs fly in, seat by seat from left of the button, 0.2s apart.
      const players = table().players;
      const start = players.findIndex((p) => p.id === table().button) + 1;
      const order = players.map((_, i) => players[(start + i) % players.length]!.id);
      for (const [k, id] of order.entries()) {
        const backs = await styles(tv, `[data-testid="seat"][data-player="${id}"] [data-testid="seat-card-back"]`);
        expect(backs.map((b) => [b.name, b.delay])).toEqual([
          ["fx-deal", `${(2 * k * 0.2).toFixed(1).replace(/\.0$/, "")}s`],
          ["fx-deal", `${((2 * k + 1) * 0.2).toFixed(1).replace(/\.0$/, "")}s`],
        ]);
      }
      // Ada's phone: her two cards flip face up together.
      const hole = await styles(ada, '[data-testid="hole-card"]');
      expect(hole.map((h) => [h.name, h.delay])).toEqual([["fx-flip", "0s"], ["fx-flip", "0s"]]);
      await animationsDone(tv);
      await animationsDone(ada);
      await expectBacksInPlace(tv, 6);
      await expectFaceUp(ada, "hole-card", "front", 2);

      // The flop: three cards slide down and flip 0.4s apart.
      await drive(ada, bots, observer, () => table().street === "flop");
      await expect(tv.getByTestId("board-card")).toHaveCount(3);
      expect((await styles(tv, '[data-testid="board-card"]')).map((c) => [c.name, c.delay])).toEqual([
        ["fx-drop-flip", "0s"],
        ["fx-drop-flip", "0.4s"],
        ["fx-drop-flip", "0.8s"],
      ]);
      await animationsDone(tv);
      await expectFaceUp(tv, "board-card", "card-front", 3);

      // The turn flips on its own, with no wait.
      await drive(ada, bots, observer, () => table().street === "turn");
      await expect(tv.getByTestId("board-card")).toHaveCount(4);
      expect((await styles(tv, '[data-testid="board-card"]'))[3]).toMatchObject({ name: "fx-drop-flip", delay: "0s" });
      await animationsDone(tv);
      await expectFaceUp(tv, "board-card", "card-front", 4);

      // Showdown: Bob's and Cy's hands flip face up, one seat after the other.
      await drive(ada, bots, observer, () => observer.handResult?.result.handNumber === 1);
      await expect(tv.locator('[data-testid="seat"][data-cards="faceUp"]')).toHaveCount(2);
      const shown = await styles(tv, '[data-testid="seat-hole-card"]');
      // The winner's cards also get the winner moment's lift (CLB-112) after their flip: compare the flip only.
      const first = (list: string) => list.split(", ")[0];
      expect(shown.map((c) => [first(c.name), first(c.delay)])).toEqual([
        ["fx-flip", "0s"],
        ["fx-flip", "0s"],
        ["fx-flip", "0.25s"],
        ["fx-flip", "0.25s"],
      ]);
      await animationsDone(tv);
      await expectFaceUp(tv, "board-card", "card-front", 5);
      await expectFaceUp(tv, "seat-hole-card", "hole-front", 4);

      // The next hand is dealt live again.
      await observer.waitFor(() => table().handNumber === 2, "hand 2", 15_000);
      await expect(tv.getByTestId("hand-number")).toHaveText("Hand 2");
      await expect(tv.locator('[data-testid="seat-card-back"].fx-deal')).toHaveCount(6);

      // Reloading mid-hand: the cards are just there, nothing replays.
      await tv.reload();
      await ada.reload();
      await expect(tv.getByTestId("hand-number")).toHaveText("Hand 2");
      await expect(ada.getByTestId("hole-card")).toHaveCount(2);
      await expect(tv.locator(".fx-deal, .fx-drop-flip, .fx-flip-in")).toHaveCount(0);
      await expect(ada.locator(".fx-flip-in")).toHaveCount(0);
      expect(await tv.evaluate(() => document.getAnimations().length)).toBe(0);
      expect(await ada.evaluate(() => document.getAnimations().length)).toBe(0);
      await expectBacksInPlace(tv, 6);
      await expectFaceUp(ada, "hole-card", "front", 2);
    } finally {
      await close();
    }
  });
});

test("reduced motion: cards appear in place at once, face up where they should be", async ({ browser }) => {
  // This spec runs with the config's reducedMotion: "reduce", like every other spec.
  const { tv, ada, bots, observer, close } = await setUp(browser);
  try {
    const table = () => observer.playerView!.view.table;
    const still = async (page: Page) => {
      expect(await page.evaluate(() => document.getAnimations().length), "no animation runs").toBe(0);
      for (const s of await styles(page, '[data-testid="seat-card-back"], [data-testid="board-card"], [data-testid="hole-card"], [data-testid="seat-hole-card"]')) {
        expect(s.name).toBe("none");
      }
    };
    // No waiting for anything: the moment the cards are there, they are at rest and face up.
    await expect(tv.getByTestId("seat-card-back")).toHaveCount(6);
    await still(tv);
    await expectBacksInPlace(tv, 6);
    await expect(ada.getByTestId("hole-card")).toHaveCount(2);
    await still(ada);
    await expectFaceUp(ada, "hole-card", "front", 2);

    await drive(ada, bots, observer, () => table().street === "flop");
    await expect(tv.getByTestId("board-card")).toHaveCount(3);
    await still(tv);
    await expectFaceUp(tv, "board-card", "card-front", 3);

    await drive(ada, bots, observer, () => observer.handResult?.result.handNumber === 1);
    await expect(tv.getByTestId("seat-hole-card")).toHaveCount(4);
    await still(tv);
    await expectFaceUp(tv, "board-card", "card-front", 5);
    await expectFaceUp(tv, "seat-hole-card", "hole-front", 4);
  } finally {
    await close();
  }
});
