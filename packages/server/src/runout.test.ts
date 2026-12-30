// All-in run-out pacing (CLB-117), without sockets: which hands are run-outs, how the room store steps
// through one, and what the views show meanwhile. The server's timers are tested in runout.server.test.ts.
import { describe, expect, test } from "vitest";
import { cardId, createTable, seededRandomInt, type Card, type HandState, type Table } from "@clubhouse/engine";
import { dealHand, kickFromHand, playAction, type LiveHand } from "./play";
import { RoomStore } from "./rooms";
import { handResultView, playerView, tableView } from "./views";

const table = (...stacks: number[]): Table => createTable(stacks.map((stack, i) => ({ id: `p${i}`, stack })));
const toActId = (live: LiveHand) => live.hand.players.find((p) => p.seat === live.hand.toAct)!.id;
const act = (live: LiveHand, action: Parameters<typeof playAction>[2]): LiveHand => {
  const r = playAction(live, toActId(live), action);
  if (!r.ok) throw new Error(r.reason);
  return r.live;
};
const chips = (h: HandState) => h.pot + h.players.reduce((s, p) => s + p.stack + p.bet, 0);

/** Every card anywhere in a JSON value, as card ids. */
function cardsIn(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v) => cardsIn(v, out));
  else if (typeof value === "object" && value !== null) {
    const o = value as Record<string, unknown>;
    if (typeof o.rank === "number" && typeof o.suit === "string") out.push(cardId(o as unknown as Card));
    Object.values(o).forEach((v) => cardsIn(v, out));
  }
  return out;
}

describe("which hands are run out (play.ts)", () => {
  test("an all-in called preflop is run out from no board cards, with the hand at showdown kept unpaid", () => {
    let live = dealHand(table(1000, 1000), { small: 5, big: 10 }, seededRandomInt(4), 1);
    live = act(live, { type: "allIn" });
    live = act(live, { type: "call" });
    expect(live.endedBy).toBe("showdown");
    expect(live.runOut).not.toBeNull();
    expect(live.runOut!.fromBoard).toBe(0);
    // Before the payout: every chip is in the pot; the paid-out hand has the same board.
    expect(live.runOut!.hand.stage).toBe("showdown");
    expect(live.runOut!.hand.pot).toBe(2000);
    expect(live.runOut!.hand.players.every((p) => p.stack === 0)).toBe(true);
    expect(live.runOut!.hand.board.map(cardId)).toEqual(live.hand.board.map(cardId));
    expect(chips(live.hand)).toBe(2000);
  });

  test("an all-in called on the flop is run out from the flop", () => {
    let live = dealHand(table(1000, 1000), { small: 5, big: 10 }, seededRandomInt(4), 1);
    live = act(live, { type: "call" });
    live = act(live, { type: "check" });
    expect(live.hand.board).toHaveLength(3);
    live = act(live, { type: "allIn" });
    live = act(live, { type: "call" });
    expect(live.runOut?.fromBoard).toBe(3);
  });

  test("one player all-in and the other calling with chips behind is a run-out too (all but one all-in)", () => {
    let live = dealHand(table(500, 1000), { small: 5, big: 10 }, seededRandomInt(4), 1);
    const shover = toActId(live);
    live = act(live, { type: "allIn" });
    live = act(live, { type: "call" });
    expect(live.hand.players.find((p) => p.id !== shover)!.status).toBe("active");
    expect(live.runOut?.fromBoard).toBe(0);
  });

  test("everyone all-in from the blinds is run out from the deal", () => {
    const live = dealHand(table(1, 2), { small: 1, big: 2 }, seededRandomInt(3), 1);
    expect(live.runOut?.fromBoard).toBe(0);
  });

  test("a showdown after the river betting, a fold win and a hand still being played are not run-outs", () => {
    let live = dealHand(table(1000, 1000), { small: 5, big: 10 }, seededRandomInt(4), 1);
    expect(live.runOut).toBeNull();
    live = act(live, { type: "call" });
    live = act(live, { type: "check" });
    for (let street = 0; street < 3; street++) {
      live = act(live, { type: "check" });
      live = act(live, { type: "check" });
    }
    expect(live.endedBy).toBe("showdown");
    expect(live.runOut).toBeNull();
    let folded = dealHand(table(1000, 1000), { small: 5, big: 10 }, seededRandomInt(4), 1);
    folded = act(folded, { type: "fold" });
    expect(folded.endedBy).toBe("fold");
    expect(folded.runOut).toBeNull();
  });

  test("a kick that leaves nobody able to bet runs the board out from where it was", () => {
    let live = dealHand(table(1000, 1000, 1000), { small: 5, big: 10 }, seededRandomInt(4), 1);
    // First to act shoves, the next calls; the last player (still to act) is kicked.
    live = act(live, { type: "allIn" });
    live = act(live, { type: "call" });
    const last = toActId(live);
    const after = kickFromHand(live, last);
    expect(after.endedBy).toBe("showdown");
    expect(after.runOut?.fromBoard).toBe(0);
  });
});

