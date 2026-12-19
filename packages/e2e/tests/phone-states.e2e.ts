// The phone's other screens in a real browser at 390x844, against the real server and a scripted table:
// folded, all-in, the result of a hand, busted with a rebuy (as a spectator), a dropped connection,
// being kicked during a game, and the final standings.
import { mkdirSync } from "node:fs";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { ScriptedTable, ownNetwork } from "../helpers/client";
import { startSeededServer } from "../helpers/seeded-server";

const screenshots = "screenshots";
const BUSTED_SEED = 7;
mkdirSync(screenshots, { recursive: true });

interface TestWindow {
  __sockets: WebSocket[];
  __blockSockets: boolean;
}

async function openPhone(browser: Browser, code: string, nickname: string, base = ""): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, extraHTTPHeaders: ownNetwork() });
  const page = await context.newPage();
  // Keep every WebSocket the page opens, and let a test make new ones fail (a dead network).
  await page.addInitScript(() => {
    const w = window as unknown as TestWindow;
    w.__sockets = [];
    w.__blockSockets = false;
    const Real = window.WebSocket;
    window.WebSocket = class extends Real {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(w.__blockSockets ? "ws://127.0.0.1:1/" : url, protocols);
        w.__sockets.push(this);
      }
    };
  });
  await page.goto(`${base}/play/?code=${code}`);
  await page.getByTestId("join-nickname").fill(nickname);
  await page.getByTestId("join").click();
  await expect(page.getByTestId("my-name")).toHaveText(nickname);
  return page;
}

const socketCount = (page: Page) => page.evaluate(() => (window as unknown as TestWindow).__sockets.length);
const dropConnection = (page: Page, blockReconnect: boolean) =>
  page.evaluate((block) => {
    const w = window as unknown as TestWindow;
    w.__blockSockets = block;
    w.__sockets.forEach((s) => s.close());
  }, blockReconnect);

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

/** Wait for the phone that has the turn. */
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

const chips = async (page: Page) => Number(await page.getByTestId("my-chips").innerText());

test("folded and all-in each have their own screen, and every hand ends with who won and what you won or lost", async ({ browser }) => {
  const table = await ScriptedTable.create(undefined, ownNetwork());
  await table.settings({ startingStack: 1000, turnTimerSeconds: 60 });
  const pages = [await openPhone(browser, table.roomCode, "Ada"), await openPhone(browser, table.roomCode, "Bob"), await openPhone(browser, table.roomCode, "Cy")];
  await table.start();

  const shover = await whoseTurn(pages);
  await expect(shover.getByTestId("state-folded")).toHaveCount(0);
  await expect(shover.getByTestId("state-allin")).toHaveCount(0);
  await shover.getByTestId("amount-range").press("End");
  await expect(shover.getByTestId("act-raise")).toHaveText(/^All-in \d+$/);
  await shover.getByTestId("act-raise").click();
  await expect(shover.getByTestId("state-allin")).toContainText("You're all-in");
  await expect(shover.getByTestId("state-folded")).toHaveCount(0);
  await shover.screenshot({ path: `${screenshots}/phone-states-1-allin-390x844.png` });
  await expectFits(shover);

  const folder = await whoseTurn(pages.filter((p) => p !== shover));
  await folder.getByTestId("act-fold").click();
  await expect(folder.getByTestId("state-folded")).toContainText("You folded");
  await expect(folder.getByTestId("state-allin")).toHaveCount(0);
  await expect(folder.getByTestId("hole-cards")).toHaveClass(/dim/);
  await folder.screenshot({ path: `${screenshots}/phone-states-2-folded-390x844.png` });
  await expectFits(folder);

  // The last player calls: the hand ends and every phone shows who won and its own gain or loss.
  const caller = pages.find((p) => p !== shover && p !== folder)!;
  await whoseTurn([caller]);
  await caller.getByTestId(await caller.getByTestId("act-call").count() ? "act-call" : "act-allIn").click();
  for (const page of pages) {
    await expect(page.getByTestId("hand-result")).toBeVisible();
    await expect(page.getByTestId("hand-result-winners")).toContainText(/^Pot: .+ won \d+/);
    await expect(page.getByTestId("hand-result-mine")).toHaveText(/^You (won|lost) \d+$|^You broke even$/);
  }
  // The amounts add up to what happened to each stack: the loser lost 1000 (or 20 or 10 for a folder).
  const texts = await Promise.all(pages.map((p) => p.getByTestId("hand-result-mine").innerText()));
  const net = texts.map((t) => (t.startsWith("You won") ? Number(t.split(" ")[2]) : t.startsWith("You lost") ? -Number(t.split(" ")[2]) : 0));
  expect(net.reduce((a, b) => a + b, 0), "chips are only moved around").toBe(0);
  await pages.find((p) => p !== folder)!.screenshot({ path: `${screenshots}/phone-states-3-hand-result-390x844.png` });
  await expectFits(pages[0]!);
  table.close();
});

