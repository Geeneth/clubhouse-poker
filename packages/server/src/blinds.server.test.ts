// The blind schedule over real WebSockets (CLB-61). Time is a fake clock given to both the server and
// its room store, so the tests move time forward by hand and never wait for real.
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { seededRandomInt } from "@clubhouse/engine";
import { RoomStore } from "./rooms";
import type { ClientMessage, ServerMessage, TableView } from "./protocol";
import { startServer, type Clock, type RunningServer } from "./server";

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
  /** How many timers are waiting. */
  get pending(): number {
    return this.timers.size;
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
      this.wake();
    });
    ws.on("close", () => this.wake());
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }

  static connect(port: number): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.once("open", () => resolve(new Client(ws)));
      ws.once("error", reject);
    });
  }

  send(message: ClientMessage | Record<string, unknown>): void {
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

  all<T extends ServerMessage["type"]>(type: T): Msg<T>[] {
    return this.received.filter((m): m is Msg<T> => m.type === type);
  }

  last<T extends ServerMessage["type"]>(type: T): Msg<T> | undefined {
    return this.all(type).at(-1);
  }
}

let server: RunningServer | null = null;
let clients: Client[] = [];

afterEach(async () => {
  for (const c of clients) c.ws.terminate();
  clients = [];
  await server?.close();
  server = null;
});

const connect = async () => {
  const c = await Client.connect(server!.port);
  clients.push(c);
  return c;
};

const MIN = 60_000;
const TURN_MS = 120_000;
const DELAY_MS = 1000;

/** Heads-up on a fake clock, fast blinds, a two-minute turn timer and a one-second gap between hands. */
async function started() {
  const clock = new FakeClock();
  const t0 = clock.now();
  const store = new RoomStore({ shuffleRandomInt: seededRandomInt(9), now: clock.now });
  server = await startServer({ port: 0, host: "127.0.0.1", store, clock, nextHandDelayMs: DELAY_MS });
  const host = await connect();
  host.send({ type: "createRoom" });
  await host.until((c) => c.last("roomCreated") !== undefined);
  const { roomCode } = host.last("roomCreated")!;
  const phones: { client: Client; playerId: string }[] = [];
  for (const nickname of ["Ada", "Bob"]) {
    const client = await connect();
    client.send({ type: "joinRoom", roomCode, nickname });
    await client.until((c) => c.last("joined") !== undefined);
    phones.push({ client, playerId: client.last("joined")!.playerId });
  }
  await host.until((c) => c.all("lobby").some((m) => m.lobby.players.length === 2));
  host.send({ type: "updateSettings", settings: { blindSpeed: "fast", turnTimerSeconds: TURN_MS / 1000 } });
  await host.until((c) => c.all("lobby").some((m) => m.lobby.settings.blindSpeed === "fast"));
  host.send({ type: "startGame" });
  await host.until((c) => c.last("tableView") !== undefined);
  const phoneOf = (id: string) => phones.find((p) => p.playerId === id)!;
  return { clock, t0, host, phones, phoneOf };
}

const tableOf = (host: Client): TableView => host.last("tableView")!.view;
const hostSees = (host: Client, ok: (t: TableView) => boolean) =>
  host.until((c) => c.last("tableView") !== undefined && ok(c.last("tableView")!.view));
const blindsOf = (t: TableView) => ({ blinds: t.blinds, blindLevel: t.blindLevel, nextBlindLevelAt: t.nextBlindLevelAt });

describe("blind schedule", () => {
  test("the table and phones see the blinds, the level and when the next level starts", async () => {
    const { t0, host, phones } = await started();
    const expected = { blinds: { small: 5, big: 10 }, blindLevel: 1, nextBlindLevelAt: t0 + 10 * MIN };
    expect(blindsOf(tableOf(host))).toEqual(expected);
    for (const p of phones) {
      await p.client.until((c) => c.last("playerView") !== undefined);
      expect(blindsOf(p.client.last("playerView")!.view.table)).toEqual(expected);
    }
  });

  test("a level that starts during a hand shows only from the next hand", async () => {
    const { clock, t0, host, phoneOf } = await started();
    // Nobody acts, so every hand ends when the small blind times out and folds: a hand is dealt every
    // TURN_MS + DELAY_MS (121 s). Hand 5 is dealt at 484 s and is still running at 570 s.
    clock.advance(570_000);
    await hostSees(host, (t) => t.handNumber === 5 && t.stage === "betting");
    expect(blindsOf(tableOf(host))).toEqual({ blinds: { small: 5, big: 10 }, blindLevel: 1, nextBlindLevelAt: t0 + 10 * MIN });

    // The small blind calls; the big blind's turn runs past the 10-minute level change.
    const sb = tableOf(host).toAct!;
    phoneOf(sb).client.send({ type: "act", action: { type: "call" } });
    await hostSees(host, (t) => t.toAct !== sb);
    const bb = tableOf(host).toAct!;
    clock.advance(60_000);
    expect(clock.now()).toBeGreaterThan(t0 + 10 * MIN);
    phoneOf(bb).client.send({ type: "act", action: { type: "fold" } });
    await hostSees(host, (t) => t.handNumber === 5 && t.stage === "complete");
    // Every view of hand 5, even those sent after the level started, has level 1's blinds.
    const hand5 = host.all("tableView").filter((m) => m.view.handNumber === 5);
    expect(hand5.length).toBeGreaterThan(2);
    for (const m of hand5) expect(blindsOf(m.view)).toEqual(blindsOf(hand5[0]!.view));
    expect(hand5[0]!.view.blinds).toEqual({ small: 5, big: 10 });
    expect(host.all("handResult").at(-1)!.result.pots).toEqual([{ amount: 20, winners: [{ playerId: sb, amount: 20 }] }]);

    // The next hand is dealt at level 2.
    clock.advance(DELAY_MS);
    await hostSees(host, (t) => t.handNumber === 6);
    expect(blindsOf(tableOf(host))).toEqual({ blinds: { small: 10, big: 20 }, blindLevel: 2, nextBlindLevelAt: t0 + 20 * MIN });
    const t = tableOf(host);
    expect(t.currentBet).toBe(20);
  });

  test("a level that starts between hands applies to the next hand", async () => {
    const { clock, t0, host } = await started();
    // Hands are dealt every 121 s: hand 5 at 484 s, hand 6 at 605 s, just after the level changes at 600 s.
    clock.advance(604_500);
    await hostSees(host, (t) => t.handNumber === 5 && t.stage === "complete");
    expect(tableOf(host).blindLevel).toBe(1);
    clock.advance(500);
    await hostSees(host, (t) => t.handNumber === 6);
    expect(blindsOf(tableOf(host))).toEqual({ blinds: { small: 10, big: 20 }, blindLevel: 2, nextBlindLevelAt: t0 + 20 * MIN });
    // Every hand before 6 was level 1, every one from 6 on is level 2 (until 20 minutes).
    for (const m of host.all("tableView")) expect(m.view.blindLevel).toBe(m.view.handNumber < 6 ? 1 : 2);
  });
});
