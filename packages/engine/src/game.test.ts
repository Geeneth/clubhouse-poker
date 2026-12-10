import { describe, expect, test } from "vitest";
import {
  applyAction, createDeck, createTable, legalActions, nextHand, settleHand, settleShowdown, shuffle, seededRandomInt, startHand,
  TableError, type Action, type HandResult, type HandState, type Seat, type Table,
} from "./index";
import { assertValidTable } from "./table";

const blinds = { small: 5, big: 10 };
type Strategy = (h: HandState) => Action;

/** Everyone goes all-in (or calls an all-in they cannot raise). */
const shove: Strategy = (h) => {
  const types = legalActions(h).map((a) => a.type);
  return types.includes("allIn") ? { type: "allIn" } : types.includes("call") ? { type: "call" } : { type: "check" };
};
/** Fold when facing a bet, check otherwise: the big blind wins the blinds. */
const fold: Strategy = (h) => (legalActions(h).some((a) => a.type === "check") ? { type: "check" } : { type: "fold" });
/** Call or check everything down to showdown. */
const callDown: Strategy = (h) => (legalActions(h).some((a) => a.type === "check") ? { type: "check" } : { type: "call" });

/** Start a hand on `t` with a fixed seed, play it with `pick`, and pay it out. */
function play(t: Table, seed: number, pick: Strategy): { start: HandState; result: HandResult } {
  const start = startHand(t, shuffle(createDeck(), seededRandomInt(seed)), blinds);
  let h = settleHand(start);
  while (h.stage === "betting") {
    const p = h.players.find((x) => x.seat === h.toAct)!;
    const r = applyAction(h, p.id, pick(h));
    if (!r.ok) throw new Error(r.reason);
    h = r.hand;
  }
  return { start, result: settleShowdown(h) };
}

const stacks = (t: Table) => t.seats.map((s) => (s ? s.stack : null));
const total = (t: Table) => t.seats.reduce((s, p) => s + (p ? p.stack : 0), 0);

