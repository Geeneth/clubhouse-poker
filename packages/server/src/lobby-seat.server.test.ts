// Giving up a lobby seat after 60 seconds disconnected (CLB-79), over real WebSockets. Time is a fake
// clock given to both the server and its room store, so the tests move time forward by hand.
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { seededRandomInt } from "@clubhouse/engine";
import { RoomStore } from "./rooms";
import type { ClientMessage, ServerMessage } from "./protocol";
import {
  EMPTY_LOBBY_EXPIRY_MS,
  LOBBY_SEAT_TIMEOUT_MS,
  ROOM_EXPIRY_MS,
  startServer,
  type Clock,
  type RunningServer,
} from "./server";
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
  server = await startServer({ port: 0, host: "127.0.0.1", store, clock });
  const host = await connect();
  host.send({ type: "createRoom" });
  await host.until((c) => c.last("roomCreated") !== undefined);
  const { roomCode, hostToken } = host.last("roomCreated")!;
  const phones: { client: Client; token: string; playerId: string }[] = [];
  for (const nickname of nicknames) {
    const client = await connect();
    client.send({ type: "joinRoom", roomCode, nickname });
    await client.until((c) => c.last("joined") !== undefined);
    const joined = client.last("joined")!;
    phones.push({ client, token: joined.token, playerId: joined.playerId });
  }
  await host.until((c) => c.all("lobby").some((m) => m.lobby.players.length === nicknames.length));
  return { clock, store, roomCode, hostToken, host, phones };
}

/** The players (id, nickname, connected) in a client's latest lobby message. */
const lobbyPlayers = (c: Client) => c.last("lobby")!.lobby.players.map((p) => ({ ...p }));

/** Close a phone and wait until the server has started its seat countdown. */
async function disconnect(clock: FakeClock, phone: Client): Promise<void> {
  const before = clock.waitingFor(LOBBY_SEAT_TIMEOUT_MS);
  await phone.close();
  await eventually(() => clock.waitingFor(LOBBY_SEAT_TIMEOUT_MS) === before + 1);
}

/** Reconnect with a token from a fresh connection and wait for the answer. */
async function reconnectWith(roomCode: string, token: string): Promise<Client> {
  const c = await connect();
  c.send({ type: "reconnect", roomCode, token });
  await c.until((x) => x.last("reconnected") !== undefined || x.last("error") !== undefined);
  return c;
}

