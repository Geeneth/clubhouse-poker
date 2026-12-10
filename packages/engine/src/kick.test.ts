import { describe, expect, test } from "vitest";
import {
  applyAction, createDeck, createTable, foldKickedPlayer, InvalidPlayerIdError, nextHand, removePlayers, settleHand,
  settleShowdown, seededRandomInt, shuffle, startHand, TableError, type Action, type HandState, type Seat, type Table,
} from "./index";

const blinds = { small: 5, big: 10 };
const deck = () => shuffle(createDeck(), seededRandomInt(11));
const table = (stacks: Record<string, number>): Table => createTable(Object.entries(stacks).map(([id, stack]): Seat => ({ id, stack })));
const start = (t: Table): HandState => settleHand(startHand(t, deck(), blinds));
const act = (h: HandState, id: string, a: Action): HandState => {
  const r = applyAction(h, id, a);
  if (!r.ok) throw new Error(r.reason);
  return r.hand;
};
const who = (h: HandState) => h.players.find((p) => p.seat === h.toAct)?.id;
const handChips = (h: HandState) => h.pot + h.players.reduce((s, p) => s + p.stack + p.bet, 0);
const tableChips = (t: Table) => t.seats.reduce((s, p) => s + (p ? p.stack : 0), 0);
const status = (h: HandState, id: string) => h.players.find((p) => p.id === id)!.status;

/** Play a hand to the end by checking or calling, whoever is to act. */
function playOut(h: HandState): HandState {
  while (h.stage === "betting") {
    const id = who(h)!;
    const p = h.players.find((x) => x.id === id)!;
    h = act(h, id, { type: p.bet < h.currentBet ? "call" : "check" });
  }
  return settleShowdown(h).hand;
}

