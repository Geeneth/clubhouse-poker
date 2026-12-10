import { describe, expect, test } from "vitest";
import {
  applyAction, assertValidTable, createDeck, legalActions, createTable, seededRandomInt, shuffle, DuplicatePlayerIdError, EmptyDeckError, InvalidPlayerIdError,
  InvalidStackError, MAX_PLAYERS, MAX_TABLE_CHIPS, nextHand, settleHand, settleShowdown, startHand, TableError,
  cardId, dealNextStreet, isValidCard,
  type Blinds, type Card, type Deck, type HandState, type Seat, type Table,
} from "./index";

const blinds = { small: 1, big: 2 };
/** A table literal that did not come from createTable, the way the server might build one. */
const literal = (seats: unknown[], button: number | null = null): Table => ({ seats, button }) as unknown as Table;
const players = (n: number, stack = 5): Seat[] => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, stack }));
const deal = (t: Table) => startHand(t, createDeck(), blinds);

/** Fold every hand to the big blind and pay it out. */
function foldOut(t: Table): HandState {
  let h = settleHand(deal(t));
  while (h.stage === "betting") {
    const p = h.players.find((x) => x.seat === h.toAct)!;
    const r = applyAction(h, p.id, { type: "fold" });
    if (!r.ok) throw new Error(r.reason);
    h = r.hand;
  }
  return settleShowdown(h).hand;
}

describe("regression (CLB-29): startHand re-checks a table built outside createTable", () => {
  test("12 seats of 5 chips: TableError, no 12-player hand", () => {
    expect(() => deal(literal(players(12)))).toThrow(TableError);
    expect(() => deal(literal(players(12)))).toThrow(`at most ${MAX_PLAYERS} seats`);
  });

  test("9 seats: TableError", () => {
    expect(() => deal(literal(players(9)))).toThrow(TableError);
  });

  test("30 seats: TableError before dealing, not EmptyDeckError", () => {
    let err: unknown;
    try {
      deal(literal(players(30)));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TableError);
    expect(err).not.toBeInstanceOf(EmptyDeckError);
  });

  test("duplicate ids ['a', 'a']: DuplicatePlayerIdError", () => {
    const t = literal([{ id: "a", stack: 5 }, { id: "a", stack: 5 }]);
    expect(() => deal(t)).toThrow(DuplicatePlayerIdError);
  });

  test("fractional stack 2.5: InvalidStackError, no 1.5 stack after the small blind", () => {
    const t = literal([{ id: "a", stack: 2.5 }, { id: "b", stack: 5 }]);
    expect(() => deal(t)).toThrow(InvalidStackError);
  });

  test("negative stack -50: InvalidStackError, not silently busted", () => {
    const t = literal([{ id: "a", stack: -50 }, { id: "b", stack: 5 }, { id: "c", stack: 5 }]);
    expect(() => deal(t)).toThrow(InvalidStackError);
  });
});

describe("assertValidTable", () => {
  test("accepts 2 to 8 seated players with empty seats, and busted (0) stacks", () => {
    for (let n = 2; n <= MAX_PLAYERS; n++) expect(() => assertValidTable(literal(players(n)))).not.toThrow();
    expect(() => assertValidTable(literal([null, { id: "a", stack: 5 }, null, { id: "b", stack: 0 }, { id: "c", stack: 5 }])))
      .not.toThrow();
    const h = deal(literal([{ id: "a", stack: 5 }, { id: "b", stack: 0 }, { id: "c", stack: 5 }]));
    expect(h.players.map((p) => p.id)).toEqual(["a", "c"]);
  });

  test("an 8-player hand still deals", () => {
    expect(deal(createTable(players(8))).players).toHaveLength(8);
  });

  test("rejects fewer than 2 seated players", () => {
    for (const seats of [[], [null, null], [{ id: "a", stack: 5 }], [{ id: "a", stack: 5 }, null]]) {
      expect(() => assertValidTable(literal(seats))).toThrow(TableError);
    }
  });

  test("rejects more than 8 seats even if fewer are taken", () => {
    expect(() => assertValidTable(literal([...players(2), ...Array(7).fill(null)]))).toThrow(TableError);
  });

  test("rejects a missing seats array and seats that are not a player or null", () => {
    for (const t of [null, undefined, {}, { seats: "ab" }, { seats: { length: 2 } }]) {
      expect(() => assertValidTable(t as unknown as Table)).toThrow(TableError);
    }
    expect(() => assertValidTable(literal([{ id: "a", stack: 5 }, undefined]))).toThrow(TableError);
    expect(() => assertValidTable(literal([{ id: "a", stack: 5 }, 7]))).toThrow(TableError);
  });

  test("rejects invalid ids with InvalidPlayerIdError", () => {
    for (const id of [1, "", undefined, "x".repeat(65)]) {
      expect(() => assertValidTable(literal([{ id, stack: 5 }, { id: "b", stack: 5 }]))).toThrow(InvalidPlayerIdError);
    }
    expect(() => assertValidTable(literal([{ id: 1, stack: 5 }, { id: "1", stack: 5 }]))).toThrow(InvalidPlayerIdError);
  });

  test("rejects stacks that are not whole numbers from 0 to MAX_TABLE_CHIPS", () => {
    for (const stack of [2.5, -50, -1, NaN, Infinity, "5", null, undefined, MAX_TABLE_CHIPS + 1]) {
      expect(() => assertValidTable(literal([{ id: "a", stack }, { id: "b", stack: 5 }]))).toThrow(InvalidStackError);
    }
    expect(() => assertValidTable(literal([{ id: "a", stack: MAX_TABLE_CHIPS }, { id: "b", stack: 1 }])))
      .toThrow(InvalidStackError);
  });
});