test("busted: 'You're out', a rebuy, the table without hole cards, then back in from the next hand", async ({ browser }) => {
  // A fixed deal (the server's seeded shuffle), so the shove-call-fold hands always play out the same way.
  const server = await startSeededServer(BUSTED_SEED);
  const table = await ScriptedTable.create(server.url, ownNetwork());
  await table.settings({ startingStack: 500, turnTimerSeconds: 60 });
  const pages = [await openPhone(browser, table.roomCode, "Ada", server.url), await openPhone(browser, table.roomCode, "Bob", server.url), await openPhone(browser, table.roomCode, "Cy", server.url)];
  await table.start();

  // Shove, call and fold every hand until someone busts (a chopped pot just means another hand).
  const busted = () => Promise.all(pages.map((p) => p.getByTestId("spectator").isVisible())).then((v) => v.findIndex(Boolean));
  for (let hand = 1; hand <= 8 && (await busted()) < 0; hand++) {
    const first = await whoseTurn(pages);
    await first.getByTestId("amount-range").press("End");
    await first.getByTestId("act-raise").click();
    const second = await whoseTurn(pages.filter((p) => p !== first));
    await second.getByTestId(await second.getByTestId("act-call").count() ? "act-call" : "act-allIn").click();
    if ((await table.tableView?.view.stage) !== "complete") {
      // The third player is still to act: fold.
      const third = await whoseTurn(pages.filter((p) => p !== first && p !== second));
      await third.getByTestId("act-fold").click();
    }
    await expect.poll(async () => (await busted()) >= 0 || table.tableView?.view.handNumber === hand + 1, { timeout: 15_000 }).toBe(true);
  }
  const outIndex = await busted();
  expect(outIndex, "someone busted").toBeGreaterThanOrEqual(0);
  const out = pages[outIndex]!;
  const others = pages.filter((p) => p !== out);

  await expect(out.getByTestId("spectator-title")).toHaveText("You're out");
  await expect(out.getByTestId("rebuy")).toBeEnabled();
  await expect(out.getByTestId("hole-card")).toHaveCount(0);
  await expect(out.getByTestId("spectator-player")).toHaveCount(3);
  await out.screenshot({ path: `${screenshots}/phone-states-4-busted-390x844.png` });
  await expectFits(out);

  // Rebuy during the next hand: they're back in from the hand after it, and still see no hole cards.
  const handNumber = table.tableView!.view.handNumber;
  await expect.poll(() => table.tableView?.view.handNumber).toBeGreaterThan(handNumber);
  await expect(out.getByTestId("hole-card")).toHaveCount(0);
  await out.getByTestId("rebuy").click();
  await expect(out.getByTestId("rebuy-pending")).toHaveText("You're back in from the next hand");
  await expect(out.getByTestId("rebuy")).toHaveCount(0);
  await expect(out.getByTestId("hole-card")).toHaveCount(0);
  await out.screenshot({ path: `${screenshots}/phone-states-5-rebuy-pending-390x844.png` });

  // The two still playing finish the hand; the next one deals the rebuyer in.
  const actor = await whoseTurn(others);
  await actor.getByTestId("act-fold").click();
  await expect(out.getByTestId("hole-card")).toHaveCount(2);
  // They got the starting stack back (less any blind posted in the new hand).
  const stack = await chips(out);
  expect(stack).toBeGreaterThan(480);
  expect(stack).toBeLessThanOrEqual(500);
  table.close();
  await server.close();
});