describe("folding a kicked player's hand", () => {
  test("on their turn it is their fold: the action moves on to the next player", () => {
    const h = start(table({ a: 1000, b: 1000, c: 1000 })); // a is the button and acts first preflop
    expect(who(h)).toBe("a");
    const k = foldKickedPlayer(h, "a");
    expect(k).toEqual(act(h, "a", { type: "fold" }));
    expect(status(k, "a")).toBe("folded");
    expect(who(k)).toBe("b");
    expect(handChips(k)).toBe(handChips(h));
  });

  test("out of turn: they are folded, the player to act stays the same, and their bet stays in", () => {
    let h = start(table({ a: 1000, b: 1000, c: 1000, d: 1000 }));
    h = act(h, "d", { type: "raise", amount: 100 });
    expect(who(h)).toBe("a");
    const k = foldKickedPlayer(h, "d");
    expect(status(k, "d")).toBe("folded");
    expect(k.players.find((p) => p.id === "d")!.bet).toBe(100);
    expect(who(k)).toBe("a");
    expect(k.currentBet).toBe(100);
    expect(handChips(k)).toBe(handChips(h));
    // The hand carries on: the others play it out and d wins nothing.
    const done = playOut(k);
    expect(done.players.find((p) => p.id === "d")!.stack).toBe(900);
    expect(handChips(done)).toBe(4000);
  });

  test("if one player is left in, the hand ends in a fold and they win the pot, the kicked bet included", () => {
    let h = start(table({ a: 1000, b: 1000, c: 1000 }));
    h = act(h, "a", { type: "raise", amount: 300 });
    h = act(h, "b", { type: "fold" });
    expect(who(h)).toBe("c");
    const k = foldKickedPlayer(h, "a");
    expect(k.stage).toBe("fold");
    expect(k.toAct).toBeNull();
    const paid = settleShowdown(k).hand;
    expect(paid.players.map((p) => [p.id, p.stack])).toEqual([["a", 700], ["b", 995], ["c", 1305]]);
  });

  test("both blinds kicked out of turn, then UTG folds: the button wins the blinds' 15 (CLB-80)", () => {
    const h = start(table({ a: 1000, b: 1000, c: 1000, d: 1000 })); // a button, b SB, c BB, d UTG
    expect(who(h)).toBe("d");
    let k = foldKickedPlayer(foldKickedPlayer(h, "b"), "c");
    expect(who(k)).toBe("d");
    k = act(k, "d", { type: "fold" });
    expect(k.stage).toBe("fold");
    const r = settleShowdown(k);
    expect(r.winnings).toEqual(new Map([["a", 15]]));
    expect(r.hand.players.map((p) => [p.id, p.stack])).toEqual([["a", 1015], ["b", 995], ["c", 990], ["d", 1000]]);
    expect(handChips(r.hand)).toBe(4000);
  });

  test("3 players, BB then SB kicked out of turn: the button is left alone and wins 15 (CLB-80)", () => {
    const h = start(table({ a: 1000, b: 1000, c: 1000 })); // a button (to act), b SB, c BB
    const k = foldKickedPlayer(foldKickedPlayer(h, "c"), "b");
    expect(k.stage).toBe("fold");
    const r = settleShowdown(k);
    expect(r.winnings).toEqual(new Map([["a", 15]]));
    expect(handChips(r.hand)).toBe(3000);
  });

  test("if their fold closes the betting round, the next street is dealt (here the board runs out)", () => {
    let h = start(table({ a: 10, b: 1000, c: 1000 })); // a button, b small blind, c big blind
    h = act(h, "a", { type: "allIn" });
    h = act(h, "b", { type: "call" });
    expect(who(h)).toBe("c"); // big blind's option
    const k = foldKickedPlayer(h, "b");
    // c is the only one who can still bet and has matched every bet: nothing more to bet on.
    expect(k.stage).toBe("showdown");
    expect(k.board).toHaveLength(5);
    expect(handChips(k)).toBe(handChips(h));
  });

  test("an all-in player can be kicked: they can no longer win, their chips stay in the pot", () => {
    let h = start(table({ a: 1000, b: 1000, c: 200 }));
    h = act(h, "a", { type: "call" });
    h = act(h, "b", { type: "call" });
    h = act(h, "c", { type: "allIn" });
    expect(who(h)).toBe("a");
    const k = foldKickedPlayer(h, "c");
    expect(status(k, "c")).toBe("folded");
    const done = playOut(k);
    expect(done.players.find((p) => p.id === "c")!.stack).toBe(0);
    expect(handChips(done)).toBe(2200);
  });

  test("nothing changes for someone not in the hand, already folded, or once the betting is over", () => {
    const h = start(table({ a: 1000, b: 1000, c: 1000 }));
    expect(foldKickedPlayer(h, "zed")).toBe(h);
    const folded = act(h, "a", { type: "fold" });
    expect(foldKickedPlayer(folded, "a")).toBe(folded);
    const over = settleShowdown(act(folded, "b", { type: "fold" })).hand;
    expect(foldKickedPlayer(over, "c")).toBe(over);
  });

  test("an invalid id is rejected", () => {
    const h = start(table({ a: 1000, b: 1000 }));
    expect(() => foldKickedPlayer(h, "" as string)).toThrow(InvalidPlayerIdError);
  });

  test("the input hand is never changed", () => {
    const h = start(table({ a: 1000, b: 1000, c: 1000 }));
    const before = JSON.stringify(h);
    foldKickedPlayer(h, "b");
    foldKickedPlayer(h, "a");
    expect(JSON.stringify(h)).toBe(before);
  });
});

