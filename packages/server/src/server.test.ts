import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { DEFAULT_SETTINGS, RoomStore } from "./rooms";
import type { ClientMessage, LobbyMessage, ServerMessage } from "./protocol";
import { DEFAULT_PORT, lobbyView, portFromEnv, startServer, type RunningServer } from "./server";

/** A real WebSocket client that records every message the server sends it. */
class Client {
  readonly received: ServerMessage[] = [];
  readonly rawFrames: string[] = [];
  private waiters: Array<() => void> = [];
  private constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      const text = data.toString();
      this.rawFrames.push(text);
      this.received.push(JSON.parse(text) as ServerMessage);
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

  // Overloads, not one `ClientMessage | Record<...>` parameter: once ClientMessage has 10 or more members
  // TypeScript picks the member by `type` and rejects the deliberately wrong extra fields these tests send.
  send(message: ClientMessage): void;
  send(message: Record<string, unknown>): void;
  send(message: object): void {
    this.ws.send(JSON.stringify(message));
  }

  sendRaw(text: string | Buffer): void {
    this.ws.send(text);
  }

  /** Wait until `count` messages in total have arrived, then return all of them. */
  async waitFor(count: number, timeoutMs = 2000): Promise<ServerMessage[]> {
    const deadline = Date.now() + timeoutMs;
    while (this.received.length < count) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Timed out waiting for ${count} messages; got ${JSON.stringify(this.received)}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.received;
  }

  /** Send a message and wait for the next `replies` messages. */
  async request(message: ClientMessage, replies?: number): Promise<ServerMessage[]>;
  async request(message: Record<string, unknown>, replies?: number): Promise<ServerMessage[]>;
  async request(message: object, replies = 1): Promise<ServerMessage[]> {
    const start = this.received.length;
    this.send(message as Record<string, unknown>);
    await this.waitFor(start + replies);
    return this.received.slice(start, start + replies);
  }

  last(): ServerMessage | undefined {
    return this.received[this.received.length - 1];
  }

  /** Resolves true if no message arrives within `ms`. */
  async quietFor(ms = 100): Promise<boolean> {
    const before = this.received.length;
    await new Promise((r) => setTimeout(r, ms));
    return this.received.length === before;
  }
}

let server: RunningServer;
let store: RoomStore;
let clients: Client[];

const connect = async () => {
  const c = await Client.connect(server.port);
  clients.push(c);
  return c;
};

const lobbyOf = (m: ServerMessage | undefined) => {
  expect(m?.type).toBe("lobby");
  return (m as LobbyMessage).lobby;
};

/** Host creates a room; returns the host client and room code. */
const createRoom = async () => {
  const host = await connect();
  const [created, lobby] = await host.request({ type: "createRoom" }, 2);
  expect(created?.type).toBe("roomCreated");
  const roomCode = (created as { roomCode: string }).roomCode;
  expect(lobbyOf(lobby).roomCode).toBe(roomCode);
  return { host, roomCode };
};

/** A phone joins; returns the client and its `joined` message. Waits for the host's lobby update. */
const join = async (host: Client, roomCode: string, nickname: string) => {
  const phone = await connect();
  const hostCount = host.received.length;
  const [joined, lobby] = await phone.request({ type: "joinRoom", roomCode, nickname }, 2);
  expect(joined?.type).toBe("joined");
  expect(lobby?.type).toBe("lobby");
  await host.waitFor(hostCount + 1);
  return { phone, joined: joined as Extract<ServerMessage, { type: "joined" }> };
};

beforeEach(async () => {
  store = new RoomStore();
  server = await startServer({ port: 0, host: "127.0.0.1", store });
  clients = [];
});

afterEach(async () => {
  for (const c of clients) c.ws.terminate();
  await server.close();
});

