// The pause before the next deal fits the TV's winner moment (CLB-116). It grows with the hands shown at
// showdown, because the TV flips them one after another before the moment starts. Time is a fake clock
// given to the server and its room store, so the tests step through the pause and never wait for it.
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { seededRandomInt } from "@clubhouse/engine";
import { RoomStore } from "./rooms";
import type { ClientMessage, ServerMessage, TableView } from "./protocol";
import { RUN_OUT_STREET_MS } from "./protocol";
import { NEXT_HAND_DELAY_AFTER_RUN_OUT_MS, NEXT_HAND_DELAY_MS, nextHandDelay, startServer, type Clock, type RunningServer } from "./server";

type Msg<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;

/** A fake clock: time only moves when the test calls advance(), which runs every timer that comes due. */
class FakeClock implements Clock {
  private time = 1_800_000_000_000;
  private nextId = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();
  now = (): number => this.time;
  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + ms, fn });
    return id;
  };
  clearTimeout = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };
  /** When each waiting timer is due, earliest first. */
  get dueTimes(): number[] {
    return [...this.timers.values()].map((t) => t.at).sort((a, b) => a - b);
  }
  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      let due: [number, { at: number; fn: () => void }] | undefined;
      for (const entry of this.timers) if (entry[1].at <= end && (!due || entry[1].at < due[1].at)) due = entry;
      if (!due) break;
      this.timers.delete(due[0]);
      this.time = due[1].at;
      due[1].fn();
    }
    this.time = end;
  }
}

/** A real WebSocket client that keeps every message. */
class Client {
  readonly received: ServerMessage[] = [];
  private waiters: Array<() => void> = [];
  private constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      this.received.push(JSON.parse(data.toString()) as ServerMessage);
      const waiters = this.waiters;
      this.waiters = [];
      for (const w of waiters) w();
    });
  }

  static connect(port: number): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.once("open", () => resolve(new Client(ws)));
      ws.once("error", reject);
    });
  }

  send(message: ClientMessage): void {
    this.ws.send(JSON.stringify(message));
  }

  /** Wait (in real time, for the network only) until `done` holds. */
  async until(done: (c: Client) => boolean, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!done(this)) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Timed out; last messages: ${JSON.stringify(this.received.slice(-5))}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  /** Send a message and wait until a message of type `reply` arrives after it. */
  async request<T extends ServerMessage["type"]>(message: ClientMessage, reply: T): Promise<Msg<T>> {
    const start = this.received.length;
    this.send(message);
    await this.until((c) => c.received.slice(start).some((m) => m.type === reply));
    return c(this.received.slice(start).find((m) => m.type === reply)) as Msg<T>;
  }

  all<T extends ServerMessage["type"]>(type: T): Msg<T>[] {
    return this.received.filter((m): m is Msg<T> => m.type === type);
  }

  last<T extends ServerMessage["type"]>(type: T): Msg<T> | undefined {
    return this.all(type).at(-1);
  }
}

const c = <T>(x: T | undefined): T => {
  if (x === undefined) throw new Error("missing");
  return x;
};

/** Let the server handle anything already sent, so a test can check that nothing more arrives. */
const settle = () => new Promise((r) => setTimeout(r, 30));

let server: RunningServer | null = null;
let clients: Client[] = [];

afterEach(async () => {
  for (const cl of clients) cl.ws.terminate();
  clients = [];
  await server?.close();
  server = null;
});

const connect = async () => {
  const cl = await Client.connect(server!.port);
  clients.push(cl);
  return cl;
};

const NAMES = ["Ada", "Bob", "Cy", "Dee", "Eve", "Fay", "Gus", "Hal"];

