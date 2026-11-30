// Reconnecting over real WebSockets (CLB-59): a phone or the table screen comes back with its room
// code and secret token and gets its seat, cards and chips back. Bad tokens learn nothing, and a
// second connection with the same token takes over from the first.
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { RoomStore } from "./rooms";
import { REPLACED_CLOSE_CODE, type ClientMessage, type PlayerAction, type ServerMessage, type TableView } from "./protocol";
import { startServer, type RunningServer } from "./server";

type Msg<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;

/** A real WebSocket client that keeps every message and remembers how it was closed. */
class Client {
  readonly received: ServerMessage[] = [];
  closeCode: number | null = null;
  /** Called for each message as it arrives, before waiters wake. */
  onMessage: ((m: ServerMessage) => void) | null = null;
  private waiters: Array<() => void> = [];
  private constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as ServerMessage;
      this.received.push(msg);
      this.onMessage?.(msg);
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

  /** Wait for `count` more messages than `from`. */
  untilCount(from: number, count: number): Promise<void> {
    return this.until((c) => c.received.length >= from + count);
  }

  all<T extends ServerMessage["type"]>(type: T): Msg<T>[] {
    return this.received.filter((m): m is Msg<T> => m.type === type);
  }

  last<T extends ServerMessage["type"]>(type: T): Msg<T> | undefined {
    return this.all(type).at(-1);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
  token: string;
}

/** Start a server, create a room and join phones. Long next-hand delay so hand 1 stays put. */
async function lobby(nicknames: string[]) {
  server = await startServer({ port: 0, host: "127.0.0.1", store: new RoomStore(), nextHandDelayMs: 60_000 });
  const host = await connect();
  host.send({ type: "createRoom" });
  await host.until((c) => c.last("roomCreated") !== undefined);
  const { roomCode, hostToken } = host.last("roomCreated")!;
  const phones: Phone[] = [];
  for (const nickname of nicknames) {
    const client = await connect();
    client.send({ type: "joinRoom", roomCode, nickname });
    await client.until((c) => c.last("joined") !== undefined);
    const j = client.last("joined")!;
    phones.push({ client, playerId: j.playerId, token: j.token });
  }
  await host.until((c) => c.all("lobby").some((m) => m.lobby.players.length === nicknames.length));
  return { host, roomCode, hostToken, phones };
}

async function started(nicknames: string[]) {
  const game = await lobby(nicknames);
  game.host.send({ type: "startGame" });
  await game.host.until((c) => c.last("tableView") !== undefined);
  for (const p of game.phones) await p.client.until((c) => c.last("playerView") !== undefined);
  return game;
}

const tableOf = (host: Client): TableView => host.last("tableView")!.view;
const connectedOf = (t: TableView, id: string) => t.players.find((p) => p.id === id)!.connected;
/** The table view without the connected flags: what the game itself looks like. */
const gameOnly = (t: TableView) => ({ ...t, players: t.players.map(({ connected: _c, ...p }) => p) });

/** Wait until the host's latest table view satisfies `ok`. */
const hostSees = (host: Client, ok: (t: TableView) => boolean) =>
  host.until((c) => c.last("tableView") !== undefined && ok(c.last("tableView")!.view));

const passive = (legal: readonly { type: string }[]): PlayerAction =>
  legal.some((a) => a.type === "check") ? { type: "check" } : { type: "call" };

describe("reconnecting mid-hand", () => {
  test("a phone that drops gets its seat, hole cards and chips back, and can act again", async () => {
    const { host, roomCode, phones } = await started(["Ada", "Bob", "Cy"]);
    const firstToAct = tableOf(host).toAct!;
    // Drop a phone that hasn't acted yet this street, so its turn comes while it's away or after.
    const away = phones.find((p) => p.playerId !== firstToAct)!;
    const before = away.client.last("playerView")!.view;
    expect(before.hole).toHaveLength(2);
    expect(tableOf(host).players.every((p) => p.connected)).toBe(true);

    const tableBefore = tableOf(host);
    away.client.ws.terminate();
    await hostSees(host, (t) => connectedOf(t, away.playerId) === false);
    // The table shows them as disconnected, and nothing about the game changed (invariant 26).
    expect(gameOnly(tableOf(host))).toEqual(gameOnly(tableBefore));
    expect(tableOf(host).players.filter((p) => !p.connected).map((p) => p.id)).toEqual([away.playerId]);

    // The game goes on without them: the player to act acts.
    const actor = phones.find((p) => p.playerId === firstToAct)!;
    actor.client.send({ type: "act", action: passive(actor.client.last("playerView")!.view.legalActions) });
    await hostSees(host, (t) => t.toAct !== firstToAct);
    const stacksWhileAway = tableOf(host).players.map((p) => [p.id, p.stack, p.bet]);

    // The phone comes back on a new connection.
    const back = await connect();
    back.send({ type: "reconnect", roomCode: roomCode.toLowerCase(), token: away.token });
    await back.until((c) => c.last("playerView") !== undefined);
    expect(back.received.map((m) => m.type)).toEqual(["reconnected", "lobby", "playerView"]);
    expect(back.received[0]).toEqual({
      type: "reconnected",
      roomCode,
      role: "player",
      playerId: away.playerId,
      nickname: before.table.players.find((p) => p.id === away.playerId)!.nickname,
    });
    const view = back.last("playerView")!.view;
    expect(view.playerId).toBe(away.playerId);
    expect(view.hole).toEqual(before.hole);
    expect(view.table.players.map((p) => [p.id, p.stack, p.bet])).toEqual(stacksWhileAway);
    expect(connectedOf(view.table, away.playerId)).toBe(true);
    await hostSees(host, (t) => connectedOf(t, away.playerId) === true);

    // Play on until it's their turn; they act from the new connection.
    while (tableOf(host).toAct !== away.playerId) {
      const toAct = tableOf(host).toAct!;
      const p = phones.find((x) => x.playerId === toAct)!;
      const count = host.all("tableView").length;
      p.client.send({ type: "act", action: passive(p.client.last("playerView")!.view.legalActions) });
      await host.until((c) => c.all("tableView").length > count);
    }
    await back.until((c) => c.last("playerView")!.view.legalActions.length > 0);
    const count = host.all("tableView").length;
    back.send({ type: "act", action: passive(back.last("playerView")!.view.legalActions) });
    await host.until((c) => c.all("tableView").length > count);
    expect(back.all("error")).toEqual([]);
    expect(tableOf(host).toAct).not.toBe(away.playerId);
  });

  test("a reconnecting phone never gets anyone else's hole cards", async () => {
    const { roomCode, phones } = await started(["Ada", "Bob", "Cy"]);
    const others = phones.slice(1).flatMap((p) => p.client.last("playerView")!.view.hole!);
    phones[0]!.client.ws.terminate();
    const back = await connect();
    back.send({ type: "reconnect", roomCode, token: phones[0]!.token });
    await back.until((c) => c.last("playerView") !== undefined);
    const text = JSON.stringify(back.received);
    for (const card of others) expect(text).not.toContain(JSON.stringify(card));
    for (const p of phones.slice(1)) expect(text).not.toContain(p.token);
  });

  test("reconnecting after the hand ended also gets the hand's result", async () => {
    const { host, roomCode, phones } = await started(["Ada", "Bob"]);
    const toAct = tableOf(host).toAct!;
    phones.find((p) => p.playerId === toAct)!.client.send({ type: "act", action: { type: "fold" } });
    await host.until((c) => c.last("handResult") !== undefined);
    const other = phones.find((p) => p.playerId !== toAct)!;
    other.client.ws.terminate();
    const back = await connect();
    back.send({ type: "reconnect", roomCode, token: other.token });
    await back.until((c) => c.last("handResult") !== undefined);
    expect(back.received.map((m) => m.type)).toEqual(["reconnected", "lobby", "playerView", "handResult"]);
    expect(back.last("handResult")!.result).toEqual(host.last("handResult")!.result);
  });
});

describe("bad tokens", () => {
  test("a wrong or unknown token is rejected with the same error and gets no view", async () => {
    const { roomCode, hostToken, phones } = await started(["Ada", "Bob"]);
    // A second room on the same server, for its tokens.
    const otherHost = await connect();
    otherHost.send({ type: "createRoom" });
    await otherHost.until((c) => c.last("roomCreated") !== undefined);
    const other = otherHost.last("roomCreated")!;
    const zed = await connect();
    zed.send({ type: "joinRoom", roomCode: other.roomCode, nickname: "Zed" });
    await zed.until((c) => c.last("joined") !== undefined);
    const zedToken = zed.last("joined")!.token;
    const tweaked = phones[0]!.token.slice(0, -1) + (phones[0]!.token.endsWith("A") ? "B" : "A");
    const unknownRoom = [roomCode, other.roomCode].includes("ZZZZ") ? "YYYY" : "ZZZZ";
    const attempts: Record<string, unknown>[] = [
      { type: "reconnect", roomCode, token: "not-a-real-token" },
      { type: "reconnect", roomCode, token: tweaked },
      { type: "reconnect", roomCode, token: "" },
      { type: "reconnect", roomCode, token: zedToken },
      { type: "reconnect", roomCode, token: other.hostToken },
      { type: "reconnect", roomCode: other.roomCode, token: phones[0]!.token },
      { type: "reconnect", roomCode: other.roomCode, token: hostToken },
      { type: "reconnect", roomCode: unknownRoom, token: phones[0]!.token },
      { type: "reconnect", roomCode: unknownRoom, token: hostToken },
    ];
    const errors: ServerMessage[] = [];
    for (const attempt of attempts) {
      const c = await connect();
      c.send(attempt);
      await c.until((x) => x.received.length > 0);
      await sleep(50);
      expect(c.received).toHaveLength(1);
      errors.push(c.received[0]!);
      // The connection is not in any room: it can't act.
      c.send({ type: "act", action: { type: "fold" } });
      await c.until((x) => x.received.length > 1);
      expect(c.received[1]).toMatchObject({ type: "error", code: "NOT_A_PLAYER" });
    }
    for (const e of errors) {
      expect(e).toEqual({
        type: "error",
        code: "RECONNECT_FAILED",
        message: (errors[0] as Msg<"error">).message,
        requestType: "reconnect",
      });
    }
    // The error says nothing about the room or who is in it.
    const text = JSON.stringify(errors);
    for (const word of [roomCode, other.roomCode, "Ada", "Bob", "Zed", phones[0]!.playerId]) expect(text).not.toContain(word);
  });

  test("bad tokens against a live room on the same server: same error as an unknown room", async () => {
    const { roomCode, phones } = await started(["Ada", "Bob"]);
    const reply = async (msg: Record<string, unknown>) => {
      const c = await connect();
      c.send(msg);
      await c.until((x) => x.received.length > 0);
      return c.received[0];
    };
    const wrongToken = await reply({ type: "reconnect", roomCode, token: "x".repeat(43) });
    const unknownRoom = await reply({ type: "reconnect", roomCode: roomCode === "ZZZZ" ? "YYYY" : "ZZZZ", token: phones[0]!.token });
    expect(wrongToken).toEqual(unknownRoom);
    expect(wrongToken).toMatchObject({ type: "error", code: "RECONNECT_FAILED" });
  });

  test("a connection already in a room can't reconnect as someone else", async () => {
    const { roomCode, phones } = await started(["Ada", "Bob"]);
    const ada = phones[0]!.client;
    const count = ada.received.length;
    ada.send({ type: "reconnect", roomCode, token: phones[1]!.token });
    await ada.untilCount(count, 1);
    expect(ada.received[count]).toMatchObject({ type: "error", code: "ALREADY_IN_ROOM" });
    // Bob's phone is untouched.
    await sleep(50);
    expect(phones[1]!.client.closeCode).toBeNull();
    expect(phones[1]!.client.all("replaced")).toEqual([]);
  });
});

describe("the same token connecting twice", () => {
  test("the newer connection takes over, the older one is told and closed, and its messages are ignored", async () => {
    const { host, roomCode, phones } = await started(["Ada", "Bob", "Cy"]);
    const toAct = tableOf(host).toAct!;
    const first = phones.find((p) => p.playerId === toAct)!;
    // The old connection tries to act the moment it hears it was replaced.
    first.client.onMessage = (m) => {
      if (m.type === "replaced") first.client.send({ type: "act", action: { type: "fold" } });
    };
    const tablesBefore = host.all("tableView").length;

    const second = await connect();
    second.send({ type: "reconnect", roomCode, token: first.token });
    await second.until((c) => c.last("playerView") !== undefined);
    await first.client.until((c) => c.closeCode !== null);
    expect(first.client.last("replaced")).toEqual({ type: "replaced" });
    expect(first.client.closeCode).toBe(REPLACED_CLOSE_CODE);

    await sleep(100);
    // The old connection's fold was ignored: still the same player's turn, nothing folded.
    expect(tableOf(host).toAct).toBe(toAct);
    expect(tableOf(host).players.every((p) => p.status !== "folded")).toBe(true);
    // The player never showed as disconnected: the old socket closing doesn't count once replaced.
    expect(host.all("tableView").slice(tablesBefore).every((m) => connectedOf(m.view, toAct))).toBe(true);
    expect(second.last("playerView")!.view.hole).toEqual(first.client.last("playerView")!.view.hole);

    // The new connection plays.
    const count = host.all("tableView").length;
    second.send({ type: "act", action: { type: "fold" } });
    await host.until((c) => c.all("tableView").length > count);
    expect(tableOf(host).players.find((p) => p.id === toAct)!.status).toBe("folded");
    expect(second.all("error")).toEqual([]);
  });

  test("the host's table screen is taken over the same way", async () => {
    const { host, roomCode, hostToken } = await started(["Ada", "Bob"]);
    const second = await connect();
    second.send({ type: "reconnect", roomCode, token: hostToken });
    await second.until((c) => c.last("tableView") !== undefined);
    await host.until((c) => c.closeCode !== null);
    expect(host.last("replaced")).toBeDefined();
    expect(host.closeCode).toBe(REPLACED_CLOSE_CODE);
  });
});

describe("the host's table screen reconnects", () => {
  test("mid-hand: gets the table view back (no hole cards) and keeps the host's powers", async () => {
    const { host, roomCode, hostToken, phones } = await started(["Ada", "Bob"]);
    const before = tableOf(host);
    host.ws.terminate();
    await sleep(50);
    // The host's screen dropping doesn't mark any player disconnected or change the game.
    const back = await connect();
    back.send({ type: "reconnect", roomCode, token: hostToken });
    await back.until((c) => c.last("tableView") !== undefined);
    expect(back.received.map((m) => m.type)).toEqual(["reconnected", "lobby", "tableView"]);
    expect(back.received[0]).toEqual({ type: "reconnected", roomCode, role: "host" });
    expect(back.last("tableView")!.view).toEqual(before);
    const holes = phones.flatMap((p) => p.client.last("playerView")!.view.hole!);
    const text = JSON.stringify(back.received);
    for (const card of holes) expect(text).not.toContain(JSON.stringify(card));

    back.send({ type: "endNight" });
    await back.until((c) => c.last("gameOver") !== undefined);
    expect(back.last("gameOver")!.reason).toBe("hostEnded");
  });

  test("in the lobby: gets the lobby back and can still change settings and start", async () => {
    const { host, roomCode, hostToken } = await lobby(["Ada", "Bob"]);
    host.ws.terminate();
    const back = await connect();
    back.send({ type: "reconnect", roomCode, token: hostToken });
    await back.until((c) => c.last("lobby") !== undefined);
    await sleep(50);
    expect(back.received.map((m) => m.type)).toEqual(["reconnected", "lobby"]);
    back.send({ type: "updateSettings", settings: { startingStack: 500 } });
    await back.until((c) => c.all("lobby").length > 1);
    back.send({ type: "startGame" });
    await back.until((c) => c.last("tableView") !== undefined);
    expect(tableOf(back).players.map((p) => p.stack + p.bet)).toEqual([500, 500]);
  });

  test("a player's token never makes a connection the host", async () => {
    const { roomCode, phones } = await lobby(["Ada", "Bob"]);
    const back = await connect();
    back.send({ type: "reconnect", roomCode, token: phones[0]!.token });
    await back.until((c) => c.last("lobby") !== undefined);
    back.send({ type: "startGame" });
    await back.until((c) => c.last("error") !== undefined);
    expect(back.last("error")!.code).toBe("NOT_HOST");
  });

  test("after the night is over: gets the final standings", async () => {
    const { host, roomCode, hostToken, phones } = await started(["Ada", "Bob"]);
    host.send({ type: "endNight" });
    await host.until((c) => c.last("gameOver") !== undefined);
    phones[0]!.client.ws.terminate();
    const back = await connect();
    back.send({ type: "reconnect", roomCode, token: phones[0]!.token });
    await back.until((c) => c.last("gameOver") !== undefined);
    expect(back.last("gameOver")).toEqual(host.last("gameOver"));
    const screen = await connect();
    screen.send({ type: "reconnect", roomCode, token: hostToken });
    await screen.until((c) => c.last("gameOver") !== undefined);
    expect(screen.last("gameOver")).toEqual(host.last("gameOver"));
  });
});
