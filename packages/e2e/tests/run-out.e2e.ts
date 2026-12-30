// The all-in run-out on the TV (CLB-118) in a real browser. Hand 1: two players go all in preflop and the
// third folds, so the server runs the board out one street at a time (CLB-117). The TV slams an ALL IN
// banner in above the board, dims the folded seat, shows both hands face up from the start, and shakes,
// lifts and slowly flips each new board card; the showdown and the winner moment wait for the river's
// flip. No odds or percentages are shown. Covers the end state with motion and the reduced-motion path.
import { mkdirSync } from "node:fs";
import { expect, test, type Browser, type Page } from "@playwright/test";
import type { HandResultView, LegalActionView, PlayerAction } from "@clubhouse/server/protocol";
import { ScriptedPhone, ownNetwork } from "../helpers/client";
import { startSeededServer, type SeededServer } from "../helpers/seeded-server";

test.setTimeout(90_000);
const screenshots = "screenshots";
mkdirSync(screenshots, { recursive: true });

const SEED = 3;
/** Long enough that the next deal never comes while a test looks at the result. */
const SLOW_NEXT_HAND = 20_000;
const NAMES = ["Ada", "Bob", "Cy"];
/** Cy folds; Ada and Bob put their whole stacks in. */
const FOLDER = "Cy";
const PINK = "rgb(255, 102, 196)";

async function setUp(browser: Browser, motion: "reduce" | "no-preference") {
  const server: SeededServer = await startSeededServer(SEED, { nextHandDelayMs: SLOW_NEXT_HAND });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, extraHTTPHeaders: ownNetwork(), reducedMotion: motion });
  const tv = await context.newPage();
  await tv.goto(`${server.url}/`);
  await tv.getByTestId("create-room").click();
  const code = ((await tv.getByTestId("room-code").textContent()) ?? "").trim();
  const phones: ScriptedPhone[] = [];
  for (const name of NAMES) phones.push(await ScriptedPhone.join(code, name, server.url));
  await expect(tv.getByTestId("player")).toHaveCount(NAMES.length);
  await tv.getByTestId("start").click();
  await expect(tv.getByTestId("game")).toBeVisible();
  const observer = phones[0]!;
  await observer.waitFor(() => observer.playerView !== null, "the first deal");
  return {
    tv,
    phones,
    observer,
    idOf: (name: string) => phones.find((p) => p.nickname === name)!.playerId,
    close: async () => {
      for (const p of phones) p.close();
      await context.close();
      await server.close();
    },
  };
}

const has = (legal: readonly LegalActionView[], type: LegalActionView["type"]) => legal.some((a) => a.type === type);
const shove = (legal: readonly LegalActionView[]): PlayerAction => {
  const allIn = legal.find((a) => a.type === "allIn");
  if (allIn) return { type: "allIn" };
  return has(legal, "call") ? { type: "call" } : { type: "check" };
};

/** Play hand 1's preflop: Cy folds, Ada and Bob go all in. Then nobody can act and the run-out starts. */
async function goAllIn(phones: ScriptedPhone[]) {
  const ready = () => phones.find((p) => (p.playerView?.view.legalActions.length ?? 0) > 0 && p.playerView?.view.table.handNumber === 1);
  // A phone's table view has an (empty) run-out once it has started.
  const runningOut = () => phones.some((p) => p.playerView?.view.table.runOut != null);
  for (let step = 0; step < 10 && !runningOut(); step++) {
    let phone = ready();
    for (let waited = 0; phone === undefined && !runningOut() && waited < 3_000; waited += 20) {
      await new Promise((r) => setTimeout(r, 20));
      phone = ready();
    }
    if (phone === undefined) return;
    const legal = phone.playerView!.view.legalActions;
    await phone.act(phone.nickname === FOLDER ? { type: "fold" } : shove(legal));
  }
}

/** What the TV showed each time it changed, from the page itself: board cards, face-up hole cards, banners. */
interface Frame {
  readonly at: number;
  readonly board: number;
  readonly faceUp: number;
  readonly banner: boolean;
  readonly win: boolean;
}