/** Start a game of `count` players on a fake clock, with the server's own pause (no test override). */
async function started(count: number) {
  const clock = new FakeClock();
  const store = new RoomStore({ shuffleRandomInt: seededRandomInt(7), now: clock.now });
  server = await startServer({ port: 0, host: "127.0.0.1", store, clock });
  const host = await connect();
  host.send({ type: "createRoom" });
  await host.until((cl) => cl.last("roomCreated") !== undefined);
  const { roomCode } = host.last("roomCreated")!;
  const phones = new Map<string, Client>();
  for (const nickname of NAMES.slice(0, count)) {
    const client = await connect();
    client.send({ type: "joinRoom", roomCode, nickname });
    await client.until((cl) => cl.last("joined") !== undefined);
    phones.set(client.last("joined")!.playerId, client);
  }
  await host.request({ type: "updateSettings", settings: { startingStack: 1000, blindSpeed: "normal", turnTimerSeconds: 30 } }, "lobby");
  host.send({ type: "startGame" });
  await host.until((cl) => cl.last("tableView") !== undefined);
  return { clock, host, phones };
}

const tableOf = (host: Client): TableView => host.last("tableView")!.view;

/** Play hand 1 to its end: everyone checks or calls it down (`showdown`), or folds to the big blind (`fold`). */
async function playHand1(g: Awaited<ReturnType<typeof started>>, how: "showdown" | "fold") {
  for (let step = 0; step < 100 && g.host.last("handResult") === undefined; step++) {
    const actor = c(tableOf(g.host).toAct ?? undefined);
    const phone = c(g.phones.get(actor));
    await phone.until((cl) => (cl.last("playerView")?.view.legalActions.length ?? 0) > 0);
    const legal = phone.last("playerView")!.view.legalActions;
    const has = (t: string) => legal.some((a) => a.type === t);
    const action = how === "fold" ? { type: "fold" as const } : has("check") ? { type: "check" as const } : { type: "call" as const };
    const before = g.host.received.length;
    phone.send({ type: "act", action });
    await g.host.until((cl) => cl.received.slice(before).some((m) => m.type === "tableView" || m.type === "handResult"));
  }
  await g.host.until((cl) => cl.last("handResult") !== undefined);
  return g.host.last("handResult")!.result;
}

/** Step the clock to 1ms before `delay` after the result: still hand 1. Then 1ms more: hand 2 is dealt. */
async function expectNextDealAt(g: Awaited<ReturnType<typeof started>>, delay: number) {
  expect(g.clock.dueTimes).toContain(g.clock.now() + delay);
  g.clock.advance(delay - 1);
  await settle();
  expect(tableOf(g.host).handNumber).toBe(1);
  expect(tableOf(g.host).stage).toBe("complete");
  g.clock.advance(1);
  await g.host.until((cl) => tableOf(cl).handNumber === 2);
}

/**
 * When the TV's winner moment (CLB-112) is over, in ms after the result, at its normal speeds (brand.css
 * and table/Game.svelte): the shown hands flip 0.25s apart, 0.4s each, and the last bets slide in for
 * 0.6s; then lift 0.3s, banner 0.4s, the pot's flight 0.7s and the ring 0.5s.
 */
const winnerMomentEnd = (shown: number) => Math.max(shown > 0 ? (shown - 1) * 250 + 400 : 0, 600) + 300 + 400 + 700 + 500;

/**
 * The same after an all-in run-out (CLB-118): the shown hands flipped as the run-out started, and the
 * moment waits for the river's slow flip (1s) instead. About 2.9s after the result.
 */
const runOutWinnerMomentEnd = () => Math.max(1000, 600) + 300 + 400 + 700 + 500;