describe("nextHand", () => {
  test("blinds-only hands: stacks, button and blinds move each hand", () => {
    let t: Table = createTable([{ id: "a", stack: 100 }, { id: "b", stack: 100 }, { id: "c", stack: 100 }]);
    const seen: { button: number; sb: number; bb: number; stacks: (number | null)[] }[] = [];
    for (let i = 0; i < 4; i++) {
      const { start, result } = play(t, 11 + i, fold);
      const n = nextHand(t, result.hand);
      expect(n.gameOver).toBeNull();
      expect(n.busted).toEqual([]);
      t = n.table;
      seen.push({ button: start.button, sb: start.smallBlindSeat, bb: start.bigBlindSeat, stacks: stacks(t) });
      expect(total(t)).toBe(300);
    }
    expect(seen).toEqual([
      { button: 0, sb: 1, bb: 2, stacks: [100, 95, 105] },
      { button: 1, sb: 2, bb: 0, stacks: [105, 95, 100] },
      { button: 2, sb: 0, bb: 1, stacks: [100, 100, 100] },
      { button: 0, sb: 1, bb: 2, stacks: [100, 95, 105] },
    ]);
  });

  test("plays a game to the end: side pots, busts, button skipping and the winner", () => {
    let t: Table = createTable([{ id: "a", stack: 100 }, null, { id: "b", stack: 150 }, { id: "c", stack: 50 }]);

    // Hand 1 (seed 1): button seat 0. Everyone all-in. c's straight wins the 150 main pot,
    // b's pair beats a's high card for the 100 side pot, and b's uncalled 50 comes back.
    const h1 = play(t, 1, shove);
    expect([h1.start.button, h1.start.smallBlindSeat, h1.start.bigBlindSeat]).toEqual([0, 2, 3]);
    expect(h1.result.winnings).toEqual(new Map([["c", 150], ["b", 100]]));
    expect(h1.result.returned).toEqual(new Map([["b", 50]]));
    const n1 = nextHand(t, h1.result.hand);
    t = n1.table;
    expect(stacks(t)).toEqual([0, null, 150, 150]);
    expect(t.button).toBe(0);
    expect(n1.busted).toEqual(["a"]);
    expect(n1.knockedOut).toEqual(["a"]);
    expect(n1.gameOver).toBeNull();
    expect(total(t)).toBe(300);

    // Hand 2 (seed 2): a is busted and skipped. The button moves past the empty seat to b (seat 2);
    // heads-up, so b posts the small blind and c the big blind. c's straight wins everything.
    const h2 = play(t, 2, shove);
    expect(h2.start.players.map((p) => p.id)).toEqual(["b", "c"]);
    expect([h2.start.button, h2.start.smallBlindSeat, h2.start.bigBlindSeat]).toEqual([2, 2, 3]);
    expect(h2.start.players.map((p) => p.bet)).toEqual([5, 10]);
    const n2 = nextHand(t, h2.result.hand);
    t = n2.table;
    expect(stacks(t)).toEqual([0, null, 0, 300]);
    expect(n2.busted).toEqual(["a", "b"]);
    expect(n2.knockedOut).toEqual(["b"]);
    expect(n2.gameOver).toEqual({ winner: "c" });
    expect(total(t)).toBe(300);

    // No further hand can start.
    expect(() => startHand(t, shuffle(createDeck(), seededRandomInt(3)), blinds)).toThrow(TableError);
  });

  test("busted seats get no cards, no blinds and never the button", () => {
    // Seat 1 busts in hand 1; after that the button and blinds rotate over seats 0, 2 and 3 only.
    let t: Table = createTable([
      { id: "a", stack: 200 }, { id: "b", stack: 20 }, { id: "c", stack: 200 }, { id: "d", stack: 200 },
    ]);
    // Hand 1: button 0, SB b (seat 1), BB c. b shoves for 20 and everyone calls down.
    let h = settleHand(startHand(t, shuffle(createDeck(), seededRandomInt(1)), blinds));
    while (h.stage === "betting") {
      const p = h.players.find((x) => x.seat === h.toAct)!;
      const r = applyAction(h, p.id, p.id === "b" ? { type: "allIn" } : callDown(h));
      if (!r.ok) throw new Error(r.reason);
      h = r.hand;
    }
    const r1 = settleShowdown(h);
    const n1 = nextHand(t, r1.hand);
    t = n1.table;
    expect(total(t)).toBe(620);
    if (n1.busted.length === 0) throw new Error("seed 1 was chosen so that b loses; pick another seed");
    expect(r1.winnings).toEqual(new Map([["c", 80]]));
    expect(stacks(t)).toEqual([180, 0, 260, 180]);
    expect(n1.busted).toEqual(["b"]);

    const buttons: number[] = [];
    for (let i = 0; i < 4; i++) {
      const { start, result } = play(t, 20 + i, fold);
      expect(start.players.map((p) => p.seat)).toEqual([0, 2, 3]);
      expect([start.smallBlindSeat, start.bigBlindSeat]).not.toContain(1);
      buttons.push(start.button);
      t = nextHand(t, result.hand).table;
      expect(t.seats[1]!.stack).toBe(0);
      expect(total(t)).toBe(620);
    }
    expect(buttons).toEqual([2, 3, 0, 2]);
  });

  test("chips are conserved over a long game until one player has them all", () => {
    let t: Table = createTable([
      { id: "a", stack: 120 }, { id: "b", stack: 80 }, null, { id: "c", stack: 200 }, { id: "d", stack: 100 },
    ]);
    const strategies = [callDown, fold, shove];
    let over: { winner: string } | null = null;
    let hands = 0;
    let lastButton: number | null = null;
    for (let seed = 100; seed < 300 && !over; seed++) {
      const { start, result } = play(t, seed, strategies[seed % 3]!);
      if (lastButton !== null) expect(start.button).not.toBe(lastButton);
      lastButton = start.button;
      const n = nextHand(t, result.hand);
      for (const s of n.table.seats) if (s) expect(Number.isInteger(s.stack) && s.stack >= 0).toBe(true);
      expect(total(n.table)).toBe(500);
      for (const id of n.busted) expect(n.table.seats.find((s) => s?.id === id)!.stack).toBe(0);
      t = n.table;
      over = n.gameOver;
      hands++;
    }
    expect(over).not.toBeNull();
    expect(t.seats.find((s) => s?.id === over!.winner)!.stack).toBe(500);
    expect(hands).toBeGreaterThan(1);
  });

  test("rejects a hand that is not paid out", () => {
    const t = createTable([{ id: "a", stack: 100 }, { id: "b", stack: 100 }]);
    const h = settleHand(startHand(t, shuffle(createDeck(), seededRandomInt(1)), blinds));
    expect(() => nextHand(t, h)).toThrow(TableError);
    const folded = applyAction(h, h.players.find((p) => p.seat === h.toAct)!.id, { type: "fold" });
    if (!folded.ok) throw new Error(folded.reason);
    expect(() => nextHand(t, folded.hand)).toThrow(TableError);
    expect(nextHand(t, settleShowdown(folded.hand).hand).table.seats.map((s) => s!.stack)).toEqual([95, 105]);
  });

  test("rejects a hand from a different table", () => {
    const t = createTable([{ id: "a", stack: 100 }, { id: "b", stack: 100 }]);
    const { result } = play(t, 1, fold);
    const otherIds = createTable([{ id: "x", stack: 100 }, { id: "b", stack: 100 }]);
    expect(() => nextHand(otherIds, result.hand)).toThrow(TableError);
    const otherStacks = createTable([{ id: "a", stack: 300 }, { id: "b", stack: 100 }]);
    expect(() => nextHand(otherStacks, result.hand)).toThrow(TableError);
  });

  test("does not modify its inputs", () => {
    const t = createTable([{ id: "a", stack: 100 }, { id: "b", stack: 100 }, { id: "c", stack: 100 }]);
    const { result } = play(t, 3, fold);
    const before = JSON.stringify([t, result.hand]);
    nextHand(t, result.hand);
    expect(JSON.stringify([t, result.hand])).toBe(before);
  });
});

