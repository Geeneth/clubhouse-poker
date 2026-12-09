// What the phone shows during a hand, as pure functions of the server's PlayerView (unit tested
// without a browser). The server decides what's legal and how much; this only displays it and keeps
// the amount control inside the range the server sent.
import type {
  ActMessage,
  ErrorMessage,
  LegalActionView,
  PlayerAction,
  PlayerView,
  TablePlayerView,
} from "@clubhouse/server/protocol";

export interface HandState {
  readonly view: PlayerView | null;
  /**
   * The legal actions to show. The server sends none while paused, so the ones from the turn that was
   * on when the game paused are kept (disabled) until the game resumes or the turn changes.
   */
  readonly actions: readonly LegalActionView[];
  /** A rejection message from the server worth showing, or null. */
  readonly error: string | null;
}

export const emptyHand: HandState = { view: null, actions: [], error: null };

export function isMyTurn(view: PlayerView): boolean {
  return view.table.toAct === view.playerId && view.table.turnId !== null;
}

/** A new view arrived. `startsTurn` is true when it's now this player's turn and it wasn't before. */
export function applyView(state: HandState, view: PlayerView): { state: HandState; startsTurn: boolean } {
  const mine = isMyTurn(view);
  const before = state.view;
  const sameTurn = before !== null && before.table.turnId === view.table.turnId && before.table.handNumber === view.table.handNumber;
  let actions: readonly LegalActionView[] = [];
  if (mine && view.legalActions.length > 0) actions = view.legalActions;
  else if (mine && view.table.paused && sameTurn) actions = state.actions;
  const hadTurn = before !== null && isMyTurn(before) && sameTurn;
  const startsTurn = mine && !view.table.paused && view.legalActions.length > 0 && !hadTurn;
  return { state: { view, actions, error: sameTurn ? state.error : null }, startsTurn };
}

/** A server error came back. TURN_OVER is quiet (the new view replaces the buttons); others show the message. */
export function applyError(state: HandState, error: ErrorMessage): HandState {
  if (error.requestType !== "act" && error.requestType !== "rebuy") return state;
  if (error.code === "TURN_OVER") return state;
  return { ...state, error: error.message };
}

export function clearError(state: HandState): HandState {
  return state.error === null ? state : { ...state, error: null };
}

export function me(view: PlayerView): TablePlayerView | undefined {
  return view.table.players.find((p) => p.id === view.playerId);
}

export function nameOf(view: PlayerView, playerId: string | null): string | null {
  if (playerId === null) return null;
  return view.table.players.find((p) => p.id === playerId)?.nickname ?? null;
}

/** Everything in the middle: earlier streets' pot plus this street's bets. */
export function potSize(view: PlayerView): number {
  return view.table.pot + view.table.players.reduce((sum, p) => sum + p.bet, 0);
}

/** Chips this player still has to put in to call (0 when nothing to call). Display only. */
export function amountToCall(view: PlayerView): number {
  const call = view.legalActions.find((a) => a.type === "call");
  if (call && call.type === "call") return call.amount;
  const mine = me(view);
  if (!mine) return 0;
  return Math.max(0, Math.min(mine.stack, view.table.currentBet - mine.bet));
}

export type ButtonKind = "fold" | "check" | "call" | "allIn";

/** The buttons for the simple actions, in the order they're shown (fold first). */
export function simpleButtons(actions: readonly LegalActionView[]): { kind: ButtonKind; label: string; action: PlayerAction }[] {
  const out: { kind: ButtonKind; label: string; action: PlayerAction }[] = [];
  for (const a of actions) {
    if (a.type === "fold") out.push({ kind: "fold", label: "Fold", action: { type: "fold" } });
    else if (a.type === "check") out.push({ kind: "check", label: "Check", action: { type: "check" } });
    else if (a.type === "call") out.push({ kind: "call", label: `Call ${a.amount}`, action: { type: "call" } });
    else if (a.type === "allIn") out.push({ kind: "allIn", label: `All-in ${a.amount}`, action: { type: "allIn" } });
  }
  return out;
}

export interface SizedAction {
  readonly type: "bet" | "raise";
  readonly min: number;
  readonly max: number;
  /** "Bet" or "Raise to". */
  readonly label: string;
}

export function sizedAction(actions: readonly LegalActionView[]): SizedAction | null {
  for (const a of actions) {
    if (a.type === "bet") return { type: "bet", min: a.min, max: a.max, label: "Bet" };
    if (a.type === "raise") return { type: "raise", min: a.min, max: a.max, label: "Raise to" };
  }
  return null;
}

/** Keep a typed or dragged amount a whole number inside the legal range. */
export function clampAmount(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export interface QuickAmount {
  readonly id: "min" | "half" | "pot" | "allIn";
  readonly label: string;
  readonly amount: number;
}

/**
 * The quick buttons, each already clamped to the legal range. A pot-sized raise is the usual
 * convention: call first, then raise by the pot as it would stand. It is only a shortcut: the
 * server still checks the amount.
 */
export function quickAmounts(view: PlayerView, sized: SizedAction): QuickAmount[] {
  const pot = potSize(view);
  const mine = me(view);
  const call = sized.type === "raise" ? Math.max(0, view.table.currentBet - (mine?.bet ?? 0)) : 0;
  const base = sized.type === "raise" ? view.table.currentBet : 0;
  const potTotal = pot + call;
  const clamp = (n: number) => clampAmount(n, sized.min, sized.max);
  return [
    { id: "min", label: "Min", amount: sized.min },
    { id: "half", label: "½ pot", amount: clamp(base + potTotal / 2) },
    { id: "pot", label: "Pot", amount: clamp(base + potTotal) },
    { id: "allIn", label: "All-in", amount: sized.max },
  ];
}

/** The message for an action, carrying the turnId of the view the player was looking at. */
export function actMessage(view: PlayerView, action: PlayerAction): ActMessage {
  const turnId = view.table.turnId;
  return turnId === null ? { type: "act", action } : { type: "act", action, turnId };
}
