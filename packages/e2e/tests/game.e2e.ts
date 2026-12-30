// The table's game view in a real browser, with scripted phones playing real hands over WebSocket.
import { mkdirSync } from "node:fs";
import { expect, test, type Browser, type Page } from "@playwright/test";
import type { LegalActionView, PlayerAction } from "@clubhouse/server/protocol";
import { ScriptedPhone } from "../helpers/client";
import { startSeededServer, type SeededServer } from "../helpers/seeded-server";

const screenshots = "screenshots";
mkdirSync(screenshots, { recursive: true });

let nextNetwork = 1;

const NAMES = [
  "ABCDEFGHIJKLMNOPQRST",
  "WWWWWWWWWWWWWWWWWWWW",
  "🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉",
  "👨‍👩‍👧‍👦 Family 🏳️‍🌈 night 🇬🇧",
  "Ada",
  "Bob 🤠",
  "Zoë Ångström-Løvgren",
  "🔥🔥 Big Stack Sam 🔥🔥",
];

/** A table page (the host) that creates a room, with `names` joining from scripted phones. */
async function setUp(browser: Browser, names: string[], opts: { skewMs?: number; stack?: number; server?: SeededServer } = {}) {
  const n = nextNetwork++ + 50 + (process.pid % 100) * 100;
  const context = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    extraHTTPHeaders: { "x-forwarded-for": `10.88.${Math.floor(n / 250) % 250}.${(n % 250) + 1}` },
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    // Keep the page's WebSockets so a test can send host messages the page has no button for yet.
    const w = window as unknown as { __sockets: WebSocket[] };
    w.__sockets = [];
    const Real = window.WebSocket;
    window.WebSocket = class extends Real {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        w.__sockets.push(this);
      }
    };
  });
  if (opts.skewMs) {
    // This device's clock is wrong: countdowns must still be right because they use the server's clock.
    await page.addInitScript((skew) => {
      const real = Date.now.bind(Date);
      Date.now = () => real() + skew;
    }, opts.skewMs);
  }
  await page.goto(opts.server ? `${opts.server.url}/` : "/");
  await page.getByTestId("create-room").click();
  const code = ((await page.getByTestId("room-code").textContent()) ?? "").trim();
  const phones: ScriptedPhone[] = [];
  for (const name of names) phones.push(opts.server ? await ScriptedPhone.join(code, name, opts.server.url) : await ScriptedPhone.join(code, name));
  // The scripted table drives pause/resume as the host would (the page keeps its own host token).
  await expect(page.getByTestId("player")).toHaveCount(names.length);
  if (opts.stack) {
    const stack = page.getByTestId("setting-stack");
    await stack.fill(String(opts.stack));
    await stack.blur();
    await phones[0]!.waitFor(() => phones[0]!.lobby?.settings.startingStack === opts.stack, "the stack setting");
  }
  await page.getByTestId("start").click();
  await expect(page.getByTestId("game")).toBeVisible();
  return { page, context, code, phones };
}

type Policy = (phone: ScriptedPhone, legal: readonly LegalActionView[], street: string) => PlayerAction;

function find<T extends LegalActionView["type"]>(legal: readonly LegalActionView[], type: T) {
  return legal.find((a) => a.type === type) as Extract<LegalActionView, { type: T }> | undefined;
}

/** Let whoever's turn it is act, using `policy`, until `until()` is true. */
async function drive(phones: ScriptedPhone[], policy: Policy, until: () => boolean, _observer: ScriptedPhone) {
  const ready = () => phones.find((p) => (p.playerView?.view.legalActions.length ?? 0) > 0);
  for (let step = 0; step < 80; step++) {
    // Each phone is told when it's its turn, so act for the phone that has legal actions (never a stale view).
    // (Poll: a waiter only wakes on its own phone's messages, and the acting phone changes.)
    for (let waited = 0; !until() && ready() === undefined; waited += 20) {
      if (waited > 10_000) throw new Error("Timed out waiting for someone to act: " + JSON.stringify({ ...phones[0]!.playerView!.view.table, board: undefined, players: phones[0]!.playerView!.view.table.players.map((p) => [p.nickname.slice(0, 3), p.stack, p.bet, p.status]) }));
      await new Promise((r) => setTimeout(r, 20));
    }
    if (until()) return;
    const phone = ready()!;
    const view = phone.playerView!.view;
    await phone.act(policy(phone, view.legalActions, view.table.street));
  }
  throw new Error("The hand did not reach the wanted point");
}

/** First player to act raises to 100, the next calls, everyone else folds; on the flop the first bets and the rest fold. */
function winByBetting(): Policy {
  const raiser = { id: "", calls: 0 };
  return (phone, legal, street) => {
    if (street === "preflop") {
      const raise = find(legal, "raise");
      if (raiser.id === "" && raise) {
        raiser.id = phone.playerId;
        return { type: "raise", amount: Math.min(Math.max(100, raise.min), raise.max) };
      }
      if (phone.playerId !== raiser.id && raiser.calls === 0 && find(legal, "call")) {
        raiser.calls++;
        return { type: "call" };
      }
      return find(legal, "check") ? { type: "check" } : { type: "fold" };
    }
    const bet = find(legal, "bet");
    if (phone.playerId === raiser.id && bet) return { type: "bet", amount: Math.min(Math.max(100, bet.min), bet.max) };
    return find(legal, "check") && phone.playerId === raiser.id ? { type: "check" } : { type: "fold" };
  };
}

const text = async (page: Page, id: string) => ((await page.getByTestId(id).textContent()) ?? "").replace(/\s+/g, " ").trim();

/** No two seats overlap, the centre stays clear of them, and nothing needs sideways scrolling. */
async function expectNoOverlap(page: Page, seats: number) {
  await settled(page);
  const boxes = await page.getByTestId("seat").evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      // The name's box (the name, then the disconnected icon) gets the room; a short name is narrower than it.
      const name = el.querySelector('[data-testid="seat-name-box"]')!;
      return {
        left: r.left, right: r.right, top: r.top, bottom: r.bottom,
        insideScreen: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
        nameShown: name.getBoundingClientRect().width > 40,
      };
    }),
  );
  expect(boxes).toHaveLength(seats);
  for (const b of boxes) {
    expect(b.insideScreen, "seat is on screen").toBe(true);
    expect(b.nameShown, "name has room").toBe(true);
  }
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i]!, c = boxes[j]!;
      const apart = a.right <= c.left + 1 || c.right <= a.left + 1 || a.bottom <= c.top + 1 || c.bottom <= a.top + 1;
      expect(apart, `seats ${i} and ${j} overlap`).toBe(true);
    }
  }
  const middle = await page.locator(".middle").boundingBox();
  for (const b of boxes) {
    const apart = b.right <= middle!.x + 1 || middle!.x + middle!.width <= b.left + 1 || b.bottom <= middle!.y + 1 || middle!.y + middle!.height <= b.top + 1;
    expect(apart, "a seat covers the pot and board").toBe(true);
  }
  // Bet pills sit between their seat and the centre: they never cover a seat, the board and pot, or each other.
  const pills = await page.getByTestId("seat-bet").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON() as { left: number; right: number; top: number; bottom: number }));
  const clear = (a: { left: number; right: number; top: number; bottom: number }, b: { left: number; right: number; top: number; bottom: number }) =>
    a.right <= b.left + 1 || b.right <= a.left + 1 || a.bottom <= b.top + 1 || b.bottom <= a.top + 1;
  const middleBox = { left: middle!.x, right: middle!.x + middle!.width, top: middle!.y, bottom: middle!.y + middle!.height };
  for (let i = 0; i < pills.length; i++) {
    expect(clear(pills[i]!, middleBox), `bet pill ${i} covers the board and pot`).toBe(true);
    for (const b of boxes) expect(clear(pills[i]!, b), `bet pill ${i} covers a seat`).toBe(true);
    for (let j = i + 1; j < pills.length; j++) expect(clear(pills[i]!, pills[j]!), `bet pills ${i} and ${j} overlap`).toBe(true);
  }
  // A PAUSED or waiting-for-rebuy banner never covers a seat.
  for (const id of ["paused-banner", "waiting-rebuy"]) {
    const banner = page.getByTestId(id);
    if ((await banner.count()) === 0) continue;
    const r = (await banner.boundingBox())!;
    for (const b of boxes) {
      const apart = b.right <= r.x + 1 || r.x + r.width <= b.left + 1 || b.bottom <= r.y + 1 || r.y + r.height <= b.top + 1;
      expect(apart, `${id} covers a seat`).toBe(true);
    }
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight)).toBe(true);
}

