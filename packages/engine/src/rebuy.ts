import { assertValidPlayerId, assertValidTable, InvalidStackError, isValidStack, MIN_PLAYERS, snapshotTable, TableError, type Table } from "./table";

/** How many times one player may rebuy in a night (spec "Busting out", invariant 18). */
export const MAX_REBUYS = 1;

/** A rebuy the rules don't allow: the player isn't seated, isn't busted, or has used their rebuy. */
export class RebuyError extends TableError {
  constructor(message: string) {
    super(message);
    this.name = "RebuyError";
  }
}

/** Why a player can't rebuy, or null if they can. Assumes `table` is a checked engine copy. */
function rebuyBlocker(table: Table, playerId: string, rebuysTaken: readonly string[]): string | null {
  const seat = table.seats.find((s) => s !== null && s.id === playerId);
  if (!seat) return "That player isn't at this table.";
  if (seat.stack > 0) return "Only a busted player can rebuy.";
  const used = rebuysTaken.filter((id) => id === playerId).length;
  if (used >= MAX_REBUYS) return "You've already used your rebuy.";
  return null;
}

/**
 * True if `playerId` may rebuy at this table: they are seated, busted (stack 0) and have taken fewer
 * than MAX_REBUYS rebuys. `rebuysTaken` lists the id of the player for every rebuy taken so far tonight.
 * Pure: the table should be one between hands (after nextHand), since a stack of 0 mid-hand can mean all-in.
 */
export function canRebuy(table: Table, playerId: string, rebuysTaken: readonly string[]): boolean {
  const own = snapshotTable(table);
  assertValidTable(own);
  return rebuyBlocker(own, playerId, rebuysTaken) === null;
}

/** Ids of every seated player who may rebuy now, in seat order. */
export function rebuyablePlayers(table: Table, rebuysTaken: readonly string[]): string[] {
  const own = snapshotTable(table);
  assertValidTable(own);
  return own.seats.flatMap((s) => (s && rebuyBlocker(own, s.id, rebuysTaken) === null ? [s.id] : []));
}

/** What a rebuy leaves: the new table and the updated list of rebuys taken. */
export interface RebuyResult {
  readonly table: Table;
  readonly rebuysTaken: readonly string[];
}

/**
 * A busted player rebuys for `amount` chips (the starting stack): their seat's stack goes from 0 to
 * `amount`, so they are dealt in from the next hand. The table's chip total grows by exactly `amount`,
 * the only way chips are ever added (invariant 2). Throws RebuyError if the player isn't seated, isn't
 * busted or has already used their rebuy; InvalidStackError if `amount` isn't a valid starting stack.
 * Pure: returns a new table and rebuy list, the inputs are not changed.
 */
export function rebuy(table: Table, playerId: string, amount: number, rebuysTaken: readonly string[]): RebuyResult {
  assertValidPlayerId(playerId);
  if (!isValidStack(amount)) throw new InvalidStackError(playerId, amount);
  const own = snapshotTable(table);
  assertValidTable(own);
  const taken = [...rebuysTaken];
  const blocker = rebuyBlocker(own, playerId, taken);
  if (blocker !== null) throw new RebuyError(blocker);
  const seats = own.seats.map((s) => (s && s.id === playerId ? { id: s.id, stack: amount } : s));
  const next: Table = { seats, button: own.button };
  assertValidTable(next);
  return { table: next, rebuysTaken: [...taken, playerId] };
}

/**
 * Where the night stands between hands (after nextHand and any rebuys):
 * - "playing": at least two players have chips, so the next hand can be dealt;
 * - "over": one player holds every chip and no busted player can still rebuy, so they won (invariant 19);
 * - "waitingForRebuy": one player holds every chip but a busted player can still rebuy, so the night
 *   waits for a rebuy (or for the host to end it).
 */
export type NightStatus =
  | { readonly kind: "playing" }
  | { readonly kind: "over"; readonly winner: string }
  | { readonly kind: "waitingForRebuy"; readonly rebuyable: readonly string[] };

export function nightStatus(table: Table, rebuysTaken: readonly string[]): NightStatus {
  const own = snapshotTable(table);
  assertValidTable(own);
  const withChips = own.seats.filter((s) => s !== null && s.stack > 0);
  if (withChips.length >= MIN_PLAYERS) return { kind: "playing" };
  const rebuyable = rebuyablePlayers(own, rebuysTaken);
  if (withChips.length === 1 && rebuyable.length === 0) return { kind: "over", winner: withChips[0]!.id };
  if (rebuyable.length === 0) throw new TableError("Nobody has chips and nobody can rebuy");
  return { kind: "waitingForRebuy", rebuyable };
}
