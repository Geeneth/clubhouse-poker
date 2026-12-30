// The phone's your-turn screen (CLB-101) in a real browser: smaller cards, the compact pot bar and boxes,
// "YOUR TURN" with the timer, one thick bet slider and three buttons. It fits in 750px of height at 390
// wide (cards at full size), every control is on screen at 375x667, and a player who can only call or
// go all-in gets an "All-in N" button instead of the slider. Every "All-in N" is the chips left, the top
// of the slider sends the all-in action, and calling a shove is one "Call N" button (CLB-106).
// Screenshots at 390x844 and 375x667.
import { mkdirSync } from "node:fs";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { ScriptedTable, ownNetwork } from "../helpers/client";

const screenshots = "screenshots";
mkdirSync(screenshots, { recursive: true });

const BIG = { width: 390, height: 844 };
const SMALL = { width: 375, height: 667 };
const FIT = { width: 390, height: 750 };

async function openPhone(browser: Browser, code: string, nickname: string): Promise<Page> {
  const context = await browser.newContext({ viewport: BIG, hasTouch: true, extraHTTPHeaders: ownNetwork() });
  const page = await context.newPage();
  recordActs(page);
  await page.goto(`/play/?code=${code}`);
  await page.getByTestId("join-nickname").fill(nickname);
  await page.getByTestId("join").click();
  await expect(page.getByTestId("my-name")).toHaveText(nickname);
  return page;
}

/** Every act message each phone sent, as parsed JSON (recorded from before the phone connects). */
const sentByPage = new Map<Page, { type: string; action: unknown }[]>();

function recordActs(page: Page): void {
  const sent: { type: string; action: unknown }[] = [];
  sentByPage.set(page, sent);
  page.on("websocket", (ws) =>
    ws.on("framesent", (frame) => {
      if (typeof frame.payload !== "string") return;
      try {
        const m = JSON.parse(frame.payload) as { type: string; action: unknown };
        if (m.type === "act") sent.push(m);
      } catch {
        // Not a JSON message: not an action.
      }
    }),
  );
}

async function whoseTurn(pages: Page[]): Promise<Page> {
  let found: Page | null = null;
  await expect
    .poll(async () => {
      for (const p of pages) {
        if (await p.getByTestId("act-fold").isVisible()) {
          found = p;
          return true;
        }
      }
      return false;
    })
    .toBe(true);
  return found!;
}

const box = async (page: Page, testid: string) => {
  const b = await page.getByTestId(testid).first().boundingBox();
  expect(b, `${testid} is shown`).not.toBeNull();
  return b!;
};
const css = (page: Page, testid: string, prop: string) =>
  page.getByTestId(testid).first().evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop);

/** Every control fully on screen, no scrolling, and every tap target at least 44px each way. */
async function expectControlsOnScreen(page: Page, size: { width: number; height: number }) {
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight), "no scrolling down").toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no scrolling sideways").toBe(true);
  const controls = page.locator("button, input");
  expect(await controls.count()).toBeGreaterThan(0);
  for (const c of await controls.all()) {
    const r = (await c.boundingBox())!;
    const id = await c.getAttribute("data-testid");
    expect(r, `${id} is shown`).not.toBeNull();
    expect(r.y, `${id} top`).toBeGreaterThanOrEqual(0);
    expect(r.y + r.height, `${id} bottom`).toBeLessThanOrEqual(size.height + 0.5);
    expect(r.x + r.width, `${id} right`).toBeLessThanOrEqual(size.width + 0.5);
    expect(r.height, `${id} height`).toBeGreaterThanOrEqual(44);
    expect(r.width, `${id} width`).toBeGreaterThanOrEqual(44);
  }
}

