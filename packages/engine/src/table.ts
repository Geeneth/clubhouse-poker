import { cardId, isValidCard, type Card } from "./cards";
import { deal, type Deck } from "./deck";

export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 8;
/** Largest stack the engine accepts. 8 players at the cap stay far inside exact integer range. */
export const MAX_STACK = 1_000_000_000;
/**
 * Most chips a table can ever hold: every seat at MAX_STACK plus one rebuy each (also at most MAX_STACK).
 * Stacks given to startHand (after play) may exceed MAX_STACK, but no stack and no table total may exceed this.
 */
export const MAX_TABLE_CHIPS = MAX_PLAYERS * MAX_STACK * 2;

export class TableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TableError";
  }
}

const fmt = (n: number) => n.toLocaleString("en-US");

/** Longest player id the engine accepts. The server generates ids with crypto.randomUUID() (36 characters). */
export const MAX_PLAYER_ID_LENGTH = 64;

/** True if `id` is a player id the engine accepts: a string of 1 to MAX_PLAYER_ID_LENGTH characters. */
export const isValidPlayerId = (id: unknown): id is string =>
  typeof id === "string" && id.length >= 1 && id.length <= MAX_PLAYER_ID_LENGTH;

const describeId = (id: unknown): string => {
  if (typeof id === "string") return id.length > MAX_PLAYER_ID_LENGTH ? `a ${id.length}-character string` : JSON.stringify(id);
  if (typeof id === "bigint") return `bigint ${String(id)}`;
  if (id === null) return "null";
  if (typeof id === "object") return Array.isArray(id) ? "an array" : "an object";
  if (typeof id === "symbol" || typeof id === "function") return `a ${typeof id}`;
  return `${typeof id} ${String(id)}`;
};

/** A player id given to the engine is not a string of 1 to MAX_PLAYER_ID_LENGTH characters. */
export class InvalidPlayerIdError extends TableError {
  readonly value: unknown;
  constructor(id: unknown, message?: string) {
    super(message ?? `Invalid player id: ${describeId(id)} (must be a string of 1 to ${MAX_PLAYER_ID_LENGTH} characters)`);
    this.name = "InvalidPlayerIdError";
    this.value = id;
  }
}

/** The same player id appears more than once at one table. */
export class DuplicatePlayerIdError extends InvalidPlayerIdError {
  constructor(id: string) {
    super(id, `Player ids must be unique at a table: ${JSON.stringify(id)} appears more than once`);
    this.name = "DuplicatePlayerIdError";
  }
}

/** Throw InvalidPlayerIdError unless `id` is a valid player id. */
export function assertValidPlayerId(id: unknown): asserts id is string {
  if (!isValidPlayerId(id)) throw new InvalidPlayerIdError(id);
}

/**
 * Throw unless every id is valid (InvalidPlayerIdError) and no id appears twice (DuplicatePlayerIdError).
 * Since ids must be strings, 1 and "1" can never both be seated.
 */
export function assertValidPlayerIds(ids: Iterable<unknown>): void {
  const seen = new Set<string>();
  for (const id of ids) {
    assertValidPlayerId(id);
    if (seen.has(id)) throw new DuplicatePlayerIdError(id);
    seen.add(id);
  }
}

/**
 * A stack given to the engine is invalid: at createTable it must be a whole number from 1 to MAX_STACK;
 * in a table passed to startHand it must be a whole number from 0 (busted) to MAX_TABLE_CHIPS.
 */
export class InvalidStackError extends TableError {
  readonly value: unknown;
  constructor(id: string, stack: unknown, rule = `a whole number from 1 to ${fmt(MAX_STACK)}`) {
    super(`Invalid stack for ${id}: ${String(stack)} (must be ${rule})`);
    this.name = "InvalidStackError";
    this.value = stack;
  }
}

/** True if `n` is a stack the engine accepts as input: a whole number from 1 to MAX_STACK. */
export const isValidStack = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= MAX_STACK;

