// Running a hand on the server (CLB-57). Every rule comes from the engine: this file only calls
// createDeck, shuffle, startHand, settleHand, applyAction and settleShowdown in the right order.
// No sockets and no timers.
import {
  applyAction,
  blindLevel,
  foldKickedPlayer,
  createDeck,
  settleHand,
  settleShowdown,
  shuffle,
  startHand,
  type Action,
  type BlindLevel,
  type BlindSpeed,
  type Blinds,
  type HandResult,
  type HandState,
  type RandomInt,
  type Table,
} from "@clubhouse/engine";

/** A hand being played (or just finished) in a room. Server-only: `hand.deck` must never be sent. */
export interface LiveHand {
  /** 1 for the night's first hand, then counting up. */
  readonly number: number;
  /** The hand. Once it is over this is the paid-out hand (stage "complete"). */
  readonly hand: HandState;
  /** Set once the hand is over and paid out. */
  readonly result: HandResult | null;
  /** How the hand ended: at showdown, or because everyone else folded. Null while it is being played. */
  readonly endedBy: "showdown" | "fold" | null;
  /**
   * Set when the hand ended in an all-in run-out (CLB-117): the betting closed with board cards still to
   * come and nobody left who could bet, so the engine dealt the rest of the board and paid the hand out
   * in one step. The server reveals those cards one street at a time; until it is done, everyone is shown
   * `hand` (the hand at showdown, before the payout) instead of the paid-out one. Null otherwise.
   */
  readonly runOut: RunOut | null;
}

/** An all-in run-out (CLB-117). The engine's result is already final; this only says what was public when. */
export interface RunOut {
  /** How many board cards were dealt when the betting closed (0 preflop, 3 on the flop, 4 on the turn). */
  readonly fromBoard: number;
  /** The hand at showdown, before it was paid out: the chips still in the pot. Server-only: holds the deck. */
  readonly hand: HandState;
}

export type PlayOutcome =
  | { readonly ok: true; readonly live: LiveHand }
  | { readonly ok: false; readonly reason: string };

/**
 * The blind level for the next hand (CLB-61): the engine's blindLevel for the time since the game
 * started. `current` is the level the last hand was dealt at (null for the first hand); if the clock
 * ever went backwards the level stays where it was, so blinds never go down (invariant 15).
 * Called only when a hand is dealt, so a level that starts mid-hand applies from the next hand.
 */
export function blindsForHand(
  startingStack: number,
  speed: BlindSpeed,
  elapsedMs: number,
  current: BlindLevel | null,
): BlindLevel {
  const next = blindLevel(startingStack, speed, Math.max(0, elapsedMs));
  return current !== null && current.level > next.level ? current : next;
}

/**
 * Pay the hand out with the engine once the betting is over (showdown, or everyone else folded).
 * `boardBefore` is how many board cards were dealt before this step: if the engine dealt more on its way
 * to a showdown, nobody could bet any more and the board was run out (CLB-117).
 */
function finishIfOver(number: number, hand: HandState, boardBefore: number): LiveHand {
  if (hand.stage === "showdown" || hand.stage === "fold") {
    const result = settleShowdown(hand);
    const inHand = hand.players.filter((p) => p.status !== "folded").length;
    const ranOut = hand.stage === "showdown" && inHand > 1 && boardBefore < hand.board.length;
    return {
      number,
      hand: result.hand,
      result,
      endedBy: hand.stage,
      runOut: ranOut ? { fromBoard: boardBefore, hand } : null,
    };
  }
  return { number, hand, result: null, endedBy: null, runOut: null };
}

/**
 * Deal a hand from the table: a freshly shuffled 52-card deck, shuffled with `randomInt`. Live games
 * pass node:crypto's randomInt; seededRandomInt is only for tests. If nobody can act (everyone is
 * all-in from the blinds) the engine runs the board out and the hand is paid out straight away.
 */
export function dealHand(table: Table, blinds: Blinds, randomInt: RandomInt, number: number): LiveHand {
  const deck = shuffle(createDeck(), randomInt);
  return finishIfOver(number, settleHand(startHand(table, deck, blinds)), 0);
}

/**
 * Apply one player's action with the engine. A rejection carries the engine's reason unchanged and
 * the hand is not changed. When the action ends the hand, the hand is paid out.
 */
export function playAction(live: LiveHand, playerId: string, action: Action): PlayOutcome {
  const r = applyAction(live.hand, playerId, action);
  if (!r.ok) return { ok: false, reason: r.reason };
  return { ok: true, live: finishIfOver(live.number, r.hand, live.hand.board.length) };
}

/**
 * The host kicked a player in this hand (CLB-78): the engine folds their hand, out of turn if need be,
 * and the hand is paid out if that ended it. Returns the hand unchanged if they aren't in it, have
 * already folded, or the hand is over.
 */
export function kickFromHand(live: LiveHand, playerId: string): LiveHand {
  if (live.result !== null) return live;
  return finishIfOver(live.number, foldKickedPlayer(live.hand, playerId), live.hand.board.length);
}
