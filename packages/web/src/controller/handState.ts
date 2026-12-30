// What the phone shows during a hand, as pure functions of the server's PlayerView (unit tested
// without a browser). The server decides what's legal and how much; this only displays it and keeps
// the amount control inside the range the server sent.
import type {
  ActMessage,
  ErrorMessage,
  GameOverMessage,
  HandResultView,
  LegalActionView,
  PlayerAction,
  PlayerView,
  StandingView,
  TablePlayerView,
} from "@clubhouse/server/protocol";
import type { FxKeys } from "../lib/liveFx";
import { TURN_WARN_MS } from "../table/gameState";

export interface HandState {
  readonly view: PlayerView | null;
  /**
   * The legal actions to show. The server keeps sending them while paused (CLB-92), so a phone opened
   * during a pause shows them too; the ones kept from before are a fallback for the same turn.
   */
  readonly actions: readonly LegalActionView[];
  /** A rejection message from the server worth showing, or null. */
  readonly error: string | null;
  /**
   * The chips this player started the current hand with, when known (null after joining a hand
   * after the preflop betting, or when they weren't dealt in). Used to work out what they won or lost.
   */
  readonly startStack: { readonly handNumber: number; readonly stack: number } | null;
  /** The result of the hand that just ended, shown briefly; null otherwise. */
  readonly result: ResultSummary | null;
  /** The newest hand whose result was shown, so a result sent again after a reconnect isn't shown twice. */
  readonly lastResultHand: number;
}

export const emptyHand: HandState = { view: null, actions: [], error: null, startStack: null, result: null, lastResultHand: 0 };

/** How long a hand's result stays on the phone if no new hand starts first. */
export const RESULT_MS = 6000;

/** The screen state for this player in the current hand. */
export type HandMode = "spectator" | "folded" | "allIn" | "playing";

export function handMode(view: PlayerView): HandMode {
  if (view.busted) return "spectator";
  if (view.table.stage !== "betting") return "playing";
  const status = me(view)?.status;
  if (status === "folded") return "folded";
  if (status === "allIn") return "allIn";
  return "playing";
}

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
  const result = state.result !== null && view.table.handNumber > state.result.handNumber ? null : state.result;
  return { state: { ...state, view, actions, error: sameTurn ? state.error : null, startStack: startStackFor(state, view), result }, startsTurn };
}

/** Tracks the 10-seconds-left buzz (CLB-111) so it fires at most once per turn. */
export interface WarnBuzz {
  /** The turn being tracked ("hand:turnId"), or null when it isn't this player's turn. */
  readonly turn: string | null;
  /** The last time left seen on this turn (kept through a pause, when there is none). */
  readonly last: number | null;
  readonly fired: boolean;
}
export const noWarnBuzz: WarnBuzz = { turn: null, last: null, fired: false };

/** "hand:turnId" while it's this player's turn, otherwise null. */
export function myTurnKey(view: PlayerView): string | null {
  return isMyTurn(view) && view.table.turnId !== null ? `${view.table.handNumber}:${view.table.turnId}` : null;
}

/**
 * Called on every countdown tick with the turn (myTurnKey) and the running time left (null while
 * paused). `buzz` is true once per turn, when the time left goes from above TURN_WARN_MS to at or
 * below it. A turn first seen with 10 seconds or less left (a reload, or a timer of 10 seconds) gets
 * no second buzz: the turn-start buzz has just fired.
 */
export function warnBuzz(state: WarnBuzz, turn: string | null, msLeft: number | null): { state: WarnBuzz; buzz: boolean } {
  if (turn === null) return { state: noWarnBuzz, buzz: false };
  if (turn !== state.turn) return { state: { turn, last: msLeft, fired: false }, buzz: false };
  if (msLeft === null) return { state, buzz: false };
  const buzz = !state.fired && state.last !== null && state.last > TURN_WARN_MS && msLeft <= TURN_WARN_MS;
  return { state: { turn, last: msLeft, fired: state.fired || buzz }, buzz };
}

