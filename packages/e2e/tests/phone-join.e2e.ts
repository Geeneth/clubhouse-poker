// The phone's join flow in a real browser at 390x844, against the real server and a scripted table.
import { mkdirSync } from "node:fs";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { ScriptedPhone, ScriptedTable, ownNetwork } from "../helpers/client";

const screenshots = "screenshots";
mkdirSync(screenshots, { recursive: true });

const RATE_LIMIT_MESSAGE = "Too many failed attempts. Wait a minute and try again.";

/** A phone page on its own network, 390x844. Returns the context too, for reopening the page. */
async function openPhone(browser: Browser, path = "/play/", headers = ownNetwork()) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, extraHTTPHeaders: headers });
  const page = await context.newPage();
  await page.goto(path);
  return { context, page, headers };
}

async function fillAndJoin(page: Page, code: string, nickname: string) {
  await page.getByTestId("join-code").fill(code);
  await page.getByTestId("join-nickname").fill(nickname);
  await page.getByTestId("join").click();
}

async function expectBigTargets(page: Page) {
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

test("joins from a link with the code filled in, and sees the other players live", async ({ browser }) => {
  const table = await ScriptedTable.create(undefined, ownNetwork());
  const bob = await ScriptedPhone.join(table.roomCode, "Bob", undefined, ownNetwork());
  const { page } = await openPhone(browser, `/play/?code=${table.roomCode.toLowerCase()}`);

  await expect(page.getByTestId("join-code")).toHaveValue(table.roomCode);
  await page.screenshot({ path: `${screenshots}/phone-join-1-form-390x844.png` });
  await expectBigTargets(page);

  await page.getByTestId("join-nickname").fill("Ada");
  await page.getByTestId("join").click();
  await expect(page.getByTestId("my-name")).toHaveText("Ada");
  await expect(page.getByTestId("player")).toHaveText([/Ada\s*you/, /Bob/]);
  await expect(page.getByTestId("waiting-note")).toContainText("Waiting for the host");
  await expect.poll(() => table.lobby?.players.map((p) => p.nickname)).toEqual(["Bob", "Ada"]);
  await page.screenshot({ path: `${screenshots}/phone-join-2-waiting-390x844.png` });
  await expectBigTargets(page);

  const cy = await ScriptedPhone.join(table.roomCode, "Cy", undefined, ownNetwork());
  await expect(page.getByTestId("player")).toHaveCount(3);
  await expect(page.getByTestId("players")).toContainText("Cy");
  bob.close();
  await expect(page.getByTestId("player").filter({ hasText: "Bob" })).toContainText("reconnecting");
  cy.close();
  table.close();
});

test("each server error shows in plain words next to the right field", async ({ browser }) => {
  const table = await ScriptedTable.create(undefined, ownNetwork());
  await ScriptedPhone.join(table.roomCode, "Ada", undefined, ownNetwork());
  const { page } = await openPhone(browser);

  // Empty form: both fields complain before anything is sent.
  await page.getByTestId("join").click();
  await expect(page.getByTestId("code-error")).toHaveText("Enter the room code.");
  await expect(page.getByTestId("nickname-error")).toHaveText("Enter a nickname.");

  await fillAndJoin(page, "ZZZZZZ", "Bea");
  await expect(page.getByTestId("code-error")).toContainText("Room not found");
  await expect(page.getByTestId("nickname-error")).toHaveCount(0);

  await fillAndJoin(page, table.roomCode, "Ada");
  await expect(page.getByTestId("nickname-error")).toContainText("already taken");
  await expect(page.getByTestId("code-error")).toHaveCount(0);

  await fillAndJoin(page, table.roomCode, "A".repeat(25));
  await expect(page.getByTestId("nickname-error")).toContainText("1 to 20 characters");
  await page.screenshot({ path: `${screenshots}/phone-join-3-errors-390x844.png` });

  // Fill the room (8 players), then a ninth is turned away.
  const others: ScriptedPhone[] = [];
  for (const name of ["P2", "P3", "P4", "P5", "P6", "P7", "P8"]) {
    others.push(await ScriptedPhone.join(table.roomCode, name, undefined, ownNetwork()));
  }
  await fillAndJoin(page, table.roomCode, "Ninth");
  await expect(page.getByTestId("code-error")).toContainText("full");

  // Started game.
  await table.start();
  await fillAndJoin(page, table.roomCode, "Late");
  await expect(page.getByTestId("code-error")).toHaveText("This game has already started.");

  for (const p of others) p.close();
  table.close();
});

test("too many failed joins: a message and Join disabled for 60 seconds", async ({ browser }) => {
  const { page } = await openPhone(browser);
  await page.clock.install();
  await page.reload();
  await page.getByTestId("join-nickname").fill("Ada");
  await page.getByTestId("join-code").fill("NOPE");
  for (let i = 0; i < 10; i++) {
    await page.getByTestId("join").click();
    await expect(page.getByTestId("code-error")).toContainText("Room not found");
  }
  await page.getByTestId("join").click();
  await expect(page.getByTestId("form-error")).toHaveText(RATE_LIMIT_MESSAGE);
  await expect(page.getByTestId("join")).toBeDisabled();
  await page.screenshot({ path: `${screenshots}/phone-join-4-rate-limited-390x844.png` });

  await page.clock.fastForward(59_000);
  await expect(page.getByTestId("join")).toBeDisabled();
  await page.clock.fastForward(1_500);
  await expect(page.getByTestId("join")).toBeEnabled();
  await expect(page.getByTestId("form-error")).toHaveCount(0);
});

test("reopening the page gets the same seat back", async ({ browser }) => {
  const table = await ScriptedTable.create(undefined, ownNetwork());
  const { context, page } = await openPhone(browser);
  await fillAndJoin(page, table.roomCode, "Ada");
  await expect(page.getByTestId("my-name")).toHaveText("Ada");
  const seatId = table.lobby?.players[0]?.id;

  await page.close();
  const again = await context.newPage();
  await again.goto("/play/");
  await expect(again.getByTestId("my-name")).toHaveText("Ada");
  expect(table.lobby?.players).toHaveLength(1);
  expect(table.lobby?.players[0]?.id).toBe(seatId);
  table.close();
});

test("a lost seat or a vanished room lands on the form with code and nickname filled in", async ({ browser }) => {
  const table = await ScriptedTable.create(undefined, ownNetwork());
  const { context, page } = await openPhone(browser);
  await fillAndJoin(page, table.roomCode, "Ada");
  await expect(page.getByTestId("my-name")).toHaveText("Ada");

  // The phone goes away and the seat is lost while it's gone (here the host removes it; the server
  // also does this itself after 60 seconds away in the lobby). The saved token no longer works.
  const seatId = table.lobby!.players[0]!.id;
  await page.close();
  await table.kick(seatId);
  const again = await context.newPage();
  await again.goto("/play/");
  await expect(again.getByTestId("join-form")).toBeVisible();
  await expect(again.getByTestId("join-code")).toHaveValue(table.roomCode);
  await expect(again.getByTestId("join-nickname")).toHaveValue("Ada");
  await again.screenshot({ path: `${screenshots}/phone-join-5-lost-seat-390x844.png` });

  // And the form works: tap Join to take a fresh seat.
  await again.getByTestId("join").click();
  await expect(again.getByTestId("my-name")).toHaveText("Ada");
  table.close();
});

test("kicked in the lobby: 'The host removed you' with Join again", async ({ browser }) => {
  const table = await ScriptedTable.create(undefined, ownNetwork());
  const { page } = await openPhone(browser);
  await fillAndJoin(page, table.roomCode, "Ada");
  await expect(page.getByTestId("my-name")).toHaveText("Ada");
  await table.kick(table.lobby!.players[0]!.id);

  await expect(page.getByTestId("kicked")).toContainText("The host removed you");
  await page.screenshot({ path: `${screenshots}/phone-join-6-kicked-390x844.png` });
  await expectBigTargets(page);
  // No automatic reconnect: the table never sees them come back.
  await page.waitForTimeout(1500);
  expect(table.lobby?.players).toHaveLength(0);

  await page.getByTestId("join-again").click();
  await expect(page.getByTestId("join-code")).toHaveValue(table.roomCode);
  await expect(page.getByTestId("join-nickname")).toHaveValue("Ada");
  await page.getByTestId("join").click();
  await expect(page.getByTestId("my-name")).toHaveText("Ada");
  await expect.poll(() => table.lobby?.players.length).toBe(1);
  table.close();
});

test("opened on another device: says so and doesn't reconnect", async ({ browser }) => {
  const table = await ScriptedTable.create(undefined, ownNetwork());
  const { context, page } = await openPhone(browser);
  await fillAndJoin(page, table.roomCode, "Ada");
  await expect(page.getByTestId("my-name")).toHaveText("Ada");

  // A second page with the same saved token takes the seat over.
  const other = await context.newPage();
  await other.goto("/play/");
  await expect(other.getByTestId("my-name")).toHaveText("Ada");

  await expect(page.getByTestId("replaced")).toContainText("You opened this seat on another device");
  await page.screenshot({ path: `${screenshots}/phone-join-7-replaced-390x844.png` });
  await page.waitForTimeout(2500);
  await expect(page.getByTestId("replaced")).toBeVisible();
  await expect(other.getByTestId("my-name")).toHaveText("Ada");
  table.close();
});