/** A room of these players at `stack` chips, started, with a known deck. */
function started(names: string[], seed = 4, stack = 1000) {
  const store = new RoomStore({ shuffleRandomInt: seededRandomInt(seed), now: () => 1_800_000_000_000 });
  const code = store.createRoom();
  store.updateSettings(code, { startingStack: stack });
  const ids = names.map((n) => store.joinRoom(code, n).playerId);
  store.startGame(code);
  const room = () => store.getRoom(code)!;
  const toAct = () => {
    const h = room().hand!.hand;
    return h.players.find((p) => p.seat === h.toAct)!.id;
  };
  return { store, code, ids, room, toAct, everyone: new Set(ids) };
}

describe("stepping through a run-out (room store)", () => {
  test("reveals the flop, turn and river one step at a time; the result and chips match the engine's", () => {
    const g = started(["Ada", "Bob", "Cy"]);
    const folder = g.toAct();
    g.store.act(g.code, folder, { type: "fold" });
    g.store.act(g.code, g.toAct(), { type: "allIn" });
    g.store.act(g.code, g.toAct(), { type: "call" });
    const live = g.room().hand!;
    const engineStacks = live.hand.players.map((p) => p.stack);
    const board = live.hand.board.map(cardId);
    expect(g.room().runOutBoard).toBe(0);

    const seen: number[] = [];
    for (;;) {
      const t = tableView(g.room(), g.everyone)!;
      seen.push(t.board.length);
      expect(t.board.map((c) => cardId(c as Card))).toEqual(board.slice(0, t.board.length));
      expect(t.stage).toBe("betting");
      expect(t.toAct).toBeNull();
      // Chips as at showdown: all in the pot, nobody paid yet.
      expect(t.pot).toBe(live.runOut!.hand.pot);
      expect(t.pots.reduce((s, p) => s + p.amount, 0)).toBe(t.pot);
      expect(t.pot + t.players.reduce((s, p) => s + p.stack + p.bet, 0)).toBe(3000);
      // Hands still in, never the folded one; phones see none of them.
      expect(t.runOut!.hands.map((h) => h.playerId)).toEqual(live.hand.players.filter((p) => p.id !== folder).map((p) => p.id));
      expect(handResultView(g.room().hand!, g.room().runOutBoard)).toBeNull();
      for (const id of g.ids) {
        const v = playerView(g.room(), id, g.everyone)!;
        expect(v.table.runOut).toEqual({ hands: [] });
        const own = live.hand.players.find((p) => p.id === id)!.hole.map(cardId);
        for (const c of cardsIn(v)) expect([...own, ...board.slice(0, t.board.length)]).toContain(c);
      }
      const step = g.store.advanceRunOut(g.code);
      expect(step).not.toBeNull();
      if (step!.done) break;
    }
    expect(seen).toEqual([0, 3, 4]);
    // Done: the paid-out hand, unchanged by the pacing.
    expect(g.room().runOutBoard).toBeNull();
    const final = tableView(g.room(), g.everyone)!;
    expect(final.stage).toBe("complete");
    expect(final.runOut).toBeNull();
    expect(final.board.map((c) => cardId(c as Card))).toEqual(board);
    expect(final.players.map((p) => p.stack)).toEqual(engineStacks);
    expect(handResultView(g.room().hand!, null)).not.toBeNull();
    expect(g.store.advanceRunOut(g.code)).toBeNull();
  });

  test("a run-out from the flop takes two steps", () => {
    const g = started(["Ada", "Bob"]);
    g.store.act(g.code, g.toAct(), { type: "call" });
    g.store.act(g.code, g.toAct(), { type: "check" });
    g.store.act(g.code, g.toAct(), { type: "allIn" });
    g.store.act(g.code, g.toAct(), { type: "call" });
    expect(g.room().runOutBoard).toBe(3);
    expect(g.store.advanceRunOut(g.code)).toEqual({ done: false });
    expect(g.room().runOutBoard).toBe(4);
    expect(g.store.advanceRunOut(g.code)).toEqual({ done: true });
    expect(g.room().runOutBoard).toBeNull();
  });

  test("nobody is busted, and the next hand can't be dealt, until the run-out is over", () => {
    const g = started(["Ada", "Bob"], 4, 100);
    g.store.act(g.code, g.toAct(), { type: "allIn" });
    g.store.act(g.code, g.toAct(), { type: "call" });
    const loser = g.room().hand!.hand.players.find((p) => p.stack === 0)?.id;
    expect(loser).toBeDefined();
    expect(g.room().busted).toEqual([]);
    expect(g.room().rebuyable).toEqual([]);
    expect(playerView(g.room(), loser!, g.everyone)).toMatchObject({ busted: false, canRebuy: false });
    expect(() => g.store.nextHand(g.code)).toThrow(/run out/);
    while (g.store.advanceRunOut(g.code)?.done === false);
    expect(g.room().busted).toEqual([loser]);
  });

  test("doesn't step while paused", () => {
    const g = started(["Ada", "Bob"]);
    g.store.act(g.code, g.toAct(), { type: "allIn" });
    g.store.act(g.code, g.toAct(), { type: "call" });
    g.store.pause(g.code);
    expect(g.store.advanceRunOut(g.code)).toBeNull();
    expect(g.room().runOutBoard).toBe(0);
    g.store.resume(g.code);
    expect(g.store.advanceRunOut(g.code)).toEqual({ done: false });
  });

  test("a hand without a run-out has nothing to step", () => {
    const g = started(["Ada", "Bob"]);
    expect(g.store.advanceRunOut(g.code)).toBeNull();
    g.store.act(g.code, g.toAct(), { type: "fold" });
    expect(g.room().runOutBoard).toBeNull();
    expect(g.store.advanceRunOut(g.code)).toBeNull();
  });

  test("ending the night mid run-out shows the whole board and keeps the engine's payout", () => {
    const g = started(["Ada", "Bob"]);
    g.store.act(g.code, g.toAct(), { type: "allIn" });
    g.store.act(g.code, g.toAct(), { type: "call" });
    const paid = new Map(g.room().hand!.hand.players.map((p) => [p.id, p.stack]));
    g.store.advanceRunOut(g.code);
    const over = g.store.endNight(g.code);
    expect(g.room().runOutBoard).toBeNull();
    expect(tableView(g.room(), g.everyone)!.board).toHaveLength(5);
    for (const s of over.standings) expect(s.chips).toBe(paid.get(s.playerId));
    expect(over.standings.reduce((s, x) => s + x.chips, 0)).toBe(2000);
  });

  test("a player kicked mid run-out is still shown, marked kicked, and leaves with what the engine paid them", () => {
    const g = started(["Ada", "Bob", "Cy"]);
    g.store.act(g.code, g.toAct(), { type: "fold" });
    const shover = g.toAct();
    g.store.act(g.code, shover, { type: "allIn" });
    g.store.act(g.code, g.toAct(), { type: "call" });
    const paid = g.room().hand!.hand.players.find((p) => p.id === shover)!.stack;
    g.store.advanceRunOut(g.code);
    g.store.kickPlayer(g.code, shover);
    const t = tableView(g.room(), g.everyone)!;
    expect(t.players.find((p) => p.id === shover)).toMatchObject({ kicked: true });
    expect(t.runOut!.hands.map((h) => h.playerId)).toContain(shover);
    while (g.store.advanceRunOut(g.code)?.done === false);
    g.store.nextHand(g.code);
    const room = g.room();
    expect(room.kicked).toEqual([expect.objectContaining({ id: shover, chips: paid })]);
    const onTable = room.table!.seats.reduce((s, p) => s + (p ? p.stack : 0), 0);
    expect(onTable).toBe(3000 - room.kickedChips);
  });
});
