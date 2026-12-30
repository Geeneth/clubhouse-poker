// The turn timer's effects (CLB-111) in a real browser. On the TV, a bar under the acting seat's chips
// box shrinks with the time left (straight from the server's deadline, frozen while paused), turns
// orange in the last 10 seconds, and the chips box nudges each second. On the phone, an edge glows on
// your turn only (orange in the last 10 seconds), and the phone buzzes at turn start and at 10 seconds.
//
// Time is fully controlled: the server's clock stands still unless the test moves it (so every view's
// serverNow and turnEndsAt are exact), and each page's clock is paused and moved with page.clock. The
// time left on a screen is then exactly what the test says.
import { mkdirSync } from "node:fs";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { ScriptedPhone, ScriptedTable, ownNetwork } from "../helpers/client";
import { standingClock, startSeededServer, type SeededServer } from "../helpers/seeded-server";

const screenshots = "screenshots";
mkdirSync(screenshots, { recursive: true });

test.setTimeout(60_000);

type Motion = "reduce" | "no-preference";

let server: SeededServer;
let serverClock: ReturnType<typeof standingClock>;
test.beforeEach(async () => {
  serverClock = standingClock();
  server = await startSeededServer(7, { clock: serverClock });
});
test.afterEach(async () => {
  await server.close();
});

/** Pause the page's clock, so countdowns only move when the test runs it forward. */
async function pausedClock(page: Page) {
  await page.clock.install({ time: new Date("2030-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2030-01-01T00:00:05Z"));
}

/** A TV (the host) with two scripted phones, at the server's 30-second default turn timer. */
async function tvWithPhones(browser: Browser, motion: Motion) {
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, extraHTTPHeaders: ownNetwork(), reducedMotion: motion });
  const tv = await context.newPage();
  await pausedClock(tv);
  await tv.goto(`${server.url}/`);
  await tv.getByTestId("create-room").click();
  const code = ((await tv.getByTestId("room-code").textContent()) ?? "").trim();
  const phones = [await ScriptedPhone.join(code, "Ada", server.url), await ScriptedPhone.join(code, "Bob", server.url)];
  await expect(tv.getByTestId("player")).toHaveCount(2);
  await tv.getByTestId("start").click();
  await expect(tv.getByTestId("game")).toBeVisible();
  await phones[0]!.waitFor(() => phones[0]!.playerView !== null, "the first deal");
  const acting = () => phones.find((p) => (p.playerView?.view.legalActions.length ?? 0) > 0)!;
  return { tv, phones, acting, close: async () => { for (const p of phones) p.close(); await context.close(); } };
}

/** The bar's scaleX (from its computed transform) and its drawn width as a share of the track. */
async function bar(tv: Page) {
  const fill = tv.getByTestId("turn-bar-fill");
  const scale = await fill.evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).a);
  const drawn = (await fill.boundingBox())!.width / (await tv.getByTestId("turn-bar").boundingBox())!.width;
  return { scale, drawn };
}

async function expectBar(tv: Page, share: number) {
  // Half a second of a 30-second turn is 1/60 of the bar.
  await expect.poll(async () => (await bar(tv)).scale).toBeCloseTo(share, 2);
  const { drawn } = await bar(tv);
  expect(Math.abs(drawn - share)).toBeLessThan(1 / 60);
}

const chipsAnimation = (tv: Page) =>
  tv.locator('[data-testid="seat"][data-turn="true"]').getByTestId("seat-chips").evaluate((el) => getComputedStyle(el).animationName);