/** The sizes from the ticket, top to bottom, with the 14px gaps. */
async function expectTurnLayout(page: Page) {
  const header = await box(page, "phone-header");
  const cards = await page.getByTestId("hole-card").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON() as DOMRect));
  expect(cards).toHaveLength(2);
  for (const c of cards) {
    expect(c.width).toBeCloseTo(140, 0);
    expect(c.height).toBeCloseTo(196, 0);
  }
  expect(cards[1]!.x - (cards[0]!.x + cards[0]!.width)).toBeCloseTo(14, 0);
  const centre = (cards[0]!.x + cards[1]!.x + cards[1]!.width) / 2;
  expect(centre).toBeCloseTo(header.x + header.width / 2, 0);
  expect(cards[0]!.y - (header.y + header.height)).toBeCloseTo(14, 0);
  expect(await page.locator('[data-testid="hole-card"] .rank').first().evaluate((el) => getComputedStyle(el).fontSize)).toBe("44px");
  expect(await page.locator('[data-testid="hole-card"] .suit').first().evaluate((el) => getComputedStyle(el).fontSize)).toBe("80px");

  const pot = await box(page, "pot-bar");
  expect(pot.height).toBeCloseTo(56, 0);
  expect(pot.y - (cards[0]!.y + cards[0]!.height)).toBeCloseTo(14, 0);
  expect(await css(page, "pot", "font-size")).toBe("32px");
  for (const id of ["my-chips-box", "to-call-box"]) {
    const b = await box(page, id);
    expect(b.height).toBeCloseTo(56, 0);
    expect(b.y - (pot.y + pot.height)).toBeCloseTo(14, 0);
  }
  expect(await css(page, "to-call", "font-size")).toBe("28px");

  expect(await css(page, "turn", "font-size")).toBe("24px");
  expect(await css(page, "turn", "color")).toBe("rgb(255, 102, 196)");
  expect(await css(page, "turn", "text-transform")).toBe("uppercase");
  expect(await css(page, "countdown", "font-size")).toBe("30px");
  expect(await css(page, "countdown", "font-variant-numeric")).toBe("tabular-nums");
  const turn = await box(page, "turn");
  const timer = await box(page, "countdown");
  expect(Math.abs(turn.y + turn.height / 2 - (timer.y + timer.height / 2))).toBeLessThan(3); // one row
  expect(timer.x).toBeGreaterThan(turn.x + turn.width);

  const range = await box(page, "amount-range");
  expect(range.width).toBeCloseTo(header.width, 0);
  expect(await css(page, "slider-min", "font-size")).toBe("13px");
  const bet = page.locator('[data-testid="act-raise"], [data-testid="act-bet"]');
  const betBox = (await bet.boundingBox())!;
  expect(betBox.height).toBeCloseTo(64, 0);
  expect(betBox.width).toBeCloseTo(header.width, 0);
  expect(await bet.evaluate((el) => getComputedStyle(el).fontSize)).toBe("22px");
  expect(await bet.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgb(255, 102, 196)");
  const fold = await box(page, "act-fold");
  const second = (await page.locator('[data-testid="act-call"], [data-testid="act-check"]').boundingBox())!;
  expect(fold.height).toBeCloseTo(56, 0);
  expect(second.height).toBeCloseTo(56, 0);
  expect(fold.y).toBeCloseTo(second.y, 0);
  expect(fold.y - (betBox.y + betBox.height)).toBeCloseTo(14, 0);
  expect(await css(page, "act-fold", "border-top-width")).toBe("2px");
  expect(await css(page, "act-fold", "border-top-color")).toBe("rgb(58, 40, 86)");
}