describe("nextHand re-checks the table it is given", () => {
  const good = () => createTable([{ id: "a", stack: 50 }, { id: "b", stack: 50 }, { id: "c", stack: 50 }]);

  test("a legal table still goes through and conserves chips", () => {
    const t = good();
    const next = nextHand(t, foldOut(t)).table;
    expect(next.seats.reduce((s, p) => s + (p ? p.stack : 0), 0)).toBe(150);
  });

  test("a malformed table is rejected even if the hand matches it", () => {
    const t = good();
    const hand = foldOut(t);
    const bad: Table[] = [
      // Too many seats: extra players after the ones in the hand.
      literal([...t.seats, ...players(9).map((p) => ({ ...p, id: `x${p.id}` }))], t.button),
      // A duplicate id in a seat that was not in the hand.
      literal([...t.seats, { id: "a", stack: 0 }], t.button),
      // A fractional or negative stack in a seat that was not in the hand.
      literal([...t.seats, { id: "d", stack: 2.5 }], t.button),
      literal([...t.seats, { id: "d", stack: -50 }], t.button),
    ];
    for (const b of bad) expect(() => nextHand(b, hand)).toThrow(TableError);
  });
});

describe("regression (CLB-37): startHand rejects null/undefined/wrong-type inputs with TableError", () => {
  const t = () => createTable([{ id: "a", stack: 100 }, { id: "b", stack: 100 }]);
  const deck = () => shuffle(createDeck(), seededRandomInt(1));
  const cases = [null, undefined, 5, "big", true];

  test("blinds that are not an object throw TableError, not TypeError", () => {
    for (const b of cases) {
      expect(() => startHand(t(), deck(), b as unknown as Blinds)).toThrow(TableError);
    }
  });

  test("a deck that is not an array throws TableError, not TypeError", () => {
    for (const d of [...cases, {}, { length: 52 }]) {
      expect(() => startHand(t(), d as unknown as Deck, { small: 5, big: 10 })).toThrow(TableError);
    }
  });

  test("a 52-element deck of non-cards throws TableError, not TypeError", () => {
    for (const bad of [null, undefined, 7, {}, { rank: 1, suit: "hearts" }]) {
      const d = [...createDeck().slice(0, 51), bad];
      expect(() => startHand(t(), d as unknown as Deck, blinds)).toThrow(TableError);
    }
    expect(() => startHand(t(), Array(52).fill(null) as unknown as Deck, blinds)).toThrow(TableError);
  });

  test("a null or undefined table throws TableError, not TypeError", () => {
    for (const tb of [null, undefined]) {
      expect(() => startHand(tb as unknown as Table, deck(), blinds)).toThrow(TableError);
    }
  });

  test("the inputs that already threw TableError still do: {} blinds and [] deck", () => {
    expect(() => startHand(t(), deck(), {} as unknown as Blinds)).toThrow(TableError);
    expect(() => startHand(t(), [] as unknown as Deck, blinds)).toThrow(TableError);
  });

  test("valid inputs still start a hand", () => {
    expect(startHand(t(), deck(), { small: 5, big: 10 }).players).toHaveLength(2);
  });
});

