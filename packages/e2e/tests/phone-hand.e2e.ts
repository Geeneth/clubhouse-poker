// The phone's in-hand screen in a real browser at 390x844: two phones against the real server and a
// scripted table. Plays a hand with a raise from the amount control, a pause and a wrong-turn rejection.
import { mkdirSync } from "node:fs";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { ScriptedTable, ownNetwork } from "../helpers/client";

const screenshots = "screenshots";
mkdirSync(screenshots, { recursive: true });

async function openPhone(browser: Browser, code: string, nickname: string) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, extraHTTPHeaders: ownNetwork() });
  const page = await context.newPage();
  // Record vibration requests (headless Chromium has no vibrator).
  await page.addInitScript(() => {
    const w = window as unknown as { __vibrations: number[] };
    w.__vibrations = [];
    navigator.vibrate = (pattern: VibratePattern) => {
      w.__vibrations.push(typeof pattern === "number" ? pattern : 1);
      return true;
    };
  });
  await page.goto(`/play/?code=${code}`);
  await page.getByTestId("join-nickname").fill(nickname);
  await page.getByTestId("join").click();
  await expect(page.getByTestId("my-name")).toHaveText(nickname);
  return page;
}

const vibrations = (page: Page) => page.evaluate(() => (window as unknown as { __vibrations: number[] }).__vibrations.length);

async function expectFits(page: Page) {
  const boxes = await page.locator("button, input").evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      return { id: el.getAttribute("data-testid"), w: r.width, h: r.height };
    }),
  );
  for (const b of boxes) {
    expect(b.h, `${b.id} height`).toBeGreaterThanOrEqual(44);
    expect(b.w, `${b.id} width`).toBeGreaterThanOrEqual(44);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no sideways scrolling").toBe(true);
}