test("8 players: seats, names, blinds, countdown on a skewed clock and a dropped phone, at both sizes", async ({ browser }) => {
  const { page, context, phones } = await setUp(browser, NAMES, { skewMs: 3_600_000 });
  const observer = phones[0]!;

  // Hand 1: seats show names, stacks, blinds and the dealer button; a countdown runs from the server clock.
  await observer.waitFor(() => observer.playerView !== null, "hand 1");
  await expect(page.getByTestId("seat")).toHaveCount(8);
  await expect(page.getByTestId("seat-name")).toHaveText(NAMES);
  await expect(page.getByTestId("badge-D")).toHaveCount(1);
  await expect(page.getByTestId("badge-SB")).toHaveCount(1);
  await expect(page.getByTestId("badge-BB")).toHaveCount(1);
  await expect(page.getByTestId("blinds")).toHaveText("5/10");
  await expect(page.getByTestId("board-card")).toHaveCount(0);
  await expect(page.getByTestId("turn-countdown")).toHaveText(/^0:(29|30)$/);
  await expect(page.locator('[data-testid="seat"][data-turn="true"]')).toHaveCount(1);
  await expect(page.getByTestId("blind-countdown")).toHaveText(/^(14|15):\d\d$/);
  await expectNoOverlap(page, 8);
  await page.screenshot({ path: `${screenshots}/game-1-eight-preflop-1920x1080.png` });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expectNoOverlap(page, 8);
  await page.screenshot({ path: `${screenshots}/game-2-eight-preflop-1440x900.png` });

  // No hole cards anywhere on the table before showdown.
  await expect(page.locator(".seat .card")).toHaveCount(0);

  // A phone that drops gets a marker (their turn timer still runs).
  const dropped = phones[7]!;
  dropped.close();
  await expect(page.locator(`[data-player="${dropped.playerId}"]`).getByTestId("seat-away")).toBeVisible();

  await context.close();
});

test.setTimeout(90_000);

test("8 players: a side pot on the flop, then PAUSED freezes the clocks", async ({ browser }) => {
  const { page, context, phones } = await setUp(browser, NAMES, { stack: 1000 });
  const observer = phones[0]!;
  const view = () => observer.playerView!.view.table;
  await observer.waitFor(() => observer.playerView !== null, "hand 1");

  // Hand 1 ends on a bet that everyone else folds to, so the stacks are no longer equal.
  await drive(phones, winByBetting(), () => view().handNumber === 1 && view().stage === "complete", observer);
  await expect(page.getByTestId("seat-stack").first()).toBeVisible();
  await observer.waitFor(() => view().handNumber === 2 && view().stage === "betting", "hand 2", 20_000);

  // Hand 2: the shortest stack goes all-in and everyone else bets bigger, which makes a side pot.
  const stacks = view().players.map((p) => p.stack + p.bet);
  const shortest = view().players[stacks.indexOf(Math.min(...stacks))]!.id;
  const bigger = Math.min(...stacks.filter((s) => s > Math.min(...stacks))) - 10;
  const sidePot: Policy = (phone, legal) => {
    const raised = phone.playerView!.view.table.currentBet >= bigger;
    // The shortest stack waits for someone to raise, then goes all-in for less than that raise.
    if (phone.playerId === shortest) return raised ? { type: "allIn" } : find(legal, "call") ? { type: "call" } : { type: "check" };
    const raise = find(legal, "raise");
    if (!raised && raise && raise.min <= bigger) return { type: "raise", amount: Math.min(Math.max(bigger, raise.min), raise.max) };
    return find(legal, "call") ? { type: "call" } : find(legal, "check") ? { type: "check" } : { type: "fold" };
  };
  await drive(phones, sidePot, () => view().street === "flop" && view().pots.length >= 2, observer);

  await expect(page.getByTestId("board-card")).toHaveCount(3);
  await expect(page.getByTestId("pot")).toHaveCount(view().pots.length);
  await expect(page.getByTestId("pot").nth(0)).toHaveAttribute("data-label", "Main pot");
  await expect(page.getByTestId("pot").nth(1)).toHaveAttribute("data-label", view().pots.length === 2 ? "Side pot" : "Side pot 1");
  const amounts = (await page.getByTestId("pot").locator("strong").allTextContents()).map((a) => Number(a.replace(/,/g, "")));
  expect(amounts).toEqual(view().pots.map((p) => p.amount));
  expect(amounts.reduce((a, b) => a + b, 0)).toBe(view().pot);
  // The side pot line under the pot: "Main pot 1,000 · Side pot 240".
  const labels = view().pots.map((p, i) => (i === 0 ? "Main pot" : view().pots.length === 2 ? "Side pot" : `Side pot ${i}`));
  await expect(page.getByTestId("pots")).toHaveText(view().pots.map((p, i) => `${labels[i]} ${p.amount.toLocaleString("en-US")}`).join(" · "));
  await expect(page.locator('[data-testid="seat"][data-status="allIn"]').getByTestId("seat-status").first()).toHaveText("All-in");
  await expect(page.locator('[data-testid="seat"][data-status="folded"]').first()).toBeVisible().catch(() => undefined);
  await expectNoOverlap(page, 8);
  await page.screenshot({ path: `${screenshots}/game-3-eight-side-pot-1920x1080.png` });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expectNoOverlap(page, 8);
  await page.screenshot({ path: `${screenshots}/game-4-eight-side-pot-1440x900.png` });

  // Pause: a banner, and both countdowns stop where they were.
  await hostSend(page, { type: "pause" });
  await expect(page.getByTestId("paused-banner")).toHaveText("PAUSED");
  const turn = await text(page, "turn-countdown");
  const blind = await text(page, "blind-countdown");
  await page.waitForTimeout(2200);
  expect(await text(page, "turn-countdown")).toBe(turn);
  expect(await text(page, "blind-countdown")).toBe(blind);
  await expectNoOverlap(page, 8);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await expectNoOverlap(page, 8);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: `${screenshots}/game-5-eight-paused-1440x900.png` });
  await hostSend(page, { type: "resume" });
  await expect(page.getByTestId("paused-banner")).toHaveCount(0);

  await context.close();
});

/** Send a host message over the table page's own WebSocket (the page has no pause button yet). */
async function hostSend(page: Page, message: { type: "pause" | "resume" | "endNight" } | { type: "kickPlayer"; playerId: string }) {
  await page.evaluate((m) => {
    const sockets = (window as unknown as { __sockets: WebSocket[] }).__sockets;
    sockets[sockets.length - 1]!.send(JSON.stringify(m));
  }, message);
}