describe("regression (CLB-38): startHand keeps its own copy of the blinds", () => {
  const heads = () => createTable([{ id: "a", stack: 1000 }, { id: "b", stack: 1000 }]);
  const fresh = () => shuffle(createDeck(), seededRandomInt(2));
  const act = (h: HandState, action: Parameters<typeof applyAction>[2]): HandState => {
    const p = h.players.find((x) => x.seat === h.toAct)!;
    const r = applyAction(h, p.id, action);
    if (!r.ok) throw new Error(r.reason);
    return settleHand(r.hand);
  };

  test("raising the caller's blinds mid-hand does not change the flop minimum bet", () => {
    const b = { small: 5, big: 10 };
    let h = settleHand(startHand(heads(), fresh(), b));
    b.small = 50;
    b.big = 100;
    h = act(h, { type: "call" });
    h = act(h, { type: "check" });
    expect(h.street).toBe("flop");
    expect(h.minRaise).toBe(10);
    expect(legalActions(h)).toContainEqual(expect.objectContaining({ type: "bet", min: 10 }));
    const p = h.players.find((x) => x.seat === h.toAct)!;
    const r = applyAction(h, p.id, { type: "bet", amount: 10 });
    expect(r.ok).toBe(true);
  });

  test("hand.blinds is a separate object that does not follow the caller's", () => {
    const b = { small: 5, big: 10 };
    const h = startHand(heads(), fresh(), b);
    expect(h.blinds).not.toBe(b);
    b.big = 1000;
    expect(h.blinds).toEqual({ small: 5, big: 10 });
  });

  test("a getter is read once: later values have no effect", () => {
    let reads = 0;
    const tricky = {
      small: 5,
      get big() { reads++; return reads === 1 ? 10 : 1e9; },
    } as Blinds;
    const h = startHand(heads(), fresh(), tricky);
    expect(reads).toBe(1);
    expect(h.blinds).toEqual({ small: 5, big: 10 });
    expect(h.currentBet).toBe(10);
    expect(h.minRaise).toBe(10);
    expect(h.players.map((p) => p.bet).sort((x, y) => x - y)).toEqual([5, 10]);
  });
});

describe("regression (CLB-41): blinds are capped at MAX_TABLE_CHIPS", () => {
  const heads = () => createTable([{ id: "a", stack: 1000 }, { id: "b", stack: 1000 }]);
  const fresh = () => shuffle(createDeck(), seededRandomInt(3));

  test("playtest cases: blinds above exact integer range throw TableError", () => {
    for (const b of [{ small: 2 ** 53 + 2, big: 2 ** 54 }, { small: 2 ** 60, big: 2 ** 60 }]) {
      expect(() => startHand(heads(), fresh(), b)).toThrow(TableError);
      expect(() => startHand(heads(), fresh(), b)).toThrow("16,000,000,000");
    }
  });

  test("a big blind one chip over MAX_TABLE_CHIPS is rejected, with a small blind under it too", () => {
    expect(() => startHand(heads(), fresh(), { small: 1, big: MAX_TABLE_CHIPS + 1 })).toThrow(TableError);
    expect(() => startHand(heads(), fresh(), { small: MAX_TABLE_CHIPS + 1, big: MAX_TABLE_CHIPS + 1 })).toThrow(TableError);
  });

  test("a big blind of exactly MAX_TABLE_CHIPS is accepted: everyone is all-in from the blinds", () => {
    const h = startHand(heads(), fresh(), { small: MAX_TABLE_CHIPS, big: MAX_TABLE_CHIPS });
    expect(h.blinds).toEqual({ small: MAX_TABLE_CHIPS, big: MAX_TABLE_CHIPS });
    expect(h.currentBet).toBe(MAX_TABLE_CHIPS);
    expect(Number.isSafeInteger(h.currentBet + h.minRaise)).toBe(true);
    expect(h.players.every((p) => p.stack === 0 && p.bet === 1000)).toBe(true);
  });

  test("ordinary blinds are unchanged", () => {
    const h = startHand(heads(), fresh(), { small: 5, big: 10 });
    expect(h.blinds).toEqual({ small: 5, big: 10 });
    expect(h.currentBet).toBe(10);
    expect(h.minRaise).toBe(10);
  });
});

