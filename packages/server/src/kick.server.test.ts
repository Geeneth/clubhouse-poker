// Kicking a player from the lobby over real WebSockets (CLB-77): only the host can, the kicked phone
// is told and closed, its token stops working like any bad token, and it can join again as a new player.
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { RoomStore } from "./rooms";
import { KICKED_CLOSE_CODE, type ClientMessage, type ServerMessage } from "./protocol";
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

let store: RoomStore;

/** Start a server, create a room and join phones. Long next-hand delay so hand 1 stays put. */
async function lobby(nicknames: string[]) {
  store = new RoomStore();
  server = await startServer({ port: 0, host: "127.0.0.1", store, nextHandDelayMs: 60_000 });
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
  for (const c of [host, ...phones.map((p) => p.client)]) {
    await c.until((x) => x.all("lobby").some((m) => m.lobby.players.length === nicknames.length));
  }
  return { host, roomCode, hostToken, phones };
}

const lobbyIds = (c: Client): string[] => c.last("lobby")!.lobby.players.map((p) => p.id);
const lastError = (c: Client) => c.last("error");

describe("kicking a player from the lobby", () => {
  test("removes them from the lobby list every remaining client receives", async () => {
    const { host, roomCode, phones } = await lobby(["Ada", "Bea", "Cy"]);
    const [ada, bea, cy] = phones;
    host.send({ type: "kickPlayer", playerId: bea!.playerId });
    for (const c of [host, ada!.client, cy!.client]) {
      await c.until((x) => lobbyIds(x).length === 2);
      expect(lobbyIds(c)).toEqual([ada!.playerId, cy!.playerId]);
    }
    expect(store.getRoom(roomCode)!.players.map((p) => p.id)).toEqual([ada!.playerId, cy!.playerId]);
    // The kicked phone gets no lobby after the kick: 'kicked' is the last thing it receives.
    await bea!.client.until((c) => c.closeCode !== null);
    expect(bea!.client.received.at(-1)).toEqual({ type: "kicked" });
  });

  test("the kicked phone gets 'kicked', is closed with KICKED_CLOSE_CODE, and its later messages are ignored", async () => {
    const { host, roomCode, phones } = await lobby(["Ada", "Bea"]);
    const bea = phones[1]!;
    // As soon as 'kicked' arrives (before the close frame is read), the phone tries to get back in on
    // the same socket. The server must ignore it.
    let sentAfterKick = false;
    bea.client.onMessage = (m) => {
      if (m.type !== "kicked" || bea.client.ws.readyState !== WebSocket.OPEN) return;
      bea.client.send({ type: "reconnect", roomCode, token: bea.token });
      bea.client.send({ type: "joinRoom", roomCode, nickname: "Bea" });
      bea.client.send({ type: "kickPlayer", playerId: phones[0]!.playerId });
      sentAfterKick = true;
    };
    host.send({ type: "kickPlayer", playerId: bea.playerId });
    await bea.client.until((c) => c.closeCode !== null);
    expect(sentAfterKick).toBe(true);
    expect(bea.client.closeCode).toBe(KICKED_CLOSE_CODE);
    // 'kicked' was the last thing it got: no error, no reconnected, no joined after it.
    expect(bea.client.received.at(-1)).toEqual({ type: "kicked" });
    await sleep(50);
    expect(store.getRoom(roomCode)!.players.map((p) => p.nickname)).toEqual(["Ada"]);
    expect(lobbyIds(host)).toEqual([phones[0]!.playerId]);
  });

  test("reconnecting with the kicked player's token is rejected the same way as any bad token", async () => {
    const { host, roomCode, phones } = await lobby(["Ada", "Bea"]);
    const bea = phones[1]!;
    host.send({ type: "kickPlayer", playerId: bea.playerId });
    await bea.client.until((c) => c.closeCode !== null);

    const withKicked = await connect();
    withKicked.send({ type: "reconnect", roomCode, token: bea.token });
    await withKicked.until((c) => lastError(c) !== undefined);

    const withBad = await connect();
    withBad.send({ type: "reconnect", roomCode, token: "x".repeat(bea.token.length) });
    await withBad.until((c) => lastError(c) !== undefined);

    expect(lastError(withKicked)).toEqual(lastError(withBad));
    expect(lastError(withKicked)!.code).toBe("RECONNECT_FAILED");
    expect(withKicked.received).toHaveLength(1);
    // The connection stays open, like after any bad token, and nothing changed.
    await sleep(30);
    expect(withKicked.closeCode).toBeNull();
    expect(store.getRoom(roomCode)!.players).toHaveLength(1);
  });

  test("the kicked player can join again with the room code as a new player, with a new id and token", async () => {
    const { host, roomCode, phones } = await lobby(["Ada", "Bea"]);
    const bea = phones[1]!;
    host.send({ type: "kickPlayer", playerId: bea.playerId });
    await bea.client.until((c) => c.closeCode !== null);

    const again = await connect();
    again.send({ type: "joinRoom", roomCode, nickname: "Bea" });
    await again.until((c) => c.last("joined") !== undefined);
    const j = again.last("joined")!;
    expect(j.nickname).toBe("Bea");
    expect(j.playerId).not.toBe(bea.playerId);
    expect(j.token).not.toBe(bea.token);
    await host.until((c) => lobbyIds(c).length === 2);
    expect(lobbyIds(host)).toEqual([phones[0]!.playerId, j.playerId]);

    // The old token still doesn't work.
    const old = await connect();
    old.send({ type: "reconnect", roomCode, token: bea.token });
    await old.until((c) => lastError(c) !== undefined);
    expect(lastError(old)!.code).toBe("RECONNECT_FAILED");
  });

  test("a player who is disconnected when kicked is removed and their token stops working", async () => {
    const { host, roomCode, phones } = await lobby(["Ada", "Bea"]);
    const bea = phones[1]!;
    bea.client.ws.close();
    await bea.client.until((c) => c.closeCode !== null);
    host.send({ type: "kickPlayer", playerId: bea.playerId });
    await host.until((c) => lobbyIds(c).length === 1);

    const back = await connect();
    back.send({ type: "reconnect", roomCode, token: bea.token });
    await back.until((c) => lastError(c) !== undefined);
    expect(lastError(back)!.code).toBe("RECONNECT_FAILED");
  });

  test("a host who reconnected with the host token can kick", async () => {
    const { host, roomCode, hostToken, phones } = await lobby(["Ada", "Bea"]);
    host.ws.close();
    await host.until((c) => c.closeCode !== null);
    const table = await connect();
    table.send({ type: "reconnect", roomCode, token: hostToken });
    await table.until((c) => c.last("reconnected") !== undefined);
    table.send({ type: "kickPlayer", playerId: phones[0]!.playerId });
    await table.until((c) => lobbyIds(c).length === 1);
    expect(lobbyIds(table)).toEqual([phones[1]!.playerId]);
    await phones[0]!.client.until((c) => c.closeCode === KICKED_CLOSE_CODE);
  });
});

