// Plays hands over real WebSockets (CLB-57) and checks every frame every client receives for
// cards it must not see: another player's hole cards (unless shown at showdown) or the undealt deck.
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { cardId, type Card } from "@clubhouse/engine";
import { RoomStore } from "./rooms";
import type { ClientMessage, HandResultView, PlayerAction, PlayerView, ServerMessage, TableView } from "./protocol";
import { startServer, type RunningServer } from "./server";

/** A real WebSocket client that keeps every frame the server sends it. */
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

  async waitFor(count: number, timeoutMs = 2000): Promise<void> {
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
  }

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

  async quietFor(ms = 100): Promise<boolean> {
    const before = this.received.length;
    await new Promise((r) => setTimeout(r, ms));
    return this.received.length === before;
  }
}

interface Phone {
  client: Client;
  playerId: string;
  nickname: string;
  token: string;
}

let server: RunningServer;
let store: RoomStore;
let clients: Client[];

beforeEach(async () => {
  // The default store: decks are shuffled with node:crypto, as in a live game.
  store = new RoomStore();
  // A short all-in run-out (CLB-117), so these real-time tests don't wait 1.5s per street.
  server = await startServer({ port: 0, host: "127.0.0.1", store, runOutStreetMs: 20 });
  clients = [];
});

afterEach(async () => {
  for (const c of clients) c.ws.terminate();
  await server.close();
});

const connect = async () => {
  const c = await Client.connect(server.port);
  clients.push(c);
  return c;
};

/** Host creates a room, phones join; returns everyone with all lobby traffic delivered. */
async function lobby(nicknames: string[]) {
  const host = await connect();
  const [created] = await host.request({ type: "createRoom" }, 2);
  const roomCode = (created as { roomCode: string }).roomCode;
  const phones: Phone[] = [];
  for (const nickname of nicknames) {
    const client = await connect();
    const [joined] = await client.request({ type: "joinRoom", roomCode, nickname }, 2);
    const j = joined as Extract<ServerMessage, { type: "joined" }>;
    phones.push({ client, playerId: j.playerId, nickname, token: j.token });
  }
  // Every earlier client gets one lobby message per later join.
  await host.waitFor(2 + nicknames.length);
  for (const [i, p] of phones.entries()) await p.client.waitFor(2 + (nicknames.length - 1 - i));
  return { host, roomCode, phones };
}

/** Host starts the game; waits until the host has its table view and every phone its player view. */
async function start(nicknames: string[]) {
  const game = await lobby(nicknames);
  const counts = [game.host, ...game.phones.map((p) => p.client)].map((c) => c.received.length);
  game.host.send({ type: "startGame" });
  // Each client gets the lobby (now playing), then its view.
  await game.host.waitFor(counts[0]! + 2);
  for (const [i, p] of game.phones.entries()) await p.client.waitFor(counts[i + 1]! + 2);
  return game;
}

const lastOf = <T extends ServerMessage["type"]>(c: Client, type: T) =>
  [...c.received].reverse().find((m) => m.type === type) as Extract<ServerMessage, { type: T }> | undefined;
const tableOf = (host: Client): TableView => lastOf(host, "tableView")!.view;
const viewOf = (p: Phone): PlayerView => lastOf(p.client, "playerView")!.view;

/**
 * The phone whose turn it is sends `action`. Waits until every client has the new views, and the
 * hand result too if the hand ended.
 */
async function act(game: { host: Client; phones: Phone[] }, choose: (view: PlayerView) => PlayerAction) {
  const toAct = tableOf(game.host).toAct;
  const phone = game.phones.find((p) => p.playerId === toAct)!;
  const all = [game.host, ...game.phones.map((p) => p.client)];
  const counts = all.map((c) => c.received.length);
  phone.client.send({ type: "act", action: choose(viewOf(phone)) });
  await Promise.all(all.map((c, i) => c.waitFor(counts[i]! + 1)));
  if (tableOf(game.host).stage === "complete") await Promise.all(all.map((c, i) => c.waitFor(counts[i]! + 2)));
  for (const [i, c] of all.entries()) expect(c.received[counts[i]!]?.type).not.toBe("error");
}

