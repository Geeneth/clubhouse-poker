// What happens when playing a timed-out turn fails (CLB-82), over real WebSockets with a fake clock.
// Errors are injected into the room store: the server folds the player instead, and if that fails
// too it ends the night as host-ended. A hand is never left without a running turn timer.
import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from "vitest";
import { WebSocket } from "ws";
import { seededRandomInt } from "@clubhouse/engine";
import type { PlayOutcome } from "./play";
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
  /** When each waiting timer is due. */
  get dueTimes(): number[] {
    return [...this.timers.values()].map((t) => t.at);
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

  all<T extends ServerMessage["type"]>(type: T): Msg<T>[] {
    return this.received.filter((m): m is Msg<T> => m.type === type);
  }

  last<T extends ServerMessage["type"]>(type: T): Msg<T> | undefined {
    return this.all(type).at(-1);
  }
}

/** A room store whose timeout steps can be made to fail, the way an engine bug would. */
class FaultyStore extends RoomStore {
  timeOutError: Error | null = null;
  timeOutRejects = false;
  foldError: Error | null = null;
  endNightError: Error | null = null;

  override timeOut(code: unknown, turnId: number): PlayOutcome | null {
    if (this.timeOutError) throw this.timeOutError;
    if (this.timeOutRejects) return { ok: false, reason: "Injected rejection." };
    return super.timeOut(code, turnId);
  }

  override foldTimedOut(code: unknown, turnId: number): PlayOutcome | null {
    if (this.foldError) throw this.foldError;
    return super.foldTimedOut(code, turnId);
  }

  override endNight(code: unknown) {
    if (this.endNightError) throw this.endNightError;
    return super.endNight(code);
  }
}

let server: RunningServer | null = null;
let clients: Client[] = [];
let errorSpy: MockInstance<typeof console.error>;

