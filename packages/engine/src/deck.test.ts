import { randomInt as cryptoRandomInt } from "node:crypto";
import { describe, expect, test } from "vitest";
import {
  cardId,
  createDeck,
  deal,
  DuplicateCardError,
  EmptyDeckError,
  InvalidCardError,
  InvalidDeckError,
  InvalidRandomError,
  InvalidSeedError,
  isValidSeed,
  MAX_SEED,
  seededRandomInt,
  shuffle,
  type Deck,
  type RandomInt,
} from "./index";

const ids = (cards: readonly { rank: number; suit: string }[]) =>
  cards.map((c) => cardId(c as never));

describe("cards", () => {
  test("a card has a rank and suit and a short id", () => {
    expect(cardId({ rank: 14, suit: "spades" })).toBe("As");
    expect(cardId({ rank: 10, suit: "diamonds" })).toBe("Td");
  });
});

describe("deck", () => {
  test("has exactly 52 unique cards", () => {
    const deck = createDeck();
    expect(deck).toHaveLength(52);
    expect(new Set(ids(deck)).size).toBe(52);
  });
});

describe("shuffle", () => {
  test("same seed gives the same order", () => {
    expect(ids(shuffle(createDeck(), seededRandomInt(42)))).toEqual(ids(shuffle(createDeck(), seededRandomInt(42))));
  });
  test("different seeds give different orders", () => {
    const seen = new Set([1, 2, 3, 4, 5].map((s) => ids(shuffle(createDeck(), seededRandomInt(s))).join()));
    expect(seen.size).toBe(5);
  });
  test("keeps all 52 unique cards and does not modify the input", () => {
    const deck = createDeck();
    const before = ids(deck);
    const shuffled = shuffle(deck, seededRandomInt(7));
    expect(ids(deck)).toEqual(before);
    expect([...ids(shuffled)].sort()).toEqual([...before].sort());
    expect(ids(shuffled)).not.toEqual(before);
  });
});

describe("deal", () => {
  test("removes cards from the deck and never deals a card twice", () => {
    let deck = shuffle(createDeck(), seededRandomInt(99));
    const dealt: string[] = [];
    for (let i = 0; i < 13; i++) {
      const r = deal(deck, 4);
      expect(r.deck).toHaveLength(deck.length - 4);
      dealt.push(...ids(r.cards));
      deck = r.deck;
    }
    expect(dealt).toHaveLength(52);
    expect(new Set(dealt).size).toBe(52);
    expect(deck).toHaveLength(0);
  });
  test("deals from the top and leaves the input deck unchanged", () => {
    const deck = createDeck();
    const r = deal(deck, 2);
    expect(ids(r.cards)).toEqual(ids(deck.slice(0, 2)));
    expect(deck).toHaveLength(52);
  });
  test("defaults to one card", () => {
    expect(deal(createDeck()).cards).toHaveLength(1);
  });
  test("dealing from an empty deck throws a clear error", () => {
    const empty = deal(createDeck(), 52).deck;
    expect(() => deal(empty)).toThrow(EmptyDeckError);
    expect(() => deal(empty)).toThrow(/only 0 left/);
  });
  test("dealing more than remains throws and deals nothing", () => {
    expect(() => deal(createDeck().slice(0, 3), 5)).toThrow(EmptyDeckError);
  });
  test("rejects invalid counts", () => {
    expect(() => deal(createDeck(), -1)).toThrow(RangeError);
    expect(() => deal(createDeck(), 1.5)).toThrow(RangeError);
  });
});

describe("validation", () => {
  const bad = [
    ["rank 15", { rank: 15, suit: "clubs" }],
    ["rank 1", { rank: 1, suit: "clubs" }],
    ["fractional rank", { rank: 2.5, suit: "clubs" }],
    ["string rank", { rank: "2", suit: "clubs" }],
    ["made-up suit", { rank: 5, suit: "a" }],
    ["null", null],
  ] as const;
  for (const [name, card] of bad) {
    test(`rejects ${name} in shuffle and deal`, () => {
      const deck = [...createDeck().slice(1), card as never];
      expect(() => shuffle(deck, seededRandomInt(1))).toThrow(InvalidCardError);
      expect(() => deal(deck, 1)).toThrow(InvalidCardError);
    });
  }
  test("rejects duplicate or missing cards when shuffling", () => {
    const full = createDeck();
    expect(() => shuffle([...full.slice(1), full[1]!], seededRandomInt(1))).toThrow(DuplicateCardError);
    expect(() => shuffle(full.slice(1), seededRandomInt(1))).toThrow(InvalidDeckError);
    expect(() => shuffle([...full, full[0]!], seededRandomInt(1))).toThrow(DuplicateCardError);
  });
  test("deal rejects a deck with duplicates", () => {
    const c = createDeck()[0]!;
    expect(() => deal([c, c], 1)).toThrow(DuplicateCardError);
  });
  test("rejects invalid seeds", () => {
    for (const seed of [NaN, Infinity, -Infinity, 1.5, "1" as never]) {
      expect(() => shuffle(createDeck(), seededRandomInt(seed))).toThrow(InvalidSeedError);
    }
  });
});

