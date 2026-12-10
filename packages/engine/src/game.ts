import { assertValidPlayerId, assertValidTable, nextButton, snapshotTable, TableError, type HandState, type Seat, type Table } from "./table";

/** What a finished hand leaves behind for the next one. */
export interface NextHand {
  /**
   * The table for the next hand: every stack updated with what was won and lost, and the
   * button left on this hand's button (startHand moves it on, skipping busted and empty seats).
   */
  readonly table: Table;
  /** Ids of every seated player with no chips left (busted, skipped for the next hand), in seat order. */
  readonly busted: readonly string[];
  /** Ids of players who busted in this hand (they had chips when it started), in seat order. */
  readonly knockedOut: readonly string[];
  /** Set when only one player has chips left: the game is over and they won it. */
  readonly gameOver: { readonly winner: string } | null;
}

const total = (seats: readonly (Seat | null)[]): number => seats.reduce((s, p) => s + (p ? p.stack : 0), 0);

/**
 * Turn a paid-out hand (stage "complete", from settleShowdown) into the table for the next hand.
 * `table` must be the table the hand was started from. Pure: returns a new table.
 * Throws a TableError if the table is malformed (see assertValidTable), the hand is not finished
 * or it does not belong to this table (InvalidPlayerIdError if a player id in the hand is not a valid id).
 * A hand belongs to the table only if it was started from it: its players are exactly the table's
 * seats with chips, each player's starting stack equals their seat's stack, the table's button is the
 * one the hand started with (startingButton), and the hand's button is nextButton(table). So an old or repeated result can never be applied to a later table (CLB-35).
 */
export function nextHand(callerTable: Table, hand: HandState): NextHand {
  // Read the table once into our own copy, check it and use only it, so a getter on a seat cannot
  // make the checked table differ from the one used (CLB-44, invariants 1 and 3).
  const table = snapshotTable(callerTable);
  assertValidTable(table);
  // Read the hand once too: each top-level field and each player's fields go into locals, every check
  // runs on those locals and only they are used afterwards, so a getter or Proxy can't pass a check
  // and then answer differently (CLB-50).
  const stage = hand.stage;
  const pot = hand.pot;
  const startingButton = hand.startingButton;
  const button = hand.button;
  const handPlayers = hand.players;
  const count = handPlayers.length;
  const players: { seat: number; id: string; stack: number; startingStack: number; bet: number }[] = [];
  for (let i = 0; i < count; i++) {
    const p = handPlayers[i]!;
    players.push({ seat: p.seat, id: p.id, stack: p.stack, startingStack: p.startingStack, bet: p.bet });
  }
  if (stage !== "complete") {
    throw new TableError(`The hand must be paid out before the next one (stage is "${stage}")`);
  }
  if (pot !== 0 || players.some((p) => p.bet !== 0)) {
    throw new TableError("The hand still has chips in the pot");
  }
  const stacks = new Map<number, number>();
  for (const p of players) {
    assertValidPlayerId(p.id);
    // The seat must be a real index: table.seats["0"] finds seat 0, but the stacks Map keeps "0" and 0
    // apart, so a string seat would skip the duplicate check and its result would be dropped (CLB-51).
    if (!Number.isInteger(p.seat) || p.seat < 0 || p.seat >= table.seats.length) {
      throw new TableError(`Invalid seat for ${p.id}: ${String(p.seat)}`);
    }
    const seat = table.seats[p.seat];
    if (!seat || seat.id !== p.id) throw new TableError(`Seat ${p.seat} does not hold ${p.id} at this table`);
    if (!Number.isInteger(p.stack) || p.stack < 0) throw new TableError(`Invalid stack for ${p.id}: ${p.stack}`);
    if (p.startingStack !== seat.stack) {
      throw new TableError(`${p.id} started the hand with ${p.startingStack} but has ${seat.stack} at this table: the hand was not started from this table`);
    }
    if (stacks.has(p.seat)) throw new TableError(`Seat ${p.seat} appears twice in the hand`);
    stacks.set(p.seat, p.stack);
  }
  const dealtIn = table.seats.filter((s) => s !== null && s.stack > 0).length;
  if (stacks.size !== dealtIn) {
    throw new TableError(`The hand has ${stacks.size} players but this table has ${dealtIn} with chips: the hand was not started from this table`);
  }
  if (startingButton !== table.button) {
    throw new TableError(`The hand was started with the button on ${startingButton === null ? "no seat" : `seat ${startingButton}`}, but this table has it on ${table.button === null ? "no seat" : `seat ${table.button}`}: the hand was not started from this table`);
  }
  if (button !== nextButton(table)) {
    throw new TableError(`The hand's button is seat ${button}, but a hand started from this table has it on seat ${nextButton(table)}`);
  }
  // Copy id explicitly: a spread drops fields that come from a prototype or getter (CLB-47).
  const seats = table.seats.map((s, i) => (s ? { id: s.id, stack: stacks.get(i) ?? s.stack } : null));
  if (total(seats) !== total(table.seats)) {
    throw new TableError(`Chips are not conserved: the table had ${total(table.seats)}, the hand leaves ${total(seats)}`);
  }

  const seated = seats.filter((s): s is Seat => s !== null);
  const busted = seated.filter((s) => s.stack === 0).map((s) => s.id);
  const knockedOut = seats.flatMap((s, i) => (s && s.stack === 0 && stacks.has(i) ? [s.id] : []));
  const withChips = seated.filter((s) => s.stack > 0);
  const gameOver = withChips.length === 1 ? { winner: withChips[0]!.id } : null;
  return { table: { seats, button }, busted, knockedOut, gameOver };
}