beforeEach(() => {
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  errorSpy.mockRestore();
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

/** Start a server on a fake clock, seat the players and start the game. Long next-hand delay so hand 1 stays put. */
async function started(nicknames: string[]) {
  const clock = new FakeClock();
  const store = new FaultyStore({ shuffleRandomInt: seededRandomInt(5), now: clock.now });
  server = await startServer({ port: 0, host: "127.0.0.1", store, clock, nextHandDelayMs: 600_000 });
  const host = await connect();
  host.send({ type: "createRoom" });
  await host.until((c) => c.last("roomCreated") !== undefined);
  const { roomCode } = host.last("roomCreated")!;
  const phones: { client: Client; playerId: string }[] = [];
  for (const nickname of nicknames) {
    const client = await connect();
    client.send({ type: "joinRoom", roomCode, nickname });
    await client.until((c) => c.last("joined") !== undefined);
    phones.push({ client, playerId: client.last("joined")!.playerId });
  }
  await host.until((c) => c.all("lobby").some((m) => m.lobby.players.length === nicknames.length));
  host.send({ type: "startGame" });
  await host.until((c) => c.last("tableView") !== undefined);
  for (const p of phones) await p.client.until((c) => c.last("playerView") !== undefined);
  const phoneOf = (id: string) => phones.find((p) => p.playerId === id)!;
  const room = () => store.getRoom(roomCode)!;
  /** The invariant under test: whenever someone is to act, a timer is waiting for when their time runs out. */
  const expectNoFrozenTurn = () => {
    const turn = room().turn;
    if (turn !== null) expect(clock.dueTimes).toContain(turn.endsAt);
  };
  return { clock, store, roomCode, host, phones, phoneOf, room, expectNoFrozenTurn };
}

const tableOf = (host: Client): TableView => host.last("tableView")!.view;
const hostSees = (host: Client, ok: (t: TableView) => boolean) =>
  host.until((c) => c.last("tableView") !== undefined && ok(c.last("tableView")!.view));
const statusOf = (t: TableView, id: string) => t.players.find((p) => p.id === id)!.status;
const loggedErrors = () => errorSpy.mock.calls.flat();

describe("a timed-out turn that fails falls back to a fold", () => {
  test("when the timeout action throws, the player is folded and the next player gets a new timer", async () => {
    const { clock, store, host, phoneOf, room, expectNoFrozenTurn } = await started(["Ada", "Bob", "Cy"]);
    const boom = new Error("engine exploded on timeout");
    store.timeOutError = boom;
    const slow = tableOf(host).toAct!;
    clock.advance(30_000);
    await hostSees(host, (t) => statusOf(t, slow) === "folded");
    expect(loggedErrors()).toContain(boom);
    const t = tableOf(host);
    expect(t.toAct).not.toBe(slow);
    expect(t.turnEndsAt).toBe(clock.now() + 30_000);
    expect(room().turn!.playerId).toBe(t.toAct);
    expectNoFrozenTurn();

    // The hand carries on: the next player acts as usual.
    store.timeOutError = null;
    const next = t.toAct!;
    phoneOf(next).client.send({ type: "act", action: { type: "call" } });
    await hostSees(host, (v) => v.toAct !== next);
    expect(host.all("gameOver")).toEqual([]);
    expectNoFrozenTurn();
  });

  test("a player who could have checked is folded when the check throws", async () => {
    const { clock, store, host, phoneOf, room, expectNoFrozenTurn } = await started(["Ada", "Bob", "Cy"]);
    // Everyone calls round to the big blind, who could check.
    for (let i = 0; i < 2; i++) {
      const p = tableOf(host).toAct!;
      phoneOf(p).client.send({ type: "act", action: { type: "call" } });
      await hostSees(host, (t) => t.toAct !== p);
    }
    const bb = tableOf(host).toAct!;
    const boom = new Error("check blew up");
    store.timeOutError = boom;
    clock.advance(30_000);
    await hostSees(host, (t) => statusOf(t, bb) === "folded");
    expect(loggedErrors()).toContain(boom);
    expect(tableOf(host).street).toBe("flop");
    expect(room().turn).not.toBeNull();
    expectNoFrozenTurn();
  });

  test("a rejected timeout action is treated as a failure and folds the player", async () => {
    const { clock, store, host, expectNoFrozenTurn } = await started(["Ada", "Bob", "Cy"]);
    store.timeOutRejects = true;
    const slow = tableOf(host).toAct!;
    clock.advance(30_000);
    await hostSees(host, (t) => statusOf(t, slow) === "folded");
    expect(errorSpy).toHaveBeenCalled();
    expectNoFrozenTurn();
  });

  test("timeouts keep failing turn after turn and the hand still finishes", async () => {
    const { clock, store, host, room, expectNoFrozenTurn } = await started(["Ada", "Bob", "Cy"]);
    store.timeOutError = new Error("always broken");
    clock.advance(30_000);
    expectNoFrozenTurn();
    clock.advance(30_000);
    // Two folds: the last player wins the hand.
    await host.until((c) => c.last("handResult") !== undefined);
    expect(room().turn).toBeNull();
    expect(host.all("gameOver")).toEqual([]);
  });
});

describe("when the fallback fold fails too, the night ends", () => {
  test("everyone gets gameOver as host-ended, the chips add up, and both errors are logged", async () => {
    const { clock, store, host, phones, phoneOf, room } = await started(["Ada", "Bob", "Cy"]);
    const start = room().settings.startingStack;
    // Some chips go in first: the first player raises.
    const raiser = tableOf(host).toAct!;
    phoneOf(raiser).client.send({ type: "act", action: { type: "raise", amount: start / 5 } });
    await hostSees(host, (t) => t.toAct !== raiser);
    const timeOutError = new Error("timeout broke");
    const foldError = new Error("fold broke too");
    store.timeOutError = timeOutError;
    store.foldError = foldError;
    clock.advance(30_000);
    for (const c of [host, ...phones.map((p) => p.client)]) await c.until((x) => x.last("gameOver") !== undefined);
    for (const c of [host, ...phones.map((p) => p.client)]) {
      const over = c.last("gameOver")!;
      expect(over.reason).toBe("hostEnded");
      expect(over.winner).toBeNull();
      // Invariant 2: the hand is called off, so every bet goes back and the total is unchanged.
      expect(over.standings.reduce((sum, s) => sum + s.chips, 0)).toBe(start * 3);
    }
    expect(loggedErrors()).toContain(timeOutError);
    expect(loggedErrors()).toContain(foldError);
    expect(room().phase).toBe("over");
    expect(room().turn).toBeNull();
    // No turn timer and no next hand waiting.
    expect(clock.dueTimes).toEqual([]);
  });

  test("a rejected fold also ends the night", async () => {
    const { clock, store, host, room } = await started(["Ada", "Bob"]);
    store.timeOutRejects = true;
    store.foldTimedOut = () => ({ ok: false, reason: "Injected rejection." });
    clock.advance(30_000);
    await host.until((c) => c.last("gameOver") !== undefined);
    expect(host.last("gameOver")!.reason).toBe("hostEnded");
    expect(room().turn).toBeNull();
    expect(clock.dueTimes).toEqual([]);
  });

  test("chips still add up when a player was kicked earlier in the hand", async () => {
    const { clock, store, host, phoneOf, room } = await started(["Ada", "Bob", "Cy", "Dee"]);
    const start = room().settings.startingStack;
    const raiser = tableOf(host).toAct!;
    phoneOf(raiser).client.send({ type: "act", action: { type: "raise", amount: start / 5 } });
    await hostSees(host, (t) => t.toAct !== raiser);
    host.send({ type: "kickPlayer", playerId: raiser });
    await hostSees(host, (t) => !t.players.some((p) => p.id === raiser && p.status !== "folded"));
    store.timeOutError = new Error("timeout broke");
    store.foldError = new Error("fold broke too");
    clock.advance(30_000);
    await host.until((c) => c.last("gameOver") !== undefined);
    const over = host.last("gameOver")!;
    expect(over.reason).toBe("hostEnded");
    // Every player is listed, the kicked one included, with all the chips the night started with.
    expect(over.standings).toHaveLength(4);
    expect(over.standings.reduce((sum, s) => sum + s.chips, 0)).toBe(start * 4);
    expect(over.standings.find((s) => s.playerId === raiser)).toMatchObject({ kicked: true, chips: start });
  });

  test("if ending the night throws as well, the room is still over and nothing waits on the turn", async () => {
    const { clock, store, host, room } = await started(["Ada", "Bob", "Cy"]);
    const endError = new Error("endNight broke");
    store.timeOutError = new Error("timeout broke");
    store.foldError = new Error("fold broke too");
    store.endNightError = endError;
    clock.advance(30_000);
    await host.until((c) => c.last("lobby")?.lobby.phase === "over");
    expect(loggedErrors()).toContain(endError);
    expect(room().phase).toBe("over");
    expect(room().turn).toBeNull();
    expect(clock.dueTimes).toEqual([]);
  });
});