/** Start recording what the TV shows every 10ms, from before the all-in. */
const record = (tv: Page) =>
  tv.evaluate(() => {
    const frames: Frame[] = [];
    (window as unknown as { runOutFrames: Frame[] }).runOutFrames = frames;
    let last = "";
    setInterval(() => {
      const frame = {
        at: performance.now(),
        board: document.querySelectorAll('[data-testid="board-card"]').length,
        faceUp: document.querySelectorAll('[data-testid="seat-hole-card"]').length,
        banner: document.querySelector('[data-testid="run-out-banner"]') !== null,
        win: document.querySelector('[data-testid="win-banner"]') !== null,
      };
      const key = JSON.stringify({ ...frame, at: 0 });
      if (key !== last) frames.push(frame);
      last = key;
    }, 10);
  });
const frames = (tv: Page): Promise<Frame[]> => tv.evaluate(() => (window as unknown as { runOutFrames: Frame[] }).runOutFrames);

/** The street-by-street arrival: the banner and both hands face up with no board, then 3, 4 and 5 cards, each a pause apart. */
function expectStreetByStreet(seen: readonly Frame[]) {
  const started = seen.findIndex((f) => f.banner);
  expect(started, "the run-out banner appears").toBeGreaterThanOrEqual(0);
  const runOut = seen.slice(started);
  // From the very start of the run-out both hands still in are face up, before any board card.
  expect(runOut[0]).toMatchObject({ board: 0, faceUp: 4, banner: true });
  expect(runOut.every((f) => f.faceUp === 4 && f.banner)).toBe(true);
  // The board arrives one street at a time, in order, never all at once.
  const boards = runOut.map((f) => f.board).filter((b, i, all) => i === 0 || all[i - 1] !== b);
  expect(boards).toEqual([0, 3, 4, 5]);
  const firstAt = (n: number) => runOut.find((f) => f.board === n)!.at;
  for (const [from, to] of [[0, 3], [3, 4], [4, 5]] as const) {
    expect(firstAt(to) - firstAt(from), `the pause between ${from} and ${to} board cards`).toBeGreaterThan(1_000);
  }
  // The result (the winner's banner) comes only with the river.
  expect(runOut.filter((f) => f.win).every((f) => f.board === 5)).toBe(true);
}

/** The ALL IN banner while the board runs out: pink, heavy, above the board. */
async function expectAllInBanner(tv: Page) {
  const banner = tv.getByTestId("run-out-banner");
  await expect(banner).toHaveText("ALL IN");
  await tv.evaluate(() => Promise.all(document.getAnimations().filter((a) => (a as CSSAnimation).animationName === "fx-slam").map((a) => a.finished)).then(() => undefined));
  const style = await banner.evaluate((el) => {
    const s = getComputedStyle(el);
    return { bg: s.backgroundColor, color: s.color, size: s.fontSize, weight: Number(s.fontWeight), spacing: parseFloat(s.letterSpacing), scale: s.scale, opacity: s.opacity };
  });
  expect(style.bg).toBe(PINK);
  expect(style.color).toBe("rgb(26, 11, 34)");
  expect(style.size).toBe("34px");
  expect(style.weight).toBeGreaterThanOrEqual(800);
  expect(style.spacing).toBeGreaterThan(0);
  expect(style.opacity).toBe("1");
  // The banner sits above the board, not over its cards.
  const bannerBox = (await banner.boundingBox())!;
  const boardBox = (await tv.getByTestId("board").boundingBox())!;
  expect(bannerBox.y + bannerBox.height).toBeLessThanOrEqual(boardBox.y + 1);
}