describe("seededRandomInt seed range (CLB-20, test generator only)", () => {
  const order = (seed: number) => ids(shuffle(createDeck(), seededRandomInt(seed))).join();

  test("MAX_SEED is 2^32 - 1", () => {
    expect(MAX_SEED).toBe(4_294_967_295);
    expect(MAX_SEED).toBe(2 ** 32 - 1);
  });

  test("playtest: 1 + 2^32 is rejected instead of aliasing seed 1", () => {
    expect(() => shuffle(createDeck(), seededRandomInt(1 + 2 ** 32))).toThrow(InvalidSeedError);
    expect(() => shuffle(createDeck(), seededRandomInt(1))).not.toThrow();
  });

  test("playtest: 1.5 is rejected instead of aliasing seed 1", () => {
    expect(() => shuffle(createDeck(), seededRandomInt(1.5))).toThrow(InvalidSeedError);
  });

  test("playtest: NaN is rejected instead of aliasing seed 0", () => {
    expect(() => shuffle(createDeck(), seededRandomInt(NaN))).toThrow(InvalidSeedError);
  });

  test("playtest: Infinity and -Infinity are rejected", () => {
    expect(() => shuffle(createDeck(), seededRandomInt(Infinity))).toThrow(InvalidSeedError);
    expect(() => shuffle(createDeck(), seededRandomInt(-Infinity))).toThrow(InvalidSeedError);
  });

  test("playtest: the string 'abc' is rejected", () => {
    expect(() => shuffle(createDeck(), seededRandomInt("abc" as never))).toThrow(InvalidSeedError);
  });

  test("playtest: -1 is rejected instead of aliasing 2^32 - 1", () => {
    expect(() => shuffle(createDeck(), seededRandomInt(-1))).toThrow(InvalidSeedError);
    expect(() => shuffle(createDeck(), seededRandomInt(MAX_SEED))).not.toThrow();
  });

  test.each([
    ["a negative number", -3],
    ["-0.5", -0.5],
    ["2^32", 2 ** 32],
    ["MAX_SAFE_INTEGER", Number.MAX_SAFE_INTEGER],
    ["a huge timestamp-like value", 1_732_700_000_000],
    ["a numeric string", "1"],
    ["a bigint", 1n],
    ["null", null],
    ["undefined", undefined],
    ["an object", {}],
    ["a boxed number", new Number(1)],
    ["true", true],
  ])("rejects %s", (_name, seed) => {
    expect(() => shuffle(createDeck(), seededRandomInt(seed as never))).toThrow(InvalidSeedError);
    expect(isValidSeed(seed)).toBe(false);
  });

  test("the error is typed, names itself and carries the rejected seed", () => {
    let caught: unknown;
    try {
      shuffle(createDeck(), seededRandomInt(-1));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(InvalidSeedError);
    expect(caught).toBeInstanceOf(Error);
    const err = caught as InvalidSeedError;
    expect(err.name).toBe("InvalidSeedError");
    expect(err.seed).toBe(-1);
    expect(err.message).toBe("Invalid seed: -1 (must be a whole number from 0 to 4294967295)");
  });

  test("the seed is checked when the generator is created, before any shuffle", () => {
    expect(() => seededRandomInt(-1)).toThrow(InvalidSeedError);
    expect(() => seededRandomInt(MAX_SEED + 1)).toThrow(InvalidSeedError);
  });

  test("accepts the edges 0 and 4,294,967,295", () => {
    for (const seed of [0, 1, MAX_SEED - 1, MAX_SEED]) {
      expect(isValidSeed(seed)).toBe(true);
      const shuffled = shuffle(createDeck(), seededRandomInt(seed));
      expect(new Set(ids(shuffled)).size).toBe(52);
    }
  });

  test("-0 is accepted and is the same seed as 0", () => {
    expect(isValidSeed(-0)).toBe(true);
    expect(order(-0)).toBe(order(0));
  });

  test("every accepted seed gives its own deck: edges and neighbours are all distinct", () => {
    const seeds = [0, 1, 2, 0x7fffffff, 0x80000000, MAX_SEED - 2, MAX_SEED - 1, MAX_SEED];
    const orders = seeds.map(order);
    expect(new Set(orders).size).toBe(seeds.length);
  });

  test("every accepted seed gives its own deck: a sweep of 2,000 seeds across the range has no repeats", () => {
    const seen = new Set<string>();
    const step = Math.floor(MAX_SEED / 1000);
    const seeds: number[] = [];
    for (let i = 0; i < 1000; i++) seeds.push(i, i * step + 1000);
    for (const seed of seeds) seen.add(order(seed));
    expect(seen.size).toBe(new Set(seeds).size);
  });
});

describe("shuffle takes a random-number function (CLB-28)", () => {
  // The CLB-18 api-abuser attack: 4 players, the attacker (seat 0) sees their own hole cards
  // (deck positions 0 and 4) and the flop (positions 8, 9, 10), then searches seeds for a deck
  // that matches. With a 32-bit seed the whole space is searchable; here we search a window
  // around the secret seed so the test stays fast.
  const players = 4;
  const visible = [0, players, 2 * players, 2 * players + 1, 2 * players + 2];
  const secretSeed = 3_000_000_123;
  const window = 20_000;

  /** Every seed in [from, to) whose deck matches the visible cards, with its full deck. */
  function bruteForce(real: Deck, from: number, to: number): Deck[] {
    const want = visible.map((i) => cardId(real[i]!));
    const fresh = createDeck();
    const hits: Deck[] = [];
    for (let seed = from; seed < to; seed++) {
      const d = shuffle(fresh, seededRandomInt(seed));
      if (visible.every((pos, k) => cardId(d[pos]!) === want[k])) hits.push(d);
    }
    return hits;
  }

  test("repro: a seeded deck is recovered from one player's hole cards and the flop", () => {
    const real = shuffle(createDeck(), seededRandomInt(secretSeed));
    const hits = bruteForce(real, secretSeed - window / 2, secretSeed + window / 2);
    expect(hits).toHaveLength(1);
    // The recovered deck is the whole real order: every opponent's cards, turn and river.
    expect(ids(hits[0]!)).toEqual(ids(real));
  });

  test("fixed: a deck shuffled with crypto.randomInt is not found by the same seed search", () => {
    const real = shuffle(createDeck(), cryptoRandomInt);
    expect(new Set(ids(real)).size).toBe(52);
    const hits = bruteForce(real, secretSeed - window / 2, secretSeed + window / 2);
    expect(hits.filter((d) => ids(d).join() === ids(real).join())).toHaveLength(0);
  });

  test("the server path works: crypto.randomInt and a wrapper both give full, varied decks", () => {
    const server: RandomInt = (n) => cryptoRandomInt(n);
    const orders = new Set<string>();
    for (let i = 0; i < 20; i++) {
      for (const rng of [cryptoRandomInt, server]) {
        const d = shuffle(createDeck(), rng);
        expect([...ids(d)].sort()).toEqual([...ids(createDeck())].sort());
        orders.add(ids(d).join());
      }
    }
    expect(orders.size).toBe(40);
  });

  test("no seed is involved: shuffle asks for exactly one draw per Fisher-Yates step, n = 52 down to 2", () => {
    const asked: number[] = [];
    shuffle(createDeck(), (n) => {
      asked.push(n);
      return 0;
    });
    expect(asked).toEqual(Array.from({ length: 51 }, (_, k) => 52 - k));
  });

  test("the order is fully decided by the values passed in", () => {
    // Always drawing the top index (i) leaves the deck in place; always drawing 0 is a fixed rotation.
    expect(ids(shuffle(createDeck(), (n) => n - 1))).toEqual(ids(createDeck()));
    const a = shuffle(createDeck(), () => 0);
    const b = shuffle(createDeck(), () => 0);
    expect(ids(a)).toEqual(ids(b));
    expect(ids(a)).not.toEqual(ids(createDeck()));
  });

  test("seededRandomInt keeps replays: same seed, same order; and gives values in 0..n-1", () => {
    expect(ids(shuffle(createDeck(), seededRandomInt(5)))).toEqual(ids(shuffle(createDeck(), seededRandomInt(5))));
    const r = seededRandomInt(123);
    for (let i = 0; i < 1000; i++) {
      const n = 1 + (i % 52);
      const v = r(n);
      expect(Number.isInteger(v) && v >= 0 && v < n).toBe(true);
    }
  });

  test.each([
    ["a number (an old-style seed)", 42],
    ["undefined", undefined],
    ["null", null],
    ["a string", "crypto"],
    ["an object", {}],
  ])("rejects %s instead of a function", (_name, rng) => {
    expect(() => shuffle(createDeck(), rng as never)).toThrow(InvalidRandomError);
  });

  test.each([
    ["-1", -1],
    ["n (one past the end)", "n"],
    ["a fraction", 0.5],
    ["NaN", NaN],
    ["Infinity", Infinity],
    ["a numeric string", "0"],
    ["a bigint", 0n],
    ["undefined", undefined],
    ["a float in [0, 1) like Math.random", "random"],
  ])("rejects a random source that returns %s", (_name, value) => {
    const rng = (n: number) => (value === "n" ? n : value === "random" ? 0.37 : value) as number;
    expect(() => shuffle(createDeck(), rng)).toThrow(InvalidRandomError);
  });

  test("the error is typed and carries the bad value", () => {
    let caught: unknown;
    try {
      shuffle(createDeck(), () => 52);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(InvalidRandomError);
    const err = caught as InvalidRandomError;
    expect(err.name).toBe("InvalidRandomError");
    expect(err.value).toBe(52);
    expect(err.message).toBe("Invalid random source: randomInt(52) returned 52, expected a whole number from 0 to 51");
  });

  test("the random source is checked before the deck, and the deck before any draw", () => {
    expect(() => shuffle([], 1 as never)).toThrow(InvalidRandomError);
    let calls = 0;
    expect(() => shuffle([], () => calls++)).toThrow(InvalidDeckError);
    expect(calls).toBe(0);
  });
});