/** True if `n` is a stack a table may hold after play: a whole number from 0 (busted) to MAX_TABLE_CHIPS. */
const isInPlayStack = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= MAX_TABLE_CHIPS;

/**
 * Check a table handed to startHand or nextHand. Tables can be built outside createTable (for the
 * next hand, a rebuy or a new player), so everything createTable checks is checked again here:
 * at most MAX_PLAYERS seats and 2 to 8 seated players (TableError), valid and unique ids
 * (InvalidPlayerIdError / DuplicatePlayerIdError), and stacks that are whole numbers from 0 (busted)
 * to MAX_TABLE_CHIPS with a table total of at most MAX_TABLE_CHIPS (InvalidStackError), so chip
 * arithmetic stays exact. Unlike createTable, a stack of 0 (busted) is allowed. The button must be
 * null or a whole number from 0 to seats.length - 1 (TableError, CLB-39); it may sit on an empty or
 * busted seat (a player can leave between hands), and nextButton moves it on from there.
 */
export function assertValidTable(table: Table): void {
  if (typeof table !== "object" || table === null || !Array.isArray(table.seats)) {
    throw new TableError("A table must have a seats array");
  }
  if (table.seats.length > MAX_PLAYERS) {
    throw new TableError(`A table has at most ${MAX_PLAYERS} seats, got ${table.seats.length}`);
  }
  // A plain index loop, not filter/forEach: those skip empty slots in a sparse array, so a hole
  // would never be checked. A hole reads as undefined and is rejected like undefined.
  const seated: Seat[] = [];
  for (let i = 0; i < table.seats.length; i++) {
    const s: unknown = table.seats[i];
    if (s === null) continue;
    if (typeof s !== "object") throw new TableError("Every seat must be a player or null");
    seated.push(s as Seat);
  }
  if (seated.length < MIN_PLAYERS || seated.length > MAX_PLAYERS) {
    throw new TableError(`A table needs ${MIN_PLAYERS} to ${MAX_PLAYERS} players, got ${seated.length}`);
  }
  assertValidPlayerIds(seated.map((s) => s.id));
  let total = 0;
  for (const s of seated) {
    if (!isInPlayStack(s.stack)) {
      throw new InvalidStackError(s.id, s.stack, `a whole number from 0 to ${fmt(MAX_TABLE_CHIPS)}`);
    }
    total += s.stack;
  }
  if (total > MAX_TABLE_CHIPS) {
    throw new InvalidStackError("the table", total, `a total of at most ${fmt(MAX_TABLE_CHIPS)} chips`);
  }
  const b: unknown = table.button;
  if (b !== null && !(typeof b === "number" && Number.isInteger(b) && b >= 0 && b < table.seats.length)) {
    const shown = typeof b === "string" ? JSON.stringify(b) : String(b);
    throw new TableError(
      `Invalid button: ${shown} (must be null or a whole number from 0 to ${table.seats.length - 1}, the last seat index)`,
    );
  }
}

/**
 * Read a table handed to the engine exactly once into the engine's own plain copy: `seats` and
 * `seats.length` once, each seat slot once, and each seat's `id` and `stack` once into a new
 * { id, stack } object; `button` once. No method of the caller's arrays or objects is called, so a
 * getter, Proxy or later change cannot make what is used differ from what was checked (CLB-44,
 * invariants 1 and 3). Only the shape needed to read safely is checked here (a seats array of at most
 * MAX_PLAYERS slots); the copy must then be checked with assertValidTable and used from then on
 * instead of the caller's table. Values that are not objects (undefined, numbers, ...) are copied
 * as they are, so assertValidTable rejects them with its usual message; empty slots stay empty.
 */