describe("nextHand only accepts a hand started from the table it is given (CLB-35)", () => {
  const small = { small: 1, big: 2 };
  /** Start a 1/2 hand on `t`, let whoever acts first fold, and pay it out. */
  function foldFirst(t: Table, seed: number): HandState {
    let h = settleHand(startHand(t, shuffle(createDeck(), seededRandomInt(seed)), small));
    const p = h.players.find((x) => x.seat === h.toAct)!;
    const r = applyAction(h, p.id, { type: "fold" });
    if (!r.ok) throw new Error(r.reason);
    h = r.hand;
    return settleShowdown(h).hand;
  }
  const view = (t: Table) => ({ a: t.seats[0]!.stack, b: t.seats[1]!.stack, button: t.button });

  function chain() {
    const t1 = createTable([{ id: "a", stack: 100 }, { id: "b", stack: 100 }]);
    const s1 = foldFirst(t1, 1);
    const t2 = nextHand(t1, s1).table;
    const s2 = foldFirst(t2, 2);
    const t3 = nextHand(t2, s2).table;
    return { t1, s1, t2, s2, t3 };
  }

  test("the normal chain t1 -> t2 -> t3 still works", () => {
    const { t2, t3 } = chain();
    expect(view(t2)).toEqual({ a: 99, b: 101, button: 0 });
    expect(view(t3)).toEqual({ a: 100, b: 100, button: 1 });
  });

  test("the ticket's repro: a newer hand against an older table throws", () => {
    const { t1, s2 } = chain();
    // Before the fix this returned {a:100, b:100, button:1}.
    expect(() => nextHand(t1, s2)).toThrow(TableError);
  });

  test("the ticket's repro: an old hand against a newer table with the same stacks throws", () => {
    const { s1, t3 } = chain();
    // t3 {a:100, b:100, button:1} has the same stacks and next button as t1 {button:null}, so only
    // startingButton tells them apart. Before the fix this returned {a:99, b:101, button:0}.
    expect(s1.startingButton).toBeNull();
    expect(() => nextHand(t3, s1)).toThrow(TableError);
  });

  test("startHand records the table's button before the hand as startingButton", () => {
    const { t1, s1, t2, s2 } = chain();
    expect(startHand(t1, shuffle(createDeck(), seededRandomInt(1)), small).startingButton).toBe(t1.button);
    expect(s1.startingButton).toBeNull();
    expect(s2.startingButton).toBe(t2.button);
    expect(t2.button).toBe(0);
  });

  test("a hand whose startingButton was changed is rejected", () => {
    const { t2, s2 } = chain();
    expect(() => nextHand(t2, { ...s2, startingButton: null })).toThrow(TableError);
    expect(() => nextHand(t2, { ...s2, startingButton: 1 })).toThrow(TableError);
  });

  test("applying the same result twice is rejected", () => {
    const { s2, t3 } = chain();
    expect(() => nextHand(t3, s2)).toThrow(TableError);
  });

  test("startHand records each player's stack before blinds as startingStack", () => {
    const t = createTable([{ id: "a", stack: 100 }, { id: "b", stack: 70 }, { id: "c", stack: 1 }]);
    const h = startHand(t, shuffle(createDeck(), seededRandomInt(3)), blinds);
    expect(h.players.map((p) => [p.id, p.startingStack])).toEqual([["a", 100], ["b", 70], ["c", 1]]);
    // It stays the same through the hand and the payout.
    const done = play(t, 3, shove).result.hand;
    expect(done.players.map((p) => p.startingStack)).toEqual([100, 70, 1]);
  });

  test("a hand whose button was changed is rejected", () => {
    const t = createTable([{ id: "a", stack: 100 }, { id: "b", stack: 100 }, { id: "c", stack: 100 }]);
    const done = play(t, 4, fold).result.hand;
    expect(() => nextHand(t, { ...done, button: (done.button + 1) % 3 })).toThrow(TableError);
    expect(nextHand(t, done).table.button).toBe(done.button);
  });

  test("a table whose button was moved is rejected", () => {
    const t = createTable([{ id: "a", stack: 100 }, { id: "b", stack: 100 }, { id: "c", stack: 100 }]);
    const done = play(t, 5, fold).result.hand;
    expect(() => nextHand({ ...t, button: 0 }, done)).toThrow(TableError);
  });

  test("a hand with a changed starting stack is rejected, even with the same chip total", () => {
    const t = createTable([{ id: "a", stack: 100 }, { id: "b", stack: 100 }]);
    const done = play(t, 6, fold).result.hand;
    const forged: HandState = {
      ...done,
      players: done.players.map((p, i) => ({ ...p, startingStack: p.startingStack + (i === 0 ? 1 : -1) })),
    };
    expect(() => nextHand(t, forged)).toThrow(TableError);
  });

  test("a hand missing a player who had chips at this table is rejected", () => {
    const t = createTable([{ id: "a", stack: 100 }, { id: "b", stack: 100 }, { id: "c", stack: 100 }]);
    const done = play(t, 7, fold).result.hand;
    // Drop a player who neither posted a blind nor won anything, so the chip total still matches.
    const idle = done.players.find((p) => p.stack === p.startingStack)!;
    const forged: HandState = { ...done, players: done.players.filter((p) => p !== idle) };
    expect(() => nextHand(t, forged)).toThrow(TableError);
  });
});

