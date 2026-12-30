// Sound on the TV (CLB-114) in a real browser. Web Audio is replaced by a recording fake (the faked
// audio output), so the test can see when audio starts, how loud the master volume is and whether
// sounds are made, without speakers. Which sound each game event asks for is unit tested in
// packages/web/src/table/sound.test.ts.
import { mkdirSync } from "node:fs";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { ScriptedPhone, ScriptedTable, ownNetwork } from "../helpers/client";

const screenshots = "screenshots";
mkdirSync(screenshots, { recursive: true });

test.setTimeout(60_000);

interface AudioLog {
  contexts: number;
  /** Sound nodes made (oscillators and noise bursts): one sound makes one or more. */
  sounds: number;
  /** The master volume: the first gain node made. */
  master: number | null;
}

/** Replace Web Audio with a fake that logs what is made, in every page of the context. */
async function fakeAudio(context: BrowserContext) {
  await context.addInitScript(() => {
    const log = { contexts: 0, sounds: 0, master: null as number | null };
    (window as unknown as { __audio: typeof log }).__audio = log;
    const param = () => ({ value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {}, linearRampToValueAtTime() {} });
    const node = (extra: object) => ({ connect: (next: unknown) => next, disconnect() {}, ...extra });
    let masterGain: { value: number } | null = null;
    class FakeAudioContext {
      currentTime = 0;
      sampleRate = 8000;
      state = "suspended";
      destination = {};
      constructor() {
        log.contexts++;
      }
      resume() {
        this.state = "running";
        return Promise.resolve();
      }
      createGain() {
        const gain = param();
        if (masterGain === null) {
          masterGain = gain;
          Object.defineProperty(log, "master", { get: () => masterGain!.value, enumerable: true });
        }
        return node({ gain });
      }
      createOscillator() {
        log.sounds++;
        return node({ type: "sine", frequency: param(), start() {}, stop() {} });
      }
      createBufferSource() {
        log.sounds++;
        return node({ buffer: null, start() {}, stop() {} });
      }
      createBiquadFilter() {
        return node({ type: "lowpass", frequency: param(), Q: param() });
      }
      createBuffer(_c: number, length: number) {
        return { getChannelData: () => new Float32Array(length) };
      }
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;
  });
}

const audio = (page: Page) => page.evaluate(() => ({ ...(window as unknown as { __audio: AudioLog }).__audio }));

/** Console errors and page errors, so the test can check there are none. */
function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(e.message));
  return errors;
}

async function tvContext(browser: Browser, withAudio: boolean) {
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, extraHTTPHeaders: ownNetwork() });
  if (withAudio) await fakeAudio(context);
  else await context.addInitScript(() => {
    delete (window as unknown as { AudioContext?: unknown }).AudioContext;
    delete (window as unknown as { webkitAudioContext?: unknown }).webkitAudioContext;
  });
  return context;
}

/** Open the TV, create a room with two scripted phones and start the game. */
async function startGame(tv: Page) {
  await tv.goto("/");
  await tv.getByTestId("create-room").click();
  const code = ((await tv.getByTestId("room-code").textContent()) ?? "").trim();
  const phones = [await ScriptedPhone.join(code, "Ada", undefined, ownNetwork()), await ScriptedPhone.join(code, "Bob", undefined, ownNetwork())];
  await expect(tv.getByTestId("player")).toHaveCount(2);
  await tv.getByTestId("start").click();
  await expect(tv.getByTestId("game")).toBeVisible();
  await phones[0]!.waitFor(() => phones[0]!.playerView !== null, "the first deal");
  /** The phone whose turn it is, once its view says so (the other phone's update can lag a moment). */
  const acting = async () => {
    const find = () => phones.find((p) => (p.playerView?.view.legalActions.length ?? 0) > 0);
    await expect.poll(() => find() !== undefined).toBe(true);
    return find()!;
  };
  return { phones, acting };
}