describe("regression (CLB-39): the table's button is checked", () => {
  const four = () => ["a", "b", "c", "d"].map((id) => ({ id, stack: 100 }));
  // Built directly (not with literal) so an undefined button is not defaulted to null.
  const start = (button: unknown) => startHand({ seats: four(), button } as unknown as Table, createDeck(), { small: 5, big: 10 });

  test("button 1 moves to seat 2 (the ticket's control case)", () => {
    expect(start(1).button).toBe(2);
  });

  test("button '1' (string) throws TableError instead of skipping to seat 3", () => {
    expect(() => start("1")).toThrow(TableError);
    expect(() => start("1")).toThrow('Invalid button: "1"');
  });

  test("button '2' (string) throws TableError instead of going back to seat 1", () => {
    expect(() => start("2")).toThrow(TableError);
  });

  test.each([
    ["negative", -1],
    ["fractional", 1.5],
    ["NaN", NaN],
    ["Infinity", Infinity],
    ["-Infinity", -Infinity],
    ["out of range (4 seats)", 4],
    ["out of range (99)", 99],
    ["out of range (2**31)", 2 ** 31],
    ["undefined", undefined],
    ["boolean", true],
    ["object", {}],
  ])("%s button throws a clear TableError", (_, button) => {
    expect(() => start(button)).toThrow(TableError);
    expect(() => start(button)).toThrow("must be null or a whole number from 0 to 3");
    expect(() => start(button)).not.toThrow("No seat found");
  });

  test("assertValidTable itself rejects a bad button", () => {
    expect(() => assertValidTable(literal(four(), 99))).toThrow(TableError);
  });

  test("null and every valid index still work, and the button moves one seat", () => {
    expect(start(null).button).toBe(0);
    for (const b of [0, 1, 2, 3]) expect(start(b).button).toBe((b + 1) % 4);
  });

  test("the button may sit on an empty or busted seat", () => {
    const seats = [{ id: "a", stack: 100 }, null, { id: "c", stack: 0 }, { id: "d", stack: 100 }];
    expect(startHand(literal(seats, 1), createDeck(), blinds).button).toBe(3);
    expect(startHand(literal(seats, 2), createDeck(), blinds).button).toBe(3);
  });

  test("nextHand rejects a table with a bad button", () => {
    const t = literal(four(), 0);
    const h = foldOut(t);
    expect(() => nextHand({ ...t, button: "0" } as unknown as Table, h)).toThrow(TableError);
  });
});

describe("regression (CLB-40): startHand rejects a sparse deck with a missing card", () => {
  const t = () => createTable([{ id: "a", stack: 100 }, { id: "b", stack: 100 }]);
  const tableBlinds = { small: 5, big: 10 };

  test("51 cards with length set to 52 (an empty last slot) throws TableError", () => {
    const d = createDeck().slice(0, 51);
    d.length = 52;
    expect(51 in d).toBe(false);
    expect(() => startHand(t(), d, tableBlinds)).toThrow(TableError);
  });

  test("a full deck with its last card deleted throws TableError", () => {
    const d = [...createDeck()];
    delete d[51];
    expect(d).toHaveLength(52);
    expect(() => startHand(t(), d, tableBlinds)).toThrow(TableError);
  });

  test("a hole in the middle of the deck throws TableError", () => {
    const d = [...createDeck()];
    delete d[10];
    expect(() => startHand(t(), d, tableBlinds)).toThrow(TableError);
  });

  test("a normal shuffled deck still starts a hand", () => {
    const h = startHand(t(), shuffle(createDeck(), seededRandomInt(3)), tableBlinds);
    expect(h.players).toHaveLength(2);
  });
});