const checkOrCall = (v: PlayerView): PlayerAction =>
  v.legalActions.some((a) => a.type === "check") ? { type: "check" } : { type: "call" };

/** Every card in a JSON value, as card ids, plus any string that looks like a card id. */
function cardsIn(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v) => cardsIn(v, out));
  else if (typeof value === "string" && /^[2-9TJQKA][cdhs]$/.test(value)) out.push(value);
  else if (typeof value === "object" && value !== null) {
    const o = value as Record<string, unknown>;
    if (typeof o.rank === "number" && typeof o.suit === "string") out.push(cardId(o as unknown as Card));
    Object.values(o).forEach((v) => cardsIn(v, out));
  }
  return out;
}

const BOARD_SIZE = { preflop: 0, flop: 3, turn: 4, river: 5 } as const;

/**
 * Check every frame every client received against the server's real hand: no frame holds the deck
 * or another player's hole cards, except hands shown in a showdown result.
 */
function assertNothingHiddenWasSent(game: { host: Client; roomCode: string; phones: Phone[] }) {
  const hand = store.getRoom(game.roomCode)!.hand!.hand;
  const board = hand.board.map(cardId);
  const holes = new Map(hand.players.map((p) => [p.id, p.hole.map(cardId)]));
  const undealt = hand.deck.map(cardId);
  expect(board.length + undealt.length + [...holes.values()].flat().length).toBe(52);
  const tokens = game.phones.map((p) => p.token);
  const shownAtShowdown = hand.players.filter((p) => p.status !== "folded").map((p) => p.id);

  const viewers: Array<{ client: Client; me: string | null }> = [
    { client: game.host, me: null },
    ...game.phones.map((p) => ({ client: p.client, me: p.playerId })),
  ];
  let checked = 0;
  for (const { client, me } of viewers) {
    const own = me ? holes.get(me)! : [];
    client.rawFrames.forEach((raw, i) => {
      const msg = client.received[i]!;
      const allowed = new Set(own);
      let shownBoard: string[] = [];
      if (msg.type === "tableView" || msg.type === "playerView") {
        const t = msg.type === "tableView" ? msg.view : msg.view.table;
        shownBoard = t.board.map((c) => cardId(c as Card));
        expect(shownBoard.length).toBe(BOARD_SIZE[t.street]);
        // An all-in run-out (CLB-117) shows the table, and only the table, the hands still in.
        if (t.runOut !== null) {
          if (msg.type === "playerView") expect(t.runOut.hands).toEqual([]);
          for (const h of t.runOut.hands) {
            expect(shownAtShowdown).toContain(h.playerId);
            holes.get(h.playerId)!.forEach((c) => allowed.add(c));
          }
        }
      } else if (msg.type === "handResult") {
        shownBoard = msg.result.board.map((c) => cardId(c as Card));
        if (msg.result.endedBy === "showdown") for (const id of shownAtShowdown) holes.get(id)!.forEach((c) => allowed.add(c));
      }
      // Board cards are only those dealt so far, in order.
      expect(shownBoard).toEqual(board.slice(0, shownBoard.length));
      shownBoard.forEach((c) => allowed.add(c));
      for (const c of cardsIn(JSON.parse(raw))) expect(allowed.has(c), `frame ${i} to ${me ?? "host"} leaks ${c}: ${raw}`).toBe(true);
      // Belt and braces on the raw text: no undealt card id or other player's card id in any form.
      for (const c of undealt) expect(raw).not.toContain(`"${c}"`);
      expect(raw).not.toMatch(/"deck"/);
      for (const t of tokens) if (me === null || t !== game.phones.find((p) => p.playerId === me)!.token) expect(raw).not.toContain(t);
      checked++;
    });
  }
  return checked;
}