test("two phones play a hand: cards, legal buttons, a raise with the amount control, a pause", async ({ browser }) => {
  const table = await ScriptedTable.create(undefined, ownNetwork());
  await table.settings({ startingStack: 1000, turnTimerSeconds: 30 });
  const ada = await openPhone(browser, table.roomCode, "Ada");
  const bob = await openPhone(browser, table.roomCode, "Bob");
  await table.start();

  // Both see their own two cards and 1000-ish chips.
  for (const page of [ada, bob]) {
    await expect(page.getByTestId("hole-card")).toHaveCount(2);
    await expect(page.getByTestId("hand")).toBeVisible();
  }
  const sees = async (page: Page) => ((await page.getByTestId("turn").textContent()) ?? "").includes("Your turn");
  await expect.poll(async () => (await sees(ada)) !== (await sees(bob))).toBe(true);
  const [actor, waiter] = (await sees(ada)) ? [ada, bob] : [bob, ada];

  // The player who isn't up sees no buttons; the actor has a countdown and was vibrated.
  await expect(waiter.getByTestId("actions")).toHaveCount(0);
  await expect(waiter.getByTestId("countdown")).toHaveCount(0);
  await expect(actor.getByTestId("countdown")).toBeVisible();
  expect(await vibrations(actor)).toBe(1);
  expect(await vibrations(waiter)).toBe(0);
  await expect(actor.getByTestId("to-call")).toHaveText("5");
  await expect(actor.getByTestId("act-fold")).toBeVisible();
  await expect(actor.getByTestId("act-call")).toHaveText("Call 5");
  await expect(actor.getByTestId("act-check")).toHaveCount(0);
  await actor.screenshot({ path: `${screenshots}/phone-hand-1-turn-390x844.png` });
  await expectFits(actor);
  await expectFits(waiter);
  // Every action button is fully in view on the 844px-high screen.
  for (const id of ["act-fold", "act-call", "act-raise", "amount-range"]) {
    const box = await actor.getByTestId(id).boundingBox();
    expect(box, `${id} is shown`).not.toBeNull();
    expect(box!.y + box!.height, `${id} bottom edge`).toBeLessThanOrEqual(844);
  }
  // Each phone shows its own nickname at the top of the hand screen, above the cards.
  for (const [page, name] of [[ada, "Ada"], [bob, "Bob"]] as const) {
    await expect(page.getByTestId("phone-name-text")).toHaveText(name);
    const nameBox = (await page.getByTestId("phone-name").boundingBox())!;
    const cardsBox = (await page.getByTestId("hole-cards").boundingBox())!;
    expect(nameBox.y + nameBox.height).toBeLessThanOrEqual(cardsBox.y);
  }
  // It stays after a reload (the phone gets its seat back).
  await waiter.reload();
  await expect(waiter.getByTestId("hand")).toBeVisible();
  await expect(waiter.getByTestId("phone-name-text")).toHaveText(waiter === ada ? "Ada" : "Bob");
  await expectFits(waiter);

  // One slider (CLB-101), labelled "Bet amount": it starts at the minimum raise (20: the big blind is 10),
  // moves in big-blind steps with the arrow keys, and its top is all-in. The button says what it sends.
  await expect(actor.getByTestId("quick-allIn")).toHaveCount(0);
  await expect(actor.getByTestId("act-allIn")).toHaveCount(0);
  const range = actor.getByLabel("Bet amount");
  await expect(range).toHaveAttribute("data-testid", "amount-range");
  const raise = actor.getByTestId("act-raise");
  await expect(range).toHaveAttribute("data-amount", "20");
  await expect(raise).toHaveText("Raise to 20");
  await expect(actor.getByTestId("slider-min")).toHaveText("Min 20");
  // All-in is the chips left (995, as in the Chips box), not the raise-to total (CLB-106).
  await expect(actor.getByTestId("slider-max")).toHaveText("All-in 995");
  await range.focus();
  await actor.keyboard.press("ArrowRight");
  await expect(raise).toHaveText("Raise to 30");
  await actor.keyboard.press("ArrowRight");
  await expect(raise).toHaveText("Raise to 40");
  await actor.keyboard.press("ArrowLeft");
  await expect(raise).toHaveText("Raise to 30");
  await actor.keyboard.press("ArrowLeft");
  await actor.keyboard.press("ArrowLeft");
  await expect(raise).toHaveText("Raise to 20");
  await actor.keyboard.press("End");
  await expect(raise).toHaveText("All-in 995");
  await expect(range).toHaveAttribute("aria-valuetext", "All-in 995");
  await actor.keyboard.press("ArrowLeft");
  await expect(raise).toHaveText("Raise to 990");
  await actor.keyboard.press("Home");
  await expect(raise).toHaveText("Raise to 20");
  // Dragging lands on a stop too: the 9th stop is 100.
  await range.fill("8");
  await expect(range).toHaveAttribute("data-amount", "100");
  await expect(raise).toHaveText("Raise to 100");
  await actor.screenshot({ path: `${screenshots}/phone-hand-4-slider-390x844.png` });

  // Pause: buttons stay but are disabled with a "Paused" label, and no countdown is shown.
  await table.pause();
  await expect(actor.getByTestId("paused-label")).toHaveText("Paused");
  await expect(actor.getByTestId("act-raise")).toBeDisabled();
  await expect(actor.getByTestId("act-fold")).toBeDisabled();
  await expect(actor.getByTestId("amount-range")).toBeDisabled();
  await expect(actor.getByTestId("countdown")).toHaveCount(0);
  await expect(waiter.getByTestId("paused-label")).toHaveText("Paused");
  await actor.screenshot({ path: `${screenshots}/phone-hand-2-paused-390x844.png` });
  await table.resume();
  await expect(actor.getByTestId("paused-label")).toHaveCount(0);
  await expect(actor.getByTestId("act-raise")).toBeEnabled();
  await expect(actor.getByTestId("countdown")).toBeVisible();
  // Resuming the same turn doesn't buzz again.
  expect(await vibrations(actor)).toBe(1);
  await expect(actor.getByTestId("act-raise")).toHaveText("Raise to 100");

  // Raise to 100: the other phone now has the turn, a buzz and a call of 90 (they posted 10).
  await actor.getByTestId("act-raise").click();
  await expect(waiter.getByTestId("turn")).toContainText("Your turn");
  await expect(waiter.getByTestId("to-call")).toHaveText("90");
  await expect(waiter.getByTestId("act-call")).toHaveText("Call 90");
  await expect(waiter.getByTestId("act-raise")).toBeVisible();
  expect(await vibrations(waiter)).toBe(1);
  await expect(actor.getByTestId("turn")).not.toContainText("Your turn");
  await expect(actor.getByTestId("actions")).toHaveCount(0);
  await expect(actor.getByTestId("my-chips")).toHaveText("900");
  await waiter.screenshot({ path: `${screenshots}/phone-hand-3-facing-raise-390x844.png` });

  // Call, then the flop: the one up first can check, and the pot has grown.
  await waiter.getByTestId("act-call").click();
  await expect(waiter.getByTestId("pot")).toHaveText("200");
  const next = (await sees(actor)) ? actor : waiter;
  await expect(next.getByTestId("act-check")).toBeVisible();
  await expect(next.getByTestId("act-bet")).toBeVisible();
  await expect(next.getByTestId("act-bet")).toHaveText("Bet 10");
  await expect(next.getByTestId("act-raise")).toHaveCount(0);

  // Fold ends the hand, and nobody gets a stuck error.
  await next.getByTestId("act-fold").click();
  await expect(next.getByTestId("hand-error")).toHaveCount(0);
  expect(table.tableView?.view.handNumber).toBeGreaterThanOrEqual(1);
});

test("a phone reopened during a pause on its own turn shows disabled buttons and the Paused label (CLB-92)", async ({ browser }) => {
  const table = await ScriptedTable.create(undefined, ownNetwork());
  await table.settings({ startingStack: 1000, turnTimerSeconds: 30 });
  const ada = await openPhone(browser, table.roomCode, "Ada");
  const bob = await openPhone(browser, table.roomCode, "Bob");
  await table.start();
  const sees = async (page: Page) => ((await page.getByTestId("turn").textContent()) ?? "").includes("Your turn");
  await expect.poll(async () => (await sees(ada)) !== (await sees(bob))).toBe(true);
  const actor = (await sees(ada)) ? ada : bob;
  await expect(actor.getByTestId("act-fold")).toBeEnabled();

  await table.pause();
  await expect(actor.getByTestId("paused-label")).toHaveText("Paused");

  // Close and reopen the page while the game is still paused: it gets its seat back, same as before.
  await actor.reload();
  await expect(actor.getByTestId("hand")).toBeVisible();
  await expect(actor.getByTestId("turn")).toContainText("Your turn");
  await expect(actor.getByTestId("paused-label")).toHaveText("Paused");
  await expect(actor.getByTestId("act-fold")).toBeDisabled();
  await expect(actor.getByTestId("act-call")).toBeDisabled();
  await expect(actor.getByTestId("act-raise")).toBeDisabled();
  await expect(actor.getByTestId("amount-range")).toBeDisabled();
  await expect(actor.getByTestId("countdown")).toHaveCount(0);

  await table.resume();
  await expect(actor.getByTestId("paused-label")).toHaveCount(0);
  await expect(actor.getByTestId("act-fold")).toBeEnabled();
});
