// The turn timer over real WebSockets (CLB-60). Time is a fake clock given to both the server and
// its room store, so the tests move time forward by hand and never wait for the timer for real.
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

  // Overloads, not one `ClientMessage | Record<...>` parameter: once ClientMessage has 10 or more members
  // TypeScript picks the member by `type` and rejects the deliberately wrong extra fields these tests send.
  send(message: ClientMessage): void;
  send(message: Record<string, unknown>): void;
  send(message: object): void {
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

interface Phone {
  client: Client;
  playerId: string;
}

/** Start a server on a fake clock, seat the players and start the game. Long next-hand delay so hand 1 stays put. */
async function started(nicknames: string[], turnTimerSeconds?: number) {
  const clock = new FakeClock();
  const store = new RoomStore({ shuffleRandomInt: seededRandomInt(5), now: clock.now });
  server = await startServer({ port: 0, host: "127.0.0.1", store, clock, nextHandDelayMs: 600_000 });
  const host = await connect();
  host.send({ type: "createRoom" });
  await host.until((c) => c.last("roomCreated") !== undefined);
  const { roomCode } = host.last("roomCreated")!;
  const phones: Phone[] = [];
  for (const nickname of nicknames) {
    const client = await connect();
    client.send({ type: "joinRoom", roomCode, nickname });
    await client.until((c) => c.last("joined") !== undefined);
    phones.push({ client, playerId: client.last("joined")!.playerId });
  }
  await host.until((c) => c.all("lobby").some((m) => m.lobby.players.length === nicknames.length));
  if (turnTimerSeconds !== undefined) host.send({ type: "updateSettings", settings: { turnTimerSeconds } });
  host.send({ type: "startGame" });
  await host.until((c) => c.last("tableView") !== undefined);
  for (const p of phones) await p.client.until((c) => c.last("playerView") !== undefined);
  const phoneOf = (id: string) => phones.find((p) => p.playerId === id)!;
  return { clock, store, roomCode, host, phones, phoneOf };
}

const tableOf = (host: Client): TableView => host.last("tableView")!.view;
const hostSees = (host: Client, ok: (t: TableView) => boolean) =>
  host.until((c) => c.last("tableView") !== undefined && ok(c.last("tableView")!.view));
const statusOf = (t: TableView, id: string) => t.players.find((p) => p.id === id)!.status;

describe("turn timer", () => {
  test("the table and every phone are told when the acting player's time runs out", async () => {
    const { clock, host, phones } = await started(["Ada", "Bob", "Cy"], 20);
    const endsAt = clock.now() + 20_000;
    const t = tableOf(host);
    expect(t.toAct).not.toBeNull();
    expect(t.turnEndsAt).toBe(endsAt);
    expect(t.turnId).toEqual(expect.any(Number));
    for (const p of phones) {
      const v = p.client.last("playerView")!.view;
      expect(v.table.turnEndsAt).toBe(endsAt);
      expect(v.table.turnId).toBe(t.turnId);
    }
  });

  test("nothing happens before time runs out; then the server folds for a player who can't check", async () => {
    const { clock, host, phoneOf } = await started(["Ada", "Bob", "Cy"]);
    const slow = tableOf(host).toAct!;
    const seen = host.received.length;
    clock.advance(29_999);
    await new Promise((r) => setImmediate(r));
    expect(host.received.length).toBe(seen);
    clock.advance(1);
    await hostSees(host, (t) => statusOf(t, slow) === "folded");
    const t = tableOf(host);
    expect(t.toAct).not.toBe(slow);
    // The next player's turn has the full time from now.
    expect(t.turnEndsAt).toBe(clock.now() + 30_000);
    await phoneOf(slow).client.until((c) => c.last("playerView")!.view.table.players.some((p) => p.id === slow && p.status === "folded"));
    expect(phoneOf(slow).client.last("playerView")!.view.legalActions).toEqual([]);
  });

  test("the server checks for a player who can check", async () => {
    const { clock, host, phoneOf } = await started(["Ada", "Bob"]);
    // Heads-up: the small blind calls, then the big blind may check.
    const sb = tableOf(host).toAct!;
    phoneOf(sb).client.send({ type: "act", action: { type: "call" } });
    await hostSees(host, (t) => t.toAct !== sb);
    const bb = tableOf(host).toAct!;
    clock.advance(30_000);
    await hostSees(host, (t) => t.street === "flop");
    const t = tableOf(host);
    expect(statusOf(t, bb)).toBe("active");
    expect(t.pot).toBe(20);
    expect(host.all("handResult")).toEqual([]);
  });

  test("keeps running while the player is disconnected", async () => {
    const { clock, host, phoneOf } = await started(["Ada", "Bob", "Cy"]);
    const slow = tableOf(host).toAct!;
    phoneOf(slow).client.ws.close();
    await hostSees(host, (t) => t.players.find((p) => p.id === slow)!.connected === false);
    // The disconnect didn't restart the clock.
    expect(tableOf(host).turnEndsAt).toBe(clock.now() + 30_000);
    clock.advance(30_000);
    await hostSees(host, (t) => statusOf(t, slow) === "folded");
  });

  test("acting in time cancels the timer, and the next player gets their own full time", async () => {
    const { clock, host, phoneOf } = await started(["Ada", "Bob", "Cy"]);
    const first = tableOf(host).toAct!;
    clock.advance(25_000);
    phoneOf(first).client.send({ type: "act", action: { type: "call" } });
    await hostSees(host, (t) => t.toAct !== first);
    const second = tableOf(host).toAct!;
    expect(clock.pending).toBe(1);
    // Past when the first player's time would have run out: nothing happens to anyone.
    const seen = host.received.length;
    clock.advance(10_000);
    await new Promise((r) => setImmediate(r));
    expect(host.received.length).toBe(seen);
    expect(statusOf(tableOf(host), first)).toBe("active");
    expect(tableOf(host).toAct).toBe(second);
    // The second player's own time runs out 30 s after their turn started.
    clock.advance(20_000);
    await hostSees(host, (t) => statusOf(t, second) === "folded");
  });

  test("a late action after the timer folded is rejected and changes nothing", async () => {
    const { clock, host, phoneOf } = await started(["Ada", "Bob", "Cy"]);
    const slow = tableOf(host).toAct!;
    clock.advance(30_000);
    await hostSees(host, (t) => statusOf(t, slow) === "folded");
    const before = tableOf(host);
    const late = phoneOf(slow).client;
    late.send({ type: "act", action: { type: "call" } });
    await late.until((c) => c.last("error") !== undefined);
    expect(late.last("error")).toMatchObject({ code: "ACTION_REJECTED", requestType: "act" });
    expect(tableOf(host)).toEqual(before);
  });

  test("a late action for a turn the timer already played is rejected, even when it's that player's turn again", async () => {
    const { clock, host, phoneOf } = await started(["Ada", "Bob"]);
    const sb = tableOf(host).toAct!;
    phoneOf(sb).client.send({ type: "act", action: { type: "call" } });
    await hostSees(host, (t) => t.toAct !== sb);
    const bb = tableOf(host).toAct!;
    const oldTurn = tableOf(host).turnId!;
    clock.advance(30_000);
    // Checked for them preflop; heads-up the big blind is first to act on the flop.
    await hostSees(host, (t) => t.street === "flop");
    expect(tableOf(host).toAct).toBe(bb);
    const before = tableOf(host);
    const phone = phoneOf(bb).client;
    phone.send({ type: "act", action: { type: "check" }, turnId: oldTurn });
    await phone.until((c) => c.last("error") !== undefined);
    expect(phone.last("error")).toMatchObject({ code: "TURN_OVER", requestType: "act" });
    expect(tableOf(host)).toEqual(before);
    // The current turn's id works.
    phone.send({ type: "act", action: { type: "check" }, turnId: before.turnId });
    await hostSees(host, (t) => t.toAct === sb);
  });

  test("when the hand ends no turn timer is left, and ending the night clears it", async () => {
    const { clock, host } = await started(["Ada", "Bob"]);
    clock.advance(30_000); // the small blind can't check: folded, hand over
    await host.until((c) => c.last("handResult") !== undefined);
    expect(tableOf(host).turnEndsAt).toBeNull();
    expect(clock.pending).toBe(1); // only the next-hand delay
    clock.advance(600_000);
    await host.until((c) => c.all("tableView").some((m) => m.view.handNumber === 2));
    expect(tableOf(host).turnEndsAt).toBe(clock.now() + 30_000);
    host.send({ type: "endNight" });
    await host.until((c) => c.last("gameOver") !== undefined);
    expect(clock.pending).toBe(0);
  });
});