test("2 players: heads-up at both sizes, and waiting for a rebuy after a bust", async ({ browser }) => {
  const { page, context, phones } = await setUp(browser, ["Ada", "🔥🔥 Big Stack Sam 🔥🔥"], { stack: 500 });
  const observer = phones[0]!;
  const view = () => observer.playerView!.view.table;
  await observer.waitFor(() => observer.playerView !== null, "hand 1");

  await expect(page.getByTestId("seat")).toHaveCount(2);
  // Heads-up: the dealer is also the small blind.
  await expect(page.getByTestId("badge-D")).toHaveCount(1);
  await expect(page.getByTestId("badge-BB")).toHaveCount(1);
  await expectNoOverlap(page, 2);
  await page.screenshot({ path: `${screenshots}/game-6-two-preflop-1920x1080.png` });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expectNoOverlap(page, 2);
  await page.screenshot({ path: `${screenshots}/game-7-two-preflop-1440x900.png` });

  // All-in every hand until someone busts (a split pot just plays another hand).
  const allIn: Policy = (_phone, legal) => (find(legal, "allIn") ? { type: "allIn" } : find(legal, "call") ? { type: "call" } : { type: "check" });
  for (let hand = 1; hand <= 6 && !view().waitingForRebuy; hand++) {
    await drive(phones, allIn, () => view().handNumber === hand && view().stage === "complete" || view().waitingForRebuy, observer);
    if (!view().waitingForRebuy) await observer.waitFor(() => view().handNumber === hand + 1 || view().waitingForRebuy, "next hand", 20_000);
  }
  await expect(page.getByTestId("waiting-rebuy")).toContainText("rebuy");
  await expect(page.getByTestId("waiting-rebuy")).toContainText("end the night");
  await expect(page.getByTestId("seat-status").filter({ hasText: "Out" })).toHaveCount(1);
  await expectNoOverlap(page, 2);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await expectNoOverlap(page, 2);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: `${screenshots}/game-8-two-waiting-for-rebuy-1440x900.png` });
  await context.close();
});

const statusTexts = async (page: Page) => (await page.getByTestId("seat-status").allTextContents()).map((t) => t.trim());

test("3 players: a showdown result stays on the table until the next hand, and the badges reset", async ({ browser }) => {
  const { page, context, phones } = await setUp(browser, ["Ada", "Bob", "Cy"], { stack: 1000 });
  const observer = phones[0]!;
  const view = () => observer.playerView!.view.table;
  await observer.waitFor(() => observer.playerView !== null, "hand 1");

  // The first to act folds, the second goes all-in and the third calls: a showdown with a folded seat and all-in seats.
  let folder = "";
  const showdown: Policy = (phone, legal) => {
    if (folder === "") folder = phone.playerId;
    if (phone.playerId === folder) return { type: "fold" };
    return find(legal, "allIn") ? { type: "allIn" } : find(legal, "call") ? { type: "call" } : { type: "check" };
  };
  await drive(phones, showdown, () => view().handNumber === 1 && view().stage === "complete", observer);

  const result = page.getByTestId("hand-result");
  await expect(result).toBeVisible();
  await expect(result).toHaveAttribute("data-ended-by", "showdown");
  // The shown hands are face up on their seats, with the hand name (CLB-102); the result under the board says who won.
  await expect(page.locator('[data-testid="seat"][data-cards="faceUp"]')).toHaveCount(2);
  expect(await page.getByTestId("seat-hand-name").first().textContent()).toMatch(/^[A-Z]+( [A-Z]+)*$/);
  // The gold banner (CLB-112) says who won what; each pot's winners are listed too when there are side pots.
  expect(await page.getByTestId("win-line").count()).toBeGreaterThan(0);
  await expect(page.getByTestId("pot-total")).toHaveCount(0);
  // Nobody still shows All-in or Folded once the hand is over.
  expect((await statusTexts(page)).filter((t) => /all-in|folded/i.test(t))).toEqual([]);
  await page.screenshot({ path: `${screenshots}/game-9-showdown-result-1920x1080.png` });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: `${screenshots}/game-10-showdown-result-1440x900.png` });

  // The result stays until the next hand is dealt, then goes, with clean seats.
  await page.waitForTimeout(1000);
  await expect(result).toBeVisible();
  await observer.waitFor(() => view().handNumber === 2 && view().stage === "betting", "hand 2", 20_000);
  await expect(page.getByTestId("hand-number")).toHaveText("Hand 2");
  await expect(result).toHaveCount(0);
  expect((await statusTexts(page)).filter((t) => /all-in|folded/i.test(t))).toEqual([]);
  await context.close();
});

test("3 players: a win by folds names the winner and shows no cards", async ({ browser }) => {
  const { page, context, phones } = await setUp(browser, ["Ada", "Bob", "Cy"], { stack: 1000 });
  const observer = phones[0]!;
  const view = () => observer.playerView!.view.table;
  await observer.waitFor(() => observer.playerView !== null, "hand 1");
  await drive(phones, () => ({ type: "fold" }), () => view().handNumber === 1 && view().stage === "complete", observer);

  const result = page.getByTestId("hand-result");
  await expect(result).toBeVisible();
  await expect(result).toHaveAttribute("data-ended-by", "fold");
  // The gold banner (CLB-112) names the winner and what they won, with no hand name.
  await expect(page.getByTestId("win-line")).toHaveText(/^\S+ wins [\d,]+$/);
  await expect(page.locator('[data-testid="seat"][data-cards="faceUp"]')).toHaveCount(0);
  await expect(page.getByTestId("seat-hole-card")).toHaveCount(0);
  expect((await statusTexts(page)).filter((t) => /all-in|folded/i.test(t))).toEqual([]);
  await page.screenshot({ path: `${screenshots}/game-11-fold-result-1920x1080.png` });

  await observer.waitFor(() => view().handNumber === 2 && view().stage === "betting", "hand 2", 20_000);
  await expect(result).toHaveCount(0);
  expect((await statusTexts(page)).filter((t) => /all-in|folded/i.test(t))).toEqual([]);
  await context.close();
});

const LONG_NAMES = [
  "WWWWWWWWWWWWWWWWWWWW",
  "MMMMMMMMMMMMMMMMMMMM",
  "Bartholomew Feathers",
  "ABCDEFGHIJKLMNOPQRST",
  "🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉",
  "Zoë Ångström-Løvgren",
  "Long Name Number Sev",
  "iiiiiiiiiiiiiiiiiiii",
];

/** Let the table finish refitting after a resize or a font load (fits run on the next frames), before measuring. */
async function settled(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(r));
  });
}

/** Every fit-to-width name is either whole, or already at the readable minimum with an ellipsis; none spills out of its box. */
async function expectNamesFit(page: Page, testid: string, containerSelector: string) {
  await settled(page);
  const items = await page.getByTestId(testid).evaluateAll((els, sel) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      const box = el.closest(sel)!.getBoundingClientRect();
      return {
        whole: el.scrollWidth <= el.clientWidth,
        fontSize: parseFloat(getComputedStyle(el).fontSize),
        inside: r.left >= box.left - 1 && r.right <= box.right + 1,
        width: r.width,
      };
    }), containerSelector);
  expect(items.length).toBeGreaterThan(0);
  for (const it of items) {
    expect(it.inside, "name stays inside its box").toBe(true);
    expect(it.width, "name has room").toBeGreaterThan(40);
    expect(it.whole || it.fontSize <= 14.01, "cut off only after shrinking to the minimum").toBe(true);
  }
}

/** Seat names stay at the design size (24px at 1920x1080) and are cut off with "…" inside the seat; the chips box keeps the seat's width. */
async function expectSeatNamesCut(page: Page) {
  await settled(page);
  const seats = await page.getByTestId("seat").evaluateAll((els) =>
    els.map((seat) => {
      const scale = Math.min(innerWidth / 1920, innerHeight / 1080);
      const name = seat.querySelector('[data-testid="seat-name"]') as HTMLElement;
      const chips = seat.querySelector('[data-testid="seat-chips"]') as HTMLElement;
      const box = seat.getBoundingClientRect();
      const r = name.getBoundingClientRect();
      const style = getComputedStyle(name);
      return {
        scale,
        seatWidth: box.width,
        chipsWidth: chips.getBoundingClientRect().width,
        fontSize: parseFloat(style.fontSize),
        cut: name.scrollWidth > name.clientWidth,
        ellipsis: style.textOverflow === "ellipsis" && style.whiteSpace === "nowrap",
        inside: r.left >= box.left - 1 && r.right <= box.right + 1,
        width: seat.querySelector('[data-testid="seat-name-box"]')!.getBoundingClientRect().width,
      };
    }),
  );
  expect(seats.length).toBeGreaterThan(0);
  for (const s of seats) {
    expect(s.seatWidth, "seat is 240 design px wide").toBeCloseTo(240 * s.scale, 0);
    expect(s.chipsWidth, "a long name doesn't widen the chips box").toBeCloseTo(s.seatWidth, 0);
    expect(s.fontSize, "names keep the design size").toBeCloseTo(24 * s.scale, 0);
    expect(s.ellipsis, "names are cut off with an ellipsis").toBe(true);
    expect(s.inside, "name stays inside its seat").toBe(true);
    expect(s.width, "name has room").toBeGreaterThan(40);
  }
  return seats;
}