test("TV: the bar follows the server's time left, through a pause and resume, and warns in the last 10 seconds", async ({ browser }) => {
  const { tv, acting, close } = await tvWithPhones(browser, "no-preference");
  const seat = tv.locator('[data-testid="seat"][data-turn="true"]');
  await expect(seat.getByTestId("turn-bar")).toHaveCount(1);
  // Only the acting seat has a bar.
  await expect(tv.getByTestId("turn-bar")).toHaveCount(1);

  // The turn just started: a full bar, cream (not warning), and the chips box is still.
  await expectBar(tv, 1);
  await expect(seat.getByTestId("turn-bar")).toHaveAttribute("data-warn", "false");
  expect(await chipsAnimation(tv)).toBe("none");

  // 5 seconds in: 25 of 30 seconds left.
  await tv.clock.runFor(5_000);
  await expectBar(tv, 25 / 30);
  await expect(seat.getByTestId("turn-countdown")).toHaveText("0:25");

  // The host pauses 12 seconds into the turn (by the server's clock): 18 seconds left, and the bar freezes there.
  serverClock.advance(12_000);
  await tv.getByTestId("pause-toggle").click();
  await expect(tv.getByTestId("paused-banner")).toBeVisible();
  await expectBar(tv, 18 / 30);
  await tv.clock.runFor(6_000);
  await expectBar(tv, 18 / 30);
  await expect(seat.getByTestId("turn-countdown")).toHaveText("0:18");

  // A long pause on the server doesn't use up the turn: it resumes with 18 seconds left.
  serverClock.advance(60_000);
  await tv.getByTestId("pause-toggle").click();
  await expect(tv.getByTestId("paused-banner")).toHaveCount(0);
  await expectBar(tv, 18 / 30);
  await tv.clock.runFor(7_000);
  await expectBar(tv, 11 / 30);
  await expect(seat.getByTestId("turn-bar")).toHaveAttribute("data-warn", "false");
  expect(await chipsAnimation(tv)).toBe("none");

  // 10 seconds left: the bar turns orange and the chips box nudges.
  await tv.clock.runFor(1_000);
  await expectBar(tv, 10 / 30);
  await expect(seat.getByTestId("turn-countdown")).toHaveText("0:10");
  await expect(seat.getByTestId("turn-bar")).toHaveAttribute("data-warn", "true");
  expect(await seat.getByTestId("turn-bar-fill").evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgb(255, 179, 92)");
  expect(await chipsAnimation(tv)).toBe("fx-nudge");
  await tv.clock.runFor(3_000);
  await expectBar(tv, 7 / 30);
  expect(await chipsAnimation(tv)).toBe("fx-nudge");
  await tv.screenshot({ path: `${screenshots}/turn-timer-1-warning-1920x1080.png` });

  // The turn ends (the player acts): no bar, no warning and no nudge on that seat any more.
  const before = await seat.getAttribute("data-player");
  await acting().act({ type: "fold" });
  const ended = tv.locator(`[data-testid="seat"][data-player="${before}"]`);
  await expect(ended).toHaveAttribute("data-turn", "false");
  await expect(ended.getByTestId("turn-bar")).toHaveCount(0);
  expect(await ended.getByTestId("seat-chips").evaluate((el) => getComputedStyle(el).animationName)).toBe("none");
  await expect(ended.getByTestId("seat-chips")).toHaveAttribute("data-warn", "false");

  await close();
});

test("TV, reduced motion: no nudge, but the bar and the countdown still count down", async ({ browser }) => {
  const { tv, close } = await tvWithPhones(browser, "reduce");
  const seat = tv.locator('[data-testid="seat"][data-turn="true"]');
  await expectBar(tv, 1);
  await tv.clock.runFor(20_000);
  await expectBar(tv, 10 / 30);
  await expect(seat.getByTestId("turn-countdown")).toHaveText("0:10");
  await expect(seat.getByTestId("turn-bar")).toHaveAttribute("data-warn", "true");
  expect(await chipsAnimation(tv)).toBe("none");
  await tv.clock.runFor(4_000);
  await expectBar(tv, 6 / 30);
  await expect(seat.getByTestId("turn-countdown")).toHaveText("0:06");
  expect(await chipsAnimation(tv)).toBe("none");
  await tv.screenshot({ path: `${screenshots}/turn-timer-2-reduced-motion-1920x1080.png` });
  await close();
});

/** A real phone (with navigator.vibrate recorded) and a scripted one, started by a scripted host. */
async function phoneGame(browser: Browser, motion: Motion) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, extraHTTPHeaders: ownNetwork(), reducedMotion: motion });
  const page = await context.newPage();
  await page.addInitScript(() => {
    const w = window as unknown as { __buzzes: unknown[] };
    w.__buzzes = [];
    Object.defineProperty(navigator, "vibrate", { configurable: true, value: (p: unknown) => (w.__buzzes.push(p), true) });
  });
  await pausedClock(page);
  const host = await ScriptedTable.create(server.url, ownNetwork());
  const code = host.roomCode!;
  await page.goto(`${server.url}/play/?code=${code}`);
  await page.getByTestId("join-nickname").fill("Ada");
  await page.getByTestId("join").click();
  await expect(page.getByTestId("my-name")).toHaveText("Ada");
  const bob = await ScriptedPhone.join(code, "Bob", server.url);
  await host.start();
  await bob.waitFor(() => bob.playerView !== null, "the first deal");
  const buzzes = () => page.evaluate(() => (window as unknown as { __buzzes: unknown[] }).__buzzes);
  return { page, host, bob, buzzes, close: async () => { bob.close(); host.close(); await context.close(); } };
}

