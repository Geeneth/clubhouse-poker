// Host pause and resume over real WebSockets (CLB-76). Time is a fake clock given to both the server
// and its room store, so the tests move time forward by hand and never wait for a timer for real.
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { legalActions, seededRandomInt } from "@clubhouse/engine";
import { RoomStore } from "./rooms";
import { RUN_OUT_STREET_MS, type ClientMessage, type ServerMessage, type TableView } from "./protocol";
import { NEXT_HAND_DELAY_MS, startServer, type Clock, type RunningServer } from "./server";

type Msg<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;

const MIN = 60_000;
const NEXT_HAND_DELAY = 4_000;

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

interface Phone {
  client: Client;
  playerId: string;
}

/** Start a server on a fake clock and seat the players, without starting the game. */
async function lobby(nicknames: string[], seed = 5, startingStack = 1000, opts: { defaultDelay?: boolean } = {}) {
  const clock = new FakeClock();
  const store = new RoomStore({ shuffleRandomInt: seededRandomInt(seed), now: clock.now });
  server = await startServer({ port: 0, host: "127.0.0.1", store, clock, ...(opts.defaultDelay ? {} : { nextHandDelayMs: NEXT_HAND_DELAY }) });
  const host = await connect();
  host.send({ type: "createRoom" });
  await host.until((cl) => cl.last("roomCreated") !== undefined);
  const { roomCode } = host.last("roomCreated")!;
  const phones: Phone[] = [];
  for (const nickname of nicknames) {
    const client = await connect();
    client.send({ type: "joinRoom", roomCode, nickname });
    await client.until((cl) => cl.last("joined") !== undefined);
    phones.push({ client, playerId: client.last("joined")!.playerId });
  }
  await host.request({ type: "updateSettings", settings: { startingStack, blindSpeed: "normal", turnTimerSeconds: 30 } }, "lobby");
  const phoneOf = (id: string) => phones.find((p) => p.playerId === id)!;
  return { clock, store, roomCode, host, phones, phoneOf };
}

async function started(nicknames: string[], seed = 5, startingStack = 1000, opts: { defaultDelay?: boolean } = {}) {
  const g = await lobby(nicknames, seed, startingStack, opts);
  g.host.send({ type: "startGame" });
  await g.host.until((cl) => cl.last("tableView") !== undefined);
  for (const p of g.phones) await p.client.until((cl) => cl.last("playerView") !== undefined);
  return g;
}

const tableOf = (host: Client): TableView => host.last("tableView")!.view;
const hostSees = (host: Client, ok: (t: TableView) => boolean) =>
  host.until((cl) => cl.last("tableView") !== undefined && ok(cl.last("tableView")!.view));
const errorAfter = async (client: Client, message: ClientMessage) => client.request(message, "error");