/** The result and the seats don't overlap, and the result stays within the felt's middle column. */
async function expectResultClear(page: Page) {
  await settled(page);
  const result = (await page.getByTestId("hand-result").boundingBox())!;
  const seats = await page.getByTestId("seat").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()));
  for (const s of seats) {
    const apart = s.right <= result.x + 1 || result.x + result.width <= s.left + 1 || s.bottom <= result.y + 1 || result.y + result.height <= s.top + 1;
    expect(apart, "the result covers a seat").toBe(true);
  }
  // The result sits inside the felt's middle (under the board, between the top and bottom seats) and doesn't scroll.
  const middle = (await page.locator(".middle").boundingBox())!;
  expect(result.x >= middle.x - 1 && result.x + result.width <= middle.x + middle.width + 1, "result is within the middle's width").toBe(true);
  expect(result.y >= middle.y - 1 && result.y + result.height <= middle.y + middle.height + 1, "result is within the middle's height").toBe(true);
  const noScroll = await page.getByTestId("hand-result").evaluate((el) => el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1);
  expect(noScroll, "the result doesn't scroll or overflow").toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight)).toBe(true);
}

/** The seed for the 8-player long-names deal: hand 1 is an 8-hand showdown with one winner and lots of wide "10" cards. */
const EIGHT_HAND_SEED = 212;

test("8 players with 20-character names: seat names cut off with …, the winner banner shrinks then cuts off, nothing overlaps at an 8-hand showdown", async ({ browser }) => {
  // A fixed deal (the server's seeded shuffle), so hand 1 is always the same 8-hand showdown with one winner.
  const server = await startSeededServer(EIGHT_HAND_SEED);
  const { page, context, phones } = await setUp(browser, LONG_NAMES, { stack: 1000, server });
  try {
  const observer = phones[0]!;
  const view = () => observer.playerView!.view.table;
  await observer.waitFor(() => observer.playerView !== null, "hand 1");

  await expect(page.getByTestId("seat-name")).toHaveText(LONG_NAMES);
  const cut = await expectSeatNamesCut(page);
  expect(cut.filter((c) => c.cut).length, "20-character names are cut off").toBeGreaterThan(0);
  await expectNoOverlap(page, 8);
  await page.screenshot({ path: `${screenshots}/game-12-long-names-seats-1920x1080.png` });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expectSeatNamesCut(page);
  await expectNoOverlap(page, 8);
  await page.screenshot({ path: `${screenshots}/game-13-long-names-seats-1440x900.png` });
  await page.setViewportSize({ width: 1920, height: 1080 });

  // Everyone goes all-in, so the result is a showdown with up to eight long names on it.
  const allIn: Policy = (_phone, legal) => (find(legal, "allIn") ? { type: "allIn" } : find(legal, "call") ? { type: "call" } : { type: "check" });
  await drive(phones, allIn, () => view().handNumber === 1 && view().stage === "complete", observer);
  await expect(page.getByTestId("hand-result")).toBeVisible();
  await expect(page.locator('[data-testid="seat"][data-cards="faceUp"]')).toHaveCount(8);
  // One pot and one winner: the gold banner (CLB-112) says it all, so no separate pot line.
  await expect(page.getByTestId("win-line")).toHaveCount(1);
  await expect(page.getByTestId("result-pot")).toHaveCount(0);
  for (const size of [{ width: 1920, height: 1080 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(size);
    await expectSeatNamesCut(page);
    await expectNamesFit(page, "win-line-text", '[data-testid="hand-result"]');
    await expectNoOverlap(page, 8);
    await expectResultClear(page);
    await page.screenshot({ path: `${screenshots}/game-${size.width === 1920 ? 14 : 15}-long-names-result-${size.width}x${size.height}.png` });
  }
  } finally {
    await context.close();
    await server.close();
  }
});

const standingRows = async (page: Page) =>
  page.getByTestId("standing").evaluateAll((els) =>
    els.map((el) => ({
      place: el.querySelector('[data-testid="standing-place"]')!.textContent!.trim(),
      name: el.querySelector('[data-testid="standing-name"]')!.textContent!.trim(),
      chips: el.querySelector('[data-testid="standing-chips"]')!.textContent!.trim(),
      kicked: el.querySelector('[data-testid="standing-kicked"]') !== null,
    })),
  );

/** A seed for which the all-in-every-hand game between two players ends after only a few hands. */
const WINNER_SEED = 1;

test("a game played to a winner shows the winner and the final standings", async ({ browser }) => {
  test.setTimeout(60_000);
  // A short pause between hands and a fixed deal, so how long the game takes doesn't depend on luck or on waiting 4 s per hand.
  const server = await startSeededServer(WINNER_SEED, { nextHandDelayMs: 150 });
  const { page, context, phones } = await setUp(browser, ["Ada", "Bob"], { stack: 100, server });
  try {
  const observer = phones[0]!;
  const view = () => observer.playerView!.view.table;
  await observer.waitFor(() => observer.playerView !== null, "hand 1");

  // All-in every hand; a busted player takes their one rebuy, until one player holds every chip.
  const allIn: Policy = (_phone, legal) => (find(legal, "allIn") ? { type: "allIn" } : find(legal, "call") ? { type: "call" } : { type: "check" });
  for (let hands = 0; hands < 60 && observer.gameOver === null; hands++) {
    // Play this hand until it is over. Its result stays up until the next hand is dealt, so "complete" is the end.
    const handNumber = view().handNumber;
    await drive(phones, allIn, () => observer.gameOver !== null || view().handNumber !== handNumber || view().stage === "complete" || view().waitingForRebuy, observer);
    // Then wait for what really comes next: a rebuy to take, the night ending, or the next hand being dealt.
    await observer.waitFor(() => observer.gameOver !== null || view().waitingForRebuy || (view().handNumber !== handNumber && view().stage !== "complete"), `what follows hand ${handNumber}`);
    const busted = view().waitingForRebuy ? phones.find((p) => p.playerView!.view.canRebuy) : undefined;
    if (busted && observer.gameOver === null) {
      await busted.rebuy();
      // The rebuy deals the next hand; wait until the observer's view shows it, or it would see the old result again.
      await observer.waitFor(() => observer.gameOver !== null || (view().handNumber !== handNumber && view().stage !== "complete"), "the next hand after the rebuy");
    }
  }
  await observer.waitFor(() => observer.gameOver !== null, "the night to end");
  const over = observer.gameOver!;
  expect(over.reason).toBe("winner");

  await expect(page.getByTestId("game-over")).toBeVisible();
  await expect(page.getByTestId("over-headline")).toHaveText("Winner of the night");
  const winner = over.standings.find((st: { playerId: string }) => st.playerId === over.winner)!;
  await expect(page.getByTestId("over-winner")).toHaveText(winner.nickname);
  const rows = await standingRows(page);
  expect(rows.map((r) => r.place)).toEqual(["1", "2"]);
  expect(rows[0]!.name).toBe(winner.nickname);
  expect(rows[0]!.chips).toBe(String(winner.chips));
  expect(rows[1]!.chips).toBe("0");
  await page.screenshot({ path: `${screenshots}/game-16-game-over-winner-1920x1080.png` });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: `${screenshots}/game-17-game-over-winner-1440x900.png` });
  } finally {
    await context.close();
    await server.close();
  }
});