describe("lobby seat timeout", () => {
  test("the timeout is a named constant of 60 seconds", () => {
    expect(LOBBY_SEAT_TIMEOUT_MS).toBe(60_000);
  });

  test("lobby players are shown as connected while their phone is connected", async () => {
    const { host, phones } = await lobby(["Ada", "Bob"]);
    expect(lobbyPlayers(host)).toEqual([
      { id: phones[0]!.playerId, nickname: "Ada", connected: true },
      { id: phones[1]!.playerId, nickname: "Bob", connected: true },
    ]);
  });

  test("a player whose connection closes is shown as disconnected to everyone straight away", async () => {
    const { clock, host, phones } = await lobby(["Ada", "Bob"]);
    const hostLobbies = host.all("lobby").length;
    await disconnect(clock, phones[0]!.client);
    const expected = [
      { id: phones[0]!.playerId, nickname: "Ada", connected: false },
      { id: phones[1]!.playerId, nickname: "Bob", connected: true },
    ];
    await host.until((c) => c.all("lobby").length === hostLobbies + 1);
    expect(lobbyPlayers(host)).toEqual(expected);
    await phones[1]!.client.until((c) => c.last("lobby")!.lobby.players[0]!.connected === false);
    expect(lobbyPlayers(phones[1]!.client)).toEqual(expected);
  });

  test("reconnecting within 60 seconds keeps the seat and nickname, and cancels the countdown", async () => {
    const { clock, store, roomCode, host, phones } = await lobby(["Ada", "Bob"]);
    const ada = phones[0]!;
    await disconnect(clock, ada.client);
    clock.advance(LOBBY_SEAT_TIMEOUT_MS - 1);
    const back = await reconnectWith(roomCode, ada.token);
    expect(back.last("reconnected")).toEqual({
      type: "reconnected",
      roomCode,
      role: "player",
      playerId: ada.playerId,
      nickname: "Ada",
    });
    expect(clock.waitingFor(LOBBY_SEAT_TIMEOUT_MS)).toBe(0);
    // Everyone sees Ada is back.
    await host.until((c) => c.last("lobby")!.lobby.players[0]!.connected === true);
    expect(lobbyPlayers(back)).toEqual(lobbyPlayers(host));
    // Long after the original deadline she is still seated, with the same token.
    clock.advance(10 * LOBBY_SEAT_TIMEOUT_MS);
    await settle();
    expect(store.getRoom(roomCode)!.players.map((p) => p.nickname)).toEqual(["Ada", "Bob"]);
    expect(store.playerByToken(roomCode, ada.token)?.id).toBe(ada.playerId);
  });

  test("a second disconnect after reconnecting starts a fresh 60 seconds", async () => {
    const { clock, store, roomCode, phones } = await lobby(["Ada", "Bob"]);
    const ada = phones[0]!;
    await disconnect(clock, ada.client);
    clock.advance(50_000);
    const back = await reconnectWith(roomCode, ada.token);
    await disconnect(clock, back);
    clock.advance(LOBBY_SEAT_TIMEOUT_MS - 1);
    expect(store.playerByToken(roomCode, ada.token)).toBeDefined();
    clock.advance(1);
    expect(store.playerByToken(roomCode, ada.token)).toBeUndefined();
  });

  test("after 60 seconds disconnected the player is removed, their token stops working and everyone gets the lobby", async () => {
    const { clock, store, roomCode, host, phones } = await lobby(["Ada", "Bob", "Cy"]);
    const bob = phones[1]!;
    await disconnect(clock, bob.client);
    clock.advance(LOBBY_SEAT_TIMEOUT_MS - 1);
    expect(store.getRoom(roomCode)!.players.map((p) => p.nickname)).toEqual(["Ada", "Bob", "Cy"]);
    clock.advance(1);
    expect(store.getRoom(roomCode)!.players.map((p) => p.nickname)).toEqual(["Ada", "Cy"]);
    expect(clock.waitingFor(LOBBY_SEAT_TIMEOUT_MS)).toBe(0);

    const expected = [
      { id: phones[0]!.playerId, nickname: "Ada", connected: true },
      { id: phones[2]!.playerId, nickname: "Cy", connected: true },
    ];
    for (const c of [host, phones[0]!.client, phones[2]!.client]) {
      await c.until((x) => x.last("lobby")!.lobby.players.length === 2);
      expect(lobbyPlayers(c)).toEqual(expected);
    }

    // The old token fails exactly like a made-up one.
    const stale = await reconnectWith(roomCode, bob.token);
    const madeUp = await reconnectWith(roomCode, "x".repeat(bob.token.length));
    expect(stale.last("error")!.code).toBe("RECONNECT_FAILED");
    expect(stale.last("error")).toEqual(madeUp.last("error"));
    expect(store.getRoom(roomCode)!.players).toHaveLength(2);

    // The nickname is free again: they can join as a new player.
    const again = await connect();
    again.send({ type: "joinRoom", roomCode, nickname: "Bob" });
    await again.until((c) => c.last("joined") !== undefined || c.last("error") !== undefined);
    expect(again.last("joined")!.playerId).not.toBe(bob.playerId);
  });

  test("starting the game during the countdown cancels it: the player keeps their seat", async () => {
    const { clock, store, roomCode, host, phones } = await lobby(["Ada", "Bob", "Cy"]);
    const cy = phones[2]!;
    await disconnect(clock, cy.client);
    clock.advance(LOBBY_SEAT_TIMEOUT_MS / 2);
    host.send({ type: "startGame" });
    await host.until((c) => c.last("tableView") !== undefined);
    expect(clock.waitingFor(LOBBY_SEAT_TIMEOUT_MS)).toBe(0);
    // Well past the lobby deadline (turn timers and new hands run meanwhile), Cy is still seated.
    clock.advance(2 * LOBBY_SEAT_TIMEOUT_MS);
    await settle();
    const room = store.getRoom(roomCode)!;
    expect(room.phase).not.toBe("lobby");
    expect(room.players.map((p) => p.nickname)).toEqual(["Ada", "Bob", "Cy"]);
    // The in-game disconnect rules apply: Cy gets her seat back by reconnecting.
    const back = await reconnectWith(roomCode, cy.token);
    expect(back.last("reconnected")).toMatchObject({ role: "player", playerId: cy.playerId, nickname: "Cy" });
  });

  test("disconnecting during the game never starts a countdown", async () => {
    const { clock, store, roomCode, host, phones } = await lobby(["Ada", "Bob"]);
    host.send({ type: "startGame" });
    await host.until((c) => c.last("tableView") !== undefined);
    await phones[0]!.client.close();
    await host.until((c) => c.last("tableView")!.view.players.some((p) => !p.connected));
    expect(clock.waitingFor(LOBBY_SEAT_TIMEOUT_MS)).toBe(0);
    expect(store.getRoom(roomCode)!.players).toHaveLength(2);
  });

  test("a newer connection taking over the token doesn't start a countdown", async () => {
    const { clock, store, roomCode, host, phones } = await lobby(["Ada", "Bob"]);
    const ada = phones[0]!;
    const newer = await reconnectWith(roomCode, ada.token);
    expect(newer.last("reconnected")).toMatchObject({ playerId: ada.playerId });
    await ada.client.until((c) => c.ws.readyState === WebSocket.CLOSED);
    await settle();
    expect(clock.waitingFor(LOBBY_SEAT_TIMEOUT_MS)).toBe(0);
    clock.advance(2 * LOBBY_SEAT_TIMEOUT_MS);
    expect(store.playerByToken(roomCode, ada.token)?.id).toBe(ada.playerId);
    expect(lobbyPlayers(host).find((p) => p.id === ada.playerId)?.connected).toBe(true);
    // When the newer connection closes, the countdown starts as usual.
    await disconnect(clock, newer);
    clock.advance(LOBBY_SEAT_TIMEOUT_MS);
    expect(store.playerByToken(roomCode, ada.token)).toBeUndefined();
  });

  test("kicking a disconnected player cancels their countdown", async () => {
    const { clock, store, roomCode, host, phones } = await lobby(["Ada", "Bob"]);
    await disconnect(clock, phones[0]!.client);
    host.send({ type: "kickPlayer", playerId: phones[0]!.playerId });
    await host.until((c) => c.last("lobby")!.lobby.players.length === 1);
    expect(clock.waitingFor(LOBBY_SEAT_TIMEOUT_MS)).toBe(0);
    expect(store.getRoom(roomCode)!.players.map((p) => p.nickname)).toEqual(["Bob"]);
  });

  test("ending the night in the lobby cancels the countdown", async () => {
    const { clock, store, roomCode, host, phones } = await lobby(["Ada", "Bob"]);
    await disconnect(clock, phones[0]!.client);
    host.send({ type: "endNight" });
    await host.until((c) => c.last("gameOver") !== undefined);
    expect(clock.waitingFor(LOBBY_SEAT_TIMEOUT_MS)).toBe(0);
    clock.advance(LOBBY_SEAT_TIMEOUT_MS);
    expect(store.getRoom(roomCode)!.players).toHaveLength(2);
  });

  test("if the removal leaves a lobby with nobody connected and no players, the 5-minute empty-lobby rule applies", async () => {
    const { clock, store, roomCode, host, phones } = await lobby(["Ada"]);
    await host.close();
    await settle();
    // The last connection closes with a player still seated: the room would last an hour.
    await disconnect(clock, phones[0]!.client);
    expect(clock.waitingFor(ROOM_EXPIRY_MS)).toBe(1);
    clock.advance(LOBBY_SEAT_TIMEOUT_MS);
    expect(store.getRoom(roomCode)!.players).toHaveLength(0);
    expect(clock.waitingFor(ROOM_EXPIRY_MS)).toBe(0);
    expect(clock.waitingFor(EMPTY_LOBBY_EXPIRY_MS)).toBe(1);
    clock.advance(EMPTY_LOBBY_EXPIRY_MS - 1);
    expect(store.getRoom(roomCode)).toBeDefined();
    clock.advance(1);
    expect(store.getRoom(roomCode)).toBeUndefined();
    expect(clock.pending).toBe(0);
  });

  test("if the host is still connected, removing the last player doesn't schedule deletion", async () => {
    const { clock, store, roomCode, phones } = await lobby(["Ada"]);
    await disconnect(clock, phones[0]!.client);
    clock.advance(LOBBY_SEAT_TIMEOUT_MS);
    expect(store.getRoom(roomCode)!.players).toHaveLength(0);
    expect(clock.pending).toBe(0);
  });

  test("deleting the room clears its countdowns", async () => {
    const clock = new FakeClock();
    const store = new RoomStore({ shuffleRandomInt: seededRandomInt(9), now: clock.now });
    // A room expiry shorter than the seat timeout, so the room is deleted while a countdown is running.
    server = await startServer({ port: 0, host: "127.0.0.1", store, clock, roomExpiryMs: 1000 });
    const host = await connect();
    host.send({ type: "createRoom" });
    await host.until((c) => c.last("roomCreated") !== undefined);
    const { roomCode } = host.last("roomCreated")!;
    const phone = await connect();
    phone.send({ type: "joinRoom", roomCode, nickname: "Ada" });
    await phone.until((c) => c.last("joined") !== undefined);
    await host.close();
    await disconnect(clock, phone);
    clock.advance(1000);
    expect(store.getRoom(roomCode)).toBeUndefined();
    expect(clock.pending).toBe(0);
  });

  test("closing the server clears every countdown", async () => {
    const { clock, phones } = await lobby(["Ada", "Bob"]);
    await disconnect(clock, phones[0]!.client);
    await disconnect(clock, phones[1]!.client);
    await server!.close();
    server = null;
    expect(clock.pending).toBe(0);
  });
});