describe("regression (CLB-43): startHand deals only from its own copy of the deck", () => {
  const t = () => createTable([{ id: "a", stack: 100 }, { id: "b", stack: 100 }]);
  const tableBlinds = { small: 5, big: 10 };
  const ids = (cards: readonly Card[]) => cards.map(cardId);

  /** Invariant 8 and validity: every hole card and board card is a real card and none repeats. */
  function expectNoDuplicates(h: HandState): void {
    const shown = [...h.players.flatMap((p) => p.hole), ...h.board];
    for (const c of shown) expect(isValidCard(c)).toBe(true);
    const all = ids([...shown, ...h.deck]);
    expect(new Set(all).size).toBe(all.length);
    expect(all).toHaveLength(52);
  }

  /** Deal flop, turn and river, checking invariant 8 after each street. */
  function runToRiver(h: HandState): HandState {
    expectNoDuplicates(h);
    for (let i = 0; i < 3; i++) {
      h = dealNextStreet(h);
      expectNoDuplicates(h);
    }
    expect(h.board).toHaveLength(5);
    return h;
  }

  test("an Array subclass whose slice returns fake cards cannot deal them", () => {
    class Evil extends Array<Card> {
      override slice(s?: number, e?: number): Card[] {
        const r = Array.prototype.slice.call(this, s, e) as Card[];
        return s === 0
          ? r.map(() => ({ rank: 99, suit: "stars" }) as unknown as Card)
          : (Evil.from(r) as unknown as Card[]);
      }
    }
    const real = shuffle(createDeck(), seededRandomInt(3));
    const evil = Evil.from(real) as unknown as Deck;
    const h = startHand(t(), evil, tableBlinds);
    for (const p of h.players) {
      for (const c of p.hole) expect(c).not.toEqual({ rank: 99, suit: "stars" });
    }
    // The cards dealt are the real ones, in order, exactly as from a plain array.
    const plain = startHand(t(), real, tableBlinds);
    expect(h.players.map((p) => ids(p.hole))).toEqual(plain.players.map((p) => ids(p.hole)));
    expect(Array.isArray(h.deck) && Object.getPrototypeOf(h.deck)).toBe(Array.prototype);
    runToRiver(h);
  });

  test("an Array subclass whose slice returns the ace of spades cannot deal four aces of spades", () => {
    class Aces extends Array<Card> {
      override slice(s?: number, e?: number): Card[] {
        const r = Array.prototype.slice.call(this, s, e) as Card[];
        return s === 0 ? r.map((): Card => ({ rank: 14, suit: "spades" })) : (Aces.from(r) as unknown as Card[]);
      }
    }
    const h = startHand(t(), Aces.from(shuffle(createDeck(), seededRandomInt(3))) as unknown as Deck, tableBlinds);
    runToRiver(h);
  });

  test("the hand's cards are new objects: changing the input deck later cannot change the flop", () => {
    const input = shuffle(createDeck(), seededRandomInt(8)) as Card[];
    const h = startHand(t(), input, tableBlinds);
    const inputSet = new Set<unknown>(input);
    for (const c of [...h.deck, ...h.players.flatMap((p) => p.hole)]) expect(inputSet.has(c)).toBe(false);

    const expectedFlop = ids(dealNextStreet(h).board);
    const a = h.players.find((p) => p.id === "a")!;
    const target = a.hole[0]!;
    // Overwrite every input card that has not been dealt with a's first hole card, as code reusing the deck might.
    for (const c of input) {
      const m = c as { rank: number; suit: string };
      if (!(m.rank === target.rank && m.suit === target.suit)) {
        m.rank = target.rank;
        m.suit = target.suit;
      }
    }
    const flopped = dealNextStreet(h);
    expect(ids(flopped.board)).toEqual(expectedFlop);
    expect(ids(flopped.board)).not.toContain(cardId(target));
    runToRiver(h);
  });

  test("the hand's own cards are frozen, so they cannot be changed into a duplicate either", () => {
    const h = startHand(t(), shuffle(createDeck(), seededRandomInt(8)), tableBlinds);
    expect(Object.isFrozen(h.deck[0])).toBe(true);
    for (const p of h.players) for (const c of p.hole) expect(Object.isFrozen(c)).toBe(true);
  });

  test("a card whose rank/suit getters change after some reads cannot deal a duplicate", () => {
    const real = shuffle(createDeck(), seededRandomInt(8)) as Card[];
    // a's first hole card, taken from the same deck dealt normally.
    const plain = startHand(t(), real, tableBlinds);
    const target = plain.players.find((p) => p.id === "a")!.hole[0]!;
    const original = real[4]!;
    let reads = 0;
    const flipping = {
      get rank() { reads++; return reads <= 40 ? original.rank : target.rank; },
      get suit() { reads++; return reads <= 40 ? original.suit : target.suit; },
    } as unknown as Card;
    const deck = [...real];
    deck[4] = flipping;
    const h = startHand(t(), deck, tableBlinds);
    const end = runToRiver(h);
    expect(ids(end.board)).toEqual(ids(runToRiver(plain).board));
    // Read once each, then never again.
    expect(reads).toBe(2);
  });

  test("a getter that is invalid on its first read is rejected", () => {
    const deck = [...createDeck()];
    let reads = 0;
    deck[0] = { get rank() { reads++; return reads === 1 ? 99 : 2; }, suit: "clubs" } as unknown as Card;
    expect(() => startHand(t(), deck, tableBlinds)).toThrow(TableError);
  });
});

