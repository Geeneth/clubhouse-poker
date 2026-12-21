// A whole couch night the way people play it: the real table page (1920x1080) and three real phone
// pages (390x844), each in its own browser context, driven only by clicks and typing. No scripted bots
// and no raw socket messages. Everything waits on what's on screen; there are no fixed sleeps.
//
// The night: join by the QR code's link, fast settings, a hand with a fold, a call and a slider raise,
// shove-and-call hands until someone busts, a reload mid-hand, a rebuy and a deal-back-in, a pause and
// resume from the table, then the host ends the night and everyone sees the standings.
import { mkdirSync } from "node:fs";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { ownNetwork } from "../helpers/client";

const screenshots = "screenshots";
mkdirSync(screenshots, { recursive: true });

const STACK = 100;
const NAMES = ["Ada", "Bob", "Cy"] as const;

interface Phone {
  name: string;
  page: Page;
}

async function openTable(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, extraHTTPHeaders: ownNetwork() });
  const page = await context.newPage();
  page.on("dialog", () => {
    throw new Error("The table must not use browser pop-ups");
  });
  await page.goto("/");
  return page;
}

/** Open the link the QR code points at, type a nickname and join. */
async function joinPhone(browser: Browser, joinUrl: string, name: string): Promise<Phone> {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, extraHTTPHeaders: ownNetwork() });
  const page = await context.newPage();
  await page.goto(joinUrl);
  await page.getByTestId("join-nickname").fill(name);
  await page.getByTestId("join").click();
  await expect(page.getByTestId("my-name")).toHaveText(name);
  return { name, page };
}

let shotNumber = 0;
/** The table and every phone, at one moment. */
async function snap(table: Page, phones: Phone[], what: string) {
  const n = String(++shotNumber).padStart(2, "0");
  await table.screenshot({ path: `${screenshots}/couch-${n}-${what}-table-1920x1080.png` });
  for (const p of phones) await p.page.screenshot({ path: `${screenshots}/couch-${n}-${what}-${p.name.toLowerCase()}-390x844.png` });
}

const numberIn = async (page: Page, testid: string) => Number((await page.getByTestId(testid).innerText()).replace(/\D/g, ""));

/** The chips on the table: every stack plus everything in the middle. */
async function tableChips(table: Page): Promise<number> {
  const stacks = await table.getByTestId("seat-stack").allInnerTexts();
  // Once a hand is over the pot has been paid out and the result takes its place under the board (CLB-104).
  const pot = (await table.getByTestId("pot-total").allInnerTexts()).reduce((sum, t) => sum + Number(t.replace(/\D/g, "")), 0);
  return stacks.reduce((sum, s) => sum + Number(s), 0) + pot;
}

async function expectChips(table: Page, total: number) {
  await expect.poll(() => tableChips(table), { message: "stacks and pots add up on the table" }).toBe(total);
}

const handNumber = (table: Page) => numberIn(table, "hand-number");

/** What a phone shows for its two cards, or [] when it has none. */
const holeCards = (page: Page) => page.getByTestId("hole-card").allTextContents();

/**
 * Hidden cards stay hidden: the table draws no hole cards before showdown, each in-hand phone holds
 * exactly its own two, and no card shows up twice across the phones and the board.
 */
async function expectSecrecy(table: Page, phones: Phone[], inHand: Phone[]) {
  const cards: string[] = [];
  for (const p of phones) {
    const mine = await holeCards(p.page);
    expect(mine, `${p.name}'s cards`).toHaveLength(inHand.includes(p) ? 2 : 0);
    cards.push(...mine);
  }
  cards.push(...(await table.getByTestId("board-card").allTextContents()));
  expect(new Set(cards).size, `no duplicate cards in ${cards.join(" ")}`).toBe(cards.length);
  if ((await table.getByTestId("hand-result").count()) === 0) await expect(table.getByTestId("hole-card")).toHaveCount(0);
}

/** Its owner has the turn and the buttons are live. */
async function canAct(page: Page): Promise<boolean> {
  const buttons = page.locator('[data-testid="actions"] button');
  return (await buttons.count()) > 0 && (await buttons.first().isEnabled());
}

/**
 * Wait until a phone has the turn (and return it) or the hand is over on the table (and return null).
 * The table says whose turn it is; a phone only counts once its own buttons are live too.
 */
