// The winner moment (CLB-112) on the TV in a real browser: the winning five (the server's best-five
// cards) lift and the rest dim, a gold banner says who won what with which hand, and a gold pill per
// winner flies from the pot to their seat, whose chips box flashes a gold ring as it lands. Covers a
// single winner, a split pot, a win by folds, the reduced-motion path, and the pause before the next deal.
// Deals are fixed with the server's seeded shuffle; three phones check and call every hand down.
import { mkdirSync } from "node:fs";
import { expect, test, type Browser, type Page } from "@playwright/test";
import type { CardView, HandResultView, LegalActionView, PlayerAction, TableView } from "@clubhouse/server/protocol";
import { ScriptedPhone, ownNetwork } from "../helpers/client";
import { startSeededServer, type SeededServer } from "../helpers/seeded-server";

test.setTimeout(90_000);
const screenshots = "screenshots";
mkdirSync(screenshots, { recursive: true });

/** Hand 1 checked down by Ada, Bob and Cy: one winner, with two pair, tens and sixes. */
const SINGLE_SEED = 3;
/** Hand 1 checked down: two players tie with two pair, queens and threes, and split the pot; the third loses. */
const SPLIT_SEED = 8;
/** Long enough that the moment is never cut short by the next deal while a test looks at it. */
const SLOW_NEXT_HAND = 20_000;

const NAMES = ["Ada", "Bob", "Cy"];

async function setUp(browser: Browser, seed: number, opts: { nextHandDelayMs?: number; css?: string } = {}) {
  const server: SeededServer = await startSeededServer(seed, opts.nextHandDelayMs === undefined ? {} : { nextHandDelayMs: opts.nextHandDelayMs });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, extraHTTPHeaders: ownNetwork() });
  const tv = await context.newPage();
  await tv.goto(`${server.url}/`);
  if (opts.css) await tv.addStyleTag({ content: opts.css });
  await tv.getByTestId("create-room").click();
  const code = ((await tv.getByTestId("room-code").textContent()) ?? "").trim();
  const phones: ScriptedPhone[] = [];
  for (const name of NAMES) phones.push(await ScriptedPhone.join(code, name, server.url));
  await expect(tv.getByTestId("player")).toHaveCount(NAMES.length);
  const stack = tv.getByTestId("setting-stack");
  await stack.fill("1000");
  await stack.blur();
  await phones[0]!.waitFor(() => phones[0]!.lobby?.settings.startingStack === 1000, "the stack setting");
  await tv.getByTestId("start").click();
  await expect(tv.getByTestId("game")).toBeVisible();
  const observer = phones[0]!;
  await observer.waitFor(() => observer.playerView !== null, "the first deal");
  const view = (): TableView => observer.playerView!.view.table;
  const result = (): HandResultView => observer.handResult!.result;
  const nameOf = (id: string) => phones.find((p) => p.playerId === id)!.nickname;
  return {
    tv,
    phones,
    observer,
    view,
    result,
    nameOf,
    close: async () => {
      for (const p of phones) p.close();
      await context.close();
      await server.close();
    },
  };
}

const find = (legal: readonly LegalActionView[], type: LegalActionView["type"]) => legal.some((a) => a.type === type);
const checkDown = (legal: readonly LegalActionView[]): PlayerAction => (find(legal, "check") ? { type: "check" } : { type: "call" });

/** Let whoever's turn it is act with `policy` until hand 1 is over and its result is in. */
async function playHand1(phones: ScriptedPhone[], policy: (legal: readonly LegalActionView[]) => PlayerAction) {
  const observer = phones[0]!;
  const ready = () => phones.find((p) => (p.playerView?.view.legalActions.length ?? 0) > 0);
  const over = () => observer.handResult?.result.handNumber === 1;
  for (let step = 0; step < 40 && !over(); step++) {
    for (let waited = 0; !over() && ready() === undefined; waited += 20) {
      if (waited > 10_000) throw new Error("Timed out waiting for someone to act");
      await new Promise((r) => setTimeout(r, 20));
    }
    if (over()) break;
    const phone = ready()!;
    await phone.act(policy(phone.playerView!.view.legalActions));
  }
  await observer.waitFor(over, "hand 1's result");
}

