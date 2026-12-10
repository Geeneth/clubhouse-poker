// The per-IP limit on open rooms and the 5-minute expiry of empty lobbies (CLB-74), over real
// WebSockets. Clients fake their IP with the X-Forwarded-For header (the server runs with trustProxy
// on), and time is a fake clock given to both the server and its room store.
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import type { ClientMessage, ServerMessage } from "./protocol";
import { RoomStore } from "./rooms";
import {
  EMPTY_LOBBY_EXPIRY_MS,
  MAX_OPEN_ROOMS_PER_IP,
  ROOM_EXPIRY_MS,
  startServer,
  type Clock,
  type RunningServer,
} from "./server";

type Msg<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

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

/** A real WebSocket client, from a given IP address, that keeps every message. */
class Client {
  readonly received: ServerMessage[] = [];
  closed = false;
  private waiters: Array<() => void> = [];
  private constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      this.received.push(JSON.parse(data.toString()) as ServerMessage);
      this.wake();
    });
    ws.on("close", () => {
      this.closed = true;
      this.wake();
    });
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }

  static connect(port: number, ip: string): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { "x-forwarded-for": ip } });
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

const settle = () => new Promise((r) => setTimeout(r, 30));

let server: RunningServer | null = null;
let clients: Client[] = [];
let clock: FakeClock;
let store: RoomStore;

afterEach(async () => {
  for (const c of clients) c.ws.terminate();
  clients = [];
  await server?.close();
  server = null;
});

async function start(): Promise<void> {
  clock = new FakeClock();
  store = new RoomStore({ now: clock.now });
  // Lobby seats never time out here (CLB-79), so a lobby with a player keeps them for the whole test.
  server = await startServer({ port: 0, clock, store, trustProxy: true, lobbySeatTimeoutMs: 24 * HOUR });
}

async function connect(ip: string): Promise<Client> {
  const c = await Client.connect(server!.port, ip);
  clients.push(c);
  return c;
}

/** Ask for a room from a fresh connection and wait for the answer: the room created, or an error. */
async function create(ip: string): Promise<{ client: Client; code: string | null; error: Msg<"error"> | undefined }> {
  const client = await connect(ip);
  client.send({ type: "createRoom" });
  await client.until((c) => c.last("roomCreated") !== undefined || c.last("error") !== undefined);
  return { client, code: client.last("roomCreated")?.roomCode ?? null, error: client.last("error") };
}

/** Close the connections and wait until the server has scheduled one more deletion after `ms`. */
async function leave(conns: Client[], ms: number, count = 1): Promise<void> {
  const before = clock.waitingFor(ms);
  for (const c of conns) await c.close();
  await eventually(() => clock.waitingFor(ms) === before + count);
}

const A = "203.0.113.1";
const B = "198.51.100.7";

describe("open rooms per IP (CLB-74)", () => {
  test("the limits are 3 open rooms per IP and 5 minutes for an empty lobby", () => {
    expect(MAX_OPEN_ROOMS_PER_IP).toBe(3);
    expect(EMPTY_LOBBY_EXPIRY_MS).toBe(5 * MINUTE);
    expect(ROOM_EXPIRY_MS).toBe(HOUR);
  });

  test("a 4th room from the same IP is refused with a clear error; the connection stays open", async () => {
    await start();
    const made = [await create(A), await create(A), await create(A)];
    for (const m of made) expect(m.code).not.toBeNull();

    const fourth = await create(A);
    expect(fourth.code).toBeNull();
    expect(fourth.error?.code).toBe("ROOM_LIMIT_REACHED");
    expect(fourth.error?.requestType).toBe("createRoom");
    expect(fourth.error?.message).toMatch(/3 rooms open/);
    await settle();
    expect(fourth.client.closed).toBe(false);

    // The same connection can still do other things, like join one of the rooms as a player.
    fourth.client.send({ type: "joinRoom", roomCode: made[0]!.code!, nickname: "Ada" });
    await fourth.client.until((c) => c.last("joined") !== undefined);
  });

  test("the limit counts across all of an IP's connections, and another IP is unaffected", async () => {
    await start();
    for (let i = 0; i < MAX_OPEN_ROOMS_PER_IP; i++) expect((await create(A)).code).not.toBeNull();
    expect((await create(A)).error?.code).toBe("ROOM_LIMIT_REACHED");
    for (let i = 0; i < MAX_OPEN_ROOMS_PER_IP; i++) expect((await create(B)).code).not.toBeNull();
    expect((await create(B)).error?.code).toBe("ROOM_LIMIT_REACHED");
  });

  test("a room whose table screen is still open keeps counting, however long it lasts", async () => {
    await start();
    for (let i = 0; i < MAX_OPEN_ROOMS_PER_IP; i++) await create(A);
    clock.advance(10 * HOUR);
    expect((await create(A)).error?.code).toBe("ROOM_LIMIT_REACHED");
  });

  test("a slot frees up when one of the IP's rooms expires", async () => {
    await start();
    const first = await create(A);
    await create(A);
    await create(A);
    await leave([first.client], EMPTY_LOBBY_EXPIRY_MS);
    clock.advance(EMPTY_LOBBY_EXPIRY_MS - 1);
    expect((await create(A)).error?.code).toBe("ROOM_LIMIT_REACHED");
    clock.advance(1);
    expect(store.getRoom(first.code!)).toBeUndefined();
    const again = await create(A);
    expect(again.code).not.toBeNull();
    expect((await create(A)).error?.code).toBe("ROOM_LIMIT_REACHED");
  });
});

