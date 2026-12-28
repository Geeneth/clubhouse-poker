// Which cards get an effect (CLB-109). Effects replay only changes seen live: whatever the screen
// already shows when it opens or comes back (the snapshot the server sends after `reconnected`) is
// the baseline and just appears. Pure: the pages feed it every server message and the keys of what
// they show, and read back which keys are live and their place in their batch (for staggering).
//
// A key names one thing that can arrive, like "deal:p1:0" (a seat's first card back), "board:3"
// (the turn card) or "show:p2" (a seat's hand flipped at showdown). Keys are per hand: a new hand
// number starts afresh.

export interface FxState {
  /** "await": a `reconnected` came and the snapshot's view hasn't yet. Otherwise the snapshot's hand, if any. */
  readonly snapshot: "none" | "await" | { readonly hand: number; readonly complete: boolean };
  /** The hand the keys below belong to. */
  readonly hand: number | null;
  /** Every key shown so far this hand, live or not. */
  readonly seen: ReadonlySet<string>;
  /** Keys that arrived live, each with its index among the keys of its kind that arrived with it. */
  readonly live: ReadonlyMap<string, number>;
}

export const initialFx: FxState = { snapshot: "none", hand: null, seen: new Set(), live: new Map() };

/** What the page shows after a message: the hand and the keys, in the order they should play. */
export interface FxKeys {
  readonly hand: number;
  /** True if this is a hand's table or player view (not its result). */
  readonly fromView: boolean;
  readonly stageComplete: boolean;
  readonly keys: readonly string[];
}

/** The parts of a server message the tracker looks at. */
export type FxMessage =
  | { readonly type: "reconnected" }
  | { readonly type: "lobby"; readonly lobby: { readonly phase: string } }
  | { readonly type: "handResult"; readonly result: { readonly handNumber: number } }
  | { readonly type: string };

/** A key's kind: the part before the first colon ("deal", "board", "show", "hole"). */
const kind = (key: string): string => key.split(":")[0]!;

/** Update the tracker for one server message and what the page shows after it (null: no hand on screen). */
export function trackFx(state: FxState, message: FxMessage, shown: FxKeys | null): FxState {
  if (message.type === "reconnected") return { ...state, snapshot: "await" };
  if (message.type === "lobby" && state.snapshot === "await" && "lobby" in message && message.lobby.phase === "lobby") {
    // Back in a room that hasn't started: there is no hand in the snapshot, so the first deal is live.
    return { ...state, snapshot: "none" };
  }
  if (shown === null) return state;

  let snapshot = state.snapshot;
  let baseline = false;
  if (snapshot === "await" && shown.fromView) {
    baseline = true;
    snapshot = { hand: shown.hand, complete: shown.stageComplete };
  } else if (
    message.type === "handResult" &&
    typeof snapshot === "object" &&
    "result" in message &&
    message.result.handNumber === snapshot.hand &&
    snapshot.complete
  ) {
    // The snapshot of a finished hand is its view and then its result: the shown hands just appear.
    baseline = true;
  }

  const sameHand = state.hand === shown.hand;
  const seen = new Set(sameHand ? state.seen : []);
  const live = new Map(sameHand ? state.live : []);
  const batch = new Map<string, number>();
  let changed = !sameHand || snapshot !== state.snapshot;
  for (const key of shown.keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    changed = true;
    if (baseline) continue;
    const k = kind(key);
    const index = batch.get(k) ?? 0;
    batch.set(k, index + 1);
    live.set(key, index);
  }
  return changed ? { snapshot, hand: shown.hand, seen, live } : state;
}

/** The key's place in its batch if it arrived live, or null if it should just appear. */
export const liveIndex = (state: FxState, hand: number, key: string): number | null =>
  state.hand === hand ? (state.live.get(key) ?? null) : null;