async function turnOrResult(table: Page, phones: Phone[]): Promise<Phone | null> {
  const hand = await handNumber(table);
  let found: Phone | null = null;
  await expect
    .poll(
      async () => {
        if ((await table.getByTestId("hand-result").isVisible()) || (await handNumber(table)) !== hand) return "result";
        const seat = table.locator('[data-testid="seat"][data-turn="true"]');
        if ((await seat.count()) === 0) return "waiting";
        const name = (await seat.getByTestId("seat-name").innerText()).trim();
        const phone = phones.find((p) => p.name === name);
        if (phone && (await canAct(phone.page))) {
          found = phone;
          return "turn";
        }
        return "waiting";
      },
      { message: "a turn or the end of the hand" },
    )
    .not.toBe("waiting");
  return found;
}

async function theirTurn(table: Page, phones: Phone[]): Promise<Phone> {
  const phone = await turnOrResult(table, phones);
  if (!phone) throw new Error("The hand ended when a player was expected to act");
  return phone;
}

/** Raise (or bet) everything by sliding to the top (all-in), or tap All-in when that's all there is. */
async function shove(phone: Phone) {
  const page = phone.page;
  await expect(page.getByTestId("actions")).toBeVisible();
  if (await page.getByTestId("amount-range").count()) {
    await page.getByTestId("amount-range").press("End");
    await page.getByTestId((await page.getByTestId("act-raise").count()) ? "act-raise" : "act-bet").click();
  } else {
    // Facing a shove, calling for everything left is the one all-in button (CLB-106).
    await page.getByTestId((await page.getByTestId("act-allIn").count()) ? "act-allIn" : "act-call").click();
  }
}

async function callOrAllIn(phone: Phone) {
  const page = phone.page;
  await page.getByTestId((await page.getByTestId("act-call").count()) ? "act-call" : "act-allIn").click();
}

/** Whose turn it is on the table, how many board cards are out, and whether the hand is over. */
async function tableMoment(table: Page): Promise<string> {
  const turn = await table.locator('[data-testid="seat"][data-turn="true"]').getAttribute("data-player", { timeout: 500 }).catch(() => "none");
  const board = await table.getByTestId("board-card").count();
  const over = await table.getByTestId("hand-result").count();
  return `${turn}/${board}/${over}`;
}

/** Check or call until the hand is over on the table. */
async function checkDown(table: Page, phones: Phone[]) {
  for (;;) {
    const phone = await turnOrResult(table, phones);
    if (!phone) return;
    const page = phone.page;
    const before = await tableMoment(table);
    await page.getByTestId((await page.getByTestId("act-check").count()) ? "act-check" : "act-call").click();
    // The action shows on the table before we look for the next one.
    await expect.poll(() => tableMoment(table), { message: "the table moves on" }).not.toBe(before);
  }
}

