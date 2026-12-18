// The phone's waiting screen (CLB-100) in a real browser: the compact header, big cards, gold pot bar,
// Chips / To Call boxes and the "Waiting for NAME" box at 390x844, and nothing cut off at 375x667.
// Also the paused, all-in and folded screens in the same layout, with screenshots at both sizes.
import { mkdirSync } from "node:fs";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { ScriptedTable, ownNetwork } from "../helpers/client";

const screenshots = "screenshots";
mkdirSync(screenshots, { recursive: true });

const BIG = { width: 390, height: 844 };
const SMALL = { width: 375, height: 667 };
const LONG_NAME = "Cyrillia Wolfenstein"; // 20 characters: wider than the header's 140px name slot

async function openPhone(browser: Browser, code: string, nickname: string): Promise<Page> {
  const context = await browser.newContext({ viewport: BIG, hasTouch: true, extraHTTPHeaders: ownNetwork() });
  const page = await context.newPage();
  await page.goto(`/play/?code=${code}`);
  await page.getByTestId("join-nickname").fill(nickname);
  await page.getByTestId("join").click();
  await expect(page.getByTestId("my-name")).toHaveText(nickname);
  return page;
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
  expect(b, `${testid} is on screen`).not.toBeNull();
  return b!;
};
const css = (page: Page, testid: string, prop: string) =>
  page.getByTestId(testid).first().evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop);

/** The parts every in-hand screen shares, at 390x844: sizes and colours from the ticket. */
async function expectLayout390(page: Page) {
  const header = await box(page, "phone-header");
  expect(header.height).toBeCloseTo(40, 0);
  expect(header.x).toBeCloseTo(20, 0);
  expect(header.y).toBeCloseTo(20, 0);
  expect(header.width).toBeCloseTo(350, 0);
  const logo = (await page.locator('[data-testid="phone-header"] .logo').boundingBox())!;
  expect(logo.width).toBeCloseTo(40, 0);
  expect(logo.height).toBeCloseTo(40, 0);
  expect(await page.locator('[data-testid="phone-header"] .logo').evaluate((el) => getComputedStyle(el).borderRadius)).toBe("10px");
  expect(await css(page, "connection-status", "font-size")).toBe("14px");
  expect(await css(page, "header-room-code", "color")).toBe("rgb(248, 244, 236)");
  expect(await css(page, "phone-name", "font-size")).toBe("17px");
  expect(await css(page, "phone-name", "color")).toBe("rgb(255, 102, 196)");
  expect((await box(page, "phone-name")).width).toBeLessThanOrEqual(140.5);
  // The big logo and title are gone during a hand.
  await expect(page.locator(".brand-logo")).toHaveCount(0);

  // Two cards side by side, 14px apart, each filling its column at 5:7 (about 168x235).
  const cards = await page.getByTestId("hole-card").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON() as DOMRect));
  expect(cards).toHaveLength(2);
  for (const c of cards) {
    expect(c.width).toBeCloseTo(168, 0);
    expect(c.height).toBeCloseTo(235.2, 0);
  }
  expect(cards[1]!.x - (cards[0]!.x + cards[0]!.width)).toBeCloseTo(14, 0);
  expect(cards[0]!.y - (header.y + header.height)).toBeCloseTo(20, 0);
  const rank = page.locator('[data-testid="hole-card"] .rank').first();
  const suit = page.locator('[data-testid="hole-card"] .suit').first();
  expect(parseFloat(await rank.evaluate((el) => getComputedStyle(el).fontSize))).toBeCloseTo(56, 0);
  expect(parseFloat(await suit.evaluate((el) => getComputedStyle(el).fontSize))).toBeCloseTo(104, 0);
  expect(await page.getByTestId("hole-card").first().evaluate((el) => getComputedStyle(el).borderRadius)).toBe("16px");
  for (const color of await page.getByTestId("hole-card").evaluateAll((els) => els.map((el) => getComputedStyle(el).color))) {
    expect(["rgb(194, 24, 91)", "rgb(26, 16, 38)"]).toContain(color);
  }

  // The gold pot bar: full width, 68px, gold border and amount.
  const pot = await box(page, "pot-bar");
  expect(pot.height).toBeCloseTo(68, 0);
  expect(pot.width).toBeCloseTo(350, 0);
  expect(pot.y - (cards[0]!.y + cards[0]!.height)).toBeCloseTo(20, 0);
  expect(await css(page, "pot-bar", "border-top-color")).toBe("rgb(232, 185, 49)");
  expect(await css(page, "pot-bar", "background-color")).toBe("rgb(23, 16, 42)");
  expect(await css(page, "pot", "color")).toBe("rgb(245, 197, 66)");
  expect(await css(page, "pot", "font-size")).toBe("36px");

  // Chips and To Call: side by side, 12px apart, 64px tall.
  const chips = await box(page, "my-chips-box");
  const call = await box(page, "to-call-box");
  expect(chips.height).toBeCloseTo(64, 0);
  expect(call.height).toBeCloseTo(64, 0);
  expect(call.x - (chips.x + chips.width)).toBeCloseTo(12, 0);
  expect(chips.y).toBeCloseTo(call.y, 0);
  expect(chips.y - (pot.y + pot.height)).toBeCloseTo(20, 0);
  expect(await css(page, "my-chips-box", "border-top-color")).toBe("rgb(58, 40, 86)");
  expect(await css(page, "my-chips", "color")).toBe("rgb(248, 244, 236)");
  expect(parseFloat(await css(page, "my-chips", "font-size"))).toBeCloseTo(30, 0);
}