const chips = (n: number) => n.toLocaleString("en-US");
const key = (c: CardView) => `${c.rank}:${c.suit}`;
const GOLD = "rgb(245, 197, 66)";

/** Every card on the board and in the shown hands, with whether it lifts or dims. */
const shownCards = (tv: Page) =>
  tv.locator('[data-testid="board-card"], [data-testid="seat-hole-card"]').evaluateAll((els) =>
    els.map((el) => ({ card: el.getAttribute("data-card")!, win: el.getAttribute("data-win") })),
  );

/** The winning five (from the server's best-five cards of every winner) lift; every other shown card dims. */
async function expectLiftAndDim(tv: Page, result: HandResultView) {
  const winners = new Set(result.winners.map((w) => w.playerId));
  const five = new Set(result.revealed.filter((r) => winners.has(r.playerId)).flatMap((r) => r.cards.map(key)));
  const cards = await shownCards(tv);
  expect(cards.length).toBe(5 + 2 * result.revealed.length);
  for (const c of cards) expect(c.win, `card ${c.card}`).toBe(five.has(c.card) ? "lift" : "dim");
  // The lifted cards are each of the winning five, once on the board or in a hand.
  expect(new Set(cards.filter((c) => c.win === "lift").map((c) => c.card))).toEqual(five);
}

/** The final look of a lifted and a dimmed card: 14px up with a 3px gold edge; faces at 35%. */
async function expectLiftStyles(tv: Page) {
  const lifted = await tv.locator('[data-win="lift"]').evaluateAll((els) => els.map((el) => ({ translate: getComputedStyle(el).translate, shadow: getComputedStyle(el).boxShadow })));
  expect(lifted.length).toBeGreaterThanOrEqual(5);
  for (const l of lifted) {
    expect(l.translate).toBe("0px -14px");
    expect(l.shadow).toContain(`${GOLD} 0px 0px 0px 3px`);
  }
  const dimmed = await tv.locator('[data-win="dim"] > .fx-face:not(.fx-back)').evaluateAll((els) => els.map((el) => getComputedStyle(el).opacity));
  expect(dimmed.length).toBeGreaterThan(0);
  for (const o of dimmed) expect(o).toBe("0.35");
}

/** The banner's lines, as the TV shows them. */
const bannerLines = (tv: Page) => tv.getByTestId("win-line").allInnerTexts();

/** Each seat's chips box shows exactly the server's stack. */
async function expectStacksRight(tv: Page, v: TableView) {
  for (const p of v.players) {
    await expect(tv.locator(`[data-testid="seat"][data-player="${p.id}"] [data-testid="seat-stack"]`)).toHaveText(String(p.stack));
  }
  await expect(tv.locator('[data-testid="seat-stack"][data-held="true"]')).toHaveCount(0);
}

/**
 * Freeze each flying pill just before it lands and check it is over its winner's chips box. Then let
 * the animations run on.
 */
async function expectPillsLandOnWinners(tv: Page, winners: readonly string[]) {
  const landings = await tv.evaluate((ids) => {
    const out: { id: string; dx: number; dy: number; width: number }[] = [];
    for (const id of ids) {
      const pill = document.querySelector(`[data-testid="win-pill"][data-player="${id}"]`) as HTMLElement;
      const anim = pill.getAnimations()[0]!;
      const timing = anim.effect!.getComputedTiming();
      anim.pause();
      anim.currentTime = Number(timing.delay) + Number(timing.duration) - 1;
      const p = pill.getBoundingClientRect();
      const box = document.querySelector(`[data-testid="seat"][data-player="${id}"] [data-testid="seat-chips"]`)!.getBoundingClientRect();
      out.push({ id, dx: p.left + p.width / 2 - (box.left + box.width / 2), dy: p.top + p.height / 2 - (box.top + box.height / 2), width: box.width });
      anim.play();
    }
    return out;
  }, winners);
  expect(landings.map((l) => l.id)).toEqual(winners);
  for (const l of landings) {
    // Over the middle of the winner's chips box (the box is 240 wide and 52 tall at 1920x1080).
    expect(Math.abs(l.dx), `pill for ${l.id} lands across`).toBeLessThan(30);
    expect(Math.abs(l.dy), `pill for ${l.id} lands down`).toBeLessThan(15);
  }
}