describe("pause and resume over WebSockets (CLB-76)", () => {
  test("only the host can pause or resume; a phone gets NOT_HOST and nothing changes", async () => {
    const { clock, host, phones } = await started(["Ada", "Bob", "Cy"]);
    const before = tableOf(host);
    for (const type of ["pause", "resume"] as const) {
      const err = await errorAfter(phones[0]!.client, { type });
      expect(err).toMatchObject({ code: "NOT_HOST", requestType: type });
    }
    await settle();
    expect(tableOf(host)).toEqual(before);
    expect(tableOf(host).paused).toBe(false);
    // The turn timer is still running: it fires at the usual time.
    clock.advance(30_000);
    await hostSees(host, (t) => t.turnId !== before.turnId);

    // Once the host pauses, a phone still can't resume.
    await host.request({ type: "pause" }, "tableView");
    const err = await errorAfter(phones[1]!.client, { type: "resume" });
    expect(err).toMatchObject({ code: "NOT_HOST" });
    await settle();
    expect(tableOf(host).paused).toBe(true);
  });

  test("the table, every phone and a spectator are told the game is paused, then that it resumed", async () => {
    // A seed where hand 1, everyone all-in at 100 chips, busts exactly one of three players.
    const names = ["Ada", "Bob", "Cy"];
    const seed = seedWithOneBust(names);
    const { clock, host, phones, phoneOf } = await started(names, seed, 100);
    // Hand 1: everyone shoves.
    while (tableOf(host).stage === "betting" && tableOf(host).toAct !== null) {
      const t = tableOf(host);
      const view = phoneOf(t.toAct!).client.last("playerView")!.view;
      const allIn = view.legalActions.some((a) => a.type === "allIn");
      const before = host.received.length;
      phoneOf(t.toAct!).client.send({ type: "act", action: allIn ? { type: "allIn" } : { type: "call" } });
      await host.until((cl) => cl.received.slice(before).some((m) => m.type === "tableView"));
    }
    // The board is run out a street at a time (CLB-117), then the result starts the next-hand pause.
    clock.advance(3 * RUN_OUT_STREET_MS);
    await host.until((cl) => cl.last("handResult") !== undefined);
    clock.advance(NEXT_HAND_DELAY);
    await hostSees(host, (t) => t.handNumber === 2);
    for (const p of phones) await p.client.until((cl) => cl.last("playerView")!.view.table.handNumber === 2);
    const spectator = phones.find((p) => p.client.last("playerView")!.view.busted)!;
    expect(spectator.client.last("playerView")!.view.canRebuy).toBe(true);

    clock.advance(10_000);
    const seen = phones.map((p) => p.client.received.length);
    await host.request({ type: "pause" }, "tableView");
    const t = tableOf(host);
    expect(t).toMatchObject({ paused: true, pausedTurnMsLeft: 20_000, pausedBlindMsLeft: 15 * MIN - 10_000 - NEXT_HAND_DELAY - 3 * RUN_OUT_STREET_MS });
    for (const [i, p] of phones.entries()) {
      await p.client.until((cl) => cl.received.slice(seen[i]).some((m) => m.type === "playerView"));
      const v = p.client.last("playerView")!.view;
      expect(v.table).toEqual(t);
      // Only the player to act has options, and they still see them while paused (CLB-92).
      if (v.table.toAct === v.playerId) expect(v.legalActions).not.toEqual([]);
      else expect(v.legalActions).toEqual([]);
    }
    expect(spectator.client.last("playerView")!.view).toMatchObject({ busted: true, table: { paused: true } });

    // The spectator's rebuy waits for the resume.
    const err = await errorAfter(spectator.client, { type: "rebuy" });
    expect(err).toMatchObject({ code: "PAUSED", requestType: "rebuy" });
    await settle();
    expect(spectator.client.last("playerView")!.view).toMatchObject({ canRebuy: true, rebuyPending: false });

    await host.request({ type: "resume" }, "tableView");
    expect(tableOf(host)).toMatchObject({ paused: false, pausedTurnMsLeft: null, pausedBlindMsLeft: null });
    for (const p of phones) await p.client.until((cl) => cl.last("playerView")!.view.table.paused === false);
    const acting = phoneOf(tableOf(host).toAct!).client;
    await acting.until((cl) => cl.last("playerView")!.view.legalActions.length > 0);
    await spectator.client.request({ type: "rebuy" }, "playerView");
    expect(spectator.client.last("playerView")!.view.rebuyPending).toBe(true);
  });

  test("while paused, actions are rejected and the turn timer never fires; on resume the turn has the time that was left", async () => {
    const { clock, host, phoneOf } = await started(["Ada", "Bob", "Cy"]);
    const start = tableOf(host);
    clock.advance(12_000);
    await host.request({ type: "pause" }, "tableView");
    const paused = tableOf(host);
    expect(paused).toMatchObject({ paused: true, pausedTurnMsLeft: 18_000, turnId: start.turnId, toAct: start.toAct });

    // The player to act can't act, even with the current turn id.
    const actor = phoneOf(start.toAct!).client;
    const err = await errorAfter(actor, { type: "act", action: { type: "fold" }, turnId: start.turnId! });
    expect(err).toMatchObject({ code: "PAUSED", requestType: "act" });

    // Far more time passes than was left on the turn: nothing happens, and no timer is waiting.
    const seen = host.received.length;
    clock.advance(10 * MIN);
    await settle();
    expect(host.received.length).toBe(seen);
    expect(tableOf(host)).toEqual(paused);
    expect(clock.dueTimes).toEqual([]);

    await host.request({ type: "resume" }, "tableView");
    const resumed = tableOf(host);
    expect(resumed).toMatchObject({ paused: false, turnId: start.turnId, toAct: start.toAct });
    expect(resumed.turnEndsAt).toBe(clock.now() + 18_000);
    // The timer fires 18 seconds after resuming, not before.
    clock.advance(17_999);
    await settle();
    expect(tableOf(host).turnId).toBe(start.turnId);
    clock.advance(1);
    await hostSees(host, (t) => t.turnId !== start.turnId);
    expect(tableOf(host).players.find((p) => p.id === start.toAct)!.status).toBe("folded");
  });

  test("a player's action works again after resuming, with the same turn id", async () => {
    const { host, phoneOf } = await started(["Ada", "Bob", "Cy"]);
    const start = tableOf(host);
    await host.request({ type: "pause" }, "tableView");
    await host.request({ type: "resume" }, "tableView");
    phoneOf(start.toAct!).client.send({ type: "act", action: { type: "call" }, turnId: start.turnId! });
    await hostSees(host, (t) => t.toAct !== start.toAct);
  });

  test("across a blind level boundary: the next level comes after the blind time that was left", async () => {
    // Nobody acts: the turn timer folds for them, so hands keep being dealt as time passes.
    const { clock, host } = await started(["Ada", "Bob"]);
    const t0 = clock.now();
    expect(tableOf(host)).toMatchObject({ blindLevel: 1, nextBlindLevelAt: t0 + 15 * MIN });
    // 14 minutes in, pause: a minute left on level 1.
    clock.advance(14 * MIN);
    await settle();
    await host.request({ type: "pause" }, "tableView");
    expect(tableOf(host)).toMatchObject({ paused: true, blindLevel: 1, pausedBlindMsLeft: 1 * MIN });
    const handsBefore = tableOf(host).handNumber;
    // Paused for 30 minutes, well past where level 2 (and 3) would have come: nothing is dealt.
    clock.advance(30 * MIN);
    await settle();
    expect(tableOf(host)).toMatchObject({ paused: true, blindLevel: 1, handNumber: handsBefore });
    const resumedAt = host.received.length;
    await host.request({ type: "resume" }, "tableView");
    expect(tableOf(host)).toMatchObject({ paused: false, blindLevel: 1, nextBlindLevelAt: clock.now() + 1 * MIN });
    // Every hand dealt in the minute that was left is still level 1.
    clock.advance(1 * MIN - 1);
    await settle();
    const inTheMinute = host.received.slice(resumedAt).filter((m): m is Msg<"tableView"> => m.type === "tableView");
    expect(new Set(inTheMinute.map((m) => m.view.handNumber)).size).toBeGreaterThan(1);
    expect(inTheMinute.every((m) => m.view.blindLevel === 1 && m.view.blinds.big === 10)).toBe(true);
    // Once that minute has passed, the next hand dealt is level 2.
    const atBoundary = tableOf(host).handNumber;
    clock.advance(40_000);
    await hostSees(host, (t) => t.handNumber > atBoundary);
    expect(tableOf(host)).toMatchObject({ blindLevel: 2, blinds: { small: 10, big: 20 } });
  });

  test("paused between hands: no hand is dealt; resuming deals exactly one, after the delay that was left", async () => {
    const { clock, host, phoneOf } = await started(["Ada", "Bob"]);
    phoneOf(tableOf(host).toAct!).client.send({ type: "act", action: { type: "fold" } });
    await host.until((cl) => cl.last("handResult") !== undefined);
    clock.advance(1_000);
    await host.request({ type: "pause" }, "tableView");
    expect(tableOf(host)).toMatchObject({ handNumber: 1, stage: "complete", paused: true, pausedTurnMsLeft: null });
    clock.advance(10 * MIN);
    await settle();
    expect(tableOf(host).handNumber).toBe(1);
    expect(clock.dueTimes).toEqual([]);

    await host.request({ type: "resume" }, "tableView");
    expect(clock.dueTimes).toEqual([clock.now() + NEXT_HAND_DELAY - 1_000]);
    clock.advance(NEXT_HAND_DELAY - 1_001);
    await settle();
    expect(tableOf(host).handNumber).toBe(1);
    clock.advance(1);
    await hostSees(host, (t) => t.handNumber === 2);
    // Exactly one hand was dealt, and a turn timer is running for it.
    clock.advance(5_000);
    await settle();
    expect(host.all("tableView").filter((m) => m.view.handNumber === 2 && m.view.turnId !== null).length).toBeGreaterThan(0);
    expect(tableOf(host).handNumber).toBe(2);
    expect(new Set(host.all("tableView").map((m) => m.view.handNumber))).toEqual(new Set([1, 2]));
  });

  test("pausing while paused or resuming while running is rejected and doesn't move the timers", async () => {
    const { clock, host } = await started(["Ada", "Bob", "Cy"]);
    const err1 = await errorAfter(host, { type: "resume" });
    expect(err1).toMatchObject({ code: "NOT_PAUSED", requestType: "resume" });
    expect(clock.dueTimes).toEqual([tableOf(host).turnEndsAt]);

    clock.advance(5_000);
    await host.request({ type: "pause" }, "tableView");
    const paused = tableOf(host);
    clock.advance(7_000);
    const err2 = await errorAfter(host, { type: "pause" });
    expect(err2).toMatchObject({ code: "ALREADY_PAUSED", requestType: "pause" });
    await settle();
    expect(tableOf(host)).toEqual(paused);
    expect(clock.dueTimes).toEqual([]);
    // The time left still counts from the first pause.
    await host.request({ type: "resume" }, "tableView");
    expect(tableOf(host).turnEndsAt).toBe(clock.now() + 25_000);
    expect(clock.dueTimes).toEqual([clock.now() + 25_000]);
  });

  test("pausing in the lobby or after the night is over is rejected", async () => {
    const { host } = await lobby(["Ada", "Bob"]);
    expect(await errorAfter(host, { type: "pause" })).toMatchObject({ code: "NO_GAME", requestType: "pause" });
    expect(await errorAfter(host, { type: "resume" })).toMatchObject({ code: "NOT_PAUSED", requestType: "resume" });
    host.send({ type: "startGame" });
    await host.until((cl) => cl.last("tableView") !== undefined);
    await host.request({ type: "endNight" }, "gameOver");
    expect(await errorAfter(host, { type: "pause" })).toMatchObject({ code: "GAME_OVER", requestType: "pause" });
    expect(await errorAfter(host, { type: "resume" })).toMatchObject({ code: "GAME_OVER", requestType: "resume" });
  });

  test("the host can end the night while paused", async () => {
    const { clock, host } = await started(["Ada", "Bob"]);
    await host.request({ type: "pause" }, "tableView");
    const over = await host.request({ type: "endNight" }, "gameOver");
    expect(over.reason).toBe("hostEnded");
    expect(clock.dueTimes).toEqual([]);
  });

  test("a phone reconnecting while paused sees the game is paused", async () => {
    const { host, phones, roomCode } = await started(["Ada", "Bob"]);
    const token = phones[0]!.client.last("joined")!.token;
    await host.request({ type: "pause" }, "tableView");
    phones[0]!.client.ws.close();
    const again = await connect();
    await again.request({ type: "reconnect", roomCode, token }, "playerView");
    expect(again.last("playerView")!.view.table.paused).toBe(true);
  });
});