/** The end state, with or without motion: the gold banner in place of ALL IN, dimmed folded seat, both hands up, five cards, the result, and no odds. */
async function expectEndState(tv: Page, result: HandResultView, folder: string) {
  // The ALL IN banner has handed over to the gold winner banner (CLB-126): it is gone.
  const allIn = tv.getByTestId("run-out-banner");
  await expect(allIn).toHaveAttribute("data-handoff", "true");
  expect(await allIn.evaluate((el) => getComputedStyle(el).opacity)).toBe("0");

  // The folded seat is dimmed; the two still in aren't, and show their own cards (the server's).
  const seats = await tv.getByTestId("seat").evaluateAll((els) =>
    els.map((el) => ({ id: el.getAttribute("data-player"), dim: el.getAttribute("data-run-out-dim"), opacity: getComputedStyle(el).opacity })),
  );
  for (const s of seats) {
    if (s.id === folder) expect(s).toMatchObject({ dim: "true", opacity: "0.3" });
    else expect(s).toMatchObject({ dim: "false", opacity: "1" });
  }
  for (const hand of result.revealed) {
    const cards = await tv.locator(`[data-testid="seat"][data-player="${hand.playerId}"] [data-testid="seat-hole-card"]`).evaluateAll((els) => els.map((el) => el.getAttribute("data-card")));
    expect(cards).toEqual(hand.hole.map((c) => `${c.rank}:${c.suit}`));
  }
  await expect(tv.locator(`[data-testid="seat"][data-player="${folder}"] [data-testid="seat-hole-card"]`)).toHaveCount(0);
  await expect(tv.getByTestId("board-card")).toHaveCount(5);
  await expect(tv.getByTestId("win-banner")).toBeVisible();
  await expect(tv.getByTestId("seat-hand-name")).toHaveCount(result.revealed.length);
  // No odds or percentages anywhere on the TV.
  const text = await tv.locator("body").innerText();
  expect(text).not.toMatch(/%|odds|equity/i);
}

test.describe("with motion", () => {
  test("the banner slams in, the hands are up from the start, each street shakes and flips slowly, and the winner waits for the river", async ({ browser }) => {
    const t = await setUp(browser, "no-preference");
    try {
      await record(t.tv);
      // Catch the river's flip and the winner moment's start the moment the result shows.
      const timing = t.tv.evaluate(
        () =>
          new Promise<{ riverEnd: number; liftStart: number; bannerStart: number; bannerEnd: number; handoffStart: number; handoffEnd: number; riverAnim: string }>((resolve) => {
            const id = setInterval(async () => {
              const banner = document.querySelector('[data-testid="win-banner"]') as HTMLElement | null;
              if (banner === null) return;
              clearInterval(id);
              const cards = document.querySelectorAll('[data-testid="board-card"]');
              const river = cards[cards.length - 1] as HTMLElement;
              const riverAnim = river.getAnimations().find((a) => (a as CSSAnimation).animationName === "fx-runout-card")!;
              const bannerAnim = banner.getAnimations().find((a) => (a as CSSAnimation).animationName === "fx-win-banner")!;
              const lifted = document.querySelector('[data-win="lift"]') as HTMLElement;
              const liftAnim = lifted.getAnimations().find((a) => (a as CSSAnimation).animationName === "fx-win-lift")!;
              const allIn = document.querySelector('[data-testid="run-out-banner"]') as HTMLElement;
              const handoffAnim = allIn.getAnimations().find((a) => (a as CSSAnimation).animationName === "fx-handoff")!;
              await Promise.all([riverAnim.ready, bannerAnim.ready, liftAnim.ready, handoffAnim.ready]);
              const start = (a: Animation) => Number(a.startTime) + Number(a.effect!.getComputedTiming().delay);
              const end = (a: Animation) => start(a) + Number(a.effect!.getComputedTiming().duration);
              resolve({
                riverEnd: end(riverAnim),
                liftStart: start(liftAnim),
                bannerStart: start(bannerAnim),
                bannerEnd: end(bannerAnim),
                handoffStart: start(handoffAnim),
                handoffEnd: end(handoffAnim),
                riverAnim: (riverAnim as CSSAnimation).animationName,
              });
            }, 5);
          }),
      );
      await goAllIn(t.phones);

      // The run-out has started: the banner slams in (180% to 100%, fading in, 0.5s).
      const banner = t.tv.getByTestId("run-out-banner");
      await expect(banner).toBeVisible();
      const slam = await banner.evaluate((el) => ({ name: getComputedStyle(el).animationName, duration: getComputedStyle(el).animationDuration }));
      expect(slam).toEqual({ name: "fx-slam", duration: "0.5s" });
      // Its keyframes go from 180% and invisible to full size.
      const from = await t.tv.evaluate(() => {
        for (const sheet of Array.from(document.styleSheets)) {
          for (const rule of Array.from(sheet.cssRules)) {
            if (rule instanceof CSSKeyframesRule && rule.name === "fx-slam") {
              const first = rule.cssRules[0] as CSSKeyframeRule;
              return { scale: first.style.scale, opacity: first.style.opacity };
            }
          }
        }
        return null;
      });
      expect(from).toEqual({ scale: "1.8", opacity: "0" });
      await t.tv.screenshot({ path: `${screenshots}/run-out-1-start-1920x1080.png` });
      await expectAllInBanner(t.tv);

      // The flop: each card shakes, lifts and flips slowly (one second in all, the flip about 0.7s of it).
      await expect(t.tv.getByTestId("board-card")).toHaveCount(3);
      const flop = await t.tv.getByTestId("board-card").evaluateAll((els) => els.map((el) => getComputedStyle(el).animationName));
      expect(flop).toEqual(["fx-runout-card", "fx-runout-card", "fx-runout-card"]);
      await t.tv.waitForTimeout(150);
      await t.tv.screenshot({ path: `${screenshots}/run-out-2-flop-flipping-1920x1080.png` });

      const at = await timing;
      expect(at.riverAnim).toBe("fx-runout-card");
      // The winning five lift, and the gold banner pops in, only once the river's flip has finished.
      expect(at.liftStart).toBeGreaterThanOrEqual(at.riverEnd - 20);
      expect(at.bannerStart).toBeGreaterThan(at.riverEnd);
      // The handoff (CLB-126): ALL IN fades out (0.3s) as the gold banner starts to pop in, and is gone
      // before the gold banner is fully in.
      expect(Math.abs(at.handoffStart - at.bannerStart)).toBeLessThan(20);
      expect(at.handoffEnd - at.handoffStart).toBeCloseTo(300, -1);
      expect(at.handoffEnd).toBeLessThan(at.bannerEnd);

      await t.observer.waitFor(() => t.observer.handResult?.result.handNumber === 1, "hand 1's result");
      const result = t.observer.handResult!.result;
      expect(result.endedBy).toBe("showdown");
      await t.tv.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)).then(() => undefined));
      expectStreetByStreet(await frames(t.tv));
      await expectEndState(t.tv, result, t.idOf(FOLDER));
      await t.tv.screenshot({ path: `${screenshots}/run-out-3-end-1920x1080.png` });
    } finally {
      await t.close();
    }
  });
});

