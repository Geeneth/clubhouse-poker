// The host kicks a player during a game (CLB-78). Two pure steps: fold their hand now, out of turn if
// need be, so the hand carries on correctly; then, once the hand is over and applied to the table,
// take their seat and their stack away (invariant 2 as amended: a kicked player's stack leaves the
// table with them; the chips they already bet this hand stay in the pot, like any fold).
import { applyAction, settleHand } from "./betting";
import { nightStatus, rebuyablePlayers, type NightStatus } from "./rebuy";
import {
  assertValidPlayerId,
  assertValidTable,
  MIN_PLAYERS,
  snapshotTable,
  TableError,
  type HandState,
  type Seat,
  type Table,
} from "./table";

/**
 * Fold a kicked player's hand, whether or not it is their turn. Their chips already bet stay in the
 * pot and they can win none of it. If it was their turn, this is exactly their fold through
 * applyAction (the action moves on). Otherwise their seat is marked folded and the hand is settled
 * again: if only one player is left in, the hand ends in a fold; if their fold closes the betting
 * round, the next street is dealt; the player to act stays the same otherwise.
 * Returns the hand unchanged if the player isn't in it, has already folded or the betting is over.
 * Throws InvalidPlayerIdError for an id that isn't a valid player id. Pure: the input is not changed.
 */
export function foldKickedPlayer(hand: HandState, playerId: string): HandState {
  assertValidPlayerId(playerId);
  const me = hand.players.find((p) => p.id === playerId);
  if (!me || me.status === "folded" || hand.stage !== "betting") return hand;
  if (hand.toAct === me.seat) {
    const r = applyAction(hand, playerId, { type: "fold" });
    if (!r.ok) throw new TableError(r.reason);
    return r.hand;
  }
  const players = hand.players.map((p) => (p === me ? { ...p, status: "folded" as const } : p));
  if (players.filter((p) => p.status !== "folded").length === 1) {
    // Everyone else is out: the hand ends in a fold, the same way applyAction ends one.
    const pot = hand.pot + players.reduce((s, p) => s + p.bet, 0);
    return { ...hand, players: players.map((p) => ({ ...p, bet: 0 })), pot, currentBet: 0, stage: "fold", toAct: null };
  }
  return settleHand({ ...hand, players });
}

/** Where the night stands after kicked players leave the table. */
export type AfterKick =
  | NightStatus
  /**
   * Nobody left can play on: fewer than two players remain and the one left (if any) has no chips, or
   * nobody has chips and nobody can rebuy. The night has to end without a winner.
   */
  | { readonly kind: "ended" };

export interface RemovePlayersResult {
  /**
   * The table without the kicked players' seats (each becomes an empty seat; the button stays where it
   * is). Only use it for more play when `status` is "playing" or "waitingForRebuy"; otherwise it may hold
   * fewer than two players, which no other engine function accepts.
   */
  readonly table: Table;
  /** The stack each kicked player left with, in the order given. */
  readonly left: readonly { readonly id: string; readonly chips: number }[];
  /** Total chips that left the table: the table now holds this many fewer (invariant 2). */
  readonly chipsLeft: number;
  readonly status: AfterKick;
}

/**
 * Kicked players leave the table between hands (after nextHand): their seats are emptied and their
 * stacks leave with them, so they are never dealt in again. Then decide where the night stands, the
 * same way nightStatus does: playing on, waiting for a rebuy, over with a winner (one player holds every
 * chip and nobody can rebuy), or "ended" if nobody left can play on. `rebuysTaken` is as for nightStatus.
 * Throws a TableError if the table is malformed or a player isn't seated at it (or is listed twice).
 * Pure: returns a new table.
 */
export function removePlayers(table: Table, playerIds: readonly string[], rebuysTaken: readonly string[]): RemovePlayersResult {
  const own = snapshotTable(table);
  assertValidTable(own);
  const ids = [...playerIds];
  ids.forEach((id) => assertValidPlayerId(id));
  if (new Set(ids).size !== ids.length) throw new TableError("A player can only be removed once");
  const left = ids.map((id) => {
    const seat = own.seats.find((s): s is Seat => s !== null && s.id === id);
    if (!seat) throw new TableError(`${id} isn't seated at this table`);
    return { id, chips: seat.stack };
  });
  const seats = own.seats.map((s) => (s !== null && ids.includes(s.id) ? null : s));
  const next: Table = { seats, button: own.button };
  const chipsLeft = left.reduce((sum, l) => sum + l.chips, 0);
  return { table: next, left, chipsLeft, status: statusAfterKick(next, rebuysTaken) };
}

function statusAfterKick(table: Table, rebuysTaken: readonly string[]): AfterKick {
  const seated = table.seats.filter((s): s is Seat => s !== null);
  const withChips = seated.filter((s) => s.stack > 0);
  if (seated.length < MIN_PLAYERS) {
    // Nobody to play against, so a rebuy can't keep the night going.
    return withChips.length === 1 ? { kind: "over", winner: withChips[0]!.id } : { kind: "ended" };
  }
  if (withChips.length === 0 && rebuyablePlayers(table, rebuysTaken).length === 0) return { kind: "ended" };
  return nightStatus(table, rebuysTaken);
}
