// Bets sliding to the pot (CLB-110). When a betting round ends (the street moves on, an all-in run-out
// starts, or the hand is over), the bet pills that were on the table slide into the pot. Pure: the table page feeds it every
// server message and the table view after it, and reads back the sweep to play, if any.
//
// Like the card effects (lib/liveFx.ts), only changes seen live play: after a `reconnected`, the
// first view is the baseline, so a reload never replays a sweep. While a sweep plays, the pot shows
// the amounts from just before it (`held`); once it ends, it shows the view's own amounts again.
import type { PotView, TableView } from "@clubhouse/server/protocol";
import { totalPot } from "./gameState";

/** One bet pill on its way to the pot. */
export interface SweepPill {
  readonly playerId: string;
  readonly amount: number;
}

export interface Sweep {
  /** Counts up with every sweep, so the page can tell one from the next. */
  readonly id: number;
  readonly hand: number;
  readonly pills: readonly SweepPill[];
  /** What the pot showed just before the round ended: the total and the pots. */
  readonly held: { readonly total: number; readonly pots: readonly PotView[] };
}

export interface BetFxState {
  /** The last table view seen live, or null after a (re)connect until the next one. */
  readonly prev: TableView | null;
  readonly sweep: Sweep | null;
}

export const initialBetFx: BetFxState = { prev: null, sweep: null };

const STREETS = ["preflop", "flop", "turn", "river"] as const;

/** True if `next` is the same hand as `prev` with its betting round over. */
function roundEnded(prev: TableView, next: TableView): boolean {
  if (prev.handNumber !== next.handNumber) return false;
  if (STREETS.indexOf(next.street) > STREETS.indexOf(prev.street)) return true;
  // An all-in run-out starting (CLB-131): the server sweeps the street's bets into the pot on the same
  // street, before any board card comes. Its later streets find no bets left, so they sweep nothing.
  if (prev.runOut === null && next.runOut !== null) return true;
  return prev.stage === "betting" && next.stage === "complete";
}

/** Update for one server message; `view` is the table view on screen after it (null: none). */
export function trackBets(state: BetFxState, message: { readonly type: string }, view: TableView | null): BetFxState {
  if (message.type === "reconnected") return { prev: null, sweep: state.sweep };
  if (message.type !== "tableView" || view === null) return state;
  const prev = state.prev;
  if (prev === null || !roundEnded(prev, view)) return { prev: view, sweep: state.sweep };
  const pills = prev.players.filter((p) => p.bet > 0).map((p) => ({ playerId: p.id, amount: p.bet }));
  if (pills.length === 0) return { prev: view, sweep: state.sweep };
  const sweep: Sweep = {
    id: (state.sweep?.id ?? 0) + 1,
    hand: view.handNumber,
    pills,
    held: { total: totalPot(prev), pots: prev.pots },
  };
  return { prev: view, sweep };
}