/** As in rebuy.server.test.ts: a seed for which everyone all-in in hand 1 at 100 chips busts exactly one player. */
function seedWithOneBust(names: readonly string[]): number {
  for (let seed = 1; seed < 500; seed++) {
    const store = new RoomStore({ shuffleRandomInt: seededRandomInt(seed) });
    const code = store.createRoom();
    store.updateSettings(code, { startingStack: 100 });
    for (const n of names) store.joinRoom(code, n);
    store.startGame(code);
    for (let guard = 0; guard < 20 && store.getRoom(code)!.hand!.result === null; guard++) {
      const h = store.getRoom(code)!.hand!.hand;
      const actor = h.players.find((p) => p.seat === h.toAct)!;
      const all = legalActions(h).some((a) => a.type === "allIn");
      store.act(code, actor.id, all ? { type: "allIn" } : { type: "call" });
    }
    while (store.advanceRunOut(code)?.done === false);
    if (store.getRoom(code)!.busted.length === 1) return seed;
  }
  throw new Error("no seed found");
}

describe("the pause before the next deal (CLB-112)", () => {
  test("is at least 3 seconds, so the TV's winner moment (about 3 seconds) plays out in full", async () => {
    expect(NEXT_HAND_DELAY_MS).toBeGreaterThanOrEqual(3_000);
    // The server's own default, not a test's override: nothing is dealt for the first 3 seconds after the result.
    const { clock, host, phoneOf } = await started(["Ada", "Bob", "Cy"], 5, 1000, { defaultDelay: true });
    while (tableOf(host).stage === "betting") {
      const before = host.received.length;
      phoneOf(tableOf(host).toAct!).client.send({ type: "act", action: { type: "fold" } });
      await host.until((cl) => cl.received.slice(before).some((m) => m.type === "tableView"));
    }
    await host.until((cl) => cl.last("handResult") !== undefined);
    clock.advance(2_999);
    await settle();
    expect(tableOf(host).handNumber).toBe(1);
    expect(tableOf(host).stage).toBe("complete");
    clock.advance(NEXT_HAND_DELAY_MS - 2_999);
    await hostSees(host, (t) => t.handNumber === 2);
  });
});