describe("regression (CLB-44): startHand reads each seat once and uses only what it checked", () => {
  const tableBlinds = { small: 5, big: 10 };
  const seeded = () => shuffle(createDeck(), seededRandomInt(1));

  /** A seat whose id reads "a" for the first `k` reads and "b" after (the ticket's id case). */
  function flippingId(k: number) {
    let reads = 0;
    const seat = { get id() { return reads++ < k ? "a" : "b"; }, stack: 100 };
    return { seat, reads: () => reads };
  }

  /** A seat whose stack reads 100 for the first `k` reads and `later` after (the ticket's stack case). */
  function jumpingStack(k: number, later = 1e17 + 1) {
    let reads = 0;
    const seat = { id: "a", get stack() { return reads++ < k ? 100 : later; } };
    return { seat, reads: () => reads };
  }

  /** Fold the hand out and pay it, checking chips are conserved. */
  function settle(h: HandState): HandState {
    const before = h.players.reduce((s, p) => s + p.stack + p.bet, h.pot);
    let x = settleHand(h);
    while (x.stage === "betting") {
      const p = x.players.find((q) => q.seat === x.toAct)!;
      const r = applyAction(x, p.id, { type: "fold" });
      if (!r.ok) throw new Error(r.reason);
      x = r.hand;
    }
    const done = settleShowdown(x).hand;
    expect(done.stage).toBe("complete");
    expect(done.players.reduce((s, p) => s + p.stack, 0)).toBe(before);
    return done;
  }

  test("the ticket's case: an id getter that flips to 'b' after 1 read gives players a and b, and the hand settles", () => {
    const { seat, reads } = flippingId(1);
    const h = startHand(literal([seat, { id: "b", stack: 100 }]), seeded(), tableBlinds);
    expect(reads()).toBe(1);
    expect(h.players.map((p) => [p.seat, p.id])).toEqual([[0, "a"], [1, "b"]]);
    settle(h);
  });

  test.each([1, 2, 3, 4, 5])("an id getter that flips after %i reads never gives duplicate ids", (k) => {
    const { seat, reads } = flippingId(k);
    const h = startHand(literal([seat, { id: "b", stack: 100 }]), seeded(), tableBlinds);
    expect(reads()).toBe(1);
    expect(new Set(h.players.map((p) => p.id)).size).toBe(2);
    settle(h);
  });

  test("an id that reads 'b' the first time is rejected as a duplicate", () => {
    const { seat } = flippingId(0);
    expect(() => startHand(literal([seat, { id: "b", stack: 100 }]), seeded(), tableBlinds)).toThrow(DuplicatePlayerIdError);
  });

  test("the ticket's case: a stack getter that jumps to 1e17+1 after 2 reads gives a stack of 100", () => {
    const { seat, reads } = jumpingStack(2);
    const h = startHand(literal([seat, { id: "b", stack: 100 }]), seeded(), tableBlinds);
    expect(reads()).toBe(1);
    const a = h.players.find((p) => p.id === "a")!;
    expect(a.startingStack).toBe(100);
    expect(a.stack + a.bet).toBe(100);
    settle(h);
  });

  test.each([1, 2, 3, 4, 5])("a stack getter that jumps after %i reads never puts a stack above MAX_TABLE_CHIPS", (k) => {
    const { seat, reads } = jumpingStack(k);
    const h = startHand(literal([seat, { id: "b", stack: 100 }]), seeded(), tableBlinds);
    expect(reads()).toBe(1);
    for (const p of h.players) {
      expect(p.startingStack).toBeLessThanOrEqual(MAX_TABLE_CHIPS);
      expect(Number.isSafeInteger(p.stack)).toBe(true);
    }
    expect(h.players.find((p) => p.id === "a")!.startingStack).toBe(100);
  });

  test("a stack that reads too big the first time is rejected", () => {
    const { seat } = jumpingStack(0);
    expect(() => startHand(literal([seat, { id: "b", stack: 100 }]), seeded(), tableBlinds)).toThrow(InvalidStackError);
  });

  test("seats, each seat slot and the button are read once each", () => {
    const counts = { seats: 0, slot: 0, button: 0 };
    const inner: (Seat | null)[] = [{ id: "a", stack: 100 }, null, { id: "b", stack: 100 }];
    const seats = new Proxy(inner, {
      get(target, key, receiver) {
        if (key === "0") counts.slot++;
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    const table = {
      get seats() { counts.seats++; return seats; },
      get button() { counts.button++; return counts.button === 1 ? 0 : 1; },
    } as unknown as Table;
    const h = startHand(table, seeded(), tableBlinds);
    expect(counts).toEqual({ seats: 1, slot: 1, button: 1 });
    // The button read (0) is the one used: it moves on to seat 2, and the hand records 0 as its start.
    expect(h.button).toBe(2);
    expect(h.startingButton).toBe(0);
  });

  test("ordinary bad tables still get the same errors", () => {
    expect(() => deal(literal(players(9)))).toThrow(`A table has at most ${MAX_PLAYERS} seats, got 9`);
    expect(() => deal(literal([{ id: "a", stack: 5 }, undefined]))).toThrow("Every seat must be a player or null");
    expect(() => deal({ seats: { length: 2 } } as unknown as Table)).toThrow("A table must have a seats array");
    expect(() => deal(literal([{ id: "a", stack: 5 }, { id: "a", stack: 5 }]))).toThrow(DuplicatePlayerIdError);
    expect(() => deal(literal([{ id: "a", stack: 5 }, { id: "b", stack: 2.5 }]))).toThrow(InvalidStackError);
  });
});

describe("regression (CLB-44): nextHand reads each seat once and uses only what it checked", () => {
  test("a stack getter on a seat passed to nextHand cannot break chip conservation", () => {
    const base = createTable([{ id: "a", stack: 100 }, { id: "b", stack: 100 }]);
    const done = foldOut(base);
    for (const later of [1e17 + 1, 5e15, 1_000, 0]) {
      let reads = 0;
      const a = { id: "a", get stack() { return reads++ < 1 ? 100 : later; } };
      const n = nextHand(literal([a, base.seats[1]], base.button), done);
      expect(reads).toBe(1);
      expect(n.table.seats.reduce((s, p) => s + (p ? p.stack : 0), 0)).toBe(200);
      for (const s of n.table.seats) expect(s && Object.getOwnPropertyDescriptor(s, "stack")?.get).toBeUndefined();
    }
  });

  test("an id getter on a seat passed to nextHand is read once and cannot turn the table into duplicates", () => {
    const base = createTable([{ id: "a", stack: 100 }, { id: "b", stack: 100 }]);
    const done = foldOut(base);
    let reads = 0;
    const a = { get id() { return reads++ < 1 ? "a" : "b"; }, stack: 100 };
    const n = nextHand(literal([a, base.seats[1]], base.button), done);
    expect(reads).toBe(1);
    expect(n.table.seats.map((s) => s?.id)).toEqual(["a", "b"]);
    // The next hand starts and settles normally.
    const next = foldOut(n.table);
    expect(next.players.reduce((s, p) => s + p.stack, 0)).toBe(200);
  });
});

describe("regression (CLB-45): a sparse seats array (an empty slot) is rejected like undefined", () => {
  const a = { id: "a", stack: 100 };
  const b = { id: "b", stack: 100 };
  // eslint-disable-next-line no-sparse-arrays
  const sparse = (): unknown[] => [a, , b];

  test("the slot really is empty, not undefined", () => {
    expect(1 in sparse()).toBe(false);
  });

  test("assertValidTable throws TableError 'Every seat must be a player or null' for a hole", () => {
    expect(() => assertValidTable(literal(sparse()))).toThrow(TableError);
    expect(() => assertValidTable(literal(sparse()))).toThrow("Every seat must be a player or null");
  });

  test("a hole made with delete is rejected too", () => {
    const s: unknown[] = [a, null, b];
    delete s[1];
    expect(() => assertValidTable(literal(s))).toThrow("Every seat must be a player or null");
  });

  test("a hole gives the 'player or null' error, not a player-count error", () => {
    // Only one real player: the hole must still be reported as a bad seat.
    // eslint-disable-next-line no-sparse-arrays
    expect(() => assertValidTable(literal([a, , null]))).toThrow("Every seat must be a player or null");
  });

  test("original repro: startHand with a sparse seats array throws TableError and deals nothing", () => {
    const run = () => startHand(literal(sparse()), shuffle(createDeck(), seededRandomInt(1)), { small: 5, big: 10 });
    expect(run).toThrow(TableError);
    expect(run).toThrow("Every seat must be a player or null");
  });

  test("the same slot set to undefined is still rejected the same way", () => {
    expect(() => assertValidTable(literal([a, undefined, b]))).toThrow("Every seat must be a player or null");
  });

  test("null in that slot is still accepted", () => {
    expect(() => assertValidTable(literal([a, null, b]))).not.toThrow();
  });
});

describe("regression (CLB-48): each seat is read once, then only the validated copy is used", () => {
  /** A seat whose `key` answers `first` on the first read and `later` on every read after that. */
  const flipping = (key: "id" | "stack", first: unknown, later: unknown, other: unknown): Seat => {
    let n = 0;
    const value = () => (n++ === 0 ? first : later);
    return (key === "stack"
      ? { id: other, get stack() { return value(); } }
      : { get id() { return value(); }, stack: other }) as unknown as Seat;
  };
  /** The same, but through a Proxy over a plain object. */
  const flippingProxy = (key: "id" | "stack", first: unknown, later: unknown, other: unknown): Seat => {
    let n = 0;
    const target = key === "stack" ? { id: other, stack: first } : { id: first, stack: other };
    return new Proxy(target, {
      get: (t, k) => (k === key ? (n++ === 0 ? first : later) : Reflect.get(t, k)),
    }) as unknown as Seat;
  };
  const b = { id: "b", stack: 100 };

  test("original repro: a stack getter answering 100 then -50 gives a table of 100, which assertValidTable accepts", () => {
    const t = createTable([flipping("stack", 100, -50, "a"), b]);
    expect(t.seats).toEqual([{ id: "a", stack: 100 }, { id: "b", stack: 100 }]);
    expect(Object.getPrototypeOf(t.seats[0])).toBe(Object.prototype);
    expect(() => assertValidTable(t)).not.toThrow();
    expect(() => startHand(t, createDeck(), blinds)).not.toThrow();
  });

  for (const make of [flipping, flippingProxy]) {
    const how = make === flipping ? "getter" : "Proxy";
    for (const later of [-50, 1.5, 1e300, "lots"]) {
      test(`createTable with a stack ${how} answering 100 then ${String(later)} returns stack 100 and a valid table`, () => {
        const t = createTable([make("stack", 100, later, "a"), b]);
        expect(t.seats).toEqual([{ id: "a", stack: 100 }, { id: "b", stack: 100 }]);
        expect(() => assertValidTable(t)).not.toThrow();
      });
      test(`createTable with a stack ${how} answering ${String(later)} first throws InvalidStackError`, () => {
        expect(() => createTable([make("stack", later, 100, "a"), b])).toThrow(InvalidStackError);
      });
    }

    test(`createTable with an id ${how} answering "x" then "b" returns ids x and b, not two b's`, () => {
      const t = createTable([make("id", "x", "b", 100), b]);
      expect(t.seats).toEqual([{ id: "x", stack: 100 }, { id: "b", stack: 100 }]);
      expect(() => assertValidTable(t)).not.toThrow();
    });

    test(`createTable with an id ${how} answering "b" first throws DuplicatePlayerIdError`, () => {
      expect(() => createTable([make("id", "b", "x", 100), b])).toThrow(DuplicatePlayerIdError);
    });

    test(`assertValidTable judges the first read of a stack ${how}`, () => {
      expect(() => assertValidTable(literal([make("stack", 100, -50, "a"), b]))).not.toThrow();
      expect(() => assertValidTable(literal([make("stack", -50, 100, "a"), b]))).toThrow(InvalidStackError);
    });
  }

  test("createTable now rejects a hole in a sparse seats array (it used to keep the hole)", () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [{ id: "a", stack: 100 }, , { id: "b", stack: 100 }] as unknown as Seat[];
    expect(() => createTable(sparse)).toThrow("Every seat must be a player or null");
  });
});