export function snapshotTable(table: Table): Table {
  if (typeof table !== "object" || table === null) throw new TableError("A table must have a seats array");
  const seats: unknown = table.seats;
  const button: unknown = table.button;
  if (!Array.isArray(seats)) throw new TableError("A table must have a seats array");
  const length: unknown = seats.length;
  if (typeof length !== "number" || !Number.isInteger(length) || length < 0) {
    throw new TableError("A table must have a seats array");
  }
  if (length > MAX_PLAYERS) throw new TableError(`A table has at most ${MAX_PLAYERS} seats, got ${length}`);
  const copy: (Seat | null)[] = new Array<Seat | null>(length);
  for (let i = 0; i < length; i++) {
    const s: unknown = seats[i];
    // An empty slot stays empty (CLB-45 decides how empty slots are treated).
    if (s === undefined && !(i in seats)) continue;
    if (typeof s === "object" && s !== null) {
      const { id, stack } = s as { id?: unknown; stack?: unknown };
      copy[i] = { id, stack } as Seat;
    } else {
      copy[i] = s as Seat | null;
    }
  }
  return { seats: copy, button: button as number | null };
}

/** A seated player. A stack of 0 means busted. */
export interface Seat {
  readonly id: string;
  readonly stack: number;
}

/**
 * A table: seat index -> player (or null for an empty seat), plus the dealer button.
 * `button` is null until the first hand is started.
 */
export interface Table {
  readonly seats: readonly (Seat | null)[];
  readonly button: number | null;
}

export interface Blinds {
  readonly small: number;
  readonly big: number;
}

export type Street = "preflop" | "flop" | "turn" | "river";

export interface HandSeat {
  readonly seat: number;
  readonly id: string;
  /** Chips behind (not yet bet). */
  readonly stack: number;
  /**
   * The player's table stack when the hand started, before blinds. Never changes during the hand;
   * nextHand uses it to check the hand was started from the table it is given (CLB-35).
   */
  readonly startingStack: number;
  /** Chips bet on the current street. */
  readonly bet: number;
  readonly status: "active" | "allIn" | "folded";
  /** Total chips put in over the whole hand (all streets, blinds included). CLB-17 builds pots from this. */
  readonly contributed: number;
  /**
   * True if this player may still raise: they have not acted yet this street, or since they last acted
   * they face at least a full raise (one full raise, or short all-ins that add up to one, CLB-42).
   */
  readonly raiseOpen: boolean;
  readonly hole: readonly [Card, Card];
}

export interface HandState {
  readonly street: Street;
  readonly button: number;
  /**
   * The table's button when the hand started (null if it was the table's first hand). Never changes
   * during the hand; with each player's startingStack, nextHand uses it to check the hand was started
   * from the table it is given (CLB-35).
   */
  readonly startingButton: number | null;
  readonly smallBlindSeat: number;
  readonly bigBlindSeat: number;
  readonly blinds: Blinds;
  /** Players dealt into the hand, in seat order. */
  readonly players: readonly HandSeat[];
  readonly board: readonly Card[];
  /** Chips swept in from earlier streets (betting rounds, CLB-16, move bets here). */
  readonly pot: number;
  /** "betting" while play continues, "showdown" after the river betting, "fold" when all but one folded, "complete" once pots are paid out. */
  readonly stage: "betting" | "showdown" | "fold" | "complete";
  /** The highest bet on the current street. */
  readonly currentBet: number;
  /** Size of the last full raise (at least the big blind): the minimum raise increment. */
  readonly minRaise: number;
  /** Seat that acts next, or null if nobody can act (everyone is all-in). */
  readonly toAct: number | null;
  /** The undealt cards. Never to be sent to clients. */
  readonly deck: Deck;
}

const isChips = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;

/**
 * Create a table. Needs 2 to 8 seated players with unique, valid ids (strings of 1 to
 * MAX_PLAYER_ID_LENGTH characters, otherwise InvalidPlayerIdError / DuplicatePlayerIdError) and stacks that are whole numbers
 * from 1 to MAX_STACK (otherwise InvalidStackError). Stacks reach 0 only through play (busting).
 */