test("TV: audio starts on the host's first click, sounds play, and mute and volume work at once and survive a reload", async ({ browser }) => {
  const context = await tvContext(browser, true);
  const tv = await context.newPage();
  const errors = collectErrors(tv);
  await tv.goto("/");
  await expect(tv.getByTestId("create-room")).toBeEnabled();
  // Before any click: no audio at all.
  expect((await audio(tv)).contexts).toBe(0);

  const { phones, acting } = await startGame(tv);
  let log = await audio(tv);
  expect(log.contexts).toBe(1);
  // The deal made sounds (one snap per card).
  expect(log.sounds).toBeGreaterThan(0);
  expect(log.master).toBeCloseTo(0.7);

  // The controls sit in the TV's top bar.
  const mute = tv.getByTestId("sound-mute");
  const volume = tv.getByTestId("sound-volume");
  await expect(tv.getByTestId("host-controls").getByTestId("sound-controls")).toBeVisible();
  await expect(mute).toHaveAccessibleName("Mute sound");
  await expect(volume).toHaveAccessibleName("Volume");
  await tv.screenshot({ path: `${screenshots}/sound-1-controls-1920x1080.png` });

  // Volume changes the master volume right away.
  await volume.fill("30");
  await expect.poll(async () => (await audio(tv)).master).toBeCloseTo(0.3);

  // Mute silences at once: no new sounds as the hand goes on.
  await mute.click();
  await expect(mute).toHaveAccessibleName("Unmute sound");
  await expect(mute).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await audio(tv)).master).toBe(0);
  log = await audio(tv);
  await (await acting()).act({ type: "call" });
  await expect(tv.getByTestId("seat-bet")).toHaveCount(2);
  await tv.waitForTimeout(200);
  expect((await audio(tv)).sounds).toBe(log.sounds);
  await tv.screenshot({ path: `${screenshots}/sound-2-muted-1920x1080.png` });

  // Both are remembered after a reload.
  await tv.reload();
  await expect(tv.getByTestId("game")).toBeVisible();
  await expect(tv.getByTestId("sound-mute")).toHaveAccessibleName("Unmute sound");
  await expect(tv.getByTestId("sound-volume")).toHaveValue("30");
  // After a reload, nothing plays until the next click either.
  expect((await audio(tv)).contexts).toBe(0);

  // Unmute (a click, so audio starts again): sounds play again on the next action.
  await tv.getByTestId("sound-mute").click();
  await expect.poll(async () => (await audio(tv)).master).toBeCloseTo(0.3);
  const before = (await audio(tv)).sounds;
  await (await acting()).act({ type: "check" });
  await expect.poll(async () => (await audio(tv)).sounds).toBeGreaterThan(before);

  expect(errors).toEqual([]);
  for (const p of phones) p.close();
  await context.close();
});

test("TV: a browser without Web Audio plays a whole hand silently with no errors", async ({ browser }) => {
  const context = await tvContext(browser, false);
  const tv = await context.newPage();
  const errors = collectErrors(tv);
  const { phones, acting } = await startGame(tv);
  await tv.getByTestId("sound-mute").click();
  await tv.getByTestId("sound-volume").fill("50");
  await (await acting()).act({ type: "call" });
  await (await acting()).act({ type: "check" });
  await expect(tv.getByTestId("board-card")).toHaveCount(3);
  expect(errors).toEqual([]);
  for (const p of phones) p.close();
  await context.close();
});

test("phones never play sound", async ({ browser }) => {
  const table = await ScriptedTable.create(undefined, ownNetwork());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, extraHTTPHeaders: ownNetwork() });
  await fakeAudio(context);
  const phone = await context.newPage();
  const errors = collectErrors(phone);
  await phone.goto(`/play/?code=${table.roomCode}`);
  await phone.getByTestId("join-nickname").fill("Ada");
  await phone.getByTestId("join").click();
  const bob = await ScriptedPhone.join(table.roomCode, "Bob", undefined, ownNetwork());
  await table.start();
  // The phone has its cards and has been tapped on: still no audio.
  await expect(phone.getByTestId("hole-card").first()).toBeVisible();
  await phone.locator("body").click();
  const log = await audio(phone);
  expect(log.contexts).toBe(0);
  expect(log.sounds).toBe(0);
  expect(errors).toEqual([]);
  bob.close();
  table.close();
  await context.close();
});