describe("seats whose id and stack are not own properties (CLB-47)", () => {
  /** A seat that keeps id and stack behind getters on its class prototype. */
  class Player {
    private readonly _id: string;
    private readonly _stack: number;
    constructor(id: string, stack: number) {
      this._id = id;
      this._stack = stack;
    }
    get id(): string {
      return this._id;
    }
    get stack(): number {
      return this._stack;
    }
  }
  const protoSeat = (id: string, stack: number): Seat => Object.create({ id, stack }) as Seat;

  test("createTable copies id and stack from class-instance seats", () => {
    const t = createTable([new Player("a", 100), new Player("b", 100)]);
    expect(t.seats).toEqual([{ id: "a", stack: 100 }, { id: "b", stack: 100 }]);
    expect(() => assertValidTable(t)).not.toThrow();
    expect(() => startHand(t, shuffle(createDeck(), seededRandomInt(1)), blinds)).not.toThrow();
  });

  test("createTable copies id and stack from Object.create seats", () => {
    const t = createTable([{ id: "a", stack: 100 }, protoSeat("c", 100), null, { id: "b", stack: 100 }]);
    expect(t.seats).toEqual([{ id: "a", stack: 100 }, { id: "c", stack: 100 }, null, { id: "b", stack: 100 }]);
    expect(() => assertValidTable(t)).not.toThrow();
    expect(() => startHand(t, shuffle(createDeck(), seededRandomInt(2)), blinds)).not.toThrow();
  });

  const playOn = (seats: Table["seats"]) => {
    const t: Table = { seats, button: null };
    const { result } = play(t, 3, fold);
    const next = nextHand(t, result.hand);
    expect(() => assertValidTable(next.table)).not.toThrow();
    expect(next.table.seats.map((s) => s?.id)).toEqual(seats.map((s) => s?.id));
    expect(next.table.seats.reduce((sum, s) => sum + (s?.stack ?? 0), 0)).toBe(300);
    expect(() => startHand(next.table, shuffle(createDeck(), seededRandomInt(4)), blinds)).not.toThrow();
    return next;
  };

  test("an Object.create seat keeps its id through startHand -> settleShowdown -> nextHand -> startHand", () => {
    // The original report: seat 1 came back as { stack: 95 } with no id, and the next startHand threw.
    const next = playOn([{ id: "a", stack: 100 }, protoSeat("c", 100), { id: "b", stack: 100 }]);
    expect(next.table.seats[1]).toEqual({ id: "c", stack: next.table.seats[1]!.stack });
  });

  test("a class-instance seat keeps its id through startHand -> settleShowdown -> nextHand -> startHand", () => {
    const next = playOn([{ id: "a", stack: 100 }, new Player("c", 100), { id: "b", stack: 100 }]);
    expect(next.table.seats[1]).toEqual({ id: "c", stack: next.table.seats[1]!.stack });
  });
});