export function createTable(input: readonly (Seat | null)[]): Table {
  // Read each seat once into our own copy and check and return only that copy (CLB-48).
  const { seats } = snapshotTable({ seats: input, button: null } as Table);
  for (let i = 0; i < seats.length; i++) {
    const s: unknown = seats[i];
    // A hole in a sparse array reads as undefined and is rejected like undefined (CLB-45).
    if (s !== null && typeof s !== "object") throw new TableError("Every seat must be a player or null");
  }
  const seated = seats.filter((s): s is Seat => s !== null);
  if (seated.length < MIN_PLAYERS || seated.length > MAX_PLAYERS) {
    throw new TableError(`A table needs ${MIN_PLAYERS} to ${MAX_PLAYERS} players, got ${seated.length}`);
  }
  assertValidPlayerIds(seated.map((s) => s.id));
  for (const s of seated) {
    if (!isValidStack(s.stack)) throw new InvalidStackError(s.id, s.stack);
  }
  // snapshotTable already copied each seat as { id, stack }, so prototype fields survive (CLB-47).
  return { seats, button: null };
}

/** Seats that can be dealt in: occupied and not busted. */
function activeSeats(table: Table): number[] {
  const out: number[] = [];
  table.seats.forEach((s, i) => {
    if (s && s.stack > 0) out.push(i);
  });
  return out;
}

/** First seat clockwise after `from` that is in `candidates`. */
function nextIn(candidates: readonly number[], from: number, seatCount: number): number {
  for (let step = 1; step <= seatCount; step++) {
    const seat = (from + step) % seatCount;
    if (candidates.includes(seat)) return seat;
  }
  throw new TableError("No seat found");
}

/**
 * Where the button goes for the next hand: one seat clockwise, skipping empty and busted seats.
 * The first hand puts the button on the lowest active seat.
 */
export function nextButton(table: Table): number {
  const active = activeSeats(table);
  if (active.length < MIN_PLAYERS) throw new TableError("Fewer than 2 players have chips");
  if (table.button === null) return active[0]!;
  return nextIn(active, table.button, table.seats.length);
}

/**
 * Check the caller's deck and return the engine's own copy of it: a plain array of new, frozen
 * { rank, suit } objects. Each slot and each rank/suit is read exactly once, and no method of the
 * caller's array is called, so an Array subclass, a getter or later changes to the caller's cards
 * cannot change what is dealt. startHand deals only from this copy (CLB-43, invariant 8).
 */
function checkDeck(deck: Deck): Card[] {
  // The deck may come from outside TypeScript (null, undefined, non-cards), so check its shape before reading it.
  // A plain index loop, not every/map: those skip empty slots in a sparse array (CLB-40).
  const message = "A hand needs a fresh, complete 52-card deck";
  if (!Array.isArray(deck)) throw new TableError(message);
  const length: unknown = deck.length;
  if (length !== 52) throw new TableError(message);
  const copy: Card[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < 52; i++) {
    const card: unknown = deck[i];
    if (typeof card !== "object" || card === null) throw new TableError(message);
    // Read rank and suit once each into a new object, then check and keep only that object.
    const { rank, suit } = card as { rank?: unknown; suit?: unknown };
    const fresh: unknown = { rank, suit };
    if (!isValidCard(fresh)) throw new TableError(message);
    const own: Card = Object.freeze({ rank: fresh.rank, suit: fresh.suit });
    copy.push(own);
    seen.add(cardId(own));
  }
  if (seen.size !== 52) throw new TableError(message);
  return copy;
}

/**
 * Start a hand: move the button, post blinds, deal two hole cards to each active player.
 * The table is checked first with assertValidTable: at most 8 seats, 2 to 8 seated players,
 * valid unique ids, and stacks that are whole numbers from 0 (busted) to MAX_TABLE_CHIPS.
 * Blinds must be whole numbers with 1 <= small <= big <= MAX_TABLE_CHIPS.
 * The (already shuffled) deck is passed in, so this stays pure.
 * Heads-up, the dealer posts the small blind and acts first preflop.
 * No burn cards are used.
 */
