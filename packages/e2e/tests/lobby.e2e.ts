// The table's lobby in a real browser, with scripted phones joining over WebSocket.
import { mkdirSync } from "node:fs";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { ScriptedPhone, baseUrl } from "../helpers/client";

const screenshots = "screenshots";
mkdirSync(screenshots, { recursive: true });

let nextNetwork = 1;

/** A table page that the server sees as its own network, so tests never share the open-rooms limit. */
async function openTable(browser: Browser, width = 1920, height = 1080): Promise<Page> {
  const n = nextNetwork++ + (process.pid % 200) * 100;
  const context = await browser.newContext({
    viewport: { width, height },
    extraHTTPHeaders: { "x-forwarded-for": `10.77.${Math.floor(n / 250) % 250}.${(n % 250) + 1}` },
  });
  const page = await context.newPage();
  page.on("dialog", () => {
    throw new Error("The table must not use browser pop-ups");
  });
  await page.goto("/");
  return page;
}

async function createRoom(page: Page): Promise<string> {
  await page.getByTestId("create-room").click();
  const code = page.getByTestId("room-code");
  await expect(code).toBeVisible();
  return ((await code.textContent()) ?? "").trim();
}

const NAMES = [
  "ABCDEFGHIJKLMNOPQRST", // 20 characters
  "WWWWWWWWWWWWWWWWWWWW", // 20 wide characters
  "🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉", // 20 emoji
  "👨‍👩‍👧‍👦 Family 🏳️‍🌈 night 🇬🇧", // joined emoji count as one
  "Ada",
  "Bob 🤠",
  "Zoë Ångström-Løvgren", // 20 characters, accents
  "🔥🔥 Big Stack Sam 🔥🔥",
];

async function expectNoOverlap(page: Page) {
  const boxes = await page.getByTestId("player").evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      const name = el.querySelector('[data-testid="player-name"]')!;
      const kick = el.querySelector('[data-testid="kick"]')!.getBoundingClientRect();
      const n = name.getBoundingClientRect();
      return {
        left: r.left, right: r.right, top: r.top, bottom: r.bottom,
        nameFits: name.scrollWidth <= name.clientWidth + 1 && n.right <= kick.left + 1 && n.right <= r.right,
        kickInside: kick.right <= r.right + 1 && kick.bottom <= r.bottom + 1,
      };
    }),
  );
  expect(boxes).toHaveLength(8);
  for (const b of boxes) {
    expect(b.nameFits).toBe(true);
    expect(b.kickInside).toBe(true);
  }
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i]!, c = boxes[j]!;
      const apart = a.right <= c.left + 1 || c.right <= a.left + 1 || a.bottom <= c.top + 1 || c.bottom <= a.top + 1;
      expect(apart, `player ${i} and ${j} overlap`).toBe(true);
    }
  }
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(fits, "no sideways scrolling").toBe(true);
}

test("create a room, fill it with phones, kick, change settings and start", async ({ browser }) => {
  const page = await openTable(browser);
  await expect(page.getByTestId("create-room")).toBeEnabled();
  await page.screenshot({ path: `${screenshots}/lobby-0-create-1920x1080.png` });
  const code = await createRoom(page);
  expect(code).toMatch(/^[A-Z0-9]{3,8}$/);

  // The room code is big, and the QR code and address point at the phone page on this site.
  const size = await page.getByTestId("room-code").evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(size).toBeGreaterThanOrEqual(120);
  await expect(page.getByTestId("join-url")).toHaveText(`${baseUrl()}/play/?code=${code}`);
  await expect(page.getByRole("img", { name: /QR code/ })).toBeVisible();
  await expect(page.getByTestId("start")).toBeDisabled();
  await expect(page.getByTestId("start-hint")).toContainText("2 to 8");
  await page.screenshot({ path: `${screenshots}/lobby-1-empty-1920x1080.png` });

  // Players appear live, in join order, with long and emoji names.
  const phones: ScriptedPhone[] = [];
  for (const name of NAMES) phones.push(await ScriptedPhone.join(code, name));
  await expect(page.getByTestId("player-name")).toHaveText(NAMES);
  await expect(page.getByTestId("player-count")).toHaveText("8/8");
  await expect(page.getByTestId("start")).toBeEnabled();
  await expectNoOverlap(page);
  await page.screenshot({ path: `${screenshots}/lobby-2-eight-players-1920x1080.png` });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expectNoOverlap(page);
  await page.screenshot({ path: `${screenshots}/lobby-3-eight-players-1440x900.png` });

  // A phone that drops gets a clear marker.
  phones[4]!.close();
  const ada = page.getByTestId("player").nth(4);
  await expect(ada.getByTestId("away")).toBeVisible();
  await expect(page.getByTestId("player").nth(3).getByTestId("away")).toHaveCount(0);
  await page.screenshot({ path: `${screenshots}/lobby-4-disconnected-1440x900.png` });

  // Kick needs a second tap on the page.
  const victim = page.getByTestId("player").nth(5);
  await victim.getByTestId("kick").click();
  await expect(victim.getByTestId("kick")).toHaveText("Tap again to kick");
  await expect(page.getByTestId("player")).toHaveCount(8);
  await page.screenshot({ path: `${screenshots}/lobby-5-kick-confirm-1440x900.png` });
  await victim.getByTestId("kick").click();
  await expect(page.getByTestId("player")).toHaveCount(7);
  await phones[5]!.waitFor(() => phones[5]!.closeCode !== null, "the kicked phone to close");
  expect(phones[5]!.closeCode).toBe(4003);
  await expect(page.getByTestId("player-name")).not.toContainText(["Bob 🤠"]);

  // Settings: a bad value shows the server's reason next to the field, good values stick.
  const stack = page.getByTestId("setting-stack");
  await stack.fill("50");
  await stack.press("Enter");
  await expect(page.getByTestId("error-stack")).toContainText("Starting stack");
  await stack.fill("abc");
  await stack.blur();
  await expect(page.getByTestId("error-stack")).toHaveText("Enter a whole number.");
  await page.screenshot({ path: `${screenshots}/lobby-6-invalid-settings-1440x900.png` });
  await stack.fill("2500");
  await stack.blur();
  await expect(page.getByTestId("error-stack")).toHaveText("");
  await page.getByTestId("speed-fast").click();
  const timer = page.getByTestId("setting-timer");
  await expect(timer).toHaveValue("30");
  await timer.fill("5");
  await timer.blur();
  await expect(page.getByTestId("error-timer")).toContainText("Turn timer");
  await timer.fill("45");
  await timer.blur();
  const phone = phones[0]!;
  await phone.waitFor(
    () => {
      const s = phone.lobby?.settings;
      return s?.startingStack === 2500 && s.blindSpeed === "fast" && s.turnTimerSeconds === 45;
    },
    "the settings to reach the phones",
  );
  await expect(page.getByTestId("error-timer")).toHaveText("");
  await expect(page.getByTestId("speed-fast")).toHaveAttribute("aria-checked", "true");
  await page.screenshot({ path: `${screenshots}/lobby-7-settings-1440x900.png` });

  // Start.
  await page.getByTestId("start").click();
  await phone.waitFor(() => phone.playerView !== null, "the game to start");
  await expect(page.getByTestId("lobby")).toHaveCount(0);
  await expect(page.getByText("Game in progress")).toBeVisible();
  await page.screenshot({ path: `${screenshots}/lobby-8-started-1440x900.png` });

  // Reloading in a game rejoins it as host.
  await page.reload();
  await expect(page.getByText("Game in progress")).toBeVisible();
  for (const p of phones) p.close();
  await page.context().close();
});