describe("kicks that are rejected and change nothing", () => {
  /** Snapshot of everything a kick could change. */
  const snapshot = (roomCode: string) => store.getRoom(roomCode)!.players.map((p) => ({ ...p }));

  test("a phone can't kick: NOT_HOST, and nobody is removed or told anything", async () => {
    const { host, roomCode, phones } = await lobby(["Ada", "Bea"]);
    const [ada, bea] = phones;
    const before = snapshot(roomCode);
    const hostCount = host.received.length;
    const beaCount = bea!.client.received.length;
    ada!.client.send({ type: "kickPlayer", playerId: bea!.playerId });
    await ada!.client.until((c) => lastError(c) !== undefined);
    expect(lastError(ada!.client)).toMatchObject({ code: "NOT_HOST", requestType: "kickPlayer" });
    // A phone kicking itself is refused the same way.
    ada!.client.send({ type: "kickPlayer", playerId: ada!.playerId });
    await ada!.client.until((c) => c.all("error").length === 2);
    expect(lastError(ada!.client)!.code).toBe("NOT_HOST");
    await sleep(50);
    expect(snapshot(roomCode)).toEqual(before);
    expect(host.received.length).toBe(hostCount);
    expect(bea!.client.received.length).toBe(beaCount);
    expect(bea!.client.closeCode).toBeNull();
    expect(ada!.client.closeCode).toBeNull();
  });

  test("a connection that isn't in any room can't kick", async () => {
    const { roomCode, phones } = await lobby(["Ada"]);
    const stranger = await connect();
    stranger.send({ type: "kickPlayer", playerId: phones[0]!.playerId });
    await stranger.until((c) => lastError(c) !== undefined);
    expect(lastError(stranger)!.code).toBe("NOT_HOST");
    expect(store.getRoom(roomCode)!.players).toHaveLength(1);
  });

  test.each([
    ["an unknown player id", "not-a-player"],
    ["an empty id", ""],
  ])("kicking %s gets PLAYER_NOT_FOUND", async (_label, playerId) => {
    const { host, roomCode } = await lobby(["Ada", "Bea"]);
    const before = snapshot(roomCode);
    const lobbies = host.all("lobby").length;
    host.send({ type: "kickPlayer", playerId });
    await host.until((c) => lastError(c) !== undefined);
    expect(lastError(host)).toMatchObject({ code: "PLAYER_NOT_FOUND", requestType: "kickPlayer" });
    expect(snapshot(roomCode)).toEqual(before);
    expect(host.all("lobby").length).toBe(lobbies);
    expect(host.closeCode).toBeNull();
  });

  test("the host's own table connection can't be kicked (by its token, or as a player in another room)", async () => {
    const { host, roomCode, hostToken } = await lobby(["Ada"]);
    const before = snapshot(roomCode);
    // The table screen has no player id; anything naming it (like its token) is not a player.
    host.send({ type: "kickPlayer", playerId: hostToken });
    await host.until((c) => lastError(c) !== undefined);
    expect(lastError(host)!.code).toBe("PLAYER_NOT_FOUND");
    host.send({ type: "kickPlayer", playerId: roomCode });
    await host.until((c) => c.all("error").length === 2);
    expect(lastError(host)!.code).toBe("PLAYER_NOT_FOUND");
    await sleep(30);
    expect(host.closeCode).toBeNull();
    expect(snapshot(roomCode)).toEqual(before);
  });

  test("a host can't kick a player from another room", async () => {
    const first = await lobby(["Ada"]);
    const other = await connect();
    other.send({ type: "createRoom" });
    await other.until((c) => c.last("roomCreated") !== undefined);
    other.send({ type: "kickPlayer", playerId: first.phones[0]!.playerId });
    await other.until((c) => lastError(c) !== undefined);
    expect(lastError(other)!.code).toBe("PLAYER_NOT_FOUND");
    expect(store.getRoom(first.roomCode)!.players).toHaveLength(1);
    expect(first.phones[0]!.client.closeCode).toBeNull();
  });

  test("a kick with no player id is a BAD_MESSAGE", async () => {
    const { host, roomCode } = await lobby(["Ada"]);
    host.send({ type: "kickPlayer" });
    await host.until((c) => lastError(c) !== undefined);
    expect(lastError(host)!.code).toBe("BAD_MESSAGE");
    expect(store.getRoom(roomCode)!.players).toHaveLength(1);
  });

  // Kicking during a game is allowed since CLB-78 (see kick-game.server.test.ts); an unknown id is still rejected.
  test("once the game has started, kicking an id that isn't a player gets PLAYER_NOT_FOUND and changes nothing", async () => {
    const { host, roomCode, phones } = await lobby(["Ada", "Bea"]);
    host.send({ type: "startGame" });
    await host.until((c) => c.last("tableView") !== undefined);
    const before = snapshot(roomCode);
    host.send({ type: "kickPlayer", playerId: "not-a-player" });
    await host.until((c) => lastError(c) !== undefined);
    expect(lastError(host)).toMatchObject({ code: "PLAYER_NOT_FOUND", requestType: "kickPlayer" });
    await sleep(30);
    expect(snapshot(roomCode)).toEqual(before);
    expect(phones[1]!.client.closeCode).toBeNull();
    expect(phones[1]!.client.last("kicked")).toBeUndefined();
  });

  test("once the night is over, a kick gets GAME_OVER", async () => {
    const { host, phones } = await lobby(["Ada", "Bea"]);
    host.send({ type: "endNight" });
    await host.until((c) => c.last("gameOver") !== undefined);
    host.send({ type: "kickPlayer", playerId: phones[1]!.playerId });
    await host.until((c) => lastError(c) !== undefined);
    expect(lastError(host)!.code).toBe("GAME_OVER");
    expect(phones[1]!.client.closeCode).toBeNull();
  });
});