/** Nothing is cut off or scrolled away, and the cards stay as wide as the height allows. */
async function expectFitsScreen(page: Page, size: { width: number; height: number }) {
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight), "no scrolling down").toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no scrolling sideways").toBe(true);
  for (const id of ["phone-header", "hole-cards", "pot-bar", "my-chips-box", "to-call-box", "foot"]) {
    const b = await box(page, id);
    expect(b.x, `${id} left`).toBeGreaterThanOrEqual(0);
    expect(b.y, `${id} top`).toBeGreaterThanOrEqual(0);
    expect(b.x + b.width, `${id} right`).toBeLessThanOrEqual(size.width + 0.5);
    expect(b.y + b.height, `${id} bottom`).toBeLessThanOrEqual(size.height + 0.5);
  }
  // Text inside the boxes isn't cut off either.
  for (const id of ["pot", "my-chips", "to-call"]) {
    expect(await page.getByTestId(id).evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `${id} fits`).toBe(true);
  }
  // Cards: 5:7, as wide as the space allows (the column, unless the row had to get shorter).
  const column = (size.width - 40 - 14) / 2;
  const row = await box(page, "hole-cards");
  for (const c of await page.getByTestId("hole-card").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON() as DOMRect))) {
    expect(c.height / c.width).toBeCloseTo(1.4, 1);
    expect(c.width).toBeCloseTo(Math.min(column, (row.height * 5) / 7), 0);
    expect(c.y + c.height).toBeLessThanOrEqual(row.y + row.height + 0.5);
  }
}

async function shoot(page: Page, name: string) {
  await page.setViewportSize(BIG);
  await page.screenshot({ path: `${screenshots}/phone-waiting-${name}-390x844.png` });
  await page.setViewportSize(SMALL);
  await expectFitsScreen(page, SMALL);
  await page.screenshot({ path: `${screenshots}/phone-waiting-${name}-375x667.png` });
  await page.setViewportSize(BIG);
  await expectFitsScreen(page, BIG);
}