test("Start waits for two players", async ({ browser }) => {
  const page = await openTable(browser, 1440, 900);
  const code = await createRoom(page);
  await expect(page.getByTestId("start")).toBeDisabled();
  const first = await ScriptedPhone.join(code, "Ada");
  await expect(page.getByTestId("player")).toHaveCount(1);
  await expect(page.getByTestId("start")).toBeDisabled();
  const second = await ScriptedPhone.join(code, "Bob");
  await expect(page.getByTestId("start")).toBeEnabled();
  await expect(page.getByTestId("start-hint")).toHaveCount(0);
  first.close();
  second.close();
  await page.context().close();
});

test("reloading the table page shows the same lobby", async ({ browser }) => {
  const page = await openTable(browser, 1440, 900);
  const code = await createRoom(page);
  const phone = await ScriptedPhone.join(code, "Ada");
  await expect(page.getByTestId("player-name")).toHaveText(["Ada"]);
  await page.reload();
  await expect(page.getByTestId("room-code")).toHaveText(code);
  await expect(page.getByTestId("player-name")).toHaveText(["Ada"]);
  // A player who joins while the page is open still shows up after the reload.
  const late = await ScriptedPhone.join(code, "Bob");
  await expect(page.getByTestId("player-name")).toHaveText(["Ada", "Bob"]);
  phone.close();
  late.close();
  await page.context().close();
});

test("if the saved room is gone, the table goes back to Create room", async ({ browser }) => {
  const page = await openTable(browser, 1440, 900);
  await page.evaluate(() => {
    localStorage.setItem("clubhouse:host:room", "ZZZZ");
    localStorage.setItem("clubhouse:host:token:ZZZZ", "not-a-real-token");
  });
  await page.reload();
  await expect(page.getByTestId("create-room")).toBeVisible();
  await expect(page.getByTestId("create-room")).toBeEnabled();
  expect(await page.evaluate(() => localStorage.getItem("clubhouse:host:room"))).toBeNull();
  // And a new room can be made from there.
  await createRoom(page);
  await page.context().close();
});

test("a network with too many rooms open is told so in plain words", async ({ browser }) => {
  const page = await openTable(browser, 1440, 900);
  await createRoom(page);
  await page.context().close();
  // Same network (same header), no saved room: three more rooms fill the limit, the fourth is refused.
  const headers = { "x-forwarded-for": "10.99.0.1" };
  const pages: Page[] = [];
  for (let i = 0; i < 4; i++) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, extraHTTPHeaders: headers });
    const p = await context.newPage();
    await p.goto("/");
    await p.getByTestId("create-room").click();
    pages.push(p);
  }
  const last = pages[3]!;
  await expect(last.getByTestId("create-error")).toBeVisible();
  await expect(last.getByTestId("create-error")).toContainText("Too many rooms");
  await expect(last.getByTestId("create-error")).not.toContainText("ROOM_LIMIT_REACHED");
  await last.screenshot({ path: `${screenshots}/lobby-9-room-limit-1440x900.png` });
  for (const p of pages) await p.context().close();
});
