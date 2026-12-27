// Bet effects (CLB-110) in a real browser: on the TV, bet pills pop out of their seat, and when a
// betting round ends they slide to the pot, which then shows its new amounts and bumps. Every other
// spec runs with reduced motion (see playwright.config.ts); the first test turns motion back on, and
// the second checks the reduced-motion path: the pills just disappear and the pot updates at once.
import { expect, test, type Browser, type Page } from "@playwright/test";
import type { LegalActionView, PlayerAction, TableView } from "@clubhouse/server/protocol";
import { ScriptedPhone, ownNetwork } from "../helpers/client";

test.setTimeout(90_000);

/** A real table page (the host) with three scripted phones, everyone starting with 1,000 chips. */
async function setUp(browser: Browser) {
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, extraHTTPHeaders: ownNetwork() });
  const tv = await context.newPage();
  await tv.goto("/");
  await tv.getByTestId("create-room").click();
  const code = ((await tv.getByTestId("room-code").textContent()) ?? "").trim();
  const phones = [await ScriptedPhone.join(code, "Ada"), await ScriptedPhone.join(code, "Bob"), await ScriptedPhone.join(code, "Cy")];
  await expect(tv.getByTestId("player")).toHaveCount(3);
  const stack = tv.getByTestId("setting-stack");
  await stack.fill("1000");
  await stack.blur();
  await phones[0]!.waitFor(() => phones[0]!.lobby?.settings.startingStack === 1000, "the stack setting");
  await tv.getByTestId("start").click();
  await expect(tv.getByTestId("game")).toBeVisible();
  const observer = phones[0]!;
  await observer.waitFor(() => observer.playerView !== null, "the first deal");
  const view = (): TableView => observer.playerView!.view.table;
  return { tv, phones, view, close: async () => { for (const p of phones) p.close(); await context.close(); } };
}

type Policy = (phone: ScriptedPhone, legal: readonly LegalActionView[], table: TableView) => PlayerAction;
const find = <T extends LegalActionView["type"]>(legal: readonly LegalActionView[], type: T) =>
  legal.find((a) => a.type === type) as Extract<LegalActionView, { type: T }> | undefined;
const passive = (legal: readonly LegalActionView[]): PlayerAction => (find(legal, "check") ? { type: "check" } : find(legal, "call") ? { type: "call" } : { type: "fold" });

/** Let whoever's turn it is act with `policy` until `until()`. */
async function drive(phones: ScriptedPhone[], policy: Policy, until: () => boolean) {
  const ready = () => phones.find((p) => (p.playerView?.view.legalActions.length ?? 0) > 0);
  for (let step = 0; step < 80; step++) {
    for (let waited = 0; !until() && ready() === undefined; waited += 20) {
      if (waited > 10_000) throw new Error("Timed out waiting for someone to act");
      await new Promise((r) => setTimeout(r, 20));
    }
    if (until()) return;
    const phone = ready()!;
    const v = phone.playerView!.view;
    await phone.act(policy(phone, v.legalActions, v.table));
  }
  throw new Error("The hand did not reach the wanted point");
}

const chips = (n: number) => n.toLocaleString("en-US");
const potLine = (v: TableView) =>
  v.pots.map((p, i) => `${i === 0 ? "Main pot" : v.pots.length === 2 ? "Side pot" : `Side pot ${i}`} ${chips(p.amount)}`).join(" · ");
const total = (v: TableView) => v.pot + v.players.reduce((sum, p) => sum + p.bet, 0);

/** The pot on screen is exactly the server's: the total, and the side pot line when there is one. */
async function expectPotRight(tv: Page, v: TableView) {
  await expect(tv.getByTestId("pot-total")).toHaveAttribute("data-sliding", "false");
  await expect(tv.getByTestId("pot-total")).toHaveText(`POT ${chips(total(v))}`);
  if (v.pots.length >= 2) await expect(tv.getByTestId("pots")).toHaveText(potLine(v));
  else await expect(tv.getByTestId("pots")).toHaveCount(0);
  const pills = v.players.filter((p) => p.bet > 0);
  await expect(tv.getByTestId("seat-bet")).toHaveCount(pills.length);
}