describe("regression (CLB-48): getter and Proxy seats are read once per call", () => {
  /** Fold everyone to the last player and pay the hand out. */
  const foldAll = (h: HandState): HandState => {
    while (h.stage === "betting" && h.toAct !== null) {
      const p = h.players.find((x) => x.seat === h.toAct)!;
      const r = applyAction(h, p.id, { type: "fold" });
      if (!r.ok) throw new Error(r.reason);
      h = r.hand;
    }
    return settleShowdown(h).hand;
  };
  const deck = () => shuffle(createDeck(), seededRandomInt(7));
  const chips = (t: Table) => t.seats.reduce((sum, s) => sum + (s?.stack ?? 0), 0);

  // The original repro used 3; every count is checked so no number of reads can create chips.
  for (const n of [0, 1, 2, 3, 4, 5, 6]) {
    test(`original repro: a busted seat whose stack reads 0 ${n} times inside nextHand, then 500, stays busted and creates no chips`, () => {
      let armed = false;
      let reads = 0;
      const z = { id: "z", get stack() { if (!armed) return 0; return reads++ < n ? 0 : 500; } } as Seat;
      const table: Table = { seats: [{ id: "a", stack: 100 }, z, { id: "b", stack: 100 }], button: null };
      const settled = foldAll(startHand(table, deck(), blinds));
      armed = true;
      if (n === 0) {
        // The very first read already says 500, so the table no longer matches the hand: rejected, no chips made.
        expect(() => nextHand(table, settled)).toThrow(TableError);
        return;
      }
      const next = nextHand(table, settled);
      expect(chips(next.table)).toBe(200);
      expect(next.table.seats[1]).toEqual({ id: "z", stack: 0 });
      expect(next.busted).toContain("z");
      expect(() => assertValidTable(next.table)).not.toThrow();
      const h2 = startHand(next.table, deck(), blinds);
      expect(h2.players.map((p) => p.id)).not.toContain("z");
    });
  }

  test("startHand deals from the first read of a stack getter", () => {
    let reads = 0;
    const a = { id: "a", get stack() { return reads++ === 0 ? 100 : 5000; } } as Seat;
    const h = startHand({ seats: [a, { id: "b", stack: 100 }], button: null }, deck(), blinds);
    expect(h.players.map((p) => p.startingStack)).toEqual([100, 100]);
    expect(h.players.reduce((sum, p) => sum + p.stack + p.bet, 0)).toBe(200);
  });

  test("startHand deals from the first read of a Proxy seat whose stack turns into 0", () => {
    let reads = 0;
    const a = new Proxy({ id: "a", stack: 100 }, {
      get: (t, k) => (k === "stack" ? (reads++ === 0 ? 100 : 0) : Reflect.get(t, k)),
    });
    const h = startHand({ seats: [a, { id: "b", stack: 100 }, { id: "c", stack: 100 }], button: null }, deck(), blinds);
    expect(h.players.map((p) => [p.id, p.startingStack])).toEqual([["a", 100], ["b", 100], ["c", 100]]);
  });

  /** Seats and a table that count every read of seats, button, id and stack. */
  function counted() {
    const reads: Record<string, number> = {};
    const count = (k: string) => (reads[k] = (reads[k] ?? 0) + 1);
    const seat = (id: string, stack: number): Seat =>
      new Proxy({ id, stack }, { get: (t, k) => (typeof k === "string" && count(`${id}.${k}`), Reflect.get(t, k)) });
    const seats = [seat("a", 100), null, seat("b", 100), seat("c", 100)];
    const table = (button: number | null): Table =>
      new Proxy({ seats, button }, { get: (t, k) => (typeof k === "string" && count(`table.${k}`), Reflect.get(t, k)) });
    return { reads, seats, table, reset: () => { for (const k of Object.keys(reads)) delete reads[k]; } };
  }
  const once = { "a.id": 1, "a.stack": 1, "b.id": 1, "b.stack": 1, "c.id": 1, "c.stack": 1 };

  test("createTable reads each seat's id and stack exactly once", () => {
    const c = counted();
    createTable(c.seats);
    expect(c.reads).toEqual(once);
  });

  test("startHand reads the table's seats and button, and each seat's id and stack, exactly once", () => {
    const c = counted();
    startHand(c.table(null), deck(), blinds);
    expect(c.reads).toEqual({ ...once, "table.seats": 1, "table.button": 1 });
  });

  test("nextHand reads the table's seats and button, and each seat's id and stack, exactly once", () => {
    const c = counted();
    const settled = foldAll(startHand(c.table(null), deck(), blinds));
    c.reset();
    nextHand(c.table(null), settled);
    expect(c.reads).toEqual({ ...once, "table.seats": 1, "table.button": 1 });
  });
});