describe("playing a hand over WebSockets", () => {
  test("starting the game sends the table its view and each phone only its own cards", async () => {
    const game = await start(["Ada", "Bob", "Cy"]);
    const room = store.getRoom(game.roomCode)!;
    const hand = room.hand!.hand;
    expect(hand.deck).toHaveLength(52 - 6);

    const table = tableOf(game.host);
    expect(table.handNumber).toBe(1);
    expect(table.stage).toBe("betting");
    expect(table.blinds).toEqual({ small: 5, big: 10 });
    expect(table.players.map((p) => [p.nickname, p.stack + p.bet, p.status])).toEqual([
      ["Ada", 1000, "active"],
      ["Bob", 1000, "active"],
      ["Cy", 1000, "active"],
    ]);
    expect(table.toAct).not.toBeNull();
    expect(game.host.received.some((m) => m.type === "playerView")).toBe(false);

    for (const p of game.phones) {
      const view = viewOf(p);
      expect(view.playerId).toBe(p.playerId);
      expect(view.table).toEqual(table);
      expect(view.hole!.map((c) => cardId(c as Card))).toEqual(hand.players.find((x) => x.id === p.playerId)!.hole.map(cardId));
      if (p.playerId === table.toAct) expect(view.legalActions.map((a) => a.type)).toEqual(["fold", "call", "raise", "allIn"]);
      else expect(view.legalActions).toEqual([]);
      expect(p.client.received.some((m) => m.type === "tableView")).toBe(false);
    }
    expect(assertNothingHiddenWasSent(game)).toBeGreaterThan(0);
  });

  test("a complete hand to showdown: everyone gets views after every action and the result at the end", async () => {
    const game = await start(["Ada", "Bob", "Cy"]);
    let actions = 0;
    while (tableOf(game.host).stage === "betting") {
      const before = tableOf(game.host);
      await act(game, checkOrCall);
      actions++;
      // After every action every client has a fresh view of the same table.
      const after = tableOf(game.host);
      expect(after).not.toEqual(before);
      for (const p of game.phones) expect(viewOf(p).table).toEqual(after);
    }
    // Preflop: call, call, check; then three checks on each of flop, turn and river.
    expect(actions).toBe(12);

    const hand = store.getRoom(game.roomCode)!.hand!.hand;
    const final = tableOf(game.host);
    expect(final.board).toHaveLength(5);
    expect(final.pot).toBe(0);
    expect(final.toAct).toBeNull();
    expect(final.players.reduce((s, p) => s + p.stack, 0)).toBe(3000);

    for (const c of [game.host, ...game.phones.map((p) => p.client)]) {
      const results = c.received.filter((m) => m.type === "handResult");
      expect(results).toHaveLength(1);
      const result: HandResultView = results[0]!.result;
      expect(c.last()).toEqual(results[0]);
      expect(result.endedBy).toBe("showdown");
      expect(result.board).toEqual(final.board);
      expect(result.revealed.map((r) => r.playerId)).toEqual(game.phones.map((p) => p.playerId));
      for (const r of result.revealed) {
        expect(r.hole.map((x) => cardId(x as Card))).toEqual(hand.players.find((p) => p.id === r.playerId)!.hole.map(cardId));
      }
      expect(result.winners.reduce((s, w) => s + w.amount, 0)).toBe(30);
      for (const w of result.winners) {
        expect(final.players.find((p) => p.id === w.playerId)!.stack).toBe(990 + w.amount);
      }
    }
    expect(assertNothingHiddenWasSent(game)).toBeGreaterThan(40);
  });

  test("a complete hand ending in folds: nothing is revealed", async () => {
    const game = await start(["Ada", "Bob", "Cy", "Dee"]);
    const raiser = tableOf(game.host).toAct!;
    await act(game, (v) => {
      const raise = v.legalActions.find((a) => a.type === "raise") as { min: number };
      return { type: "raise", amount: raise.min };
    });
    while (tableOf(game.host).stage === "betting") await act(game, () => ({ type: "fold" }));

    const final = tableOf(game.host);
    expect(final.board).toEqual([]);
    expect(final.players.filter((p) => p.status === "folded")).toHaveLength(3);
    expect(final.players.find((p) => p.id === raiser)!.stack).toBe(1015);
    expect(final.players.reduce((s, p) => s + p.stack, 0)).toBe(4000);
    for (const c of [game.host, ...game.phones.map((p) => p.client)]) {
      const result = lastOf(c, "handResult")!.result;
      expect(c.last()?.type).toBe("handResult");
      expect(result.endedBy).toBe("fold");
      expect(result.revealed).toEqual([]);
      expect(result.winners).toEqual([{ playerId: raiser, amount: 25 }]);
      expect(result.returned).toEqual([{ playerId: raiser, amount: 10 }]);
    }
    expect(assertNothingHiddenWasSent(game)).toBeGreaterThan(20);

    // The hand is over: nobody can act in it any more.
    const phone = game.phones.find((p) => p.playerId === raiser)!;
    const [err] = await phone.client.request({ type: "act", action: { type: "check" } });
    expect(err).toMatchObject({ type: "error", code: "ACTION_REJECTED", message: "The betting is over for this hand" });
  });

  test("an all-in is called and the board runs out to showdown", async () => {
    const game = await start(["Ada", "Bob"]);
    await act(game, () => ({ type: "allIn" }));
    await act(game, checkOrCall);
    // The board is run out a street at a time (CLB-117); the result comes after the river.
    for (const c of [game.host, ...game.phones.map((p) => p.client)]) {
      for (let guard = 0; guard < 50 && !lastOf(c, "handResult"); guard++) await c.waitFor(c.received.length + 1);
    }
    const final = tableOf(game.host);
    expect(final.stage).toBe("complete");
    expect(final.board).toHaveLength(5);
    const result = lastOf(game.host, "handResult")!.result;
    expect(result.endedBy).toBe("showdown");
    expect(result.revealed).toHaveLength(2);
    expect(final.players.reduce((s, p) => s + p.stack, 0)).toBe(2000);
    assertNothingHiddenWasSent(game);
  });
});