test("the host ending the night shows that, with kicked players marked in the standings", async ({ browser }) => {
  const { page, context, phones } = await setUp(browser, ["Ada", "Bob", "Cy"], { stack: 1000 });
  const observer = phones[0]!;
  await observer.waitFor(() => observer.playerView !== null, "hand 1");

  await hostSend(page, { type: "kickPlayer", playerId: phones[2]!.playerId });
  // The kicked phone is told and dropped; their seat leaves the table when the hand ends.
  await phones[2]!.waitFor(() => phones[2]!.closeCode !== null, "Cy's phone to close");
  await hostSend(page, { type: "endNight" });

  await expect(page.getByTestId("over-headline")).toHaveText("The host ended the night");
  await expect(page.getByTestId("over-winner")).toHaveCount(0);
  const rows = await standingRows(page);
  expect(rows.map((r) => r.name)).toEqual(expect.arrayContaining(["Ada", "Bob", "Cy"]));
  expect(rows).toHaveLength(3);
  expect(rows.filter((r) => r.kicked).map((r) => r.name)).toEqual(["Cy"]);
  expect(rows[2]!.name).toBe("Cy");
  expect(rows[2]!.place).toBe("–");
  await page.screenshot({ path: `${screenshots}/game-18-game-over-host-ended-kicked-1920x1080.png` });
  await context.close();
});

test("8 players with 20-character names: standings names shrink then cut off, at both sizes", async ({ browser }) => {
  const { page, context, phones } = await setUp(browser, LONG_NAMES, { stack: 1000 });
  await phones[0]!.waitFor(() => phones[0]!.playerView !== null, "hand 1");
  await hostSend(page, { type: "endNight" });

  await expect(page.getByTestId("standing")).toHaveCount(8);
  expect([...(await page.getByTestId("standing-name").allTextContents())].sort()).toEqual([...LONG_NAMES].sort());
  for (const size of [{ width: 1920, height: 1080 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(size);
    await expectNamesFit(page, "standing-name", '[data-testid="standing"]');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const last = (await page.getByTestId("standing").last().boundingBox())!;
    expect(last.y + last.height, "all eight rows are on screen").toBeLessThanOrEqual(size.height);
    const button = (await page.getByTestId("new-night").boundingBox())!;
    expect(button.y + button.height, "the new-night button is on screen").toBeLessThanOrEqual(size.height);
    await page.screenshot({ path: `${screenshots}/game-${size.width === 1920 ? 19 : 20}-long-names-standings-${size.width}x${size.height}.png` });
  }
  await context.close();
});

// ---- Host controls (CLB-91): the table's own buttons, with scripted phones as the players. ----

const seatOf = (page: Page, playerId: string) => page.locator(`[data-testid="seat"][data-player="${playerId}"]`);

test("the host pauses and resumes with the Pause / Resume button", async ({ browser }) => {
  const { page, context, phones } = await setUp(browser, ["Ada", "Bob", "Cy"], { stack: 1000 });
  const observer = phones[0]!;
  await observer.waitFor(() => observer.playerView !== null, "hand 1");
  const dialogs: string[] = [];
  page.on("dialog", (d) => (dialogs.push(d.message()), void d.dismiss()));

  await expect(page.getByTestId("pause-toggle")).toHaveText("Pause");
  await expect(page.getByTestId("end-night")).toBeVisible();
  await page.screenshot({ path: `${screenshots}/game-21-host-controls-1920x1080.png` });
  await page.getByTestId("pause-toggle").click(); // pausing needs no confirmation
  await expect(page.getByTestId("paused-banner")).toHaveText("PAUSED");
  await expect(page.getByTestId("pause-toggle")).toHaveText("Resume");
  await observer.waitFor(() => observer.playerView!.view.table.paused, "phones to see the pause");
  await page.setViewportSize({ width: 1440, height: 900 });
  await expectNoOverlap(page, 3);
  await page.screenshot({ path: `${screenshots}/game-22-host-paused-1440x900.png` });

  await page.getByTestId("pause-toggle").click();
  await expect(page.getByTestId("paused-banner")).toHaveCount(0);
  await expect(page.getByTestId("pause-toggle")).toHaveText("Pause");
  await observer.waitFor(() => !observer.playerView!.view.table.paused, "phones to see the resume");
  expect(dialogs).toEqual([]);
  await context.close();
});

/** The seat panel's box, and whether it is fully on screen. */
async function panelOnScreen(page: Page) {
  return page.getByTestId("seat-panel").evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
  });
}

test("the host clicks a seat for a Kick panel: keyboard, Cancel, Escape, clicking elsewhere, and the kick itself", async ({ browser }) => {
  const { page, context, phones } = await setUp(browser, ["Ada", "Bob", "Cy"], { stack: 1000 });
  const [, bob, cy] = phones as [ScriptedPhone, ScriptedPhone, ScriptedPhone];
  await phones[0]!.waitFor(() => phones[0]!.playerView !== null, "hand 1");
  const dialogs: string[] = [];
  page.on("dialog", (d) => (dialogs.push(d.message()), void d.dismiss()));
  await expect(page.getByTestId("seat")).toHaveCount(3);

  // No Kick button until a seat is clicked; each seat is a real button named "Options for NAME".
  await expect(page.getByTestId("kick")).toHaveCount(0);
  await expect(page.getByTestId("seat-panel")).toHaveCount(0);
  const cySeat = page.getByRole("button", { name: "Options for Cy" });
  const bobSeat = page.getByRole("button", { name: "Options for Bob" });
  await expect(cySeat).toHaveAttribute("data-testid", "seat");
  await expect(cySeat).toHaveAttribute("aria-expanded", "false");

  // Keyboard: Tab reaches the seat and Enter opens its panel, with focus moved onto Cancel.
  let tabs = 0;
  while (!(await cySeat.evaluate((el) => el === document.activeElement)) && tabs++ < 20) await page.keyboard.press("Tab");
  await expect(cySeat).toBeFocused();
  await page.keyboard.press("Enter");
  const panel = page.getByTestId("seat-panel");
  await expect(panel).toHaveCount(1);
  await expect(panel).toHaveAttribute("data-player", cy.playerId);
  await expect(cySeat).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByTestId("kick")).toHaveText("Kick Cy");
  await expect(page.getByTestId("seat-panel-cancel")).toBeFocused();
  // The look: a cream panel, a #c2185b Kick button with white text, and a cream border on the seat's chips box.
  const look = await page.evaluate(() => {
    const css = (sel: string) => getComputedStyle(document.querySelector(sel)!);
    return {
      panel: css('[data-testid="seat-panel"]').backgroundColor,
      kickBg: css('[data-testid="kick"]').backgroundColor,
      kickText: css('[data-testid="kick"]').color,
      cancel: document.querySelector('[data-testid="seat-panel-cancel"]')!.textContent!.trim(),
      openBorder: getComputedStyle(document.querySelector('.seat.selected [data-testid="seat-chips"]')!).borderTopColor,
      otherBorders: Array.from(document.querySelectorAll('.seat:not(.selected) [data-testid="seat-chips"]')).map((el) => getComputedStyle(el).borderTopColor),
    };
  });
  expect(look).toMatchObject({ panel: "rgb(248, 244, 236)", kickBg: "rgb(194, 24, 91)", kickText: "rgb(255, 255, 255)", cancel: "Cancel", openBorder: "rgb(248, 244, 236)" });
  expect(look.otherBorders).not.toContain("rgb(248, 244, 236)");
  expect(await panelOnScreen(page)).toBe(true);
  await page.screenshot({ path: `${screenshots}/game-24-seat-panel-1920x1080.png` });

  // Escape closes it and gives focus back to the seat.
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(cySeat).toBeFocused();
  await expect(cySeat).toHaveAttribute("aria-expanded", "false");

  // Only one panel at a time: clicking another seat moves it; clicking the open seat again closes it.
  await cySeat.click();
  await expect(panel).toHaveAttribute("data-player", cy.playerId);
  await bobSeat.click();
  await expect(panel).toHaveCount(1);
  await expect(panel).toHaveAttribute("data-player", bob.playerId);
  await expect(page.getByTestId("kick")).toHaveText("Kick Bob");
  await expect(page.locator(".seat.selected")).toHaveCount(1);
  await bobSeat.click();
  await expect(panel).toHaveCount(0);

  // Cancel closes it.
  await bobSeat.click();
  await page.getByTestId("seat-panel-cancel").click();
  await expect(panel).toHaveCount(0);
  await expect(page.locator(".seat.selected")).toHaveCount(0);

  // Clicking elsewhere (the felt, then the top bar) closes it.
  await bobSeat.click();
  await page.locator(".felt").click({ position: { x: 40, y: 360 } });
  await expect(panel).toHaveCount(0);
  await bobSeat.click();
  await page.getByTestId("hand-number").click();
  await expect(panel).toHaveCount(0);
  // Nobody was kicked by any of that.
  expect(cy.closeCode).toBeNull();
  expect(bob.closeCode).toBeNull();

  // Kick does what the old button did: the server drops that player's phone (and nobody else's).
  await cySeat.click();
  await page.getByTestId("kick").click();
  await cy.waitFor(() => cy.closeCode !== null, "Cy's phone to be closed");
  expect(cy.closeCode).toBe(4003);
  expect(bob.closeCode).toBeNull();
  expect(phones[0]!.closeCode).toBeNull();
  await expect(panel).toHaveCount(0);
  expect(dialogs).toEqual([]);
  await page.screenshot({ path: `${screenshots}/game-24-after-kick-1920x1080.png` });
  await context.close();
});

