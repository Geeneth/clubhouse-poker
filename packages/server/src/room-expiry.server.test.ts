// Deleting rooms an hour after their last connection closes (CLB-64), over real WebSockets. Time is a
// fake clock given to both the server and its room store, so the tests move time forward by hand.
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { seededRandomInt } from "@clubhouse/engine";
import { RoomStore } from "./rooms";
import type { ClientMessage, ServerMessage } from "./protocol";
import { EMPTY_LOBBY_EXPIRY_MS, ROOM_EXPIRY_MS, startServer, type Clock, type RunningServer } from "./server";

type Msg<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;

const HOUR = 60 * 60 * 1000;

/** A fake clock: time only moves when the test calls advance(), which runs every timer that comes due. */
class FakeClock implements Clock {
  private time = 1_800_000_000_000;
  private nextId = 1;
  private timers = new Map<number, { at: number; ms: number; fn: () => void }>();
  now = (): number => this.time;
  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + ms, ms, fn });
    return id;
  };
  clearTimeout = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };
  get pending(): number {
    return this.timers.size;
  }
  /** How many waiting timers were set for exactly `ms`. */
  waitingFor(ms: number): number {
    let n = 0;
    for (const t of this.timers.values()) if (t.ms === ms) n++;
    return n;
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

  /** Close the connection and wait until it's closed on this side. */
  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    const closed = new Promise<void>((r) => this.ws.once("close", () => r()));
    this.ws.close();
    await closed;
  }
}