/**
 * The stack this player started the hand with. During preflop betting, before any bets are swept into
 * the pot, stack plus the bet on the street is exactly that (only this street's chips are in `bet`).
 * Once chips are in the pot (a preflop all-in run-out, CLB-117), the hand is complete, or on later
 * streets, it can't be told, so it stays unknown and the phone shows no net result (CLB-122).
 */
function startStackFor(state: HandState, view: PlayerView): HandState["startStack"] {
  const n = view.table.handNumber;
  if (state.startStack?.handNumber === n) return state.startStack;
  const mine = me(view);
  if (!mine || mine.status === "out" || view.table.street !== "preflop") return null;
  if (view.table.pot > 0 || view.table.stage !== "betting") return null;
  return { handNumber: n, stack: mine.stack + mine.bet };
}

/** A server error came back. TURN_OVER is quiet (the new view replaces the buttons); others show the message. */
export function applyError(state: HandState, error: ErrorMessage): HandState {
  if (error.requestType !== "act" && error.requestType !== "rebuy") return state;
  if (error.code === "TURN_OVER") return state;
  return { ...state, error: error.message };
}

/** What the phone shows briefly after a hand: who won and what this player won or lost. */
export interface ResultSummary {
  readonly handNumber: number;
  /** For example "Pot: Ada won 200". */
  readonly winners: string;
  /** This player's own outcome, or null if they weren't dealt in (spectators). */
  readonly mine: { readonly outcome: "won" | "lost" | "even"; readonly text: string } | null;
}

export function resultSummary(view: PlayerView, result: HandResultView, startStack: HandState["startStack"]): ResultSummary {
  const names = result.winners.map((w) => {
    const name = w.playerId === view.playerId ? "You" : (nameOf(view, w.playerId) ?? kickedName(view, w.playerId) ?? "Someone");
    return `${name} won ${w.amount}`;
  });
  const mine = me(view);
  let outcome: ResultSummary["mine"] = null;
  if (mine && startStack !== null && startStack.handNumber === result.handNumber) {
    const net = mine.stack - startStack.stack;
    outcome =
      net > 0
        ? { outcome: "won", text: `You won ${net}` }
        : net < 0
          ? { outcome: "lost", text: `You lost ${-net}` }
          : { outcome: "even", text: "You broke even" };
  }
  return { handNumber: result.handNumber, winners: names.length > 0 ? `Pot: ${names.join(", ")}` : "No winner", mine: outcome };
}

/** A hand ended. Shown once per hand, and only while we have the view it belongs to. */
export function applyResult(state: HandState, result: HandResultView): HandState {
  if (state.view === null || result.handNumber <= state.lastResultHand) return state;
  return { ...state, result: resultSummary(state.view, result, state.startStack), lastResultHand: result.handNumber };
}

/** The result's time is up (unless a newer one replaced it). */
export function clearResult(state: HandState, handNumber: number): HandState {
  return state.result?.handNumber === handNumber ? { ...state, result: null } : state;
}

/** The standings screen: a headline and each line, with this player's own place flagged. */
export interface Standings {
  readonly headline: string;
  readonly subline: string | null;
  readonly rows: readonly { readonly standing: StandingView; readonly mine: boolean }[];
}

export function standingsFor(over: GameOverMessage, playerId: string | null): Standings {
  const rows = over.standings.map((standing) => ({ standing, mine: standing.playerId === playerId }));
  const mine = rows.find((r) => r.mine)?.standing;
  const won = over.reason === "winner" && over.winner !== null && over.winner === playerId;
  const headline = won ? "You won the night!" : "Game over";
  const winnerName = over.standings.find((s) => s.playerId === over.winner)?.nickname;
  const subline =
    over.reason === "hostEnded"
      ? "The host ended the night"
      : winnerName && !won
        ? `${winnerName} won the night`
        : null;
  return { headline, subline: mine && !won ? `${subline ? subline + ". " : ""}You finished ${ordinal(mine.place)}` : subline, rows };
}