/** Bob acts (calls or checks) until it's Ada's turn on the real phone. */
async function untilAdasTurn(page: Page, bob: ScriptedPhone) {
  for (let i = 0; i < 4; i++) {
    if (await page.getByTestId("act-fold").isVisible()) return;
    const legal = bob.playerView?.view.legalActions ?? [];
    if (legal.length > 0) await bob.act(legal.some((a) => a.type === "check") ? { type: "check" } : { type: "call" });
    else await page.waitForTimeout(100);
  }
  await expect(page.getByTestId("act-fold")).toBeVisible();
}

const edgeAnimation = (page: Page) => page.getByTestId("turn-edge").evaluate((el) => getComputedStyle(el).animationName);

test("phone: the edge glows on your turn only, orange in the last 10 seconds, with one buzz at turn start and one at 10 seconds", async ({ browser }) => {
  const { page, bob, buzzes, close } = await phoneGame(browser, "no-preference");
  const adaFirst = await page.getByTestId("act-fold").isVisible();
  if (!adaFirst) {
    // Bob's turn: no glow and no buzz on Ada's phone.
    await expect(page.getByTestId("turn-edge")).toHaveCount(0);
    expect(await buzzes()).toEqual([]);
  }
  await untilAdasTurn(page, bob);

  // Ada's turn starts: a pink glow that flashes in (6px fading to 3px), and one buzz.
  await expect(page.getByTestId("turn-edge")).toHaveAttribute("data-warn", "false");
  await expect(page.getByTestId("turn-edge")).toHaveClass(/flash/);
  expect(await edgeAnimation(page)).toContain("turn-edge");
  expect(await page.getByTestId("turn-edge").evaluate((el) => getComputedStyle(el).boxShadow)).toContain("rgb(255, 102, 196)");
  expect(await buzzes()).toEqual([200]);
  await page.screenshot({ path: `${screenshots}/turn-timer-3-phone-turn-390x844.png` });

  // 19 seconds in: still pink, no second buzz.
  await page.clock.runFor(19_000);
  await expect(page.getByTestId("countdown")).toHaveText("0:11");
  await expect(page.getByTestId("turn-edge")).toHaveAttribute("data-warn", "false");
  expect(await buzzes()).toEqual([200]);

  // 10 seconds left: the glow turns orange and the phone buzzes once more.
  await page.clock.runFor(1_000);
  await expect(page.getByTestId("countdown")).toHaveText("0:10");
  await expect(page.getByTestId("turn-edge")).toHaveAttribute("data-warn", "true");
  await expect.poll(buzzes).toEqual([200, 200]);
  // It flashes again as it turns orange.
  await expect(page.getByTestId("turn-edge")).toHaveClass(/flash/);
  expect(await edgeAnimation(page)).toContain("turn-edge");
  await expect.poll(() => page.getByTestId("turn-edge").evaluate((el) => getComputedStyle(el).boxShadow)).toContain("rgb(255, 179, 92) 0px 0px 0px 3px inset");
  await page.screenshot({ path: `${screenshots}/turn-timer-4-phone-warning-390x844.png` });

  // No more buzzes for the rest of the turn.
  await page.clock.runFor(8_000);
  await expect(page.getByTestId("countdown")).toHaveText("0:02");
  expect(await buzzes()).toEqual([200, 200]);

  // Ada acts: the turn is over and the glow goes.
  await page.getByTestId("act-fold").click();
  await expect(page.getByTestId("turn-edge")).toHaveCount(0);
  expect(await buzzes()).toEqual([200, 200]);

  await close();
});

test("phone, reduced motion: the glow is lit but doesn't flash, and the countdown still runs", async ({ browser }) => {
  const { page, bob, buzzes, close } = await phoneGame(browser, "reduce");
  await untilAdasTurn(page, bob);
  await expect(page.getByTestId("turn-edge")).toBeVisible();
  expect(await edgeAnimation(page)).toBe("none");
  expect(await page.getByTestId("turn-edge").evaluate((el) => getComputedStyle(el).boxShadow)).toContain("rgb(255, 102, 196) 0px 0px 0px 3px inset");
  await page.clock.runFor(20_000);
  await expect(page.getByTestId("countdown")).toHaveText("0:10");
  await expect(page.getByTestId("turn-edge")).toHaveAttribute("data-warn", "true");
  expect(await edgeAnimation(page)).toBe("none");
  // Buzzing isn't motion on screen, so it still happens.
  await expect.poll(buzzes).toEqual([200, 200]);
  await close();
});