test("the waiting screen: header, big cards, gold pot, live Chips and To Call, and whose turn it is", async ({ browser }) => {
  const table = await ScriptedTable.create(undefined, ownNetwork());
  await table.settings({ startingStack: 1000, turnTimerSeconds: 60 });
  const names = ["Ada", "Bob", LONG_NAME];
  const pages: Page[] = [];
  for (const n of names) pages.push(await openPhone(browser, table.roomCode, n));
  await table.start();

  const nameOf = (page: Page) => names[pages.indexOf(page)]!;
  const first = await whoseTurn(pages);
  const waiters = pages.filter((p) => p !== first);

  for (const page of waiters) {
    await expect(page.getByTestId("state-waiting")).toBeVisible();
    await expect(page.getByTestId("turn")).toHaveText(`Waiting for ${nameOf(first)}`);
    await expect(page.getByTestId("turn-name")).toHaveCSS("color", "rgb(255, 102, 196)");
    await expect(page.getByTestId("turn")).toHaveCSS("font-size", "22px");
    await expect(page.getByTestId("my-bet")).toHaveText(/^Your bet this round: \d+$/);
    await expect(page.getByTestId("my-bet")).toHaveCSS("font-size", "15px");
    await expect(page.getByTestId("state-waiting")).toHaveCSS("border-top-style", "dashed");
    await expect(page.getByTestId("state-waiting")).toHaveCSS("border-top-color", "rgb(58, 40, 86)");
    await expect(page.getByTestId("header-room-code")).toHaveText(table.roomCode);
    await expect(page.getByTestId("connection-status")).toContainText(`Connected · ${table.roomCode}`);
    await expectLayout390(page);
    // The message box is pushed to the bottom of the screen.
    const foot = await box(page, "state-waiting");
    expect(foot.y + foot.height).toBeCloseTo(844 - 20, 0);
    await expectFitsScreen(page, BIG);
  }

  // The long nickname is cut off with … in the header.
  const long = pages[2]!;
  await expect(long.getByTestId("phone-name-text")).toHaveText(LONG_NAME);
  expect(await long.getByTestId("phone-name-text").evaluate((el) => el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === "ellipsis")).toBe(true);

  // Live values: each waiter's Chips and To Call match the server's view of them.
  const view = () => table.tableView!.view;
  for (const page of waiters) {
    const me = view().players.find((p) => p.nickname === nameOf(page))!;
    await expect(page.getByTestId("my-chips")).toHaveText(String(me.stack));
    await expect(page.getByTestId("to-call")).toHaveText(String(Math.min(me.stack, view().currentBet - me.bet)));
    await expect(page.getByTestId("my-bet")).toHaveText(`Your bet this round: ${me.bet}`);
  }
  const waiter = waiters.find((p) => p !== long) ?? waiters[0]!;
  await shoot(waiter, "1-waiting");

  // The turn moves: the first player calls, and every other phone now waits for the next player.
  const potBefore = Number(await waiter.getByTestId("pot").innerText());
  await first.getByTestId("act-call").click();
  const second = await whoseTurn(waiters);
  await expect(first.getByTestId("state-waiting")).toBeVisible();
  for (const page of pages.filter((p) => p !== second)) {
    await expect(page.getByTestId("turn")).toHaveText(`Waiting for ${nameOf(second)}`);
  }
  await expect.poll(async () => Number(await waiter.getByTestId("pot").innerText())).toBeGreaterThan(potBefore);
  const firstMe = view().players.find((p) => p.nickname === nameOf(first))!;
  await expect(first.getByTestId("my-chips")).toHaveText(String(firstMe.stack));
  await expect(first.getByTestId("to-call")).toHaveText(String(Math.max(0, view().currentBet - firstMe.bet)));
  await expect(first.getByTestId("my-bet")).toHaveText(`Your bet this round: ${firstMe.bet}`);
  await shoot(long, "2-waiting-long-name");
  table.close();
});