export function ordinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  return `${n}${({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th"}`;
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

/**
 * The nickname of a player the host kicked during the night (CLB-126), whose seat may have left the
 * table before their hand's result arrives. The phone names them as the TV banner does (CLB-132).
 */
export function kickedName(view: PlayerView, playerId: string): string | null {
  return view.table.kickedNicknames.find((k) => k.playerId === playerId)?.nickname ?? null;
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

/**
 * The bet slider on your own turn (CLB-101). Its stops run from the minimum legal bet or raise up in
 * steps of the big blind, and the last stop is always all-in (the most the server allows), even when
 * that isn't a whole number of steps away. The amounts are what the server sent; this only picks one.
 */
export interface BetSlider {
  readonly type: "bet" | "raise";
  readonly min: number;
  readonly max: number;
  /** Every amount the slider can land on, lowest first; the last is `max` (all-in). */
  readonly stops: readonly number[];
  /**
   * The chips the player has left, which is what going all-in puts in (CLB-106): the server's all-in
   * amount. Null if the server didn't offer all-in (then the top stop is a plain bet or raise to `max`).
   */
  readonly allIn: number | null;
}

/** The amounts from min to max in steps of `step`, always ending on max. */
export function sliderStops(min: number, max: number, step: number): number[] {
  const size = Number.isFinite(step) && step >= 1 ? Math.floor(step) : 1;
  const out: number[] = [];
  for (let n = min; n < max; n += size) out.push(n);
  out.push(max);
  return out;
}

/** The chips going all-in puts in (the player's chips left), or null when all-in isn't legal. */
export function allInAmount(actions: readonly LegalActionView[]): number | null {
  for (const a of actions) if (a.type === "allIn") return a.amount;
  return null;
}

/**
 * The slider, or null when there's nothing to size: no bet or raise is legal, or the player's stack
 * only reaches the minimum raise (then the only bigger move is all-in, shown as one button).
 */
export function betSlider(actions: readonly LegalActionView[], bigBlind: number): BetSlider | null {
  const sized = sizedAction(actions);
  if (!sized || sized.max <= sized.min) return null;
  return { type: sized.type, min: sized.min, max: sized.max, stops: sliderStops(sized.min, sized.max, bigBlind), allIn: allInAmount(actions) };
}

/** A button on your own turn: what it says and exactly what it sends. */
export interface TurnButton {
  readonly testid: string;
  readonly label: string;
  readonly action: PlayerAction;
}

/** What the top of the slider says: "All-in 990", the chips left (CLB-106); "Max N" if all-in isn't offered. */
export function sliderMaxLabel(slider: BetSlider): string {
  return slider.allIn !== null ? `All-in ${slider.allIn}` : `Max ${slider.max}`;
}

/**
 * The big pink button for the slider at stop `index`: "Bet 40" or "Raise to 40". At the top it is
 * "All-in 990" with the chips left, and sends the all-in action (CLB-106), so the hand log says all in.
 * The label's number is always the amount sent (for all-in, the chips put in).
 */
export function betButton(slider: BetSlider, index: number): TurnButton {
  const i = Math.min(slider.stops.length - 1, Math.max(0, Number.isFinite(index) ? Math.round(index) : 0));
  const amount = slider.stops[i]!;
  const testid = `act-${slider.type}`;
  if (amount === slider.max && slider.allIn !== null) return { testid, label: `All-in ${slider.allIn}`, action: { type: "allIn" } };
  const label = slider.type === "bet" ? `Bet ${amount}` : `Raise to ${amount}`;
  return { testid, label, action: { type: slider.type, amount } };
}

/** What your own turn shows, from the legal actions the server sent. */
export interface TurnControls {
  readonly slider: BetSlider | null;
  /**
   * The big pink button when there's no slider: all-in, when the player can only call or go all-in.
   * Null when there's a slider (its button comes from betButton) or all-in isn't legal, and when
   * calling already puts the player all in: then "Call N" is the one button for it (CLB-106).
   */
  readonly allIn: TurnButton | null;
  readonly fold: TurnButton | null;
  /** "Check" or "Call 20". */
  readonly checkCall: TurnButton | null;
}

export function turnControls(actions: readonly LegalActionView[], bigBlind: number): TurnControls {
  const slider = betSlider(actions, bigBlind);
  let allIn: TurnButton | null = null;
  let fold: TurnButton | null = null;
  let checkCall: TurnButton | null = null;
  const call = actions.find((a) => a.type === "call");
  // Calling for everything left is the same move as going all-in: show it once, as "Call N".
  const callIsAllIn = call !== undefined && call.type === "call" && call.amount === allInAmount(actions);
  for (const b of simpleButtons(actions)) {
    const button = { testid: `act-${b.kind}`, label: b.label, action: b.action };
    if (b.kind === "fold") fold = button;
    else if (b.kind === "check" || b.kind === "call") checkCall = button;
    else if (b.kind === "allIn" && slider === null && !callIsAllIn) allIn = button;
  }
  return { slider, allIn, fold, checkCall };
}

/** How far along the slider a stop is, 0 to 100, for the pink fill. */
export function sliderPercent(slider: BetSlider, index: number): number {
  const last = slider.stops.length - 1;
  return last <= 0 ? 100 : (Math.min(last, Math.max(0, index)) / last) * 100;
}

/** The message for an action, carrying the turnId of the view the player was looking at. */
export function rebuyMessage(): { type: "rebuy" } {
  return { type: "rebuy" };
}

export function actMessage(view: PlayerView, action: PlayerAction): ActMessage {
  const turnId = view.table.turnId;
  return turnId === null ? { type: "act", action } : { type: "act", action, turnId };
}

/**
 * What goes at the bottom of the in-hand screen, under the cards, pot and boxes (CLB-100). Your own
 * turn shows the actions; otherwise one message box: paused first, then folded or all-in, else who
 * the game is waiting for.
 */
export type FooterKind = "myTurn" | "paused" | "folded" | "allIn" | "waiting";

export interface Footer {
  readonly kind: FooterKind;
  /** Whose turn it is, or null between turns (dealing, showdown). */
  readonly turnName: string | null;
  /** The chips this player has put in on the current betting round. */
  readonly myBet: number;
}

export function footerFor(view: PlayerView): Footer {
  const turnName = nameOf(view, view.table.toAct);
  const myBet = me(view)?.bet ?? 0;
  const mode = handMode(view);
  let kind: FooterKind;
  if (isMyTurn(view) && mode === "playing") kind = "myTurn";
  else if (view.table.paused) kind = "paused";
  else if (mode === "folded") kind = "folded";
  else if (mode === "allIn") kind = "allIn";
  else kind = "waiting";
  return { kind, turnName, myBet };
}

/** The pieces of "Waiting for NAME" (the name is shown in pink), or a plain line between turns. */
export function waitingText(footer: Footer): { lead: string; name: string | null } {
  return footer.turnName === null ? { lead: "Waiting…", name: null } : { lead: "Waiting for ", name: footer.turnName };
}

/** What the phone shows that can arrive with an effect (CLB-109): your hole cards, which flip face up. */
export function phoneFxKeys(view: PlayerView, fromView: boolean): FxKeys {
  return {
    hand: view.table.handNumber,
    fromView,
    stageComplete: view.table.stage === "complete",
    keys: [...(view.hole ? ["hole:cards"] : []), ...turnFxKeys(view)],
  };
}

/** Your turn is a thing that arrives (CLB-111): "turn:<turnId>", so the edge only flashes for a turn that starts live. */
function turnFxKeys(view: PlayerView): string[] {
  return isMyTurn(view) && view.table.turnId !== null ? [`turn:${view.table.turnId}`] : [];
}
