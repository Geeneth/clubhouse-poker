// Hand after hand over real WebSockets until one player has all the chips, and the host ending
// the night (CLB-58).
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { seededRandomInt } from "@clubhouse/engine";
import { RoomStore } from "./rooms";
import type { ClientMessage, PlayerAction, PlayerView, ServerMessage, TableView } from "./protocol";
import { NEXT_HAND_DELAY_MS, startServer, type RunningServer } from "./server";

type Msg<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;

/** A real WebSocket client that keeps every message and can play automatically. */
class Client {
  readonly received: ServerMessage[] = [];
  /** When set, called for each playerView where it is this phone's turn; the result is sent as an act. */
  autoPlay: ((view: PlayerView) => PlayerAction) | null = null;
  /** When true, the phone rebuys (once) as soon as its view says it can (CLB-62). */
  autoRebuy = false;
  private rebought = false;
  private waiters: Array<() => void> = [];
  private constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as ServerMessage;
      this.received.push(msg);
      if (this.autoPlay && msg.type === "playerView" && msg.view.legalActions.length > 0) {
        this.send({ type: "act", action: this.autoPlay(msg.view) });
      }
      if (this.autoRebuy && !this.rebought && msg.type === "playerView" && msg.view.canRebuy) {
        this.rebought = true;
        this.send({ type: "rebuy" });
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

  /** Wait until `done` is true of the messages received so far. */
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let server: RunningServer | null = null;
let clients: Client[] = [];

afterEach(async () => {
  for (const c of clients) c.ws.terminate();
  clients = [];
  await server?.close();
  server = null;
});

interface Phone {
  client: Client;
  playerId: string;
}

/** Start a server, create a room, join phones, set the stack and start the game. */
async function startedGame(nicknames: string[], nextHandDelayMs: number, startingStack = 1000, store = new RoomStore()) {
  server = await startServer({ port: 0, host: "127.0.0.1", store, nextHandDelayMs });
  const connect = async () => {
    const c = await Client.connect(server!.port);
    clients.push(c);
    return c;
  };
  const host = await connect();
  host.send({ type: "createRoom" });
  await host.until(has("roomCreated"));
  const roomCode = host.last("roomCreated")!.roomCode;
  const phones: Phone[] = [];
  for (const nickname of nicknames) {
    const client = await connect();
    client.send({ type: "joinRoom", roomCode, nickname });
    await client.until(has("joined"));
    phones.push({ client, playerId: client.last("joined")!.playerId });
  }
  host.send({ type: "updateSettings", settings: { startingStack } });
  await host.until((r) => r.some((m) => m.type === "lobby" && m.lobby.settings.startingStack === startingStack));
  return { host, roomCode, phones, connect };
}

const start = async (game: { host: Client; phones: Phone[] }) => {
  game.host.send({ type: "startGame" });
  await game.host.until(has("tableView"));
  for (const p of game.phones) await p.client.until(has("playerView"));
};

const tableViews = (host: Client): TableView[] => host.all("tableView").map((m) => m.view);
const tableOf = (host: Client): TableView => host.last("tableView")!.view;
const chipsIn = (t: TableView): number => t.pot + t.players.reduce((s, p) => s + p.stack + p.bet, 0);

/** The phone whose turn it is folds. */
const foldNow = (game: { host: Client; phones: Phone[] }) => {
  const toAct = tableOf(game.host).toAct;
  game.phones.find((p) => p.playerId === toAct)!.client.send({ type: "act", action: { type: "fold" } });
};

/** A bot that mostly checks or calls, sometimes folds and now and then goes all-in. */
const bot = (rand: (n: number) => number) => (v: PlayerView): PlayerAction => {
  const can = (t: string) => v.legalActions.some((a) => a.type === t);
  const roll = rand(10);
  if (roll < 2 && can("allIn")) return { type: "allIn" };
  if (roll < 3 && can("fold") && !can("check")) return { type: "fold" };
  if (can("check")) return { type: "check" };
  return can("call") ? { type: "call" } : { type: "allIn" };
};

describe("the next hand starts by itself", () => {
  test("the delay is a named constant of a few seconds", () => {
    expect(NEXT_HAND_DELAY_MS).toBeGreaterThanOrEqual(2000);
    expect(NEXT_HAND_DELAY_MS).toBeLessThanOrEqual(10_000);
  });

  test("after the delay, hand 2 starts with the button moved on; nothing starts before", async () => {
    const game = await startedGame(["Ada", "Bob", "Cy"], 300);
    await start(game);
    const first = tableOf(game.host);
    expect(first.handNumber).toBe(1);
    foldNow(game);
    await game.host.until((r) => r.some((m) => m.type === "tableView" && m.view.toAct !== first.toAct));
    foldNow(game);
    await game.host.until(has("handResult"));
    for (const p of game.phones) await p.client.until(has("handResult"));
    // Not straight away.
    await sleep(100);
    expect(tableOf(game.host).handNumber).toBe(1);
    // Then the next hand, sent to the table and every phone, with the button moved one seat on.
    await game.host.until(() => tableOf(game.host).handNumber === 2);
    const second = tableOf(game.host);
    expect(second.stage).toBe("betting");
    const seats = first.players.map((p) => p.id);
    expect(seats.indexOf(second.button)).toBe((seats.indexOf(first.button) + 1) % seats.length);
    expect(chipsIn(second)).toBe(3000);
    for (const p of game.phones) {
      await p.client.until((r) => r.some((m) => m.type === "playerView" && m.view.table.handNumber === 2));
      const v = p.client.last("playerView")!.view;
      expect(v.hole).toHaveLength(2);
    }
  });
});

const SEED = 1;

describe("a full game over WebSockets", () => {
  test("hands are played until one player has every chip and nobody can rebuy; then everyone gets the final standings", async () => {
    const names = ["Ada", "Bob", "Cy", "Dee"];
    // A known deck and known bot choices, so the game lasts several hands and players bust one by one.
    const game = await startedGame(names, 5, 100, new RoomStore({ shuffleRandomInt: seededRandomInt(SEED) }));
    const rand = seededRandomInt(SEED + 1);
    for (const p of game.phones) {
      p.client.autoPlay = bot(rand);
      p.client.autoRebuy = true;
    }
    await start(game);
    await game.host.until(has("gameOver"), 20_000);
    for (const p of game.phones) await p.client.until(has("gameOver"));

    const over = game.host.last("gameOver")!;
    expect(over.reason).toBe("winner");
    expect(over.standings).toHaveLength(4);
    expect(over.standings.map((s) => s.place)).toEqual([1, 2, 3, 4]);
    const views = tableViews(game.host);
    // Every player who busted rebought once (the night can't end before), each for the starting stack.
    const finalChips = chipsIn(views.at(-1)!);
    expect(finalChips).toBeGreaterThanOrEqual(400 + 3 * 100);
    expect(finalChips).toBeLessThanOrEqual(400 + 4 * 100);
    expect(over.standings[0]).toMatchObject({ playerId: over.winner, chips: finalChips });
    expect(over.standings.slice(1).every((s) => s.chips === 0)).toBe(true);
    expect(new Set(over.standings.map((s) => s.nickname))).toEqual(new Set(names));
    // Everyone got the same game-over message.
    for (const p of game.phones) expect(p.client.last("gameOver")).toEqual(over);
    // The lobby says the night is over.
    expect(game.host.last("lobby")!.lobby.phase).toBe("over");

    const results = game.host.all("handResult");
    expect(results.length).toBeGreaterThan(1);
    expect(results.map((r) => r.result.handNumber)).toEqual(results.map((_, i) => i + 1));
    // Total chips change only by whole rebuys (100 each) and never go down.
    let previous = 400;
    for (const v of views) {
      const chips = chipsIn(v);
      expect((chips - 400) % 100).toBe(0);
      expect(chips).toBeGreaterThanOrEqual(previous);
      previous = chips;
    }
    // The game-over message comes after the last hand's result, and no hand starts after it.
    const overAt = game.host.received.findIndex((m) => m.type === "gameOver");
    const lastResultAt = game.host.received.map((m) => m.type).lastIndexOf("handResult");
    expect(lastResultAt).toBeLessThan(overAt);
    await sleep(50);
    expect(game.host.received.slice(overAt).some((m) => m.type === "tableView" || m.type === "handResult")).toBe(false);

    // A player who busts is shown as out from the next hand on. They can be dealt in again only once,
    // after their one rebuy (these bots usually rebuy before the next hand, so they rarely show as out).
    const outSince = new Map<string, number>();
    const cameBack = new Set<string>();
    for (const v of views) {
      if (v.stage !== "betting") continue;
      for (const p of v.players) {
        if (p.status === "out") {
          expect(p.stack).toBe(0);
          if (!outSince.has(p.id)) outSince.set(p.id, v.handNumber);
        } else if (outSince.has(p.id)) {
          expect(cameBack.has(p.id), `${p.id} dealt in after busting with no rebuy left`).toBe(false);
          cameBack.add(p.id);
          outSince.delete(p.id);
        }
      }
    }
    // With this seed at least one player busts before the final hand and sits out the rest.
    expect(outSince.size).toBeGreaterThan(0);
    for (const id of outSince.keys()) expect(over.standings.find((s) => s.playerId === id)!.chips).toBe(0);
    // The most recent bust ranks higher: someone shown out from an earlier hand ranks below one from a later hand.
    const outOrder = [...outSince.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
    const places = outOrder.map((id) => over.standings.find((s) => s.playerId === id)!.place);
    for (let i = 1; i < places.length; i++) {
      if (outSince.get(outOrder[i]!)! < outSince.get(outOrder[i - 1]!)!) expect(places[i]).toBeGreaterThan(places[i - 1]!);
    }
    // A busted player's phone gets no hole cards and no actions.
    for (const p of game.phones) {
      for (const m of p.client.all("playerView")) {
        const meOut = m.view.table.players.find((x) => x.id === p.playerId)!.status === "out";
        if (meOut) {
          expect(m.view.hole).toBeNull();
          expect(m.view.legalActions).toEqual([]);
        }
      }
    }
    // Acting after the game is over is rejected.
    const winnerPhone = game.phones.find((p) => p.playerId === over.winner)!;
    winnerPhone.client.autoPlay = null;
    winnerPhone.client.send({ type: "act", action: { type: "fold" } });
    await winnerPhone.client.until((r) => r.at(-1)?.type === "error");
    expect(winnerPhone.client.last("error")!.code).toBe("GAME_OVER");
  }, 30_000);
});

describe("the host ends the night", () => {
  test("mid-hand: everyone gets the final standings and no more hands start", async () => {
    const game = await startedGame(["Ada", "Bob"], 50);
    await start(game);
    game.host.send({ type: "endNight" });
    await game.host.until(has("gameOver"));
    for (const p of game.phones) await p.client.until(has("gameOver"));
    const over = game.host.last("gameOver")!;
    expect(over).toMatchObject({ reason: "hostEnded", winner: null });
    expect(over.standings.map((s) => s.chips)).toEqual([1000, 1000]);
    expect(over.standings.map((s) => s.nickname)).toEqual(["Ada", "Bob"]);
    for (const p of game.phones) expect(p.client.last("gameOver")).toEqual(over);

    const toAct = tableOf(game.host).toAct;
    const phone = game.phones.find((p) => p.playerId === toAct)!;
    phone.client.send({ type: "act", action: { type: "fold" } });
    await phone.client.until(has("error"));
    expect(phone.client.last("error")!.code).toBe("GAME_OVER");
    await sleep(150);
    expect(tableViews(game.host).every((v) => v.handNumber === 1)).toBe(true);
  });

  test("between hands: the pending next hand never starts", async () => {
    const game = await startedGame(["Ada", "Bob"], 150);
    await start(game);
    foldNow(game);
    await game.host.until(has("handResult"));
    game.host.send({ type: "endNight" });
    await game.host.until(has("gameOver"));
    const over = game.host.last("gameOver")!;
    expect(over.reason).toBe("hostEnded");
    expect(over.standings.reduce((s, x) => s + x.chips, 0)).toBe(2000);
    expect(over.standings[0]!.chips).toBeGreaterThan(1000);
    await sleep(300);
    expect(tableViews(game.host).every((v) => v.handNumber === 1)).toBe(true);
    expect(game.host.all("gameOver")).toHaveLength(1);
  });

  test("only the host can end the night", async () => {
    const game = await startedGame(["Ada", "Bob"], 50);
    await start(game);
    const phone = game.phones[0]!.client;
    phone.send({ type: "endNight" });
    await phone.until(has("error"));
    expect(phone.last("error")).toMatchObject({ code: "NOT_HOST", requestType: "endNight" });
    await sleep(50);
    expect(game.host.all("gameOver")).toHaveLength(0);
  });

  test("ending it twice is rejected", async () => {
    const game = await startedGame(["Ada", "Bob"], 50);
    await start(game);
    game.host.send({ type: "endNight" });
    await game.host.until(has("gameOver"));
    game.host.send({ type: "endNight" });
    await game.host.until(has("error"));
    expect(game.host.last("error")!.code).toBe("GAME_OVER");
  });
});