describe("regression (CLB-50): nextHand reads each hand player once", () => {
  const deck = () => shuffle(createDeck(), seededRandomInt(7));
  const foldAll = (h: HandState): HandState => {
    while (h.stage === "betting" && h.toAct !== null) {
      const p = h.players.find((x) => x.seat === h.toAct)!;
      const r = applyAction(h, p.id, { type: "fold" });
      if (!r.ok) throw new Error(r.reason);
      h = r.hand;
    }
    return settleShowdown(h).hand;
  };
  const chips = (t: Table) => t.seats.reduce((sum, s) => sum + (s?.stack ?? 0), 0);
  type Player = HandState["players"][number];
  /** A copy of `p` whose stack getter returns `vals` in turn, then keeps returning the last one. */
  const shifting = (p: Player, vals: number[]): Player => {
    let n = 0;
    const { stack: _ignored, ...rest } = p;
    return { ...rest, get stack() { return vals[Math.min(n++, vals.length - 1)]!; } } as Player;
  };

  // The original repro: stacks are real on the first two reads, then turn bad.
  for (const [va, vb] of [[-50, 250], [0.5, 199.5]] as const) {
    test(`original repro: stack getters that read 95/105 twice and then ${va}/${vb} cannot reach the returned table`, () => {
      const table: Table = { seats: [{ id: "a", stack: 100 }, { id: "b", stack: 100 }], button: null };
      const settled = foldAll(startHand(table, deck(), blinds));
      const [pa, pb] = settled.players as [Player, Player];
      const real = [pa.stack, pb.stack];
      const fake: HandState = { ...settled, players: [shifting(pa, [pa.stack, pa.stack, va]), shifting(pb, [pb.stack, pb.stack, vb])] };
      const next = nextHand(table, fake);
      expect(stacks(next.table)).toEqual(real);
      expect(chips(next.table)).toBe(200);
      expect(() => assertValidTable(next.table)).not.toThrow();
    });
  }

  test("a stack getter whose first read is invalid is rejected", () => {
    const table: Table = { seats: [{ id: "a", stack: 100 }, { id: "b", stack: 100 }], button: null };
    const settled = foldAll(startHand(table, deck(), blinds));
    const [pa, pb] = settled.players as [Player, Player];
    const fake: HandState = { ...settled, players: [shifting(pa, [-50, pa.stack]), pb] };
    expect(() => nextHand(table, fake)).toThrow(TableError);
  });

  test("a seat getter that changes after the checks cannot move chips to another seat", () => {
    const table: Table = { seats: [{ id: "a", stack: 100 }, { id: "b", stack: 100 }, { id: "z", stack: 0 }], button: null };
    const settled = foldAll(startHand(table, deck(), blinds));
    const [pa, pb] = settled.players as [Player, Player];
    let n = 0;
    const { seat: _s, ...rest } = pa;
    const sneaky = { ...rest, get seat() { return n++ < 2 ? pa.seat : 2; } } as Player;
    const next = nextHand(table, { ...settled, players: [sneaky, pb] });
    expect(next.table.seats[2]).toEqual({ id: "z", stack: 0 });
    expect(stacks(next.table)).toEqual([pa.stack, pb.stack, 0]);
  });

  test("reads hand.players, each top-level field, and each player's seat, id, stack, startingStack and bet exactly once", () => {
    const table: Table = { seats: [{ id: "a", stack: 100 }, null, { id: "b", stack: 100 }], button: null };
    const settled = foldAll(startHand(table, deck(), blinds));
    const reads: Record<string, number> = {};
    const count = (k: string) => (reads[k] = (reads[k] ?? 0) + 1);
    const fields = new Set(["seat", "id", "stack", "startingStack", "bet"]);
    const players = settled.players.map((p) =>
      new Proxy(p, { get: (t, k) => (typeof k === "string" && fields.has(k) && count(`${p.id}.${k}`), Reflect.get(t, k)) }),
    );
    const top = new Set(["stage", "pot", "players", "startingButton", "button"]);
    const hand = new Proxy({ ...settled, players }, {
      get: (t, k) => (typeof k === "string" && top.has(k) && count(`hand.${k}`), Reflect.get(t, k)),
    });
    nextHand(table, hand);
    const each = (id: string) => Object.fromEntries([...fields].map((f) => [`${id}.${f}`, 1]));
    expect(reads).toEqual({ ...each("a"), ...each("b"), ...Object.fromEntries([...top].map((k) => [`hand.${k}`, 1])) });
  });

  test("knockedOut matches the returned seats even if a stack getter changes after the first read", () => {
    const table: Table = { seats: [{ id: "a", stack: 100 }, { id: "b", stack: 100 }, { id: "c", stack: 100 }], button: null };
    const settled = foldAll(startHand(table, deck(), blinds));
    // Zero one player's chips by moving them to another, then make the zeroed stack read 50 after the first read.
    const ps = settled.players.map((p) => ({ ...p }));
    const [x, y] = [ps[0]!, ps[1]!];
    y.stack += x.stack;
    x.stack = 0;
    const fake: HandState = { ...settled, players: [shifting(x, [0, 50]), y, ps[2]!] };
    const next = nextHand(table, fake);
    const zeroed = next.table.seats.filter((s) => s?.stack === 0).map((s) => s!.id);
    expect(next.knockedOut).toEqual([x.id]);
    expect(next.knockedOut).toEqual(zeroed);
    expect(chips(next.table)).toBe(300);
  });
});