describe("removing kicked players from the table", () => {
  test("Geeneth's example: 4 × 1,000 + one 1,000 rebuy; Cy kicked with 800 behind and 200 bet → 4,200 left", () => {
    // After some hands and Bo's rebuy, the table holds 5,000.
    const t = table({ al: 1500, bo: 1500, cy: 1000, di: 1000 });
    expect(tableChips(t)).toBe(5000);
    let h = start(t); // al button, bo small blind, cy big blind, di first to act
    h = act(h, "di", { type: "call" });
    h = act(h, "al", { type: "call" });
    h = act(h, "bo", { type: "call" });
    h = act(h, "cy", { type: "check" });
    expect(h.street).toBe("flop");
    h = act(h, "bo", { type: "check" });
    h = act(h, "cy", { type: "bet", amount: 190 });
    const cy = h.players.find((p) => p.id === "cy")!;
    expect([cy.stack, cy.contributed]).toEqual([800, 200]);
    // The host kicks Cy while it's Di's turn.
    h = foldKickedPlayer(h, "cy");
    expect(handChips(h)).toBe(5000);
    const done = playOut(h);
    const after = nextHand(t, done);
    expect(tableChips(after.table)).toBe(5000);
    const r = removePlayers(after.table, ["cy"], ["bo"]);
    expect(r.left).toEqual([{ id: "cy", chips: 800 }]);
    expect(r.chipsLeft).toBe(800);
    expect(tableChips(r.table)).toBe(4200);
    // starting stacks + rebuys − kicked chips = chips on the table (invariant 2).
    expect(4 * 1000 + 1000 - r.chipsLeft).toBe(tableChips(r.table));
    expect(r.status).toEqual({ kind: "playing" });
    // Cy is never dealt in again.
    const next = startHand(r.table, deck(), blinds);
    expect(next.players.map((p) => p.id)).not.toContain("cy");
    expect(handChips(next)).toBe(4200);
  });

  test("their seat is emptied and the button stays put, so it moves on normally", () => {
    const t: Table = { seats: [{ id: "a", stack: 100 }, { id: "b", stack: 100 }, { id: "c", stack: 100 }], button: 1 };
    const r = removePlayers(t, ["b"], []);
    expect(r.table).toEqual({ seats: [{ id: "a", stack: 100 }, null, { id: "c", stack: 100 }], button: 1 });
    expect(startHand(r.table, deck(), blinds).button).toBe(2);
  });

  test("leaving one player with chips, with nobody able to rebuy, the night is over and they won", () => {
    const heads = removePlayers(table({ a: 600, b: 400 }), ["b"], []);
    expect(heads.status).toEqual({ kind: "over", winner: "a" });
    expect(heads.chipsLeft).toBe(400);
    const t: Table = { seats: [{ id: "a", stack: 1000 }, { id: "b", stack: 0 }, { id: "c", stack: 0 }], button: 0 };
    // b has used their rebuy; c could still rebuy, until c is kicked.
    expect(removePlayers(t, ["b"], ["b"]).status).toEqual({ kind: "waitingForRebuy", rebuyable: ["c"] });
    expect(removePlayers(t, ["c"], ["b"]).status).toEqual({ kind: "over", winner: "a" });
  });

  test("a lone player left with no chips, or nobody with chips and no rebuys left, ends the night", () => {
    const t: Table = { seats: [{ id: "a", stack: 1000 }, { id: "b", stack: 0 }], button: 0 };
    expect(removePlayers(t, ["a"], []).status).toEqual({ kind: "ended" });
    const three: Table = { seats: [{ id: "a", stack: 1000 }, { id: "b", stack: 0 }, { id: "c", stack: 0 }], button: 0 };
    expect(removePlayers(three, ["a"], ["b", "c"]).status).toEqual({ kind: "ended" });
    expect(removePlayers(three, ["a"], ["b"]).status).toEqual({ kind: "waitingForRebuy", rebuyable: ["c"] });
  });

  test("several players can leave at once", () => {
    const r = removePlayers(table({ a: 100, b: 200, c: 300, d: 400 }), ["d", "b"], []);
    expect(r.left).toEqual([{ id: "d", chips: 400 }, { id: "b", chips: 200 }]);
    expect(r.chipsLeft).toBe(600);
    expect(r.status).toEqual({ kind: "playing" });
  });

  test("a player who isn't seated, or is listed twice, is rejected", () => {
    const t = table({ a: 100, b: 100, c: 100 });
    expect(() => removePlayers(t, ["zed"], [])).toThrow(TableError);
    expect(() => removePlayers(t, ["a", "a"], [])).toThrow(TableError);
    expect(() => removePlayers(t, [""], [])).toThrow(InvalidPlayerIdError);
  });

  test("the input table is never changed", () => {
    const t = table({ a: 100, b: 100, c: 100 });
    const before = JSON.stringify(t);
    removePlayers(t, ["a"], []);
    expect(JSON.stringify(t)).toBe(before);
  });
});