describe("only the player whose turn it is can act, and only for themselves", () => {
  test("acting out of turn is rejected to that player only and changes nothing", async () => {
    const game = await start(["Ada", "Bob", "Cy"]);
    const toAct = tableOf(game.host).toAct!;
    const other = game.phones.find((p) => p.playerId !== toAct)!;
    const before = store.getRoom(game.roomCode)!.hand;
    const hostCount = game.host.received.length;
    const [err] = await other.client.request({ type: "act", action: { type: "call" } });
    expect(err).toEqual({ type: "error", code: "ACTION_REJECTED", message: "It is not your turn", requestType: "act" });
    expect(store.getRoom(game.roomCode)!.hand).toBe(before);
    expect(await game.host.quietFor()).toBe(true);
    expect(game.host.received).toHaveLength(hostCount);
    expect(other.client.ws.readyState).toBe(WebSocket.OPEN);
  });

  test("a player can't act for someone else by sending their id, seat or token", async () => {
    const game = await start(["Ada", "Bob", "Cy"]);
    const table = tableOf(game.host);
    const victim = game.phones.find((p) => p.playerId === table.toAct)!;
    const cheat = game.phones.find((p) => p.playerId !== table.toAct)!;
    const victimSeat = table.players.find((p) => p.id === victim.playerId)!.seat;
    const before = store.getRoom(game.roomCode)!.hand;
    const [err] = await cheat.client.request({
      type: "act",
      playerId: victim.playerId,
      seat: victimSeat,
      token: victim.token,
      action: { type: "fold", playerId: victim.playerId },
    });
    expect(err).toMatchObject({ type: "error", code: "ACTION_REJECTED", message: "It is not your turn" });
    expect(store.getRoom(game.roomCode)!.hand).toBe(before);
    expect(tableOf(game.host).players.find((p) => p.id === victim.playerId)!.status).toBe("active");
  });

  test("a connection that didn't join as a player can't act, even with a real player's token", async () => {
    const game = await start(["Ada", "Bob"]);
    const victim = game.phones.find((p) => p.playerId === tableOf(game.host).toAct)!;
    const before = store.getRoom(game.roomCode)!.hand;

    const [hostErr] = await game.host.request({ type: "act", action: { type: "fold" }, token: victim.token });
    expect(hostErr).toMatchObject({ type: "error", code: "NOT_A_PLAYER", requestType: "act" });

    const stranger = await connect();
    const [strangerErr] = await stranger.request({
      type: "act",
      roomCode: game.roomCode,
      playerId: victim.playerId,
      token: victim.token,
      action: { type: "fold" },
    });
    expect(strangerErr).toMatchObject({ type: "error", code: "NOT_A_PLAYER", requestType: "act" });
    expect(cardsIn(strangerErr)).toEqual([]);
    expect(store.getRoom(game.roomCode)!.hand).toBe(before);
    expect(await victim.client.quietFor()).toBe(true);
  });

  test("a player in another room acts only in their own room", async () => {
    const game = await start(["Ada", "Bob"]);
    const other = await lobby(["Zed"]);
    const before = store.getRoom(game.roomCode)!.hand;
    const [err] = await other.phones[0]!.client.request({ type: "act", roomCode: game.roomCode, action: { type: "fold" } });
    expect(err).toMatchObject({ type: "error", code: "NO_GAME", requestType: "act" });
    expect(store.getRoom(game.roomCode)!.hand).toBe(before);
  });

  test("acting before the game starts is rejected", async () => {
    const game = await lobby(["Ada", "Bob"]);
    const [err] = await game.phones[0]!.client.request({ type: "act", action: { type: "check" } });
    expect(err).toMatchObject({ type: "error", code: "NO_GAME", requestType: "act" });
  });
});