test("a dropped connection shows a banner, reconnects on its own and comes back to the current state", async ({ browser }) => {
  const table = await ScriptedTable.create(undefined, ownNetwork());
  await table.settings({ startingStack: 1000, turnTimerSeconds: 60 });
  const pages = [await openPhone(browser, table.roomCode, "Ada"), await openPhone(browser, table.roomCode, "Bob")];
  await table.start();
  const actor = await whoseTurn(pages);
  const waiter = pages.find((p) => p !== actor)!;
  await expect(actor.getByTestId("reconnecting-banner")).toHaveCount(0);

  // The connection drops and can't come back yet: banner, buttons disabled, and the table sees them gone.
  await dropConnection(actor, true);
  await expect(actor.getByTestId("reconnecting-banner")).toContainText("Reconnecting");
  await expect(actor.getByTestId("act-fold")).toBeDisabled();
  await expect.poll(() => table.tableView?.view.players.filter((p) => !p.connected).length).toBe(1);
  await actor.screenshot({ path: `${screenshots}/phone-states-6-reconnecting-390x844.png` });
  await expectFits(actor);

  // The game goes on without them: they come back to the new state, with the same seat and chips.
  await actor.evaluate(() => ((window as unknown as TestWindow).__blockSockets = false));
  await expect(actor.getByTestId("reconnecting-banner")).toHaveCount(0, { timeout: 20_000 });
  await expect(actor.getByTestId("hole-card")).toHaveCount(2);
  await expect(actor.getByTestId("act-fold")).toBeEnabled();
  await expect(actor.getByTestId("turn")).toContainText("Your turn");
  await expect(actor.getByTestId("my-chips")).toHaveText("995");
  await expect.poll(() => table.tableView?.view.players.every((p) => p.connected)).toBe(true);

  // And it works: act, and the other phone gets the turn.
  await actor.getByTestId("act-call").click();
  await expect(waiter.getByTestId("turn")).toContainText("Your turn");

  // A drop while it's the other's turn: when they return the screen shows what changed meanwhile.
  await dropConnection(waiter, true);
  await expect(waiter.getByTestId("reconnecting-banner")).toBeVisible();
  await waiter.evaluate(() => ((window as unknown as TestWindow).__blockSockets = false));
  await expect(waiter.getByTestId("reconnecting-banner")).toHaveCount(0, { timeout: 20_000 });
  await expect(waiter.getByTestId("turn")).toContainText("Your turn");
  table.close();
});

test("kicked during a game: 'The host removed you from the game' and no automatic reconnect", async ({ browser }) => {
  const table = await ScriptedTable.create(undefined, ownNetwork());
  await table.settings({ startingStack: 1000, turnTimerSeconds: 60 });
  const pages = [await openPhone(browser, table.roomCode, "Ada"), await openPhone(browser, table.roomCode, "Bob"), await openPhone(browser, table.roomCode, "Cy")];
  await table.start();
  await expect(pages[2]!.getByTestId("hole-card")).toHaveCount(2);

  const victim = table.tableView!.view.players.find((p) => p.nickname === "Cy")!;
  const sockets = await socketCount(pages[2]!);
  await table.kick(victim.id);

  const page = pages[2]!;
  await expect(page.getByTestId("kicked")).toContainText("The host removed you from the game");
  await expect(page.getByTestId("hole-card")).toHaveCount(0);
  await expect(page.getByTestId("hand")).toHaveCount(0);
  await page.screenshot({ path: `${screenshots}/phone-states-7-kicked-in-game-390x844.png` });
  await expectFits(page);
  // The reconnect delay is 1 second: wait past it and see that nothing came back.
  await page.waitForTimeout(2500);
  expect(await socketCount(page)).toBe(sockets);
  await expect(page.getByTestId("kicked")).toBeVisible();
  await expect(page.getByTestId("reconnecting-banner")).toHaveCount(0);
  expect(table.tableView?.view.players.find((p) => p.id === victim.id)?.connected ?? false).toBe(false);
  // The others play on.
  await expect(pages[0]!.getByTestId("hand")).toBeVisible();
  table.close();
});

test("game over: the final standings with your own place highlighted", async ({ browser }) => {
  const table = await ScriptedTable.create(undefined, ownNetwork());
  await table.settings({ startingStack: 1000, turnTimerSeconds: 60 });
  const pages = [await openPhone(browser, table.roomCode, "Ada"), await openPhone(browser, table.roomCode, "Bob")];
  await table.start();
  await expect(pages[0]!.getByTestId("hole-card")).toHaveCount(2);
  await table.endNight();

  for (const [i, name] of ["Ada", "Bob"].entries()) {
    const page = pages[i]!;
    await expect(page.getByTestId("game-over")).toBeVisible();
    await expect(page.getByTestId("over-subline")).toContainText("The host ended the night");
    await expect(page.getByTestId("standing")).toHaveCount(2);
    // Exactly one row is highlighted, and it's this player's.
    await expect(page.locator('[data-testid="standing"][aria-current="true"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="standing"][aria-current="true"]')).toContainText(name);
    await expect(page.getByTestId("standing-me")).toHaveCount(1);
    await expect(page.getByTestId("hand")).toHaveCount(0);
  }
  await pages[1]!.screenshot({ path: `${screenshots}/phone-states-8-game-over-390x844.png` });
  await expectFits(pages[1]!);

  // Opening the page again later still shows the standings.
  await pages[0]!.reload();
  await expect(pages[0]!.getByTestId("game-over")).toBeVisible();
  table.close();
});