describe("finished games don't count towards the limit (CLB-83)", () => {
  /** Join two players from another IP and start the game in one of A's rooms. */
  async function startGameIn(host: Client, code: string): Promise<void> {
    for (const nickname of ["Ada", "Bo"]) {
      const phone = await connect(B);
      phone.send({ type: "joinRoom", roomCode: code, nickname });
      await phone.until((c) => c.last("joined") !== undefined);
    }
    host.send({ type: "startGame" });
    await host.until((c) => c.last("tableView") !== undefined);
  }

  test("a game in progress still counts; once its night is over it no longer does", async () => {
    await start();
    const playing = await create(A);
    await create(A);
    await create(A);
    await startGameIn(playing.client, playing.code!);
    expect(store.getRoom(playing.code!)?.phase).toBe("playing");
    // Two lobbies and a game in progress: the limit is reached.
    expect((await create(A)).error?.code).toBe("ROOM_LIMIT_REACHED");

    playing.client.send({ type: "endNight" });
    await playing.client.until((c) => c.last("gameOver") !== undefined);
    // The finished room still exists (its table shows the standings) but frees its slot at once.
    expect(store.getRoom(playing.code!)?.phase).toBe("over");
    expect((await create(A)).code).not.toBeNull();
    // Two lobbies and the new room: full again.
    expect((await create(A)).error?.code).toBe("ROOM_LIMIT_REACHED");
  });

  test("several finished rooms never count, while lobbies always do", async () => {
    await start();
    for (let i = 0; i < MAX_OPEN_ROOMS_PER_IP; i++) {
      const room = await create(A);
      await startGameIn(room.client, room.code!);
      room.client.send({ type: "endNight" });
      await room.client.until((c) => c.last("gameOver") !== undefined);
    }
    // Three finished rooms from A: three new lobbies fit, and a fourth doesn't.
    for (let i = 0; i < MAX_OPEN_ROOMS_PER_IP; i++) expect((await create(A)).code).not.toBeNull();
    expect((await create(A)).error?.code).toBe("ROOM_LIMIT_REACHED");
  });
});

describe("rooms ended before any hand (CLB-84)", () => {
  /** Create a room, end its night in the lobby, and disconnect. */
  async function createEndLeave(ip: string): Promise<string | null> {
    const room = await create(ip);
    if (room.code === null) return null;
    room.client.send({ type: "endNight" });
    await room.client.until((c) => c.last("gameOver") !== undefined);
    await leave([room.client], EMPTY_LOBBY_EXPIRY_MS);
    return room.code;
  }

  test("the playtester's attack: the 4th room is refused, and the ended rooms are gone 5 minutes later", async () => {
    await start();
    const codes: string[] = [];
    for (let i = 0; i < MAX_OPEN_ROOMS_PER_IP; i++) codes.push((await createEndLeave(A))!);
    for (const code of codes) expect(store.getRoom(code)?.phase).toBe("over");

    const fourth = await create(A);
    expect(fourth.code).toBeNull();
    expect(fourth.error?.code).toBe("ROOM_LIMIT_REACHED");

    clock.advance(EMPTY_LOBBY_EXPIRY_MS - 1);
    for (const code of codes) expect(store.getRoom(code)).toBeDefined();
    clock.advance(1);
    for (const code of codes) expect(store.getRoom(code)).toBeUndefined();
    // Their slots are free again.
    expect((await create(A)).code).not.toBeNull();
  });

  test("an ended room with players, still before any hand, counts and expires in 5 minutes too", async () => {
    await start();
    const room = await create(A);
    const phone = await connect(A);
    phone.send({ type: "joinRoom", roomCode: room.code!, nickname: "Ada" });
    await phone.until((c) => c.last("joined") !== undefined);
    room.client.send({ type: "endNight" });
    await room.client.until((c) => c.last("gameOver") !== undefined);
    await leave([room.client, phone], EMPTY_LOBBY_EXPIRY_MS, 1);
    expect(clock.waitingFor(ROOM_EXPIRY_MS)).toBe(0);
    clock.advance(EMPTY_LOBBY_EXPIRY_MS);
    expect(store.getRoom(room.code!)).toBeUndefined();
  });

  test("a room that played a hand keeps the 1-hour expiry and stops counting once over", async () => {
    await start();
    const room = await create(A);
    const phones: Client[] = [];
    for (const nickname of ["Ada", "Bo"]) {
      const phone = await connect(A);
      phone.send({ type: "joinRoom", roomCode: room.code!, nickname });
      await phone.until((c) => c.last("joined") !== undefined);
      phones.push(phone);
    }
    room.client.send({ type: "startGame" });
    await room.client.until((c) => c.last("tableView") !== undefined);
    room.client.send({ type: "endNight" });
    await room.client.until((c) => c.last("gameOver") !== undefined);

    // It no longer counts: three more rooms fit.
    for (let i = 0; i < MAX_OPEN_ROOMS_PER_IP; i++) expect((await create(A)).code).not.toBeNull();

    await leave([room.client, ...phones], ROOM_EXPIRY_MS);
    clock.advance(EMPTY_LOBBY_EXPIRY_MS);
    expect(store.getRoom(room.code!)).toBeDefined();
    clock.advance(ROOM_EXPIRY_MS - EMPTY_LOBBY_EXPIRY_MS);
    expect(store.getRoom(room.code!)).toBeUndefined();
  });
});

