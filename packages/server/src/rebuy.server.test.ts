// Rebuy once, or stay as a spectator (CLB-62), over real WebSockets.
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { legalActions, seededRandomInt } from "@clubhouse/engine";
import { RoomStore } from "./rooms";
import type { ClientMessage, PlayerAction, PlayerView, ServerMessage, TableView } from "./protocol";
import { startServer, type RunningServer } from "./server";

type Msg<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;

class Client {
  readonly received: ServerMessage[] = [];
  autoPlay: ((view: PlayerView) => PlayerAction) | null = null;
  private waiters: Array<() => void> = [];
  private constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as ServerMessage;
      this.received.push(msg);
      if (this.autoPlay && msg.type === "playerView" && msg.view.legalActions.length > 0) {
        this.send({ type: "act", action: this.autoPlay(msg.view) });
      }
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

  send(message: ClientMessage | Record<string, unknown>): void {
    this.ws.send(JSON.stringify(message));
  }

  async until(done: (received: ServerMessage[]) => boolean, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!done(this.received)) {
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

const has = (type: ServerMessage["type"]) => (r: ServerMessage[]) => r.some((m) => m.type === type);
const chipsIn = (t: TableView): number => t.pot + t.players.reduce((s, p) => s + p.stack + p.bet, 0);
const shove = (v: PlayerView): PlayerAction =>
  v.legalActions.some((a) => a.type === "allIn") ? { type: "allIn" } : { type: "call" };

/**
 * A seed for which a game of these players at 100 chips, everyone all-in in hand 1, busts exactly one
 * player. Found with the room store and engine alone, so the server test gets the same deck.
 */
function seedWithOneBust(names: readonly string[]): number {
  for (let seed = 1; seed < 500; seed++) {
    const store = new RoomStore({ shuffleRandomInt: seededRandomInt(seed) });
    const code = store.createRoom();
    store.updateSettings(code, { startingStack: 100 });
    for (const n of names) store.joinRoom(code, n);
    store.startGame(code);
    for (let guard = 0; guard < 20 && store.getRoom(code)!.hand!.result === null; guard++) {
      const h = store.getRoom(code)!.hand!.hand;
      const actor = h.players.find((p) => p.seat === h.toAct)!;
      const all = legalActions(h).some((a) => a.type === "allIn");
      store.act(code, actor.id, all ? { type: "allIn" } : { type: "call" });
    }
    while (store.advanceRunOut(code)?.done === false);
    if (store.getRoom(code)!.busted.length === 1) return seed;
  }
  throw new Error("no seed found");
}

let server: RunningServer | null = null;
let clients: Client[] = [];

afterEach(async () => {
  for (const c of clients) c.ws.terminate();
  clients = [];
  await server?.close();
  server = null;
});

describe("rebuy and spectators over WebSockets (CLB-62)", () => {
  /** A server and a room of these players at 100 chips, with a deck where hand 1 all-in busts exactly one. */
  async function room(names: readonly string[]) {
    const store = new RoomStore({ shuffleRandomInt: seededRandomInt(seedWithOneBust(names)) });
    // A short all-in run-out (CLB-117): these tests run in real time.
    server = await startServer({ port: 0, host: "127.0.0.1", store, nextHandDelayMs: 100, runOutStreetMs: 10 });
    const connect = async () => {
      const c = await Client.connect(server!.port);
      clients.push(c);
      return c;
    };
    const host = await connect();
    host.send({ type: "createRoom" });
    await host.until(has("roomCreated"));
    const roomCode = host.last("roomCreated")!.roomCode;
    const phones: { client: Client; playerId: string }[] = [];
    for (const nickname of names) {
      const client = await connect();
      client.send({ type: "joinRoom", roomCode, nickname });
      await client.until(has("joined"));
      phones.push({ client, playerId: client.last("joined")!.playerId });
    }
    host.send({ type: "updateSettings", settings: { startingStack: 100 } });
    await host.until((r) => r.some((m) => m.type === "lobby" && m.lobby.settings.startingStack === 100));
    return { host, phones };
  }

  test("a busted player watches without hole cards, rebuys once and is dealt in from the next hand", async () => {
    const { host, phones } = await room(["Ada", "Bob", "Cy"]);

    // Hand 1: everyone all-in; exactly one player busts.
    for (const p of phones) p.client.autoPlay = shove;
    host.send({ type: "startGame" });
    await host.until(has("handResult"));
    for (const p of phones) p.client.autoPlay = null;
    for (const p of phones) await p.client.until(has("handResult"));
    const spectator = phones.find((p) => p.client.last("playerView")!.view.busted)!;
    const others = phones.filter((p) => p !== spectator);
    // Told straight away, with the hand's result, that they're out and can rebuy.
    expect(spectator.client.last("playerView")!.view).toMatchObject({ busted: true, canRebuy: true, rebuyPending: false });
    for (const p of others) expect(p.client.last("playerView")!.view).toMatchObject({ busted: false, canRebuy: false });

    // Hand 2 is dealt without them: they keep getting the table view, with no hole cards at all.
    const hand2 = (r: ServerMessage[]) => r.some((m) => m.type === "playerView" && m.view.table.handNumber === 2);
    await spectator.client.until(hand2);
    await host.until((r) => r.some((m) => m.type === "tableView" && m.view.handNumber === 2));
    for (const p of others) await p.client.until(hand2);
    const watching = spectator.client.last("playerView")!.view;
    expect(watching.hole).toBeNull();
    expect(watching.legalActions).toEqual([]);
    expect(watching).toMatchObject({ playerId: spectator.playerId, busted: true, canRebuy: true, rebuyPending: false });
    expect(watching.table.players.find((p) => p.id === spectator.playerId)).toMatchObject({ status: "out", stack: 0 });
    // Same public table view as the table screen.
    expect(watching.table).toEqual(host.last("tableView")!.view);
    expect(chipsIn(watching.table)).toBe(300);

    // A player with chips can't rebuy; nor can the table screen.
    others[0]!.client.send({ type: "rebuy" });
    await others[0]!.client.until(has("error"));
    expect(others[0]!.client.last("error")).toMatchObject({ code: "REBUY_NOT_ALLOWED", requestType: "rebuy" });
    host.send({ type: "rebuy" });
    await host.until(has("error"));
    expect(host.last("error")).toMatchObject({ code: "NOT_A_PLAYER", requestType: "rebuy" });

    // The spectator rebuys: everyone's view updates, and it's in for the next hand.
    const seen = spectator.client.received.length;
    spectator.client.send({ type: "rebuy" });
    await spectator.client.until((r) => r.slice(seen).some((m) => m.type === "playerView" && m.view.rebuyPending));
    expect(spectator.client.last("playerView")!.view).toMatchObject({ busted: true, canRebuy: false, rebuyPending: true, hole: null });
    // The rebuy isn't on the table yet: this hand's chips are unchanged.
    expect(chipsIn(host.last("tableView")!.view)).toBe(300);

    // A second rebuy is rejected.
    spectator.client.send({ type: "rebuy" });
    await spectator.client.until(has("error"));
    expect(spectator.client.last("error")).toMatchObject({ code: "REBUY_NOT_ALLOWED", requestType: "rebuy" });

    // Nothing the spectator received during hand 2 holds a hole card (no showdown happened in it).
    const duringHand2 = spectator.client.received.filter(
      (m) => (m.type === "playerView" && m.view.table.handNumber === 2) || m.type === "error",
    );
    for (const m of duringHand2) {
      if (m.type === "playerView") expect(m.view.hole).toBeNull();
      expect(JSON.stringify(m)).not.toContain('"hole":[');
    }

    // Finish hand 2 with folds; hand 3 deals the rebought player in, with exactly 100 more chips in play.
    for (let i = 0; i < 2; i++) {
      const t = host.last("tableView")!.view;
      if (t.stage !== "betting" || t.handNumber !== 2) break;
      const before = host.received.length;
      phones.find((p) => p.playerId === t.toAct)!.client.send({ type: "act", action: { type: "fold" } });
      await host.until((r) => r.slice(before).some((m) => m.type === "tableView"));
    }
    const hand3 = (r: ServerMessage[]) => r.some((m) => m.type === "playerView" && m.view.table.handNumber === 3);
    await spectator.client.until(hand3);
    const back = spectator.client.last("playerView")!.view;
    expect(back.hole).toHaveLength(2);
    expect(back).toMatchObject({ busted: false, canRebuy: false, rebuyPending: false });
    expect(back.table.players.find((p) => p.id === spectator.playerId)!.status).not.toBe("out");
    expect(chipsIn(back.table)).toBe(400);
  });

  test("heads-up: the night waits for the loser's rebuy, which deals the next hand", async () => {
    const { host, phones } = await room(["Ada", "Bob"]);
    for (const p of phones) p.client.autoPlay = shove;
    host.send({ type: "startGame" });
    await host.until(has("handResult"));
    for (const p of phones) p.client.autoPlay = null;
    // After the delay there's no game over and no new hand: everyone is told the night waits.
    await host.until((r) => r.some((m) => m.type === "tableView" && m.view.waitingForRebuy));
    const waiting = host.last("tableView")!.view;
    expect(waiting).toMatchObject({ handNumber: 1, stage: "complete", toAct: null, waitingForRebuy: true });
    expect(host.all("gameOver")).toEqual([]);
    const loser = phones.find((p) => p.client.last("playerView")!.view.busted)!;
    await loser.client.until((r) => r.some((m) => m.type === "playerView" && m.view.table.waitingForRebuy));
    expect(loser.client.last("playerView")!.view).toMatchObject({ busted: true, canRebuy: true });

    loser.client.send({ type: "rebuy" });
    await host.until((r) => r.some((m) => m.type === "tableView" && m.view.handNumber === 2));
    const hand2 = host.last("tableView")!.view;
    expect(hand2.waitingForRebuy).toBe(false);
    expect(chipsIn(hand2)).toBe(300);
    expect(hand2.players.every((p) => p.status !== "out")).toBe(true);
    await loser.client.until((r) => r.some((m) => m.type === "playerView" && m.view.table.handNumber === 2));
    expect(loser.client.last("playerView")!.view.hole).toHaveLength(2);
  });
});
