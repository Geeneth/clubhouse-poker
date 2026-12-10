// The per-IP limit on failed joins (CLB-73), over real WebSockets. Clients fake their IP with the
// X-Forwarded-For header (the server runs with trustProxy on and trusts its last entry), and time is a
// fake clock.
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { JOIN_FAILURE_WINDOW_MS, MAX_FAILED_JOINS } from "./join-limit";
import { JOIN_RATE_LIMITED_CLOSE_CODE, type ClientMessage, type ServerMessage } from "./protocol";
import { ROOM_CODE_ALPHABET, RoomStore } from "./rooms";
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

/** A real WebSocket client that keeps every message and how the connection closed. */
class Client {
  readonly received: ServerMessage[] = [];
  closeCode: number | null = null;
  private waiters: Array<() => void> = [];
  private constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      this.received.push(JSON.parse(data.toString()) as ServerMessage);
      this.wake();
    });
    ws.on("close", (code) => {
      this.closeCode = code;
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
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }

  async until(done: (c: Client) => boolean, timeoutMs = 5000): Promise<void> {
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

  errors(): Msg<"error">[] {
    return this.all("error");
  }

  get closed(): boolean {
    return this.closeCode !== null;
  }
}

let server: RunningServer | null = null;
let clients: Client[] = [];
let clock: FakeClock;

afterEach(async () => {
  for (const c of clients) c.ws.terminate();
  clients = [];
  await server?.close();
  server = null;
});

async function start(trustProxy = true, maxOpenRoomsPerIp?: number): Promise<void> {
  clock = new FakeClock();
  server = await startServer({ port: 0, clock, store: new RoomStore({ now: clock.now }), trustProxy, maxOpenRoomsPerIp });
}

async function connect(ip: string): Promise<Client> {
  const c = await Client.connect(server!.port, ip);
  clients.push(c);
  return c;
}

async function createRoom(ip = "203.0.113.200"): Promise<{ host: Client; code: string }> {
  const host = await connect(ip);
  host.send({ type: "createRoom" });
  await host.until((c) => c.all("roomCreated").length === 1);
  return { host, code: host.all("roomCreated")[0]!.roomCode };
}

/** A room code that isn't in use. */
function missingCode(taken: readonly string[], i: number): string {
  const a = ROOM_CODE_ALPHABET;
  let n = i;
  for (;;) {
    const code = a[n % 23]! + a[Math.floor(n / 23) % 23]! + a[Math.floor(n / 529) % 23]! + a[Math.floor(n / 12167) % 23]!;
    if (!taken.includes(code)) return code;
    n++;
  }
}

/** Send one failed join (a code that doesn't exist) and wait for its error. */
async function failJoin(c: Client, i: number, taken: readonly string[] = []): Promise<Msg<"error">> {
  const before = c.errors().length;
  c.send({ type: "joinRoom", roomCode: missingCode(taken, i), nickname: "Guess" });
  await c.until((x) => x.errors().length > before || x.closed);
  return c.errors().at(-1)!;
}

const A = "198.51.100.1";
const B = "198.51.100.2";

describe("failed joins are limited per IP (CLB-73)", () => {
  test("10 failed joins are answered; the 11th is refused and the connection closed", async () => {
    await start();
    const { code } = await createRoom();
    const c = await connect(A);
    for (let i = 0; i < MAX_FAILED_JOINS; i++) {
      expect((await failJoin(c, i, [code])).code).toBe("ROOM_NOT_FOUND");
      expect(c.closed).toBe(false);
    }
    // The 11th is refused even with the right code: the room isn't looked up at all.
    c.send({ type: "joinRoom", roomCode: code, nickname: "Stranger" });
    await c.until((x) => x.closed);
    expect(c.errors().at(-1)).toMatchObject({ code: "JOIN_RATE_LIMITED", requestType: "joinRoom" });
    expect(c.errors().at(-1)?.message).toBe("Too many failed attempts. Wait a minute and try again.");
    expect(c.closeCode).toBe(JOIN_RATE_LIMITED_CLOSE_CODE);
    expect(c.all("joined")).toEqual([]);
  });

  test("failures are counted across all of an IP's connections", async () => {
    await start();
    const { host, code } = await createRoom();
    const first = await connect(A);
    for (let i = 0; i < 6; i++) await failJoin(first, i, [code]);
    first.ws.close();
    const second = await connect(A);
    for (let i = 6; i < MAX_FAILED_JOINS; i++) expect((await failJoin(second, i, [code])).code).toBe("ROOM_NOT_FOUND");
    const third = await connect(A);
    third.send({ type: "joinRoom", roomCode: code, nickname: "Stranger" });
    await third.until((x) => x.closed);
    expect(third.errors().at(-1)?.code).toBe("JOIN_RATE_LIMITED");
    expect(third.closeCode).toBe(JOIN_RATE_LIMITED_CLOSE_CODE);
    // The host's lobby never gained a player.
    expect(host.all("lobby").every((m) => m.lobby.players.length === 0)).toBe(true);
  });

  test("a different IP is unaffected", async () => {
    await start();
    const { code } = await createRoom();
    const a = await connect(A);
    for (let i = 0; i < MAX_FAILED_JOINS; i++) await failJoin(a, i, [code]);
    a.send({ type: "joinRoom", roomCode: code, nickname: "Stranger" });
    await a.until((x) => x.closed);

    const b = await connect(B);
    expect((await failJoin(b, 0, [code])).code).toBe("ROOM_NOT_FOUND");
    b.send({ type: "joinRoom", roomCode: code, nickname: "Friend" });
    await b.until((x) => x.all("joined").length === 1);
    expect(b.closed).toBe(false);
  });

  test("the limit lifts a minute after the failures", async () => {
    await start();
    const { code } = await createRoom();
    const a = await connect(A);
    for (let i = 0; i < MAX_FAILED_JOINS; i++) await failJoin(a, i, [code]);

    clock.advance(JOIN_FAILURE_WINDOW_MS - 1);
    const early = await connect(A);
    early.send({ type: "joinRoom", roomCode: code, nickname: "Friend" });
    await early.until((x) => x.closed);
    expect(early.errors().at(-1)?.code).toBe("JOIN_RATE_LIMITED");

    clock.advance(1);
    const later = await connect(A);
    later.send({ type: "joinRoom", roomCode: code, nickname: "Friend" });
    await later.until((x) => x.all("joined").length === 1);
    expect(later.closed).toBe(false);
  });

  test("joins into a started room count; a bad or taken nickname doesn't", async () => {
    await start();
    const started = await createRoom();
    for (const name of ["P1", "P2"]) {
      const p = await connect(B);
      p.send({ type: "joinRoom", roomCode: started.code, nickname: name });
      await p.until((x) => x.all("joined").length === 1);
    }
    started.host.send({ type: "startGame" });
    await started.host.until((c) => c.all("tableView").length > 0);
    const open = await createRoom();
    const taken = await connect(B);
    taken.send({ type: "joinRoom", roomCode: open.code, nickname: "Taken" });
    await taken.until((x) => x.all("joined").length === 1);

    const a = await connect(A);
    // Wrong nicknames on a real room: the code was right, so these never count.
    for (let i = 0; i < 15; i++) {
      const before = a.errors().length;
      a.send({ type: "joinRoom", roomCode: open.code, nickname: i % 2 ? "" : "taken" });
      await a.until((x) => x.errors().length > before);
    }
    expect(new Set(a.errors().map((e) => e.code))).toEqual(new Set(["INVALID_NICKNAME", "NICKNAME_TAKEN"]));
    // Joining a game that has started does count.
    for (let i = 0; i < MAX_FAILED_JOINS; i++) {
      const before = a.errors().length;
      a.send({ type: "joinRoom", roomCode: started.code, nickname: "Late" });
      await a.until((x) => x.errors().length > before);
      expect(a.errors().at(-1)?.code).toBe("GAME_STARTED");
    }
    a.send({ type: "joinRoom", roomCode: open.code, nickname: "Late" });
    await a.until((x) => x.closed);
    expect(a.errors().at(-1)?.code).toBe("JOIN_RATE_LIMITED");
  });

  test("without trustProxy, X-Forwarded-For is ignored and the socket address is used", async () => {
    await start(false);
    const { code } = await createRoom();
    // Each connection claims a different IP, but they all come from 127.0.0.1.
    for (let i = 0; i < MAX_FAILED_JOINS; i++) {
      const c = await connect(`192.0.2.${i}`);
      expect((await failJoin(c, i, [code])).code).toBe("ROOM_NOT_FOUND");
    }
    const c = await connect("192.0.2.99");
    c.send({ type: "joinRoom", roomCode: code, nickname: "Stranger" });
    await c.until((x) => x.closed);
    expect(c.errors().at(-1)?.code).toBe("JOIN_RATE_LIMITED");
  });

  test("with trustProxy, a faked leading X-Forwarded-For entry on each connection doesn't escape the limit", async () => {
    // The proxy appends the real address after whatever X-Forwarded-For the client sent, so a
    // scanner can put a fresh fake address first on every connection. Only the last entry counts.
    await start();
    const { code } = await createRoom();
    for (let i = 0; i < MAX_FAILED_JOINS; i++) {
      const c = await connect(`10.9.${i}.1, ${A}`);
      expect((await failJoin(c, i, [code])).code).toBe("ROOM_NOT_FOUND");
    }
    const c = await connect(`10.9.99.1, ${A}`);
    c.send({ type: "joinRoom", roomCode: code, nickname: "Stranger" });
    await c.until((x) => x.closed);
    expect(c.errors().at(-1)?.code).toBe("JOIN_RATE_LIMITED");
    expect(c.closeCode).toBe(JOIN_RATE_LIMITED_CLOSE_CODE);
    expect(c.all("joined")).toEqual([]);
    // The real address B, even with A faked in front, is still fine.
    const b = await connect(`${A}, ${B}`);
    expect((await failJoin(b, 50, [code])).code).toBe("ROOM_NOT_FOUND");
    expect(b.closed).toBe(false);
  });

  test("the original scan is stopped: one socket firing every code can't find the live rooms", async () => {
    // The bug: 5 rooms, then one socket sends joinRoom for every code without waiting, with an empty
    // nickname. Missing rooms answered ROOM_NOT_FOUND and live lobbies INVALID_NICKNAME, so all 5 were
    // found in about 8 seconds. Here the live codes come early in the scan (after 20 misses).
    // All 5 rooms come from this machine's one address, so lift the open-room limit (CLB-74) for this test.
    await start(false, 5);
    const rooms = await Promise.all([1, 2, 3, 4, 5].map(() => createRoom()));
    const live = rooms.map((r) => r.code);
    const scan: string[] = [];
    for (let i = 0; scan.length < 20; i++) scan.push(missingCode(live, i));
    scan.push(...live);
    for (let i = 20; scan.length < 5000; i++) scan.push(missingCode(live, i));

    const scanner = await connect("ignored");
    for (const roomCode of scan) scanner.send({ type: "joinRoom", roomCode, nickname: "" });
    await scanner.until((x) => x.closed, 10_000);

    expect(scanner.closeCode).toBe(JOIN_RATE_LIMITED_CLOSE_CODE);
    const codes = scanner.errors().map((e) => e.code);
    expect(codes).toEqual([...Array(MAX_FAILED_JOINS).fill("ROOM_NOT_FOUND"), "JOIN_RATE_LIMITED"]);
    expect(codes).not.toContain("INVALID_NICKNAME");
    // A second socket from the same address can't carry on the scan, or join with a real nickname.
    const again = await connect("ignored");
    again.send({ type: "joinRoom", roomCode: live[0]!, nickname: "Stranger" });
    await again.until((x) => x.closed);
    expect(again.errors().map((e) => e.code)).toEqual(["JOIN_RATE_LIMITED"]);
    for (const r of rooms) expect(r.host.all("lobby").every((m) => m.lobby.players.length === 0)).toBe(true);
  });
});

describe("failed reconnects share the join limit (CLB-83)", () => {
  /** Send one reconnect with a wrong token and wait for its answer. */
  async function failReconnect(c: Client, roomCode: string, i: number): Promise<Msg<"error">> {
    const before = c.errors().length;
    c.send({ type: "reconnect", roomCode, token: `wrong-token-${i}` });
    await c.until((x) => x.errors().length > before || x.closed);
    return c.errors().at(-1)!;
  }

  /** A player who joined a room, with their real token. */
  async function joinAs(code: string, nickname: string, ip = B): Promise<{ phone: Client; token: string }> {
    const phone = await connect(ip);
    phone.send({ type: "joinRoom", roomCode: code, nickname });
    await phone.until((x) => x.all("joined").length === 1);
    return { phone, token: phone.all("joined")[0]!.token };
  }

  test("10 wrong tokens are answered; then even the right token is refused and the connection closed", async () => {
    await start();
    const { code } = await createRoom();
    const { token } = await joinAs(code, "Ada");
    const c = await connect(A);
    for (let i = 0; i < MAX_FAILED_JOINS; i++) {
      expect((await failReconnect(c, code, i)).code).toBe("RECONNECT_FAILED");
      expect(c.closed).toBe(false);
    }
    c.send({ type: "reconnect", roomCode: code, token });
    await c.until((x) => x.closed);
    expect(c.errors().at(-1)).toMatchObject({ code: "JOIN_RATE_LIMITED", requestType: "reconnect" });
    expect(c.closeCode).toBe(JOIN_RATE_LIMITED_CLOSE_CODE);
    expect(c.all("reconnected")).toEqual([]);
  });

  test("an unknown room and an expired token count too", async () => {
    await start();
    const { host, code } = await createRoom();
    const { phone, token } = await joinAs(code, "Ada");
    // The host removes Ada from the lobby, so her token no longer works.
    const playerId = phone.all("joined")[0]!.playerId;
    host.send({ type: "kickPlayer", playerId });
    await phone.until((x) => x.closed);
    const c = await connect(A);
    for (let i = 0; i < MAX_FAILED_JOINS; i++) {
      const err = i % 2 ? await failReconnect(c, missingCode([code], i), i) : undefined;
      if (err) {
        expect(err.code).toBe("RECONNECT_FAILED");
        continue;
      }
      const before = c.errors().length;
      c.send({ type: "reconnect", roomCode: code, token });
      await c.until((x) => x.errors().length > before);
      expect(c.errors().at(-1)?.code).toBe("RECONNECT_FAILED");
    }
    const late = await connect(A);
    late.send({ type: "joinRoom", roomCode: code, nickname: "Friend" });
    await late.until((x) => x.closed);
    expect(late.errors().at(-1)?.code).toBe("JOIN_RATE_LIMITED");
  });

  test("wrong room codes and wrong tokens add up in the same sliding minute", async () => {
    await start();
    const { code } = await createRoom();
    const { token } = await joinAs(code, "Ada");
    const c = await connect(A);
    for (let i = 0; i < 5; i++) await failJoin(c, i, [code]);
    clock.advance(30_000);
    for (let i = 0; i < 5; i++) expect((await failReconnect(c, code, i)).code).toBe("RECONNECT_FAILED");

    // Ten misses in the last minute: blocked, for joins and reconnects alike.
    const blocked = await connect(A);
    blocked.send({ type: "reconnect", roomCode: code, token });
    await blocked.until((x) => x.closed);
    expect(blocked.errors().at(-1)?.code).toBe("JOIN_RATE_LIMITED");

    // A minute after the first five, only the last five are left in the window: allowed again.
    clock.advance(JOIN_FAILURE_WINDOW_MS - 30_000);
    const back = await connect(A);
    back.send({ type: "reconnect", roomCode: code, token });
    await back.until((x) => x.all("reconnected").length === 1);
    expect(back.closed).toBe(false);
  });

  test("a successful reconnect doesn't count, and another IP is unaffected", async () => {
    await start();
    const { code } = await createRoom();
    const { token } = await joinAs(code, "Ada");
    for (let i = 0; i < MAX_FAILED_JOINS + 5; i++) {
      const c = await connect(B);
      c.send({ type: "reconnect", roomCode: code, token });
      await c.until((x) => x.all("reconnected").length === 1);
      expect(c.errors()).toEqual([]);
    }
    const a = await connect(A);
    for (let i = 0; i < MAX_FAILED_JOINS; i++) await failReconnect(a, code, i);
    const b = await connect(B);
    b.send({ type: "reconnect", roomCode: code, token });
    await b.until((x) => x.all("reconnected").length === 1);
    expect(b.closed).toBe(false);
  });
});