test("your turn: the slider screen fits 750px at 390 wide and 375x667, with every control on screen", async ({ browser }) => {
  const table = await ScriptedTable.create(undefined, ownNetwork());
  await table.settings({ startingStack: 1000, turnTimerSeconds: 60 });
  const pages = [await openPhone(browser, table.roomCode, "Ada"), await openPhone(browser, table.roomCode, "Bob")];
  await table.start();

  const actor = await whoseTurn(pages);
  const sent = sentByPage.get(actor)!;
  await expect(actor.getByTestId("sizer")).toBeVisible();
  await expect(actor.locator('[data-testid^="quick-"]')).toHaveCount(0);
  await expect(actor.getByTestId("act-allIn")).toHaveCount(0);
  await expect(actor.getByTestId("act-call")).toHaveText("Call 5");
  await expect(actor.getByTestId("act-raise")).toHaveText("Raise to 20");

  // Within 750px of height at 390 wide, the cards are at their full 140x196 and nothing scrolls.
  await actor.setViewportSize(FIT);
  await expectTurnLayout(actor);
  await expectControlsOnScreen(actor, FIT);

  for (const size of [BIG, SMALL]) {
    await actor.setViewportSize(size);
    await expectControlsOnScreen(actor, size);
    await actor.screenshot({ path: `${screenshots}/phone-turn-1-raise-${size.width}x${size.height}.png` });
  }

  // The top of the slider is all-in, and the button says so with the chips left: the same number as the
  // Chips box (the small blind has 5 in already, so 995, not the raise-to total of 1000).
  await expect(actor.getByTestId("my-chips")).toHaveText("995");
  await expect(actor.getByTestId("slider-max")).toHaveText("All-in 995");
  await actor.getByLabel("Bet amount").press("End");
  await expect(actor.getByTestId("act-raise")).toHaveText("All-in 995");
  for (const size of [BIG, SMALL]) {
    await actor.setViewportSize(size);
    await expectControlsOnScreen(actor, size);
    await actor.screenshot({ path: `${screenshots}/phone-turn-2-slider-all-in-${size.width}x${size.height}.png` });
  }

  // Paused on your turn: "Paused" takes the timer's place, everything still fits and is disabled.
  await table.pause();
  await expect(actor.getByTestId("paused-label")).toBeVisible();
  await expect(actor.getByTestId("amount-range")).toBeDisabled();
  for (const size of [BIG, SMALL]) {
    await actor.setViewportSize(size);
    await expectControlsOnScreen(actor, size);
    await actor.screenshot({ path: `${screenshots}/phone-turn-3-paused-${size.width}x${size.height}.png` });
  }
  await table.resume();
  await expect(actor.getByTestId("act-raise")).toBeEnabled();

  // Shove: the top of the slider sends the all-in action, not a raise to the maximum.
  await actor.getByTestId("act-raise").click();
  await expect.poll(() => sent.at(-1)?.action).toEqual({ type: "allIn" });
  // The other player can only call, and calling puts them all in: one "Call 990" button, no slider and
  // no separate All-in button for the same move.
  const caller = pages.find((p) => p !== actor)!;
  await expect(caller.getByTestId("act-fold")).toBeVisible();
  await expect(caller.getByTestId("amount-range")).toHaveCount(0);
  await expect(caller.getByTestId("sizer")).toHaveCount(0);
  await expect(caller.getByTestId("my-chips")).toHaveText("990");
  await expect(caller.getByTestId("act-call")).toHaveText("Call 990");
  await expect(caller.getByTestId("act-allIn")).toHaveCount(0);
  for (const size of [BIG, SMALL]) {
    await caller.setViewportSize(size);
    await expectControlsOnScreen(caller, size);
    await caller.screenshot({ path: `${screenshots}/phone-turn-4-all-in-only-${size.width}x${size.height}.png` });
  }
  await caller.getByTestId("act-call").click();
  await expect(caller.getByTestId("act-fold")).toHaveCount(0);
  table.close();
});

test("your turn with nothing bet yet: Check and a Bet slider in big-blind steps", async ({ browser }) => {
  const table = await ScriptedTable.create(undefined, ownNetwork());
  await table.settings({ startingStack: 1000, turnTimerSeconds: 60 });
  const pages = [await openPhone(browser, table.roomCode, "Ada"), await openPhone(browser, table.roomCode, "Bob")];
  await table.start();

  // Preflop: the small blind calls, the big blind checks, then the flop opens with nothing bet.
  const sb = await whoseTurn(pages);
  await sb.getByTestId("act-call").click();
  const bb = pages.find((p) => p !== sb)!;
  await expect(bb.getByTestId("act-check")).toBeVisible();
  await bb.getByTestId("act-check").click();

  const first = await whoseTurn(pages);
  await expect(first.getByTestId("act-check")).toHaveText("Check");
  const bet = first.getByTestId("act-bet");
  await expect(bet).toHaveText("Bet 10");
  await expect(first.getByTestId("slider-min")).toHaveText("Min 10");
  await expect(first.getByTestId("slider-max")).toHaveText("All-in 990");
  await first.getByLabel("Bet amount").press("ArrowRight");
  await expect(bet).toHaveText("Bet 20");
  await first.getByLabel("Bet amount").press("ArrowUp");
  await expect(bet).toHaveText("Bet 30");
  for (const size of [BIG, SMALL]) {
    await first.setViewportSize(size);
    await expectControlsOnScreen(first, size);
    await first.screenshot({ path: `${screenshots}/phone-turn-5-bet-${size.width}x${size.height}.png` });
  }
  await first.setViewportSize(FIT);
  await expectTurnLayout(first);

  // The bet that's sent is the one on the button.
  await bet.click();
  const other = pages.find((p) => p !== first)!;
  await expect(other.getByTestId("act-call")).toHaveText("Call 30");
  table.close();
});