/** Wait until the banner has popped in and the pills are on their way (for a screenshot mid-moment). */
async function midFlight(tv: Page) {
  await tv.getByTestId("win-banner").evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  await tv.waitForTimeout(1_200);
}

const animationOf = (tv: Page, selector: string) => tv.locator(selector).evaluateAll((els) => els.map((el) => getComputedStyle(el).animationName));
const animationsDone = (tv: Page) => tv.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)).then(() => undefined));

test.describe("with motion", () => {
  test.use({ reducedMotion: "no-preference" });

  test("a single winner: the five lift, the banner names the hand, the pot flies to their seat and the chips match", async ({ browser }) => {
    // A longer flight (the timing comes from this one variable), so the test can look at it mid-way.
    const t = await setUp(browser, SINGLE_SEED, { nextHandDelayMs: SLOW_NEXT_HAND, css: ":root { --fx-win-fly: 3s; }" });
    try {
      await playHand1(t.phones, checkDown);
      const result = t.result();
      expect(result.endedBy).toBe("showdown");
      expect(result.winners).toHaveLength(1);
      const winner = result.winners[0]!;

      // The banner: "NAME wins AMOUNT · HAND", popping in (0.6 to 1.06 to 1).
      await expect(t.tv.getByTestId("win-banner")).toBeVisible();
      expect(await bannerLines(t.tv)).toEqual([`${t.nameOf(winner.playerId)} wins ${chips(winner.amount)} · Two pair, tens and sixes`]);
      expect(await animationOf(t.tv, '[data-testid="win-banner"]')).toEqual(["fx-win-banner"]);

      // The server's best five lift and the rest dim, with their effects playing.
      await expectLiftAndDim(t.tv, result);
      expect(new Set((await animationOf(t.tv, '[data-win="lift"]')).flatMap((a) => a.split(", ")))).toContain("fx-win-lift");

      // One gold pill flies from the pot; until it lands, the winner's box shows their stack before the win.
      await expect(t.tv.getByTestId("win-pill")).toHaveCount(1);
      await expect(t.tv.getByTestId("win-pill")).toHaveAttribute("data-player", winner.playerId);
      await expect(t.tv.getByTestId("win-pill")).toHaveText(chips(winner.amount));
      expect(await t.tv.getByTestId("win-pill").evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(GOLD);
      const finalStack = t.view().players.find((p) => p.id === winner.playerId)!.stack;
      const winnerStack = t.tv.locator(`[data-testid="seat"][data-player="${winner.playerId}"] [data-testid="seat-stack"]`);
      await expect(winnerStack).toHaveText(String(finalStack - winner.amount));
      await expect(winnerStack).toHaveAttribute("data-held", "true");
      // The winner's chips box rings gold as the pill lands: its ring starts when the flight ends.
      const winnerChips = t.tv.locator(`[data-testid="seat"][data-player="${winner.playerId}"] [data-testid="seat-chips"]`);
      expect(await animationOf(t.tv, `[data-testid="seat"][data-player="${winner.playerId}"] [data-testid="seat-chips"]`)).toEqual(["fx-ring"]);
      const order = await t.tv.evaluate((id) => {
        const delay = (el: Element | null) => Number((el as HTMLElement).getAnimations()[0]!.effect!.getComputedTiming().delay);
        const end = (el: Element | null) => {
          const tm = (el as HTMLElement).getAnimations()[0]!.effect!.getComputedTiming();
          return Number(tm.delay) + Number(tm.duration);
        };
        const pill = document.querySelector('[data-testid="win-pill"]');
        const banner = document.querySelector('[data-testid="win-banner"]');
        const chipsBox = document.querySelector(`[data-testid="seat"][data-player="${id}"] [data-testid="seat-chips"]`);
        const lift = (document.querySelector('[data-win="lift"]') as HTMLElement).getAnimations().find((a) => (a as CSSAnimation).animationName === "fx-win-lift")!;
        return { lift: Number(lift.effect!.getComputedTiming().delay), banner: delay(banner), fly: delay(pill), flyEnd: end(pill), ring: delay(chipsBox) };
      }, winner.playerId);
      expect(order.lift).toBeLessThan(order.banner);
      expect(order.banner).toBeLessThan(order.fly);
      expect(order.ring).toBe(order.flyEnd);
      await midFlight(t.tv);
      await t.tv.screenshot({ path: `${screenshots}/winner-1-single-flying-1920x1080.png` });

      // The pill lands on the winner's seat.
      await expectPillsLandOnWinners(t.tv, [winner.playerId]);

      // Once it lands it's gone and every seat shows the server's chips.
      await expect(t.tv.getByTestId("win-pill")).toHaveCount(0, { timeout: 10_000 });
      await expectStacksRight(t.tv, t.view());
      await animationsDone(t.tv);
      await expect(winnerChips).toBeVisible();
      await expectLiftStyles(t.tv);
      await expect(t.tv.getByTestId("win-banner")).toBeVisible();
      await t.tv.screenshot({ path: `${screenshots}/winner-2-single-landed-1920x1080.png` });

      // A reload shows the final state at once: nothing replays.
      await t.tv.reload();
      await expect(t.tv.getByTestId("win-banner")).toBeVisible();
      expect(await bannerLines(t.tv)).toEqual([`${t.nameOf(winner.playerId)} wins ${chips(winner.amount)} · Two pair, tens and sixes`]);
      await expect(t.tv.getByTestId("win-pill")).toHaveCount(0);
      await expect(t.tv.locator(".win-fx, .fx-ring")).toHaveCount(0);
      await expectLiftAndDim(t.tv, result);
      await expectStacksRight(t.tv, t.view());
    } finally {
      await t.close();
    }
  });

  test("a split pot: one banner line per winner, one pill to each winner's seat, both hands' five lift", async ({ browser }) => {
    const t = await setUp(browser, SPLIT_SEED, { nextHandDelayMs: SLOW_NEXT_HAND, css: ":root { --fx-win-fly: 3s; }" });
    try {
      await playHand1(t.phones, checkDown);
      const result = t.result();
      expect(result.endedBy).toBe("showdown");
      expect(result.winners).toHaveLength(2);
      await expect(t.tv.getByTestId("win-banner")).toHaveAttribute("data-lines", "2");
      expect(await bannerLines(t.tv)).toEqual(result.winners.map((w) => `${t.nameOf(w.playerId)} wins ${chips(w.amount)} · Two pair, queens and threes`));
      await expectLiftAndDim(t.tv, result);
      // The loser's shown hand dims entirely.
      const loser = result.revealed.find((r) => !result.winners.some((w) => w.playerId === r.playerId))!;
      expect(await t.tv.locator(`[data-testid="seat"][data-player="${loser.playerId}"] [data-testid="seat-hole-card"]`).evaluateAll((els) => els.map((el) => el.getAttribute("data-win")))).toEqual(["dim", "dim"]);

      // The pot splits into one pill per winner, each with that winner's share.
      await expect(t.tv.getByTestId("win-pill")).toHaveCount(2);
      for (const w of result.winners) {
        await expect(t.tv.locator(`[data-testid="win-pill"][data-player="${w.playerId}"]`)).toHaveText(chips(w.amount));
      }
      await midFlight(t.tv);
      await t.tv.screenshot({ path: `${screenshots}/winner-3-split-flying-1920x1080.png` });
      await expectPillsLandOnWinners(t.tv, result.winners.map((w) => w.playerId));
      await expect(t.tv.getByTestId("win-pill")).toHaveCount(0, { timeout: 10_000 });
      await expectStacksRight(t.tv, t.view());
      await animationsDone(t.tv);
      await expectLiftStyles(t.tv);
      await t.tv.screenshot({ path: `${screenshots}/winner-4-split-landed-1920x1080.png` });
    } finally {
      await t.close();
    }
  });

  test("a win by folds: the banner has no hand name, no card lifts or dims, and the pot flies to the winner", async ({ browser }) => {
    const t = await setUp(browser, SINGLE_SEED, { nextHandDelayMs: SLOW_NEXT_HAND, css: ":root { --fx-win-fly: 3s; }" });
    try {
      await playHand1(t.phones, () => ({ type: "fold" }));
      const result = t.result();
      expect(result.endedBy).toBe("fold");
      const winner = result.winners[0]!;
      await expect(t.tv.getByTestId("win-banner")).toBeVisible();
      expect(await bannerLines(t.tv)).toEqual([`${t.nameOf(winner.playerId)} wins ${chips(winner.amount)}`]);
      await expect(t.tv.locator("[data-win]")).toHaveCount(0);
      await expect(t.tv.locator(".win-lift, .win-dim")).toHaveCount(0);
      await expect(t.tv.getByTestId("win-pill")).toHaveCount(1);
      await expect(t.tv.getByTestId("win-pill")).toHaveAttribute("data-player", winner.playerId);
      await expectPillsLandOnWinners(t.tv, [winner.playerId]);
      await expect(t.tv.getByTestId("win-pill")).toHaveCount(0, { timeout: 10_000 });
      await expectStacksRight(t.tv, t.view());
      await t.tv.screenshot({ path: `${screenshots}/winner-5-folds-1920x1080.png` });
    } finally {
      await t.close();
    }
  });

  test("at its normal speed the moment takes about 3 seconds, and the next deal waits at least 3 seconds", async ({ browser }) => {
    // The server's own pause before the next deal (no test override).
    const t = await setUp(browser, SINGLE_SEED);
    try {
      await playHand1(t.phones, checkDown);
      const resultAt = Date.now();
      await expect(t.tv.getByTestId("win-banner")).toBeVisible();
      // Every step of the moment, from the result arriving: it is all over in about 3 seconds.
      const ends = await t.tv.evaluate(() =>
        document
          .getAnimations()
          .filter((a) => ["fx-win-lift", "fx-win-dim", "fx-win-banner", "fx-fly", "fx-ring"].includes((a as CSSAnimation).animationName))
          .map((a) => {
            const tm = a.effect!.getComputedTiming();
            return Number(tm.delay) + Number(tm.duration);
          }),
      );
      expect(ends.length).toBeGreaterThan(0);
      expect(Math.max(...ends)).toBeGreaterThanOrEqual(2_500);
      expect(Math.max(...ends)).toBeLessThanOrEqual(3_200);
      // It plays to the end before the next hand: the pill lands and the chips are the server's.
      await expect(t.tv.getByTestId("win-pill")).toHaveCount(0, { timeout: 3_500 });
      await expect(t.tv.getByTestId("hand-number")).toHaveText("Hand 1");
      await expectStacksRight(t.tv, t.view());
      await t.observer.waitFor(() => t.view().handNumber === 2, "hand 2", 15_000);
      expect(Date.now() - resultAt, "the pause before the next deal").toBeGreaterThanOrEqual(3_000);
    } finally {
      await t.close();
    }
  });
});

test("reduced motion: the final state shows at once, with nothing flying and the server's chips", async ({ browser }) => {
  // This spec runs with the config's reducedMotion: "reduce", like every other spec.
  const t = await setUp(browser, SINGLE_SEED, { nextHandDelayMs: SLOW_NEXT_HAND });
  try {
    await playHand1(t.phones, checkDown);
    const result = t.result();
    const winner = result.winners[0]!;
    await expect(t.tv.getByTestId("win-banner")).toBeVisible();
    expect(await bannerLines(t.tv)).toEqual([`${t.nameOf(winner.playerId)} wins ${chips(winner.amount)} · Two pair, tens and sixes`]);
    await expectLiftAndDim(t.tv, result);
    await expectLiftStyles(t.tv);
    // No pill, no held stack, nothing animating: the chips are the server's straight away.
    await expect(t.tv.getByTestId("win-pill")).toHaveCount(0);
    await expectStacksRight(t.tv, t.view());
    expect(await t.tv.evaluate(() => document.getAnimations().length), "no animation runs").toBe(0);
    expect(await animationOf(t.tv, '[data-testid="win-banner"]')).toEqual(["none"]);
    expect(await t.tv.getByTestId("win-banner").evaluate((el) => getComputedStyle(el).scale)).toBe("none");
    await t.tv.screenshot({ path: `${screenshots}/winner-6-reduced-motion-1920x1080.png` });
  } finally {
    await t.close();
  }
});