test("paused, all-in and folded screens use the same header, cards and boxes", async ({ browser }) => {
  const table = await ScriptedTable.create(undefined, ownNetwork());
  await table.settings({ startingStack: 1000, turnTimerSeconds: 60 });
  const pages = [await openPhone(browser, table.roomCode, "Ada"), await openPhone(browser, table.roomCode, "Bob"), await openPhone(browser, table.roomCode, "Cy")];
  await table.start();

  // Paused: a waiting phone shows the paused message in place of the waiting box.
  const shover = await whoseTurn(pages);
  const waiter = pages.find((p) => p !== shover)!;
  await table.pause();
  await expect(waiter.getByTestId("state-paused")).toBeVisible();
  await expect(waiter.getByTestId("paused-label")).toHaveText("Paused");
  await expect(waiter.getByTestId("state-waiting")).toHaveCount(0);
  await expectLayout390(waiter);
  await shoot(waiter, "3-paused");
  await table.resume();
  await expect(waiter.getByTestId("state-paused")).toHaveCount(0);
  await expect(waiter.getByTestId("state-waiting")).toBeVisible();

  // All-in.
  await shover.getByTestId("amount-range").press("End");
  await expect(shover.getByTestId("act-raise")).toHaveText(/^All-in \d+$/);
  await shover.getByTestId("act-raise").click();
  await expect(shover.getByTestId("state-allin")).toContainText("You're all-in");
  await expect(shover.getByTestId("state-allin")).toContainText("Waiting for");
  await expectLayout390(shover);
  await expect(shover.getByTestId("my-chips")).toHaveText("0");
  await shoot(shover, "4-all-in");

  // Folded: the cards dim, and the same header and boxes stay.
  const folder = await whoseTurn(pages.filter((p) => p !== shover));
  await folder.getByTestId("act-fold").click();
  await expect(folder.getByTestId("state-folded")).toContainText("You folded");
  await expect(folder.getByTestId("hole-cards")).toHaveClass(/dim/);
  await expectLayout390(folder);
  await shoot(folder, "5-folded");
  table.close();
});

/** On your own turn every action button is on screen without scrolling. */
async function expectActionsOnScreen(page: Page, size: { width: number; height: number }) {
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight), "no scrolling down").toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no scrolling sideways").toBe(true);
  const buttons = page.locator('[data-testid^="act-"], [data-testid="amount-range"]');
  expect(await buttons.count()).toBeGreaterThan(0);
  for (const b of await buttons.all()) {
    const r = (await b.boundingBox())!;
    const id = await b.getAttribute("data-testid");
    expect(r, `${id} is shown`).not.toBeNull();
    expect(r.y, `${id} top`).toBeGreaterThanOrEqual(0);
    expect(r.y + r.height, `${id} bottom`).toBeLessThanOrEqual(size.height + 0.5);
    expect(r.x + r.width, `${id} right`).toBeLessThanOrEqual(size.width + 0.5);
  }
  for (const id of ["phone-header", "hole-cards", "pot-bar", "my-chips-box", "to-call-box", "amount-range"]) {
    const r = await box(page, id);
    expect(r.y + r.height, `${id} bottom`).toBeLessThanOrEqual(size.height + 0.5);
  }
  // The cards keep their 5:7 shape even when they shrink.
  for (const c of await page.getByTestId("hole-card").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON() as DOMRect))) {
    expect(c.height / c.width).toBeCloseTo(1.4, 1);
  }
}

test("your own turn fits a small phone: every action button is on screen at 375x667", async ({ browser }) => {
  const table = await ScriptedTable.create(undefined, ownNetwork());
  await table.settings({ startingStack: 1000, turnTimerSeconds: 60 });
  const pages = [await openPhone(browser, table.roomCode, "Ada"), await openPhone(browser, table.roomCode, "Bob")];
  await table.start();

  const actor = await whoseTurn(pages);
  await expect(actor.getByTestId("sizer")).toBeVisible();
  for (const size of [SMALL, BIG]) {
    await actor.setViewportSize(size);
    await expectActionsOnScreen(actor, size);
    await actor.screenshot({ path: `${screenshots}/phone-waiting-6-my-turn-${size.width}x${size.height}.png` });
  }

  // Paused on your turn adds a "Paused" line above the buttons; they still fit.
  await table.pause();
  await expect(actor.getByTestId("paused-label")).toBeVisible();
  for (const size of [SMALL, BIG]) {
    await actor.setViewportSize(size);
    await expectActionsOnScreen(actor, size);
    await actor.screenshot({ path: `${screenshots}/phone-waiting-7-my-turn-paused-${size.width}x${size.height}.png` });
  }
  await table.resume();

  // After the call, the other player's turn (check / bet) fits too.
  await actor.getByTestId("act-call").click();
  await expect(actor.getByTestId("state-waiting")).toBeVisible();
  const next = await whoseTurn(pages.filter((p) => p !== actor));
  await next.setViewportSize(SMALL);
  await expectActionsOnScreen(next, SMALL);
  table.close();
});