describe("the pause before the next deal (CLB-116)", () => {
  test("is 3 seconds after a fold win or two hands, plus 0.3s for each hand shown beyond two", () => {
    expect(NEXT_HAND_DELAY_MS).toBe(3_000);
    expect(nextHandDelay(0)).toBe(3_000);
    expect(nextHandDelay(2)).toBe(3_000);
    expect(nextHandDelay(3)).toBe(3_300);
    expect(nextHandDelay(8)).toBe(4_800);
  });

  test("always leaves the TV's winner moment at least 0.45s, and at least 0.5s from 3 hands up to 8", () => {
    expect(nextHandDelay(0) - winnerMomentEnd(0)).toBeGreaterThanOrEqual(500);
    expect(nextHandDelay(2) - winnerMomentEnd(2)).toBeGreaterThanOrEqual(450);
    for (let shown = 3; shown <= 8; shown++) expect(nextHandDelay(shown) - winnerMomentEnd(shown)).toBeGreaterThanOrEqual(500);
    // The night of 27 Dec: with 8 hands the moment ends about 4.05s after the result.
    expect(winnerMomentEnd(8)).toBe(4_050);
  });

  test("a win by everyone folding waits 3 seconds", async () => {
    const g = await started(3);
    const result = await playHand1(g, "fold");
    expect(result.endedBy).toBe("fold");
    expect(result.revealed).toHaveLength(0);
    await expectNextDealAt(g, 3_000);
  });

  test("a showdown of 2 hands waits 3 seconds", async () => {
    const g = await started(2);
    const result = await playHand1(g, "showdown");
    expect(result.endedBy).toBe("showdown");
    expect(result.revealed).toHaveLength(2);
    await expectNextDealAt(g, 3_000);
  });

  test("a showdown of 8 hands waits 4.8 seconds, so the winner moment ends at least 0.5s before the next deal", async () => {
    const g = await started(8);
    const result = await playHand1(g, "showdown");
    expect(result.endedBy).toBe("showdown");
    expect(result.revealed).toHaveLength(8);
    await expectNextDealAt(g, 4_800);
    expect(4_800 - winnerMomentEnd(8)).toBeGreaterThanOrEqual(500);
  });

  test("pausing during the longer pause keeps what was left of it", async () => {
    const g = await started(8);
    await playHand1(g, "showdown");
    g.clock.advance(4_000);
    await g.host.request({ type: "pause" }, "tableView");
    g.clock.advance(60_000);
    await settle();
    expect(tableOf(g.host).handNumber).toBe(1);
    await g.host.request({ type: "resume" }, "tableView");
    await expectNextDealAt(g, 800);
  });

  test("is 1 second longer after an all-in run-out", () => {
    expect(NEXT_HAND_DELAY_AFTER_RUN_OUT_MS).toBe(1_000);
    expect(nextHandDelay(2, true)).toBe(4_000);
    expect(nextHandDelay(8, true)).toBe(5_800);
    expect(nextHandDelay(2, false)).toBe(3_000);
  });

  test("after an all-in run-out the next deal is 4 seconds after the result, at least 0.5s after the winner moment", async () => {
    expect(runOutWinnerMomentEnd()).toBe(2_900);
    const g = await started(3);
    // Preflop the first to act shoves, the next calls and the last folds, so two run the board out and
    // the third, with chips left, is dealt the next hand.
    for (const action of [{ type: "allIn" as const }, { type: "call" as const }, { type: "fold" as const }]) {
      const t = tableOf(g.host);
      const phone = c(g.phones.get(c(t.toAct ?? undefined)));
      await phone.until((cl) => (cl.last("playerView")?.view.legalActions.length ?? 0) > 0);
      phone.send({ type: "act", action, turnId: t.turnId ?? undefined });
      await g.host.until((cl) => tableOf(cl).turnId !== t.turnId);
    }
    await g.host.until((cl) => tableOf(cl).runOut !== null);
    // Flop, turn and river, RUN_OUT_STREET_MS apart; the result comes with the river.
    for (let street = 0; street < 3; street++) g.clock.advance(RUN_OUT_STREET_MS);
    await g.host.until((cl) => cl.last("handResult") !== undefined);
    expect(g.host.last("handResult")!.result.board).toHaveLength(5);
    await expectNextDealAt(g, 4_000);
    expect(4_000 - runOutWinnerMomentEnd()).toBeGreaterThanOrEqual(500);
  });
});