/** Wait (in real time) until the server has done something we can only see from outside, like handling a close. */
async function eventually(ok: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the server");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Give the server a moment to handle anything in flight, then check nothing happened. */
const settle = () => new Promise((r) => setTimeout(r, 30));

let server: RunningServer | null = null;
let clients: Client[] = [];

afterEach(async () => {
  for (const c of clients) c.ws.terminate();
  clients = [];
  await server?.close();
  server = null;
});

async function connect(): Promise<Client> {
  const c = await Client.connect(server!.port);
  clients.push(c);
  return c;
}

/** Start a server on a fake clock with a room: the table screen (host) and the given phones in the lobby. */
async function lobby(nicknames: string[]) {
  const clock = new FakeClock();
  const store = new RoomStore({ shuffleRandomInt: seededRandomInt(9), now: clock.now });
  // These tests are about room expiry, so lobby seats never time out here (CLB-79 is tested in
  // lobby-seat.server.test.ts, including how removing the last player leads to the empty-lobby rule).
  server = await startServer({ port: 0, host: "127.0.0.1", store, clock, lobbySeatTimeoutMs: 24 * HOUR });
  const host = await connect();
  host.send({ type: "createRoom" });
  await host.until((c) => c.last("roomCreated") !== undefined);
  const { roomCode, hostToken } = host.last("roomCreated")!;
  const phones: { client: Client; token: string }[] = [];
  for (const nickname of nicknames) {
    const client = await connect();
    client.send({ type: "joinRoom", roomCode, nickname });
    await client.until((c) => c.last("joined") !== undefined);
    phones.push({ client, token: client.last("joined")!.token });
  }
  await host.until((c) => c.all("lobby").some((m) => m.lobby.players.length === nicknames.length));
  return { clock, store, roomCode, hostToken, host, phones };
}

/**
 * Close every connection to the room and wait until the server has scheduled the room's deletion,
 * after `ms` (an hour, or 5 minutes for a lobby with no players: CLB-74).
 */
async function everyoneLeaves(clock: FakeClock, conns: Client[], ms = ROOM_EXPIRY_MS): Promise<void> {
  const before = clock.waitingFor(ms);
  for (const c of conns) await c.close();
  await eventually(() => clock.waitingFor(ms) === before + 1);
}

/** Send a message from a fresh connection and return the server's error for it. */
async function errorFor(message: ClientMessage): Promise<Msg<"error">> {
  const c = await connect();
  c.send(message);
  await c.until((x) => x.last("error") !== undefined || x.last("reconnected") !== undefined || x.last("joined") !== undefined);
  const error = c.last("error");
  if (!error) throw new Error(`Expected an error, got ${JSON.stringify(c.received)}`);
  return error;
}

describe("room expiry", () => {
  test("the delay is one hour", () => {
    expect(ROOM_EXPIRY_MS).toBe(HOUR);
  });

  test("a room is deleted one hour after its last connection closes, not before", async () => {
    const { clock, store, roomCode, host, phones } = await lobby(["Ada", "Bob"]);
    await everyoneLeaves(clock, [host, ...phones.map((p) => p.client)]);
    clock.advance(HOUR - 1);
    expect(store.getRoom(roomCode)).toBeDefined();
    clock.advance(1);
    expect(store.getRoom(roomCode)).toBeUndefined();
    expect(clock.pending).toBe(0);
  });

  test("after deletion, joining with the code says the room was not found, and old tokens no longer work", async () => {
    const { clock, roomCode, hostToken, host, phones } = await lobby(["Ada", "Bob"]);
    await everyoneLeaves(clock, [host, ...phones.map((p) => p.client)]);
    clock.advance(HOUR);

    const join = await errorFor({ type: "joinRoom", roomCode, nickname: "Cy" });
    expect(join.code).toBe("ROOM_NOT_FOUND");
    expect(join.message).toMatch(/room not found/i);
    expect(join.requestType).toBe("joinRoom");

    // Old tokens are refused exactly like any bad token.
    for (const token of [hostToken, phones[0]!.token]) {
      const reconnect = await errorFor({ type: "reconnect", roomCode, token });
      expect(reconnect.code).toBe("RECONNECT_FAILED");
    }
  });

  test("the room lives on while any connection is open, including only the table screen or only a phone", async () => {
    const { clock, store, roomCode, host, phones } = await lobby(["Ada", "Bob"]);
    await phones[0]!.client.close();
    await phones[1]!.client.close();
    await settle();
    // The table screen is still connected.
    expect(clock.waitingFor(ROOM_EXPIRY_MS)).toBe(0);
    clock.advance(3 * HOUR);
    expect(store.getRoom(roomCode)).toBeDefined();

    // Bring a phone back, then close the table screen: the phone keeps the room alive.
    const phone = await connect();
    phone.send({ type: "reconnect", roomCode, token: phones[0]!.token });
    await phone.until((c) => c.last("reconnected") !== undefined);
    await host.close();
    await settle();
    expect(clock.waitingFor(ROOM_EXPIRY_MS)).toBe(0);
    clock.advance(3 * HOUR);
    expect(store.getRoom(roomCode)).toBeDefined();

    // Once the phone goes too, the hour starts.
    await everyoneLeaves(clock, [phone]);
    clock.advance(HOUR);
    expect(store.getRoom(roomCode)).toBeUndefined();
  });

  test("a phone reconnecting within the hour cancels the deletion; the hour starts again when it leaves", async () => {
    const { clock, store, roomCode, host, phones } = await lobby(["Ada", "Bob"]);
    await everyoneLeaves(clock, [host, ...phones.map((p) => p.client)]);
    clock.advance(HOUR - 60_000);

    const phone = await connect();
    phone.send({ type: "reconnect", roomCode, token: phones[1]!.token });
    await phone.until((c) => c.last("reconnected") !== undefined);
    expect(clock.waitingFor(ROOM_EXPIRY_MS)).toBe(0);
    clock.advance(2 * HOUR);
    expect(store.getRoom(roomCode)).toBeDefined();

    await everyoneLeaves(clock, [phone]);
    clock.advance(HOUR - 1);
    expect(store.getRoom(roomCode)).toBeDefined();
    clock.advance(1);
    expect(store.getRoom(roomCode)).toBeUndefined();
  });

  test("the table screen reconnecting within the hour cancels the deletion", async () => {
    const { clock, store, roomCode, hostToken, host, phones } = await lobby(["Ada"]);
    await everyoneLeaves(clock, [host, phones[0]!.client]);
    clock.advance(30 * 60_000);
    const table = await connect();
    table.send({ type: "reconnect", roomCode, token: hostToken });
    await table.until((c) => c.last("reconnected") !== undefined);
    clock.advance(2 * HOUR);
    expect(store.getRoom(roomCode)).toBeDefined();
  });

  test("a new player joining before an empty lobby's deletion cancels it", async () => {
    const { clock, store, roomCode, host } = await lobby([]);
    await everyoneLeaves(clock, [host], EMPTY_LOBBY_EXPIRY_MS);
    clock.advance(EMPTY_LOBBY_EXPIRY_MS - 60_000);
    const phone = await connect();
    phone.send({ type: "joinRoom", roomCode, nickname: "Late" });
    await phone.until((c) => c.last("joined") !== undefined);
    clock.advance(2 * HOUR);
    expect(store.getRoom(roomCode)).toBeDefined();
  });

  test("a failed reconnect doesn't keep the room alive", async () => {
    const { clock, store, roomCode, host } = await lobby([]);
    await everyoneLeaves(clock, [host], EMPTY_LOBBY_EXPIRY_MS);
    const stranger = await errorFor({ type: "reconnect", roomCode, token: "not-a-real-token" });
    expect(stranger.code).toBe("RECONNECT_FAILED");
    clock.advance(EMPTY_LOBBY_EXPIRY_MS);
    expect(store.getRoom(roomCode)).toBeUndefined();
  });

  test("a room mid-game is deleted too, and every timer it owned is cleared so nothing fires afterwards", async () => {
    const { clock, store, roomCode, hostToken, host, phones } = await lobby(["Ada", "Bob", "Cy"]);
    host.send({ type: "startGame" });
    await host.until((c) => c.last("tableView") !== undefined);
    // The turn timer is running.
    expect(clock.pending).toBeGreaterThan(0);

    await everyoneLeaves(clock, [host, ...phones.map((p) => p.client)]);
    // The game carries on without anyone (turn timers fold, new hands are dealt) until the hour is up.
    clock.advance(HOUR);
    expect(store.getRoom(roomCode)).toBeUndefined();
    expect(clock.pending).toBe(0);
    clock.advance(10 * HOUR);
    expect(store.getRoom(roomCode)).toBeUndefined();

    const reconnect = await errorFor({ type: "reconnect", roomCode, token: hostToken });
    expect(reconnect.code).toBe("RECONNECT_FAILED");
  });

  test("other rooms are not affected", async () => {
    const { clock, store, roomCode, host } = await lobby([]);
    const other = await connect();
    other.send({ type: "createRoom" });
    await other.until((c) => c.last("roomCreated") !== undefined);
    const otherCode = other.last("roomCreated")!.roomCode;
    await everyoneLeaves(clock, [host], EMPTY_LOBBY_EXPIRY_MS);
    clock.advance(HOUR);
    expect(store.getRoom(roomCode)).toBeUndefined();
    expect(store.getRoom(otherCode)).toBeDefined();
  });
});
