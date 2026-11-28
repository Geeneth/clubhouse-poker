import { assertValidCards, RANKS, SUITS, type Card } from "./cards";

/** A deck is an ordered, read-only list of cards. The next card to deal is at index 0. */
export type Deck = readonly Card[];

export class EmptyDeckError extends Error {
  constructor(requested: number, remaining: number) {
    super(`Cannot deal ${requested} card(s): only ${remaining} left in the deck`);
    this.name = "EmptyDeckError";
  }
}

/** A fresh, ordered 52-card deck. */
export function createDeck(): Deck {
  return SUITS.flatMap((suit) => RANKS.map((rank): Card => ({ rank, suit })));
}

export class InvalidDeckError extends Error {
  constructor(reason: string) {
    super(`Invalid deck: ${reason}`);
    this.name = "InvalidDeckError";
  }
}

/**
 * A source of randomness for the shuffle: given n, returns a whole number from 0 to n-1.
 * Same shape as Node's `crypto.randomInt(n)`. Live games pass a CSPRNG such as
 * `crypto.randomInt`, so there is no small seed to search. Tests and replays pass
 * `seededRandomInt(seed)`. The engine never creates randomness itself (invariant 29).
 */
export type RandomInt = (n: number) => number;

/**
 * The largest seed `seededRandomInt` accepts: seeds are whole numbers in the 32-bit range 0..2^32-1.
 * This range (from CLB-20) applies only to the seeded test/replay generator. It is far too small
 * to keep a live deck secret, so live games must not use it (CLB-28).
 */
export const MAX_SEED = 4_294_967_295;

export class InvalidSeedError extends Error {
  readonly seed: unknown;
  constructor(seed: unknown) {
    super(`Invalid seed: ${String(seed)} (must be a whole number from 0 to ${MAX_SEED})`);
    this.name = "InvalidSeedError";
    this.seed = seed;
  }
}

/** True for a whole number from 0 to MAX_SEED. Every such seed maps to its own PRNG state. */
export function isValidSeed(seed: unknown): seed is number {
  return typeof seed === "number" && Number.isInteger(seed) && seed >= 0 && seed <= MAX_SEED;
}

/** Thrown when the shuffle's random source is not a function or returns a value outside 0..n-1. */
export class InvalidRandomError extends Error {
  readonly value: unknown;
  constructor(reason: string, value: unknown) {
    super(`Invalid random source: ${reason}`);
    this.name = "InvalidRandomError";
    this.value = value;
  }
}

/** mulberry32: small deterministic PRNG. Returns floats in [0, 1). */
function mulberry32(seed: number): () => number {
  // Callers validate the seed first, so this is the identity: no two valid seeds alias.
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A seeded, repeatable RandomInt for tests and replays only (mulberry32, 32 bits of state).
 * The seed must be a whole number from 0 to MAX_SEED; anything else throws InvalidSeedError.
 * Never use it for live games: with only 2^32 states, a player can recover the deck (CLB-28).
 */
export function seededRandomInt(seed: number): RandomInt {
  if (!isValidSeed(seed)) throw new InvalidSeedError(seed);
  const rand = mulberry32(seed);
  return (n) => Math.floor(rand() * n);
}

/**
 * Fisher-Yates shuffle using the given random source. Does not modify the input.
 * The same random sequence always gives the same order. `randomInt` must be a function, and
 * every value it returns for n must be a whole number from 0 to n-1; otherwise this throws
 * InvalidRandomError.
 */
export function shuffle(deck: Deck, randomInt: RandomInt): Deck {
  if (typeof randomInt !== "function") {
    throw new InvalidRandomError(`expected a function (n) => 0..n-1, got ${typeof randomInt}`, randomInt);
  }
  assertValidCards(deck);
  if (deck.length !== 52) {
    throw new InvalidDeckError(`a deck to shuffle needs all 52 cards, got ${deck.length}`);
  }
  const cards = [...deck];
  for (let i = cards.length - 1; i > 0; i--) {
    const j: unknown = randomInt(i + 1);
    if (typeof j !== "number" || !Number.isInteger(j) || j < 0 || j > i) {
      throw new InvalidRandomError(`randomInt(${i + 1}) returned ${String(j)}, expected a whole number from 0 to ${i}`, j);
    }
    [cards[i], cards[j]] = [cards[j]!, cards[i]!];
  }
  return cards;
}

/** Deal `count` cards off the top. Returns the cards and the remaining deck; the input is unchanged. */
export function deal(deck: Deck, count = 1): { cards: Card[]; deck: Deck } {
  if (!Number.isInteger(count) || count < 0) {
    throw new RangeError(`Cannot deal ${count} cards`);
  }
  assertValidCards(deck);
  if (count > deck.length) throw new EmptyDeckError(count, deck.length);
  return { cards: deck.slice(0, count), deck: deck.slice(count) };
}