/**
 * Hand 1: the first to act raises to 100, the next calls and the last folds; on the flop the raiser
 * bets and the rest fold. That leaves three different stacks (about 1,100, 990 and 900).
 */
function hand1(): Policy {
  let raiser = "";
  let called = false;
  return (phone, legal, table) => {
    if (table.street === "preflop") {
      const raise = find(legal, "raise");
      if (raiser === "" && raise) {
        raiser = phone.playerId;
        return { type: "raise", amount: Math.min(Math.max(100, raise.min), raise.max) };
      }
      if (!called && find(legal, "call")) {
        called = true;
        return { type: "call" };
      }
      return find(legal, "check") ? { type: "check" } : { type: "fold" };
    }
    const bet = find(legal, "bet");
    if (phone.playerId === raiser && bet) return { type: "bet", amount: bet.min };
    return phone.playerId === raiser ? passive(legal) : { type: "fold" };
  };
}

/**
 * Hand 2: someone raises to 50 more than the shortest stack, the shortest goes all-in for less and
 * the other calls. That makes a side pot, with two players still holding chips for the flop.
 */
function sidePot(v: TableView): Policy {
  const stacks = v.players.map((p) => p.stack + p.bet);
  const shortest = v.players[stacks.indexOf(Math.min(...stacks))]!.id;
  const bigger = Math.min(...stacks) + 50;
  return (phone, legal, table) => {
    const raised = table.currentBet >= bigger;
    if (phone.playerId === shortest) return raised ? { type: "allIn" } : passive(legal);
    const raise = find(legal, "raise");
    if (!raised && raise && raise.min <= bigger) return { type: "raise", amount: Math.min(Math.max(bigger, raise.min), raise.max) };
    return passive(legal);
  };
}

const animationsDone = (page: Page) => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)).then(() => undefined));
const animationOf = (page: Page, selector: string) => page.locator(selector).evaluateAll((els) => els.map((el) => getComputedStyle(el).animationName));