test("a whole couch night: three phones and the table, by clicks only", async ({ browser }) => {
  test.setTimeout(110_000);
  const table = await openTable(browser);

  // 1. The table creates a room and shows the code and the link the QR code points at.
  await table.getByTestId("create-room").click();
  await expect(table.getByTestId("room-code")).toBeVisible();
  const code = ((await table.getByTestId("room-code").textContent()) ?? "").trim();
  expect(code).toMatch(/^[A-Z0-9]{3,8}$/);
  const joinUrl = ((await table.getByTestId("join-url").textContent()) ?? "").trim();
  expect(joinUrl).toContain(`/play/?code=${code}`);
  await expect(table.getByRole("img", { name: /QR code/ })).toBeVisible();

  // 2. Each phone opens that link and joins by typing a nickname; they appear on the table.
  const phones: Phone[] = [];
  for (const name of NAMES) phones.push(await joinPhone(browser, joinUrl, name));
  await expect(table.getByTestId("player-name")).toHaveText([...NAMES]);
  await expect(table.getByTestId("player-count")).toHaveText("3/8");

  // 3. The host sets fast settings on the table and starts.
  await table.getByTestId("setting-stack").fill(String(STACK));
  await table.getByTestId("setting-stack").blur();
  await table.getByTestId("speed-fast").click();
  await expect(table.getByTestId("speed-fast")).toHaveAttribute("aria-checked", "true");
  await table.getByTestId("setting-timer").fill("10");
  await table.getByTestId("setting-timer").blur();
  await expect(table.getByTestId("error-stack")).toHaveText("");
  await expect(table.getByTestId("error-timer")).toHaveText("");
  await snap(table, phones, "lobby");
  await expect(table.getByTestId("start")).toBeEnabled();
  await table.getByTestId("start").click();
  await expect(table.getByTestId("game")).toBeVisible();
  await expect(table.getByTestId("blinds")).toHaveText("1/2");
  for (const p of phones) await expect(p.page.getByTestId("hole-card")).toHaveCount(2);
  let total = STACK * 3;
  await expect(table.getByTestId("seat")).toHaveCount(3);
  await expectChips(table, total);
  await expectSecrecy(table, phones, phones);
  for (const p of phones) await expect(p.page.getByTestId("my-chips")).not.toHaveText("0");
  await snap(table, phones, "dealt");

  // 4. Hand 1: a raise with the slider, a fold and a call, then checks to the showdown.
  const opener = await theirTurn(table, phones);
  const slider = opener.page.getByTestId("amount-range");
  const min = Number(await slider.getAttribute("data-amount"));
  await slider.fill("3");
  const raiseTo = Number(await slider.getAttribute("data-amount"));
  expect(raiseTo).toBeGreaterThan(min);
  await expect(opener.page.getByTestId("act-raise")).toHaveText(`Raise to ${raiseTo}`);
  await opener.page.getByTestId("act-raise").click();
  // The bet is a pill on the oval, between the opener's seat and the centre.
  const openerId = await table.getByTestId("seat").filter({ hasText: opener.name }).getAttribute("data-player");
  await expect(table.locator(`[data-testid="seat-bet"][data-player="${openerId}"]`).getByTestId("bet-amount")).toHaveText(raiseTo.toLocaleString("en-US"));
  await expectChips(table, total);

  const folder = await theirTurn(table, phones.filter((p) => p !== opener));
  expect(await numberIn(folder.page, "to-call")).toBeGreaterThan(0);
  await folder.page.getByTestId("act-fold").click();
  await expect(folder.page.getByTestId("state-folded")).toBeVisible();
  await expect(folder.page.getByTestId("hole-cards")).toHaveClass(/dim/);

  const caller = await theirTurn(table, phones.filter((p) => p !== opener && p !== folder));
  await caller.page.getByTestId("act-call").click();
  await expectChips(table, total);
  await snap(table, phones, "raise-fold-call");

  await checkDown(table, [opener, caller]);
  await expect(table.getByTestId("hand-result")).toBeVisible();
  await expect(table.getByTestId("board-card")).toHaveCount(5);
  // The showdown shows the winning hand on the table; the folder's cards never appear.
  await expect(table.locator('[data-testid="seat"][data-cards="faceUp"]').first()).toBeVisible();
  expect(await table.locator('[data-testid="seat"][data-cards="faceUp"]').count()).toBeLessThanOrEqual(2);
  for (const p of phones) await expect(p.page.getByTestId("hand-result")).toBeVisible();
  await expectChips(table, total);
  await snap(table, phones, "showdown");

  // 5. Shove, call and fold until somebody busts. A reload mid-hand on the way.
  const busted = async () => {
    for (const p of phones) if (await p.page.getByTestId("spectator").isVisible()) return p;
    return null;
  };
  let reloaded = false;
  let out: Phone | null = null;
  for (let hands = 0; hands < 12 && !out; hands++) {
    // Wait for the last result to clear: the next hand has been dealt.
    await expect(table.getByTestId("hand-result")).toHaveCount(0, { timeout: 20_000 });
    const before = await handNumber(table);
    const inHand = phones;
    const first = await theirTurn(table, inHand);

    if (!reloaded) {
      // A phone that isn't acting loses its page and gets its seat, cards and chips straight back.
      const sleeper = inHand.find((p) => p !== first)!;
      const cards = await holeCards(sleeper.page);
      const chips = await sleeper.page.getByTestId("my-chips").innerText();
      expect(cards).toHaveLength(2);
      await sleeper.page.reload();
      await expect(sleeper.page.getByTestId("hand")).toBeVisible();
      await expect(sleeper.page.getByTestId("join-form")).toHaveCount(0);
      await expect(sleeper.page.getByTestId("hole-card")).toHaveText(cards);
      await expect(sleeper.page.getByTestId("my-chips")).toHaveText(chips);
      await expectSecrecy(table, phones, inHand);
      await snap(table, phones, "reloaded");
      reloaded = true;
    }

    await shove(first);
    await expect(first.page.getByTestId("state-allin")).toBeVisible();
    await expect(table.getByTestId("seat").filter({ hasText: first.name }).getByTestId("seat-status")).toContainText(/all.?in/i);
    const second = await theirTurn(table, inHand.filter((p) => p !== first));
    await callOrAllIn(second);
    // The third player (if the hand isn't already settled) folds.
    const third = await turnOrResult(table, inHand.filter((p) => p !== first && p !== second));
    if (third) await third.page.getByTestId("act-fold").click();
    await expect(table.getByTestId("hand-result")).toBeVisible();
    await expectChips(table, total);
    if (hands === 0) await snap(table, phones, "all-in-result");
    // Wait for the result to settle: a phone shows "You're out", or the next hand is dealt to all three (a chopped pot).
    await expect
      .poll(
        async () => {
          if ((await busted()) !== null) return true;
          if ((await handNumber(table)) <= before) return false;
          const counts = await Promise.all(phones.map((p) => p.page.getByTestId("hole-card").count()));
          return counts.every((c) => c === 2);
        },
        { timeout: 25_000, message: "someone is out, or a new hand is dealt" },
      )
      .toBe(true);
    out = await busted();
  }
  expect(out, "someone busted").not.toBeNull();
  const bust = out!;
  const others = phones.filter((p) => p !== bust);

  // 6. The busted phone: "You're out", no hole cards anywhere, a rebuy button. The table marks the seat.
  await expect(bust.page.getByTestId("spectator-title")).toHaveText("You're out");
  await expect(bust.page.getByTestId("hole-card")).toHaveCount(0);
  await expect(bust.page.getByTestId("rebuy")).toBeEnabled();
  await expect(table.getByTestId("seat").filter({ hasText: bust.name })).toHaveAttribute("data-status", "out");
  await expectChips(table, total);
  await snap(table, phones, "busted");

  // 7. Rebuy by tapping; they're back in from the next hand, and are dealt in when it starts.
  await bust.page.getByTestId("rebuy").click();
  await expect(bust.page.getByTestId("rebuy-pending")).toHaveText("You're back in from the next hand");
  await expect(bust.page.getByTestId("rebuy")).toHaveCount(0);
  await snap(table, phones, "rebuy");
  await expect(bust.page.getByTestId("hole-card")).toHaveCount(2, { timeout: 25_000 });
  total += STACK;
  await expect(table.getByTestId("seat").filter({ hasText: bust.name })).not.toHaveAttribute("data-status", "out");
  await expect(bust.page.getByTestId("spectator")).toHaveCount(0);
  await expect(table.getByTestId("hand-result")).toHaveCount(0, { timeout: 20_000 });
  await expectChips(table, total);
  await expectSecrecy(table, phones, phones);
  expect(others.length).toBe(2);
  const stack = await numberIn(bust.page, "my-chips");
  expect(stack).toBeGreaterThan(STACK - 3);
  expect(stack).toBeLessThanOrEqual(STACK);

  // 8. The host pauses from the table: it says so everywhere and the buttons lock. Resume unlocks.
  const actor = await theirTurn(table, phones);
  await table.getByTestId("pause-toggle").click();
  await expect(table.getByTestId("paused-banner")).toBeVisible();
  await expect(actor.page.getByTestId("paused-label")).toBeVisible();
  await expect(actor.page.getByTestId("act-fold")).toBeDisabled();
  await snap(table, phones, "paused");
  await table.getByTestId("pause-toggle").click();
  await expect(table.getByTestId("paused-banner")).toHaveCount(0);
  await expect(actor.page.getByTestId("act-fold")).toBeEnabled();
  await expectChips(table, total);

  // 9. The host ends the night with two taps; the table and every phone show the standings.
  await table.getByTestId("end-night").click();
  await table.getByTestId("end-night-confirm").click();
  await expect(table.getByTestId("game-over")).toBeVisible();
  await expect(table.getByTestId("standing")).toHaveCount(3);
  const standingChips = (await table.getByTestId("standing-chips").allInnerTexts()).map(Number);
  expect(standingChips.reduce((a, b) => a + b, 0), "final standings add up").toBe(total);
  for (const p of phones) {
    await expect(p.page.getByTestId("game-over")).toBeVisible();
    await expect(p.page.getByTestId("standing")).toHaveCount(3);
    await expect(p.page.locator('[data-testid="standing"][aria-current="true"]')).toContainText(p.name);
    await expect(p.page.getByTestId("hole-card")).toHaveCount(0);
  }
  await snap(table, phones, "standings");
  for (const p of phones) await p.page.context().close();
  await table.context().close();
});