describe("empty lobbies expire after 5 minutes (CLB-74)", () => {
  test("a lobby no player joined is deleted 5 minutes after its table screen closes, not before", async () => {
    await start();
    const { client, code } = await create(A);
    await leave([client], EMPTY_LOBBY_EXPIRY_MS);
    expect(clock.waitingFor(ROOM_EXPIRY_MS)).toBe(0);
    clock.advance(EMPTY_LOBBY_EXPIRY_MS - 1);
    expect(store.getRoom(code!)).toBeDefined();
    clock.advance(1);
    expect(store.getRoom(code!)).toBeUndefined();
  });

  test("the table screen coming back within the 5 minutes keeps the lobby", async () => {
    await start();
    const { client, code } = await create(A);
    const hostToken = client.last("roomCreated")!.hostToken;
    await leave([client], EMPTY_LOBBY_EXPIRY_MS);
    clock.advance(4 * MINUTE);
    const back = await connect(A);
    back.send({ type: "reconnect", roomCode: code!, token: hostToken });
    await back.until((c) => c.last("reconnected") !== undefined);
    clock.advance(HOUR);
    expect(store.getRoom(code!)).toBeDefined();
  });

  test("a lobby with a player keeps the 1-hour rule from CLB-64", async () => {
    await start();
    const { client: host, code } = await create(A);
    const phone = await connect(B);
    phone.send({ type: "joinRoom", roomCode: code!, nickname: "Ada" });
    await phone.until((c) => c.last("joined") !== undefined);
    await leave([host, phone], ROOM_EXPIRY_MS);
    expect(clock.waitingFor(EMPTY_LOBBY_EXPIRY_MS)).toBe(0);
    clock.advance(EMPTY_LOBBY_EXPIRY_MS);
    expect(store.getRoom(code!)).toBeDefined();
    clock.advance(HOUR - EMPTY_LOBBY_EXPIRY_MS - 1);
    expect(store.getRoom(code!)).toBeDefined();
    // Its creator's slot is still taken while it lives.
    await create(A);
    await create(A);
    expect((await create(A)).error?.code).toBe("ROOM_LIMIT_REACHED");
    clock.advance(1);
    expect(store.getRoom(code!)).toBeUndefined();
  });
});

describe("the original bug (CLB-74)", () => {
  test("a create-and-close loop from one client can't pile up rooms, and a real host can still create one", async () => {
    // The bug: open a socket, createRoom, close, repeat. Each room lived an hour after its socket closed
    // and nothing limited how many one client made, so it could fill the 279,841 codes in about 32 minutes.
    await start();
    const codes: string[] = [];
    const refused: string[] = [];
    for (let i = 0; i < 50; i++) {
      const { client, code, error } = await create(A);
      if (code) codes.push(code);
      if (error) refused.push(error.code);
      await client.close();
    }
    expect(codes).toHaveLength(MAX_OPEN_ROOMS_PER_IP);
    expect(refused).toEqual(Array(50 - MAX_OPEN_ROOMS_PER_IP).fill("ROOM_LIMIT_REACHED"));
    await eventually(() => clock.waitingFor(EMPTY_LOBBY_EXPIRY_MS) === MAX_OPEN_ROOMS_PER_IP);

    // A real host elsewhere is unaffected.
    expect((await create(B)).code).not.toBeNull();

    // The abandoned lobbies are gone after 5 minutes, not an hour.
    clock.advance(EMPTY_LOBBY_EXPIRY_MS);
    for (const code of codes) expect(store.getRoom(code)).toBeUndefined();
    // So the loop gets at most 3 rooms per 5 minutes per IP, instead of an hour's worth of rooms each.
    expect((await create(A)).code).not.toBeNull();
  });
});