describe("the engine's rejection goes back to the player", () => {
  test.each<[string, PlayerAction, RegExp]>([
    ["checking facing the big blind", { type: "check" }, /^You cannot check facing a bet of 10/],
    ["a raise below the minimum", { type: "raise", amount: 15 }, /^The minimum raise is to 20$/],
    ["a fractional raise", { type: "raise", amount: 25.5 }, /^The amount must be a whole number of chips$/],
    ["a raise above the stack", { type: "raise", amount: 5000 }, /^You only have/],
    ["a bet facing a bet", { type: "bet", amount: 40 }, /raise instead$/],
  ])("%s", async (_name, action, message) => {
    const game = await start(["Ada", "Bob"]);
    const phone = game.phones.find((p) => p.playerId === tableOf(game.host).toAct)!;
    const before = store.getRoom(game.roomCode)!.hand;
    const others = [game.host, ...game.phones.filter((p) => p !== phone).map((p) => p.client)];
    const counts = others.map((c) => c.received.length);
    const [err] = await phone.client.request({ type: "act", action });
    expect(err).toMatchObject({ type: "error", code: "ACTION_REJECTED", requestType: "act" });
    expect((err as { message: string }).message).toMatch(message);
    expect(store.getRoom(game.roomCode)!.hand).toBe(before);
    await new Promise((r) => setTimeout(r, 50));
    others.forEach((c, i) => expect(c.received).toHaveLength(counts[i]!));
    // The player can still act afterwards.
    await act(game, () => ({ type: "call" }));
    expect(tableOf(game.host).toAct).not.toBe(phone.playerId);
  });
});
