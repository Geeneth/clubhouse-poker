// The all-in run-out on the TV (CLB-118). Pure: what the table shows while the server paces the rest of
// the board one street at a time (CLB-117). Nothing here decides anything: the hole cards come from the
// server's `runOut` view, and no odds or percentages are worked out or shown.
//
// The server's view carries `runOut` until the river, and the river comes with the hand's result and no
// `runOut`. So the TV remembers this hand's run-out hands until the next hand, and the cards stay face up.
import type { CardView, RunOutView, TableView } from "@clubhouse/server/protocol";

/** The live-effects key of the run-out starting: the ALL IN banner slams in and the other seats dim. */
export const RUN_OUT_FX_KEY = "runout";

/** This hand's run-out as the TV last saw it. */
export interface RunOutState {
  readonly hand: number;
  readonly hands: RunOutView["hands"];
}

/** Update the remembered run-out after a message: a new run-out view replaces it, a new hand clears it. */
export function trackRunOut(state: RunOutState | null, view: TableView | null): RunOutState | null {
  if (view === null) return state;
  if (view.runOut !== null) {
    if (state !== null && state.hand === view.handNumber && state.hands === view.runOut.hands) return state;
    return { hand: view.handNumber, hands: view.runOut.hands };
  }
  return state !== null && state.hand === view.handNumber ? state : null;
}

/** The run-out of the hand on screen, or null if this hand has none. */
export const runOutFor = (state: RunOutState | null, handNumber: number): RunOutState | null =>
  state !== null && state.hand === handNumber ? state : null;

/** A player's hole cards shown in the run-out, or null if they aren't in it (folded, out, or no run-out). */
export function runOutHole(state: RunOutState | null, playerId: string): readonly CardView[] | null {
  return state?.hands.find((h) => h.playerId === playerId)?.hole ?? null;
}

/** True if the seat dims during the run-out: there is one, and this player isn't still in the hand. */
export const runOutDims = (state: RunOutState | null, playerId: string): boolean => state !== null && runOutHole(state, playerId) === null;

/** The run-out card effect's lengths in ms, from brand.css (all 0 under reduced motion). */
export interface RunOutTimings {
  /** --fx-runout-card: one board card's whole effect: shake, lift, then the slow flip. */
  readonly card: number;
  /** --fx-runout-flip: the slow flip at the end of it. */
  readonly flip: number;
  /** --fx-runout-gap: between the flop's cards. */
  readonly gap: number;
}

/**
 * How long after the river arrives its flip has finished, in ms: the showdown and the winner moment wait
 * this long. `riverIndex` is the river's place in the batch of board cards that arrived with it (0 for a
 * river on its own; more if the rest of the board came at once), or null if it just appeared (no wait).
 */
export function runOutWait(riverIndex: number | null, t: RunOutTimings): number {
  return riverIndex === null ? 0 : riverIndex * t.gap + t.card;
}