test.describe("with motion", () => {
  test.use({ reducedMotion: "no-preference" });

  test("pills pop on a bet or raise and slide to the pot; the pot is right once they land, with side pots", async ({ browser }) => {
    const { tv, phones, view, close } = await setUp(browser);
    try {
      // A longer slide (the timing comes from this one variable) so the test can see it mid-way.
      await tv.addStyleTag({ content: ":root { --fx-sweep: 2s; }" });

      // The blinds' pills popped out when the hand was dealt.
      await expect(tv.getByTestId("seat-bet")).toHaveCount(2);
      expect(await animationOf(tv, '[data-testid="seat-bet"]')).toEqual(["fx-pop", "fx-pop"]);
      await expect(tv.locator('[data-testid="seat-bet"].fx-pop')).toHaveCount(2);

      // A raise to 100 is a new pill that pops; then one calls, one folds, and the flop sweeps all three pills.
      const policy = hand1();
      await drive(phones, policy, () => view().players.some((p) => p.bet === 100));
      const raiser = view().players.find((p) => p.bet === 100)!.id;
      await expect(tv.locator(`[data-testid="seat-bet"][data-player="${raiser}"]`)).toHaveText(/100/);
      await expect(tv.locator(`[data-testid="seat-bet"][data-player="${raiser}"]`)).toHaveClass(/fx-pop/);

      await drive(phones, policy, () => view().street === "flop");
      const flop = view();
      // Mid-slide: copies of the three pills (100, 100 and the folded big blind) slide, and the pot
      // holds what it showed before the round ended.
      await expect(tv.getByTestId("sweep-bet")).toHaveCount(3);
      expect(await animationOf(tv, '[data-testid="sweep-bet"]')).toEqual(["fx-sweep", "fx-sweep", "fx-sweep"]);
      await expect(tv.getByTestId("pot-total")).toHaveAttribute("data-sliding", "true");
      await expect(tv.getByTestId("pot-total")).toHaveText(`POT ${chips(flop.pot)}`);
      await expect(tv.getByTestId("seat-bet")).toHaveCount(0);
      await tv.screenshot({ path: "screenshots/bets-1-sliding-1920x1080.png" });
      // They land: the copies are gone, the pot shows the server's amounts and bumps with a gold glow.
      await expect(tv.getByTestId("sweep-bet")).toHaveCount(0, { timeout: 5000 });
      await expectPotRight(tv, flop);
      expect(await animationOf(tv, '[data-testid="pot-total"] strong')).toEqual(["fx-bump"]);
      await animationsDone(tv);
      await expectPotRight(tv, view());

      // Hand 1 ends on a bet the others fold to; that bet slides into the middle too.
      await drive(phones, policy, () => view().handNumber === 1 && view().stage === "complete");
      await expect(tv.getByTestId("hand-result")).toBeVisible();
      await expect(tv.getByTestId("sweep-bet")).toHaveCount(0, { timeout: 5000 });

      // Hand 2: a short all-in and bigger calls make a side pot when preflop ends.
      await phones[0]!.waitFor(() => view().handNumber === 2 && view().stage === "betting", "hand 2", 20_000);
      await drive(phones, sidePot(view()), () => view().street !== "preflop" || view().stage === "complete");
      const after = view();
      expect(after.pots.length, "a side pot").toBeGreaterThanOrEqual(2);
      await expect(tv.getByTestId("sweep-bet")).toHaveCount(0, { timeout: 5000 });
      // Read the server's view again: someone may have acted while the pills slid.
      await animationsDone(tv);
      await expectPotRight(tv, view());
      const amounts = (await tv.getByTestId("pot").locator("strong").allTextContents()).map((a) => Number(a.replace(/,/g, "")));
      expect(amounts).toEqual(view().pots.map((p) => p.amount));
      expect(amounts.reduce((a, b) => a + b, 0)).toBe(view().pot);
      await tv.screenshot({ path: "screenshots/bets-2-side-pot-landed-1920x1080.png" });

      // Reloading: the snapshot doesn't replay any slide or pop.
      await tv.reload();
      await expect(tv.getByTestId("game")).toBeVisible();
      await expect(tv.locator(".fx-sweep, .fx-pop, .fx-bump")).toHaveCount(0);
      await expectPotRight(tv, view());
    } finally {
      await close();
    }
  });
});

test("reduced motion: pills just disappear and the pot updates at once", async ({ browser }) => {
  // This spec runs with the config's reducedMotion: "reduce", like every other spec.
  const { tv, phones, view, close } = await setUp(browser);
  try {
    await expect(tv.getByTestId("seat-bet")).toHaveCount(2);
    expect(await animationOf(tv, '[data-testid="seat-bet"]')).toEqual(["none", "none"]);

    const policy = hand1();
    await drive(phones, policy, () => view().street === "flop");
    // No copies slide, nothing animates, and the pot is the server's straight away.
    await expectPotRight(tv, view());
    await expect(tv.getByTestId("sweep-bet")).toHaveCount(0);
    expect(await tv.evaluate(() => document.getAnimations().length), "no animation runs").toBe(0);
    expect(await animationOf(tv, '[data-testid="pot-total"] strong')).toEqual(["none"]);

    await drive(phones, policy, () => view().handNumber === 1 && view().stage === "complete");
    await phones[0]!.waitFor(() => view().handNumber === 2 && view().stage === "betting", "hand 2", 20_000);
    await drive(phones, sidePot(view()), () => view().street !== "preflop" || view().stage === "complete");
    expect(view().pots.length, "a side pot").toBeGreaterThanOrEqual(2);
    await expectPotRight(tv, view());
    await expect(tv.getByTestId("sweep-bet")).toHaveCount(0);
    expect(await tv.evaluate(() => document.getAnimations().length), "no animation runs").toBe(0);
  } finally {
    await close();
  }
});