export function startHand(table: Table, deck: Deck, blinds: Blinds): HandState {
  if (typeof blinds !== "object" || blinds === null) {
    throw new TableError("Blinds must be an object with small and big amounts");
  }
  // Read each amount exactly once (a getter could return something else later) and keep our own copy,
  // so changing the caller's object mid-hand cannot change this hand's blinds (CLB-38, invariant 29).
  const small: unknown = blinds.small;
  const big: unknown = blinds.big;
  if (!isChips(small) || !isChips(big) || small < 1 || big < small) {
    throw new TableError("Blinds must be positive integers with big >= small");
  }
  // Cap blinds like stacks, so currentBet + minRaise stays inside exact integer range (CLB-41).
  // small <= big, so capping big caps both.
  if (big > MAX_TABLE_CHIPS) {
    throw new TableError(`The big blind must be at most ${fmt(MAX_TABLE_CHIPS)} chips`);
  }
  const handBlinds: Blinds = { small, big };
  // Tables can be built outside createTable, so the whole table is checked again, before dealing.
  // Read the table once into our own copy, check that copy and use only it from here on (CLB-44).
  const own = snapshotTable(table);
  assertValidTable(own);
  // Deal only from our own checked copy, never from the caller's array or card objects (CLB-43).
  const ownDeck = checkDeck(deck);
  const button = nextButton(own);
  const seatCount = own.seats.length;
  const active = activeSeats(own);
  const headsUp = active.length === 2;
  const smallBlindSeat = headsUp ? button : nextIn(active, button, seatCount);
  const bigBlindSeat = nextIn(active, smallBlindSeat, seatCount);

  // Deal one card at a time starting left of the button, two rounds.
  const order: number[] = [];
  let seat = button;
  for (let i = 0; i < active.length; i++) {
    seat = nextIn(active, seat, seatCount);
    order.push(seat);
  }
  let rest: Deck = ownDeck;
  const first = new Map<number, Card>();
  const second = new Map<number, Card>();
  for (const map of [first, second]) {
    for (const s of order) {
      const d = deal(rest, 1);
      map.set(s, d.cards[0]!);
      rest = d.deck;
    }
  }

  const players: HandSeat[] = active.map((s) => {
    const p = own.seats[s]!;
    const owed = s === smallBlindSeat ? small : s === bigBlindSeat ? big : 0;
    const bet = Math.min(owed, p.stack);
    const stack = p.stack - bet;
    return {
      seat: s,
      id: p.id,
      stack,
      startingStack: p.stack,
      bet,
      contributed: bet,
      raiseOpen: true,
      status: stack === 0 ? "allIn" : "active",
      hole: [first.get(s)!, second.get(s)!],
    };
  });

  // Preflop: first able player left of the big blind (heads-up that is the dealer).
  const canAct = players.filter((p) => p.status === "active").map((p) => p.seat);
  const toAct = canAct.length === 0 ? null : nextIn(canAct, bigBlindSeat, seatCount);

  // The amount to call preflop is the full big blind, even if a blind was posted short because
  // that player was all-in (standard casino rule, CLB-31).
  return { street: "preflop", button, startingButton: own.button, smallBlindSeat, bigBlindSeat, blinds: handBlinds, players, board: [], pot: 0,
    stage: "betting", currentBet: big, minRaise: big, toAct, deck: rest };
}

const NEXT_STREET: Record<Street, { next: Street; count: number } | null> = {
  preflop: { next: "flop", count: 3 },
  flop: { next: "turn", count: 1 },
  turn: { next: "river", count: 1 },
  river: null,
};

/** Deal the next street's community cards (flop 3, turn 1, river 1), in order. Throws after the river. */
export function dealNextStreet(hand: HandState): HandState {
  const step = NEXT_STREET[hand.street];
  if (!step) throw new TableError("The river is already dealt");
  const { cards, deck } = deal(hand.deck, step.count);
  return { ...hand, street: step.next, board: [...hand.board, ...cards], deck };
}