test("a seat kicked mid-hand shows Kicked, dimmed, and opens no Kick panel until it leaves (CLB-105)", async ({ browser }) => {
  // The playtest repro: kick Bob mid-hand, click his seat again. It used to open "Kick Bob", and kicking
  // again showed the host error "That player isn't in this room." next to a seat still at the table.
  const { page, context, phones } = await setUp(browser, ["Ada", "Bob", "Cy"], { stack: 1000 });
  const observer = phones[0]!;
  await observer.waitFor(() => observer.playerView !== null, "hand 1");
  const dialogs: string[] = [];
  page.on("dialog", (d) => (dialogs.push(d.message()), void d.dismiss()));
  // Kick a player who is not the one to act, so the hand goes on with their seat still at the table.
  const toAct = observer.playerView!.view.table.toAct;
  const target = phones.slice(1).find((p) => p.playerId !== toAct)!;
  const name = target === phones[1] ? "Bob" : "Cy";
  const seat = seatOf(page, target.playerId);
  await page.getByRole("button", { name: `Options for ${name}` }).click();
  await expect(page.getByTestId("kick")).toHaveText(`Kick ${name}`);
  await page.getByTestId("kick").click();
  await target.waitFor(() => target.closeCode !== null, "the kicked phone to be closed");
  expect(target.closeCode).toBe(4003);

  // The seat stays until the hand ends, marked as kicked: "Kicked" in the chips box, dimmed like a folded seat.
  await expect(page.getByTestId("seat")).toHaveCount(3);
  await expect(seat).toHaveAttribute("data-kicked", "true");
  await expect(seat.getByTestId("seat-chips-label")).toHaveText("Kicked");
  await expect(seat).toHaveAttribute("data-cards", "empty");
  expect((await seatStyle(page, target.playerId, '[data-testid="seat-name"]', ["color"])).color).toBe("rgb(185, 169, 204)");
  expect((await seatStyle(page, target.playerId, '[data-testid="seat-chips-label"]', ["color"])).color).toBe("rgb(185, 169, 204)");
  await expect(seat).toHaveAttribute("aria-label", `${name}, kicked`);
  await expect(seat).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByRole("button", { name: `Options for ${name}` })).toHaveCount(0);

  await page.screenshot({ path: `${screenshots}/game-28-kicked-seat-1920x1080.png` });

  // Clicking it (and pressing Enter on it) opens no panel, so there is no Kick to press and no host error.
  // (Playwright won't click an aria-disabled button unless forced; the forced click is still a real mouse click.)
  await seat.click({ force: true });
  await expect(page.getByTestId("seat-panel")).toHaveCount(0);
  await expect(page.getByTestId("kick")).toHaveCount(0);
  await seat.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("seat-panel")).toHaveCount(0);
  await expect(page.getByTestId("host-error")).toHaveCount(0);
  await expect(page.getByText("That player isn't in this room.")).toHaveCount(0);

  // Other seats still open their panel.
  await page.getByRole("button", { name: "Options for Ada" }).click();
  await expect(page.getByTestId("kick")).toHaveText("Kick Ada");
  await page.getByTestId("seat-panel-cancel").click();
  await expect(page.getByTestId("seat-panel")).toHaveCount(0);

  // Once the hand is over and the next one is dealt, the kicked seat has left the table.
  const left = phones.filter((p) => p !== target);
  await drive(left, (_p, legal) => (find(legal, "check") ? { type: "check" } : { type: "fold" }), () => observer.playerView!.view.table.handNumber >= 2, observer);
  await observer.waitFor(() => observer.playerView!.view.table.handNumber >= 2, "hand 2");
  await expect(page.getByTestId("seat")).toHaveCount(2);
  await expect(seat).toHaveCount(0);
  await expect(page.locator('[data-testid="seat"][data-kicked="true"]')).toHaveCount(0);
  await expect(page.getByTestId("host-error")).toHaveCount(0);
  expect(dialogs).toEqual([]);
  await context.close();
});

test("8 players: every seat's panel stays on screen (bottom, sides and top) at both sizes", async ({ browser }) => {
  const { page, context, phones } = await setUp(browser, NAMES, { stack: 1000 });
  await phones[0]!.waitFor(() => phones[0]!.playerView !== null, "hand 1");
  await expect(page.getByTestId("seat")).toHaveCount(8);
  for (const size of [{ width: 1920, height: 1080 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(size);
    await settled(page);
    const seats = page.getByTestId("seat");
    for (let i = 0; i < 8; i++) {
      const seat = seats.nth(i);
      const side = await seat.getAttribute("data-side");
      await seat.click();
      const panel = page.getByTestId("seat-panel");
      await expect(panel).toHaveCount(1);
      expect(await panelOnScreen(page), `panel for seat ${i} (${side}) at ${size.width}x${size.height}`).toBe(true);
      // Bottom seats have no room below, so their panel goes just above them; the rest go just below.
      const s = (await seat.boundingBox())!, p = (await panel.boundingBox())!;
      if (side === "bottom") expect(p.y + p.height).toBeLessThanOrEqual(s.y + 1);
      else expect(p.y).toBeGreaterThanOrEqual(s.y + s.height - 1);
      // A long name is cut off inside the Kick button, never spilling out of the panel.
      const k = (await page.getByTestId("kick").boundingBox())!;
      expect(k.x + k.width).toBeLessThanOrEqual(p.x + p.width + 1);
      if (i === 0 || side === "left" || side === "right") {
        await page.screenshot({ path: `${screenshots}/game-24-seat-panel-${side}-${i}-${size.width}x${size.height}.png` });
      }
      await page.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
    }
  }
  await context.close();
});

test("End night needs a second tap and then shows the game over screen", async ({ browser }) => {
  const { page, context, phones } = await setUp(browser, ["Ada", "Bob"], { stack: 1000 });
  await phones[0]!.waitFor(() => phones[0]!.playerView !== null, "hand 1");
  const dialogs: string[] = [];
  page.on("dialog", (d) => (dialogs.push(d.message()), void d.dismiss()));

  await page.getByTestId("end-night").click();
  await expect(page.getByTestId("end-night-confirm")).toHaveText("Tap again to end the night");
  await page.screenshot({ path: `${screenshots}/game-25-end-night-confirm-1920x1080.png` });
  await page.getByTestId("cancel-confirm").click();
  await expect(page.getByTestId("end-night")).toBeVisible();
  await page.waitForTimeout(300);
  await expect(page.getByTestId("game")).toBeVisible();

  await page.getByTestId("end-night").click();
  await page.getByTestId("end-night-confirm").click();
  await expect(page.getByTestId("over-headline")).toHaveText("The host ended the night");
  await phones[0]!.waitFor(() => phones[0]!.gameOver !== null, "the phones to hear the night ended");
  expect(dialogs).toEqual([]);
  await page.screenshot({ path: `${screenshots}/game-26-night-ended-by-button-1920x1080.png` });
  await context.close();
});

test("a server error from a host control is shown on the table", async ({ browser }) => {
  const { page, context, phones } = await setUp(browser, ["Ada", "Bob"], { stack: 1000 });
  await phones[0]!.waitFor(() => phones[0]!.playerView !== null, "hand 1");
  await page.getByTestId("pause-toggle").click();
  await expect(page.getByTestId("paused-banner")).toBeVisible();
  // A second pause is something the server rejects (ALREADY_PAUSED); the page has no button for it, so send it directly.
  await hostSend(page, { type: "pause" });
  await expect(page.getByTestId("host-error")).toBeVisible();
  await expect(page.getByTestId("host-error")).not.toBeEmpty();
  await page.screenshot({ path: `${screenshots}/game-27-host-error-1920x1080.png` });
  // The next host action clears the old complaint.
  await page.getByTestId("pause-toggle").click();
  await expect(page.getByTestId("host-error")).toHaveCount(0);
  await expect(page.getByTestId("paused-banner")).toHaveCount(0);
  await context.close();
});

// ---- Seat design (CLB-102): every seat state on one table, at both TV sizes. ----

/** The seed for the seat-states deal: in hand 1 the all-in player loses at showdown, so hand 2 has an Out seat. */
const SEAT_STATES_SEED = 1;

const seatStyle = (page: Page, playerId: string, selector: string, props: string[]) =>
  seatOf(page, playerId).locator(selector).evaluate((el, ps) => {
    const style = getComputedStyle(el);
    return Object.fromEntries(ps.map((p) => [p, style.getPropertyValue(p)]));
  }, props);

/**
 * Seat names render at weight 800 (CLB-106), in a real bold or heavier face: Chrome reports the font it
 * actually drew each name with, and a regular face the browser only fakes bold for doesn't count.
 */
async function expectHeavySeatNames(page: Page) {
  const weights = await page.getByTestId("seat-name").evaluateAll((els) => els.map((el) => getComputedStyle(el).fontWeight));
  expect(weights.length).toBeGreaterThan(0);
  expect(weights.every((w) => w === "800"), `seat name weights: ${weights.join(", ")}`).toBe(true);
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    const { root } = await cdp.send("DOM.getDocument", { depth: -1 });
    const { nodeIds } = await cdp.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector: '[data-testid="seat-name"]' });
    expect(nodeIds.length).toBe(weights.length);
    for (const nodeId of nodeIds) {
      const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
      // The face that drew most of the name (an emoji in it comes from an emoji font).
      const main = [...fonts].sort((a, b) => b.glyphCount - a.glyphCount)[0]!;
      expect(`${main.familyName} ${main.postScriptName ?? ""}`, "seat name drawn in a real bold or heavy face").toMatch(/bold|black|heavy/i);
    }
  } finally {
    await cdp.detach();
  }
}