describe("HTTP", () => {
  test("GET /health answers 200 with status ok", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  test("other paths answer 404", async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/nope`);
    expect(res.status).toBe(404);
  });

  test("PORT defaults to 3000 and must be a whole number in range", () => {
    expect(DEFAULT_PORT).toBe(3000);
    expect(portFromEnv(undefined)).toBe(3000);
    expect(portFromEnv("")).toBe(3000);
    expect(portFromEnv("8080")).toBe(8080);
    expect(portFromEnv(" 0 ")).toBe(0);
    for (const bad of ["abc", "-1", "3.5", "65536", "1e3"]) expect(() => portFromEnv(bad)).toThrow();
  });
});

describe("create room", () => {
  test("the host gets the room code and the lobby with default settings and no players", async () => {
    const { host, roomCode } = await createRoom();
    expect(roomCode).toMatch(/^[A-Z]{4}$/);
    expect(host.received).toHaveLength(2);
    expect(lobbyOf(host.received[1])).toEqual({
      roomCode,
      phase: "lobby",
      players: [],
      settings: { ...DEFAULT_SETTINGS },
    });
    expect(store.getRoom(roomCode)).toBeDefined();
  });

  test("a connection that already created a room can't create another", async () => {
    const { host } = await createRoom();
    const [err] = await host.request({ type: "createRoom" });
    expect(err).toMatchObject({ type: "error", code: "ALREADY_IN_ROOM", requestType: "createRoom" });
  });
});

describe("join room", () => {
  test("the joiner gets their own token; everyone gets the updated lobby without tokens", async () => {
    const { host, roomCode } = await createRoom();
    const ada = await join(host, roomCode, " Ada ");
    expect(ada.joined.roomCode).toBe(roomCode);
    expect(ada.joined.nickname).toBe("Ada");
    expect(ada.joined.token).toBe(store.getRoom(roomCode)!.players[0]!.token);

    const bob = await join(host, roomCode.toLowerCase(), "Bob");
    await ada.phone.waitFor(3);

    const expectedPlayers = [
      { id: ada.joined.playerId, nickname: "Ada", connected: true },
      { id: bob.joined.playerId, nickname: "Bob", connected: true },
    ];
    for (const c of [host, ada.phone, bob.phone]) {
      expect(lobbyOf(c.last()).players).toEqual(expectedPlayers);
    }

    // Tokens: each phone sees only its own; the host sees none.
    const tokens = store.getRoom(roomCode)!.players.map((p) => p.token);
    const framesWith = (c: Client, token: string) => c.rawFrames.filter((f) => f.includes(token));
    for (const t of tokens) expect(framesWith(host, t)).toEqual([]);
    expect(framesWith(ada.phone, tokens[1]!)).toEqual([]);
    expect(framesWith(bob.phone, tokens[0]!)).toEqual([]);
    expect(framesWith(ada.phone, tokens[0]!)).toHaveLength(1);
    expect(framesWith(bob.phone, tokens[1]!)).toHaveLength(1);
  });

  test("joining a room that doesn't exist is rejected and the connection stays open", async () => {
    const phone = await connect();
    const [err] = await phone.request({ type: "joinRoom", roomCode: "ZZZZ", nickname: "Ada" });
    expect(err).toMatchObject({ type: "error", code: "ROOM_NOT_FOUND", requestType: "joinRoom" });
    expect(phone.ws.readyState).toBe(WebSocket.OPEN);
  });

  test("a taken nickname is rejected and nobody else hears about it", async () => {
    const { host, roomCode } = await createRoom();
    await join(host, roomCode, "Ada");
    const hostBefore = host.received.length;
    const phone = await connect();
    const [err] = await phone.request({ type: "joinRoom", roomCode, nickname: "ADA" });
    expect(err).toMatchObject({ type: "error", code: "NICKNAME_TAKEN" });
    expect(await host.quietFor()).toBe(true);
    expect(host.received).toHaveLength(hostBefore);
    expect(store.getRoom(roomCode)!.players).toHaveLength(1);
  });

  test("CLB-75: invisible and lookalike nicknames are rejected over the wire and nobody hears about them", async () => {
    const { host, roomCode } = await createRoom();
    await join(host, roomCode, "A");
    const hostBefore = host.received.length;
    const cases: [string, string][] = [
      ["\u0000\u0000", "INVALID_NICKNAME"],
      ["A\u200b", "INVALID_NICKNAME"],
      ["a\nb", "INVALID_NICKNAME"],
      ["\u202Eevil", "INVALID_NICKNAME"],
      ["\uff21", "NICKNAME_TAKEN"],
    ];
    for (const [nickname, code] of cases) {
      const phone = await connect();
      const [err] = await phone.request({ type: "joinRoom", roomCode, nickname });
      expect(err, JSON.stringify(nickname)).toMatchObject({ type: "error", code, requestType: "joinRoom" });
    }
    expect(await host.quietFor()).toBe(true);
    expect(host.received).toHaveLength(hostBefore);
    expect(store.getRoom(roomCode)!.players.map((p) => p.nickname)).toEqual(["A"]);
  });

  test("CLB-83: a name of joined emoji, flags and collapsed spaces gets through the wire", async () => {
    const { host, roomCode } = await createRoom();
    // The longest kind of emoji (a kiss with skin tones) is 15 UTF-16 units; six of them fill the 60 code point cap (CLB-85).
    const kiss = "🧑🏻\u200D❤\uFE0F\u200D💋\u200D🧑🏼";
    const { phone } = await join(host, roomCode, kiss.repeat(6));
    expect(phone.received.find((m) => m.type === "joined")).toMatchObject({ nickname: kiss.repeat(6) });
    await join(host, roomCode, "Ada   🏴󠁧󠁢󠁷󠁬󠁳󠁿");
    expect(store.getRoom(roomCode)!.players.map((p) => p.nickname)).toEqual([kiss.repeat(6), "Ada 🏴󠁧󠁢󠁷󠁬󠁳󠁿"]);
    const other = await connect();
    const [err] = await other.request({ type: "joinRoom", roomCode, nickname: "ada 🏴󠁧󠁢󠁷󠁬󠁳󠁿" });
    expect(err).toMatchObject({ type: "error", code: "NICKNAME_TAKEN", requestType: "joinRoom" });
  });

  test("a phone can't join twice on one connection", async () => {
    const { host, roomCode } = await createRoom();
    const { phone } = await join(host, roomCode, "Ada");
    const [err] = await phone.request({ type: "joinRoom", roomCode, nickname: "Ada2" });
    expect(err).toMatchObject({ type: "error", code: "ALREADY_IN_ROOM" });
    expect(store.getRoom(roomCode)!.players).toHaveLength(1);
  });
});

describe("bad messages are rejected, change nothing and keep the connection open", () => {
  const cases: Array<[string, string | Buffer, string]> = [
    ["bad JSON", "{not json", "BAD_JSON"],
    ["a JSON array", "[]", "BAD_JSON"],
    ["a JSON string", '"createRoom"', "BAD_JSON"],
    ["null", "null", "BAD_JSON"],
    ["a binary frame", Buffer.from('{"type":"createRoom"}'), "BAD_JSON"],
    ["no type", "{}", "UNKNOWN_TYPE"],
    ["an unknown type", '{"type":"dealMeAces"}', "UNKNOWN_TYPE"],
    ["a non-string type", '{"type":7}', "UNKNOWN_TYPE"],
    ["join with a numeric room code", '{"type":"joinRoom","roomCode":1234,"nickname":"Ada"}', "BAD_MESSAGE"],
    ["join with no nickname", '{"type":"joinRoom","roomCode":"ABCD"}', "BAD_MESSAGE"],
    ["join with an object nickname", '{"type":"joinRoom","roomCode":"ABCD","nickname":{}}', "BAD_MESSAGE"],
  ];

  test.each(cases)("%s", async (_name, frame, code) => {
    const { host, roomCode } = await createRoom();
    const before = store.getRoom(roomCode);
    const start = host.received.length;
    host.sendRaw(frame);
    await host.waitFor(start + 1);
    expect(host.received[start]).toMatchObject({ type: "error", code });
    expect((host.received[start] as { message: string }).message.length).toBeGreaterThan(0);
    expect(store.getRoom(roomCode)).toEqual(before);
    expect(host.ws.readyState).toBe(WebSocket.OPEN);

    // The connection still works.
    const [lobby] = await host.request({ type: "updateSettings", settings: { turnTimerSeconds: 45 } });
    expect(lobbyOf(lobby).settings.turnTimerSeconds).toBe(45);
  });

  test.each([
    ["a string stack", { startingStack: "5000" }, "BAD_MESSAGE"],
    ["a numeric blind speed", { blindSpeed: 2 }, "BAD_MESSAGE"],
    ["a boolean timer", { turnTimerSeconds: true }, "BAD_MESSAGE"],
    ["an unknown setting", { isHost: true }, "BAD_MESSAGE"],
    ["an out-of-range stack", { startingStack: 5 }, "INVALID_SETTINGS"],
    ["a fractional timer", { turnTimerSeconds: 30.5 }, "INVALID_SETTINGS"],
    ["an unknown blind speed", { blindSpeed: "ludicrous" }, "INVALID_SETTINGS"],
    ["one valid and one invalid value", { startingStack: 5000, turnTimerSeconds: 1 }, "INVALID_SETTINGS"],
  ])("settings with %s", async (_name, settings, code) => {
    const { host, roomCode } = await createRoom();
    const before = store.getRoom(roomCode);
    const [err] = await host.request({ type: "updateSettings", settings });
    expect(err).toMatchObject({ type: "error", code, requestType: "updateSettings" });
    expect(store.getRoom(roomCode)).toEqual(before);
    expect(host.ws.readyState).toBe(WebSocket.OPEN);
  });

  test("settings that aren't an object", async () => {
    const { host } = await createRoom();
    for (const settings of [null, [], "fast", 3]) {
      const [err] = await host.request({ type: "updateSettings", settings });
      expect(err).toMatchObject({ type: "error", code: "BAD_MESSAGE" });
    }
  });

  test("a rejected message is only answered to its sender", async () => {
    const { host, roomCode } = await createRoom();
    const { phone } = await join(host, roomCode, "Ada");
    const phoneBefore = phone.received.length;
    await host.request({ type: "updateSettings", settings: { startingStack: "lots" } });
    expect(await phone.quietFor()).toBe(true);
    expect(phone.received).toHaveLength(phoneBefore);
  });
});

describe("host-only messages", () => {
  test("a player can't change settings, even claiming to be host", async () => {
    const { host, roomCode } = await createRoom();
    const { phone } = await join(host, roomCode, "Ada");
    const before = store.getRoom(roomCode);
    const [err] = await phone.request({ type: "updateSettings", settings: { startingStack: 5000 }, isHost: true });
    expect(err).toMatchObject({ type: "error", code: "NOT_HOST", requestType: "updateSettings" });
    expect(store.getRoom(roomCode)).toEqual(before);
    expect(phone.ws.readyState).toBe(WebSocket.OPEN);
  });

  test("a player can't start the game; nothing changes and nobody else hears about it", async () => {
    const { host, roomCode } = await createRoom();
    const ada = await join(host, roomCode, "Ada");
    const bob = await join(host, roomCode, "Bob");
    await ada.phone.waitFor(3);
    const hostBefore = host.received.length;
    const [err] = await bob.phone.request({ type: "startGame", isHost: true, roomCode });
    expect(err).toMatchObject({ type: "error", code: "NOT_HOST", requestType: "startGame" });
    expect(store.getRoom(roomCode)!.phase).toBe("lobby");
    expect(store.getRoom(roomCode)!.table).toBeNull();
    expect(await host.quietFor()).toBe(true);
    expect(host.received).toHaveLength(hostBefore);
    expect(bob.phone.ws.readyState).toBe(WebSocket.OPEN);
  });

  test("a connection that hasn't created or joined a room can't send host messages", async () => {
    const { roomCode } = await createRoom();
    const stranger = await connect();
    const [e1] = await stranger.request({ type: "startGame" });
    const [e2] = await stranger.request({ type: "updateSettings", settings: {} });
    expect(e1).toMatchObject({ type: "error", code: "NOT_HOST" });
    expect(e2).toMatchObject({ type: "error", code: "NOT_HOST" });
    expect(store.getRoom(roomCode)!.phase).toBe("lobby");
  });

  test("another room's host can't start this room", async () => {
    const a = await createRoom();
    const b = await createRoom();
    await join(a.host, a.roomCode, "Ada");
    await join(a.host, a.roomCode, "Bob");
    await b.host.request({ type: "startGame" });
    expect(store.getRoom(a.roomCode)!.phase).toBe("lobby");
  });

  test("the host changes settings and every client gets the new lobby", async () => {
    const { host, roomCode } = await createRoom();
    const { phone } = await join(host, roomCode, "Ada");
    const phoneBefore = phone.received.length;
    const [lobby] = await host.request({
      type: "updateSettings",
      settings: { startingStack: 5000, blindSpeed: "fast", turnTimerSeconds: 20 },
    });
    const expected = { startingStack: 5000, blindSpeed: "fast", turnTimerSeconds: 20 };
    expect(lobbyOf(lobby).settings).toEqual(expected);
    await phone.waitFor(phoneBefore + 1);
    expect(lobbyOf(phone.last()).settings).toEqual(expected);
    expect(store.getRoom(roomCode)!.settings).toEqual(expected);
  });

  test("starting with fewer than 2 players is rejected and the room stays in the lobby", async () => {
    const { host, roomCode } = await createRoom();
    await join(host, roomCode, "Ada");
    const [err] = await host.request({ type: "startGame" });
    expect(err).toMatchObject({ type: "error", code: "CANNOT_START", requestType: "startGame" });
    expect(store.getRoom(roomCode)!.phase).toBe("lobby");
  });

  test("the host starts the game and every client gets the lobby in the playing phase", async () => {
    const { host, roomCode } = await createRoom();
    await host.request({ type: "updateSettings", settings: { startingStack: 2000 } });
    const ada = await join(host, roomCode, "Ada");
    const bob = await join(host, roomCode, "Bob");
    await ada.phone.waitFor(3);
    const adaBefore = ada.phone.received.length;
    const bobBefore = bob.phone.received.length;

    const [lobby, view] = await host.request({ type: "startGame" }, 2);
    expect(lobbyOf(lobby).phase).toBe("playing");
    expect(view?.type).toBe("tableView");
    await ada.phone.waitFor(adaBefore + 1);
    await bob.phone.waitFor(bobBefore + 1);
    // The lobby comes first; the first hand's views follow it (CLB-57).
    expect(lobbyOf(ada.phone.received[adaBefore])).toEqual(lobbyOf(lobby));
    expect(lobbyOf(bob.phone.received[bobBefore])).toEqual(lobbyOf(lobby));

    const room = store.getRoom(roomCode)!;
    expect(room.phase).toBe("playing");
    expect(room.table!.seats.map((s) => [s?.id, s?.stack])).toEqual([
      [ada.joined.playerId, 2000],
      [bob.joined.playerId, 2000],
    ]);

    // After the start, joining and settings changes are rejected.
    const late = await connect();
    const [e1] = await late.request({ type: "joinRoom", roomCode, nickname: "Cy" });
    expect(e1).toMatchObject({ type: "error", code: "GAME_STARTED" });
    const [e2] = await host.request({ type: "updateSettings", settings: { startingStack: 3000 } });
    expect(e2).toMatchObject({ type: "error", code: "GAME_STARTED" });
  });
});

describe("connections", () => {
  test("a closed phone stops getting updates but stays in the lobby; others still get them", async () => {
    const { host, roomCode } = await createRoom();
    const ada = await join(host, roomCode, "Ada");
    ada.phone.ws.close();
    await new Promise((r) => ada.phone.ws.once("close", r));
    await join(host, roomCode, "Bob");
    expect(lobbyOf(host.last()).players.map((p) => p.nickname)).toEqual(["Ada", "Bob"]);
  });

  test("close() shuts down open connections", async () => {
    const { host } = await createRoom();
    const closed = new Promise((r) => host.ws.once("close", r));
    await server.close();
    await closed;
    // afterEach closes again; make that a no-op by starting a fresh server.
    server = await startServer({ port: 0, host: "127.0.0.1" });
  });
});

test("lobbyView copies only allowed fields and never the token", () => {
  const s = new RoomStore();
  const code = s.createRoom();
  const { token } = s.joinRoom(code, "Ada");
  const view = lobbyView(s.getRoom(code)!, new Set());
  expect(JSON.stringify(view)).not.toContain(token);
  expect(Object.keys(view.players[0]!).sort()).toEqual(["connected", "id", "nickname"]);
  expect(view.players[0]!.connected).toBe(false);
  const ada = s.getRoom(code)!.players[0]!.id;
  expect(lobbyView(s.getRoom(code)!, new Set([ada])).players[0]!.connected).toBe(true);
});