test("reduced motion: the streets still come one at a time, but every card and banner appears in place at once", async ({ browser }) => {
  const t = await setUp(browser, "reduce");
  try {
    await record(t.tv);
    // Count any animation that runs at all while the run-out plays.
    await t.tv.evaluate(() => {
      const w = window as unknown as { ranAnimations: string[] };
      w.ranAnimations = [];
      document.addEventListener("animationstart", (e) => w.ranAnimations.push((e as AnimationEvent).animationName), true);
    });
    await goAllIn(t.phones);
    await expect(t.tv.getByTestId("run-out-banner")).toBeVisible();
    expect(await t.tv.getByTestId("run-out-banner").evaluate((el) => ({ name: getComputedStyle(el).animationName, scale: getComputedStyle(el).scale }))).toEqual({ name: "none", scale: "none" });
    await t.tv.screenshot({ path: `${screenshots}/run-out-4-reduced-motion-start-1920x1080.png` });
    await expectAllInBanner(t.tv);
    await t.observer.waitFor(() => t.observer.handResult?.result.handNumber === 1, "hand 1's result");
    const result = t.observer.handResult!.result;
    await expect(t.tv.getByTestId("win-banner")).toBeVisible();

    expectStreetByStreet(await frames(t.tv));
    await expectEndState(t.tv, result, t.idOf(FOLDER));
    // Nothing animated: the cards appeared without a shake, lift or flip.
    expect(await t.tv.evaluate(() => (window as unknown as { ranAnimations: string[] }).ranAnimations)).toEqual([]);
    expect(await t.tv.evaluate(() => document.getAnimations().length)).toBe(0);
    const boardAnims = await t.tv.getByTestId("board-card").evaluateAll((els) => els.map((el) => getComputedStyle(el).animationName));
    expect(boardAnims).toEqual(["none", "none", "none", "none", "none"]);
    await t.tv.screenshot({ path: `${screenshots}/run-out-5-reduced-motion-end-1920x1080.png` });
  } finally {
    await t.close();
  }
});