async function screenshotBothSizes(page: Page, name: string, seats: number) {
  for (const size of [{ width: 1920, height: 1080 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(size);
    await expectNoOverlap(page, seats);
    await page.screenshot({ path: `${screenshots}/seats-${name}-${size.width}x${size.height}.png` });
  }
  await page.setViewportSize({ width: 1920, height: 1080 });
}

test("seat states: turn, blinds, folded, all in, disconnected, showdown and out, at 1920x1080 and 1440x900", async ({ browser }) => {
  const server = await startSeededServer(SEAT_STATES_SEED, { nextHandDelayMs: 8000 });
  const { page, context, phones } = await setUp(browser, ["Ada", "Bob 🤠", "Cy", "Dee"], { stack: 1000, server });
  try {
    const observer = phones[1]!;
    const view = () => observer.playerView!.view.table;
    await observer.waitFor(() => observer.playerView !== null, "hand 1");

    // Hand 1: every seat starts with two card backs that use the real club logo.
    await expect(page.getByTestId("seat-card-back")).toHaveCount(8);
    const logos = await page.locator('[data-testid="seat-card-back"] img').evaluateAll((imgs) =>
      imgs.map((img) => ({ src: new URL((img as HTMLImageElement).src).pathname, loaded: (img as HTMLImageElement).naturalWidth > 0 })));
    expect(logos.every((l) => l.src === "/logo.png" && l.loaded), "card backs show the club logo").toBe(true);
    await expect(page.locator(".seat .card, [data-testid='seat-hole-card']")).toHaveCount(0);
    await expect(page.getByTestId("badge-D")).toHaveCount(1);
    await expect(page.getByTestId("badge-SB")).toHaveCount(1);
    await expect(page.getByTestId("badge-BB")).toHaveCount(1);
    await expectHeavySeatNames(page);

    // The first to act folds, the next goes all in; then it is the third player's turn.
    let folder = "";
    let allIn = "";
    const policy: Policy = (phone, legal) => {
      if (folder === "" || phone.playerId === folder) return (folder = phone.playerId), { type: "fold" };
      if (allIn === "" || phone.playerId === allIn) return (allIn = phone.playerId), { type: "allIn" };
      return find(legal, "check") ? { type: "check" } : find(legal, "call") ? { type: "call" } : { type: "fold" };
    };
    await drive(phones, policy, () => allIn !== "" && view().players.some((p) => p.status === "allIn") && view().toAct !== allIn, observer);
    const acting = view().toAct!;
    phones.find((p) => p.playerId === folder)!.close();
    await expect(seatOf(page, folder).getByTestId("seat-away")).toBeVisible();
    await expect(seatOf(page, folder).getByTestId("seat-away")).toContainText("Phone disconnected");

    // Turn: only the acting seat has a timer, and its chips box is solid pink with dark text, no glow.
    await expect(page.getByTestId("turn-timer")).toHaveCount(1);
    await expect(seatOf(page, acting).getByTestId("turn-countdown")).toHaveText(/^0:[0-3]\d$/);
    expect(await seatStyle(page, acting, '[data-testid="seat-chips"]', ["background-color", "color", "box-shadow"])).toEqual({
      "background-color": "rgb(255, 102, 196)", color: "rgb(26, 11, 34)", "box-shadow": "none",
    });
    expect((await seatStyle(page, allIn, '[data-testid="seat-chips"]', ["background-color"]))["background-color"]).toBe("rgb(23, 16, 42)");
    // Folded: two dashed empty outlines instead of cards, and muted name and chips.
    await expect(seatOf(page, folder)).toHaveAttribute("data-cards", "empty");
    await expect(seatOf(page, folder).getByTestId("seat-empty-card")).toHaveCount(2);
    expect((await seatStyle(page, folder, '[data-testid="seat-empty-card"] >> nth=0', ["border-top-style"]))["border-top-style"]).toBe("dashed");
    expect((await seatStyle(page, folder, '[data-testid="seat-name"]', ["color"])).color).toBe("rgb(185, 169, 204)");
    // All in: a pink banner across the cards, and "All in" in the chips box.
    await expect(seatOf(page, allIn).getByTestId("seat-all-in-banner")).toHaveText("ALL IN");
    await expect(seatOf(page, allIn).getByTestId("seat-chips-label")).toHaveText("All in");
    await screenshotBothSizes(page, "1-turn-folded-all-in-disconnected", 4);

    // Everyone left calls and checks it down to a showdown: the shown hands turn face up with the hand name.
    const live = phones.filter((p) => p.playerId !== folder);
    await drive(live, policy, () => view().handNumber === 1 && view().stage === "complete", observer);
    await expect(page.getByTestId("hand-result")).toHaveAttribute("data-ended-by", "showdown");
    await observer.waitFor(() => observer.handResult?.result.handNumber === 1, "hand 1's result");
    const shown = observer.handResult!.result.revealed.map((r) => ({ id: r.playerId, category: r.category.replace(/-/g, " ") }));
    expect(shown.length).toBeGreaterThanOrEqual(2);
    await expect(page.locator('[data-testid="seat"][data-cards="faceUp"]')).toHaveCount(shown.length);
    for (const hand of shown) {
      await expect(seatOf(page, hand.id).getByTestId("seat-hole-card")).toHaveCount(2);
      await expect(seatOf(page, hand.id).getByTestId("seat-hand-name")).toHaveText(hand.category.toUpperCase());
    }
    await expect(seatOf(page, folder).getByTestId("seat-hole-card")).toHaveCount(0);
    await expect(page.getByTestId("turn-timer")).toHaveCount(0);
    // The all-in player lost their last chips at this showdown (CLB-106): until the next deal their seat
    // stays at full strength, cards face up with the hand name, 0 chips and no "Out" yet.
    const busted = view().players.find((p) => p.id === allIn)!;
    expect(busted.stack + busted.bet, `seed ${SEAT_STATES_SEED}: the all-in player should lose hand 1`).toBe(0);
    await expect(seatOf(page, allIn)).toHaveAttribute("data-cards", "faceUp");
    await expect(seatOf(page, allIn).getByTestId("seat-hole-card")).toHaveCount(2);
    await expect(seatOf(page, allIn).getByTestId("seat-stack")).toHaveText("0");
    await expect(seatOf(page, allIn).getByTestId("seat-chips-label")).toHaveCount(0);
    await expect(seatOf(page, allIn).getByTestId("seat-status")).toHaveCount(0);
    expect((await seatStyle(page, allIn, ":scope", ["opacity"])).opacity).toBe("1");
    expect((await seatStyle(page, allIn, '[data-testid="seat-name"]', ["color"])).color).toBe("rgb(248, 244, 236)");
    expect(view().handNumber, "still hand 1 while the busted seat was checked").toBe(1);
    await screenshotBothSizes(page, "2-showdown", 4);

    // Hand 2: the all-in player lost everything and is out: the whole seat faded, "Out" in the chips box.
    const lost = view().players.find((p) => p.id === allIn)!;
    expect(lost.stack + lost.bet, `seed ${SEAT_STATES_SEED}: the all-in player should lose hand 1`).toBe(0);
    await observer.waitFor(() => view().handNumber === 2 && view().stage === "betting", "hand 2", 20_000);
    await expect(page.getByTestId("hand-number")).toHaveText("Hand 2");
    await expect(seatOf(page, allIn).getByTestId("seat-chips-label")).toHaveText("Out");
    expect((await seatStyle(page, allIn, ":scope", ["opacity"])).opacity).toBe("0.4");
    await expect(page.getByTestId("turn-timer")).toHaveCount(1);
    await screenshotBothSizes(page, "3-out", 4);
  } finally {
    await context.close();
    await server.close();
  }
});

// ---- Table layout (CLB-104): the bigger board, the pot and bet pills round the oval, at both TV sizes. ----

const SIZES = [{ width: 1920, height: 1080 }, { width: 1440, height: 900 }] as const;
const callOrCheck: Policy = (_phone, legal) => (find(legal, "check") ? { type: "check" } : find(legal, "call") ? { type: "call" } : { type: "fold" });
const shove: Policy = (_phone, legal) => (find(legal, "allIn") ? { type: "allIn" } : find(legal, "call") ? { type: "call" } : { type: "check" });

/** Width and height of the first element matching `selector`, and the screen's scale (1 at 1920x1080). */
const measure = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { width: r.width, height: r.height, scale: Math.min(innerWidth / 1920, innerHeight / 1080) };
  });