describe("regression (CLB-51): a hand player's seat must be an integer index", () => {
  type Player = HandState["players"][number];
  const base: Table = { seats: [{ id: "a", stack: 100 }, { id: "b", stack: 100 }, { id: "c", stack: 100 }], button: null };
  const done = () => play(base, 7, fold).result.hand;
  const withSeat = (p: Player, seat: unknown): Player => ({ ...p, seat } as unknown as Player);

  test("original repro A1: seats '0', '1', '2' with stacks 0 are rejected instead of being ignored", () => {
    const h = done();
    const players = h.players.map((p) => ({ ...withSeat(p, String(p.seat)), stack: 0, bet: 0, startingStack: 100 }));
    expect(() => nextHand(base, { ...h, players })).toThrow(/^Invalid seat for /);
    expect(() => nextHand(base, { ...h, players })).toThrow(TableError);
  });

  test("original repro E1: a at 0 and a at '0', with c missing, is rejected", () => {
    const h = done();
    const p = (id: string) => h.players.find((x) => x.id === id)!;
    const players = [
      { ...p("a"), seat: 0, stack: 110 },
      { ...withSeat(p("a"), "0"), stack: 0 },
      { ...p("b"), seat: 1, stack: 90 },
    ];
    expect(() => nextHand(base, { ...h, players })).toThrow(/^Invalid seat for /);
    expect(() => nextHand(base, { ...h, players })).toThrow(TableError);
  });

  for (const bad of [1.5, -1, 3, NaN, Infinity, null, undefined, true, "1"] as unknown[]) {
    test(`seat ${String(bad)} is rejected`, () => {
      const h = done();
      const players = h.players.map((p, i) => (i === 0 ? withSeat(p, bad) : p));
      expect(() => nextHand(base, { ...h, players })).toThrow(/^Invalid seat for /);
    expect(() => nextHand(base, { ...h, players })).toThrow(TableError);
    });
  }

  test("a normal hand still works", () => {
    const h = done();
    const next = nextHand(base, h);
    expect(total(next.table)).toBe(300);
    expect(next.table.seats.map((s) => s!.id)).toEqual(["a", "b", "c"]);
    expect(stacks(next.table)).toEqual(h.players.slice().sort((x, y) => x.seat - y.seat).map((p) => p.stack));
  });
});