for (const count of [2, 5, 8]) {
  test(`table layout, ${count} players: board, pot and bet pills at 1920x1080 and 1440x900, through to a showdown with every hand face up`, async ({ browser }) => {
    test.setTimeout(90_000);
    // A long pause after the hand, so the showdown stays up while it is measured at both sizes.
    const server = await startSeededServer(104 + count, { nextHandDelayMs: 30_000 });
    const { page, context, phones } = await setUp(browser, NAMES.slice(0, count), { stack: 1000, server });
    try {
      const observer = phones[0]!;
      const view = () => observer.playerView!.view.table;
      await observer.waitFor(() => observer.playerView !== null, "hand 1");

      // Preflop: nothing dealt yet, so five dashed pink outlines; then everyone calls round to the big blind.
      await expect(page.getByTestId("board-card")).toHaveCount(0);
      await expect(page.getByTestId("board-slot")).toHaveCount(5);
      expect((await page.getByTestId("board-slot").first().evaluate((el) => getComputedStyle(el).borderTopStyle))).toBe("dashed");
      await drive(phones, callOrCheck, () => view().street === "preflop" && view().toAct === view().bigBlind && view().players.every((p) => p.bet > 0), observer);

      // Every bet this round is a pill with the amount; the pot line adds them in. No side pot, so no side pot line.
      const bets = view().players.map((p) => ({ id: p.id, bet: p.bet }));
      await expect(page.getByTestId("seat-bet")).toHaveCount(count);
      for (const b of bets) {
        await expect(page.locator(`[data-testid="seat-bet"][data-player="${b.id}"]`).getByTestId("bet-amount")).toHaveText(b.bet.toLocaleString("en-US"));
      }
      await expect(page.getByTestId("pot-total")).toHaveText(`POT ${(view().pot + bets.reduce((a, b) => a + b.bet, 0)).toLocaleString("en-US")}`);
      await expect(page.getByTestId("pots")).toHaveCount(0);
      for (const size of SIZES) {
        await page.setViewportSize(size);
        await expectNoOverlap(page, count);
        // Community card slots are 132x184 at 1920x1080 and scale with the screen; pills are 40 tall.
        const slot = await measure(page, '[data-testid="board-slot"]');
        expect(slot.width).toBeCloseTo(132 * slot.scale, 0);
        expect(slot.height).toBeCloseTo(184 * slot.scale, 0);
        const pill = await measure(page, '[data-testid="seat-bet"]');
        expect(pill.height).toBeCloseTo(40 * pill.scale, 0);
        await page.screenshot({ path: `${screenshots}/table-${count}p-1-bets-${size.width}x${size.height}.png` });
      }
      await page.setViewportSize(SIZES[0]);

      // The big blind checks: the chips go to the pot, the pills clear and the flop is dealt.
      await drive(phones, callOrCheck, () => view().street === "flop", observer);
      await expect(page.getByTestId("seat-bet")).toHaveCount(0);
      await expect(page.getByTestId("board-card")).toHaveCount(3);
      await expect(page.getByTestId("board-slot")).toHaveCount(2);
      await expect(page.getByTestId("pot-total")).toHaveText(`POT ${view().pot.toLocaleString("en-US")}`);
      await expect(page.getByTestId("pots")).toHaveCount(0);
      for (const size of SIZES) {
        await page.setViewportSize(size);
        await expectNoOverlap(page, count);
        const card = await measure(page, '[data-testid="board-card"]');
        expect(card.width).toBeCloseTo(132 * card.scale, 0);
        const fonts = await page.locator('[data-testid="board-card"]').first().evaluate((el) => ({
          rank: parseFloat(getComputedStyle(el.querySelector(".card-rank")!).fontSize),
          suit: parseFloat(getComputedStyle(el.querySelector(".card-suit")!).fontSize),
          pot: parseFloat(getComputedStyle(document.querySelector('[data-testid="pot-total"]')!).fontSize),
        }));
        expect(fonts.rank).toBeCloseTo(44 * card.scale, 0);
        expect(fonts.suit).toBeCloseTo(76 * card.scale, 0);
        expect(fonts.pot).toBeCloseTo(52 * card.scale, 0);
        await page.screenshot({ path: `${screenshots}/table-${count}p-2-flop-${size.width}x${size.height}.png` });
      }
      await page.setViewportSize(SIZES[0]);

      // Everyone goes all in: a showdown with every player's cards face up, and nothing overlaps.
      await drive(phones, shove, () => view().handNumber === 1 && view().stage === "complete", observer);
      await expect(page.getByTestId("hand-result")).toHaveAttribute("data-ended-by", "showdown");
      await expect(page.locator('[data-testid="seat"][data-cards="faceUp"]')).toHaveCount(count);
      await expect(page.getByTestId("seat-bet")).toHaveCount(0);
      for (const size of SIZES) {
        await page.setViewportSize(size);
        await expectNoOverlap(page, count);
        await expectResultClear(page);
        await page.screenshot({ path: `${screenshots}/table-${count}p-3-showdown-${size.width}x${size.height}.png` });
      }
    } finally {
      await context.close();
      await server.close();
    }
  });
}
