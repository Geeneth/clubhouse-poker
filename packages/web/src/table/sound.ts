// Which sound each game moment asks for on the TV (CLB-114). Pure: the table page feeds it what
// changed with each server message and plays what comes back through lib/audio.ts. Phones never
// use this module: sound plays only on the shared screen.
//
// The mapping, from the ticket:
//   Card dealt                 quick card snap, one per card        soft   ("deal")
//   Board card flips           slightly heavier snap                soft   ("flip")
//   Bet or raise               a few chips set down                 soft   ("chips")
//   Call                       the same, a little quieter           soft   ("call", CLB-126)
//   Showdown hand flips        the board's snap, one per hand       soft   ("flip", CLB-126)
//   Check                      two knuckle taps                     soft   ("check")
//   Bets to the pot            short chip clatter                   soft   ("clatter")
//   Last 5 seconds of a turn   quiet tick each second               soft   ("tick")
//   Winner                     bright chime, then chips pouring     big    ("win")
//   All-in run-out             low drum roll under each pause,
//                              a hit on each flip                   big    ("drumroll", "hit")
//   Blinds go up               single bell                          soft   ("bell")
//
// The all-in run-out (CLB-118): a drum roll as the run-out starts and after each street while more are
// to come, the board cards' snaps as they turn over, and a hit as each street's slow flip lands.
//
// Like the effects, only what is seen live makes a sound: what the screen shows when it opens or comes
// back (a reload's snapshot) is silent, because the live-effects tracker and the bets tracker both
// treat it as the baseline.
import { RUN_OUT_STREET_MS, type TableView } from "@clubhouse/server/protocol";
import type { FxState } from "../lib/liveFx";
import { winStart } from "./gameState";
import { RUN_OUT_FX_KEY, runOutWait } from "./runOut";

export type SoundName = "deal" | "flip" | "chips" | "call" | "check" | "clatter" | "tick" | "win" | "bell" | "drumroll" | "hit";

/** How loud each sound is: short and soft, with the two big ones (winner, all-in run-out) louder. */
export const SOUND_LEVEL: Readonly<Record<SoundName, "soft" | "big">> = {
  deal: "soft",
  flip: "soft",
  chips: "soft",
  call: "soft",
  check: "soft",
  clatter: "soft",
  tick: "soft",
  win: "big",
  bell: "soft",
  drumroll: "big",
  hit: "big",
};

/** One sound to play, `delayMs` from now so it lands with its effect. */
export interface SoundCue {
  readonly sound: SoundName;
  readonly delayMs: number;
  /** How long it lasts, for sounds that can be stretched (the drum roll); otherwise its own length. */
  readonly durationMs?: number;
}

/** Effect lengths in ms, from brand.css (all 0 under reduced motion, so sounds then play at once). */
export interface SoundTimings {
  /** --fx-card: one card's move or flip. */
  readonly card: number;
  /** --fx-deal-gap: between one dealt card and the next. */
  readonly dealGap: number;
  /** --fx-flop-gap: between the flop's cards. */
  readonly flopGap: number;
  /** --fx-fast: the stagger between seats flipping at showdown. */
  readonly fast: number;
  /** --fx-sweep: bets sliding to the pot. */
  readonly sweep: number;
  /** --fx-win-lift: the winning five lifting, just before the gold banner. */
  readonly winLift: number;
  /** --fx-runout-card: an all-in run-out board card's whole effect (shake, lift, slow flip). */
  readonly runOutCard: number;
  /** --fx-runout-flip: the slow flip at the end of it. */
  readonly runOutFlip: number;
  /** --fx-runout-gap: between the flop's cards in a run-out. */
  readonly runOutGap: number;
}

/** The keys that became live with this message (they get their effect, so they get their sound), with their place in their batch. */
export function newLiveKeys(before: FxState, after: FxState): Map<string, number> {
  const fresh = new Map<string, number>();
  if (after === before) return fresh;
  const sameHand = before.hand === after.hand;
  for (const [key, index] of after.live) {
    if (!sameHand || !before.live.has(key)) fresh.set(key, index);
  }
  return fresh;
}

export interface SoundInput {
  /** The table view seen live just before this message (null after a (re)connect until the next one). */
  readonly prev: TableView | null;
  /** The table view on screen after this message, if this message was a table view (null otherwise). */
  readonly next: TableView | null;
  /** newLiveKeys() for this message. */
  readonly live: ReadonlyMap<string, number>;
  /** True if this message started bets sliding to the pot. */
  readonly sweepStarted: boolean;
  /** True if this hand is in an all-in run-out (CLB-118), including its river, which comes without `runOut`. */
  readonly runOut?: boolean;
  /**
   * In a run-out, the river's place in the batch of board cards it arrived with (liveIndex of its key), or
   * null if it hasn't arrived live. The result comes just after the river, so the winner waits for its flip.
   */
  readonly runOutRiver?: number | null;
  readonly timings: SoundTimings;
}

/** The sounds one server message asks for, in the order they play. */
export function soundCues(input: SoundInput): SoundCue[] {
  const { prev, next, live, sweepStarted, timings: t } = input;
  const runOut = input.runOut === true;
  const runOutT = { card: t.runOutCard, flip: t.runOutFlip, gap: t.runOutGap };
  const cues: SoundCue[] = [];
  const sameHand = prev !== null && next !== null && prev.handNumber === next.handNumber;

  // Blinds go up: the new level applies from the next hand, so the bell rings as that hand starts.
  if (prev !== null && next !== null && next.handNumber > prev.handNumber && next.blindLevel > prev.blindLevel) {
    cues.push({ sound: "bell", delayMs: 0 });
  }

  // A kick (CLB-128) can move the turn on or end the hand, but the player whose turn it was did nothing.
  const kick = sameHand && next.kickedNicknames.length > prev.kickedNicknames.length;
  /** A raise told from the player's chips, for when no bet pill shows it (the round closed and swept it). */
  let sweptRaise = false;

  // A check: the player whose turn it was is still in, put in no chips, and the turn moved on.
  if (sameHand && !kick && prev.stage === "betting" && prev.toAct !== null && prev.paused === next.paused) {
    const before = prev.players.find((p) => p.id === prev.toAct);
    const after = next.players.find((p) => p.id === prev.toAct);
    const moved = next.toAct !== prev.toAct || next.street !== prev.street || next.stage !== prev.stage;
    // While betting goes on, no chips put in means the stack is unchanged. A check that ends the hand
    // (CLB-129) comes with the payout, so a win or a split grows the stack: there, nothing owed is enough.
    const putNothing = before !== undefined && after !== undefined &&
      (next.stage === "betting" ? after.stack === before.stack : after.stack >= before.stack);
    if (before && after && moved && after.status === "active" && putNothing && before.bet === prev.currentBet) {
      cues.push({ sound: "check", delayMs: 0 });
    }
    // A call (CLB-126): facing a bet, they are still in, and the turn moved on. A call that ends the round
    // has already gone to the pot (or the hand is over), so it is told from the player, not a pill.
    const stillIn = after !== undefined && (after.status === "active" || after.status === "allIn") && !after.kicked;
    if (before && after && moved && stillIn && before.bet < prev.currentBet) {
      if (next.stage === "betting") {
        // The hand isn't paid out yet, so the chips they put in tell a call from a raise (CLB-128): up to
        // the amount to call (less if that was all they had) is a call, more is a raise, none is no action.
        const put = before.stack - after.stack;
        const toCall = prev.currentBet - before.bet;
        if (put > 0 && put <= toCall) cues.push({ sound: "call", delayMs: 0 });
        else if (put > toCall) sweptRaise = true;
      } else if (after.bet <= prev.currentBet) {
        // The hand is over and paid out, so their stack includes what they won: told from the bet instead.
        cues.push({ sound: "call", delayMs: 0 });
      }
    }
  }

  let liveFlips = 0;
  /** The last board card's place in its batch, in a run-out (for the hit and the winner's wait). */
  let lastBoard: number | null = null;
  for (const [key, index] of live) {
    const parts = key.split(":");
    switch (parts[0]) {
      case "deal":
        // Lands as the card does.
        cues.push({ sound: "deal", delayMs: index * t.dealGap + t.card });
        break;
      case "board":
        if (runOut) {
          // A run-out card shakes and lifts, then flips slowly: the snap comes as it starts to turn over.
          cues.push({ sound: "flip", delayMs: index * t.runOutGap + (t.runOutCard - t.runOutFlip) });
          lastBoard = Math.max(lastBoard ?? 0, index);
        } else {
          // The card drops for one --fx-card, then flips: the snap comes as it turns over.
          cues.push({ sound: "flip", delayMs: index * t.flopGap + t.card });
        }
        break;
      case "show":
        // A hand flipping face up at showdown (or as a run-out starts): the board's snap as it starts to
        // turn over. The seats flip one after another, --fx-fast apart (CLB-126).
        cues.push({ sound: "flip", delayMs: index * t.fast });
        liveFlips++;
        break;
      case "bet": {
        // A bet or a raise: a new amount above what was to call. Blinds posted with a new deal are silent; a
        // call is told from the player above.
        const amount = Number(parts[3]);
        if (sameHand && amount > prev.currentBet) cues.push({ sound: "chips", delayMs: 0 });
        break;
      }
    }
  }

  // A raise whose pill was swept (or never shown) still sets chips down, once.
  if (sweptRaise && !cues.some((c) => c.sound === "chips")) cues.push({ sound: "chips", delayMs: 0 });

  // The all-in run-out: a hit as the street's last card lands face up, and a drum roll under the pause
  // while more streets are to come (from the run-out's start, or from each street).
  if (runOut && lastBoard !== null) cues.push({ sound: "hit", delayMs: runOutWait(lastBoard, runOutT) });
  if (runOut && next !== null && next.runOut !== null && (live.has(RUN_OUT_FX_KEY) || lastBoard !== null)) {
    cues.push({ sound: "drumroll", delayMs: 0, durationMs: RUN_OUT_STREET_MS });
  }

  // Bets to the pot: the clatter comes as the pills land on it.
  if (sweepStarted) cues.push({ sound: "clatter", delayMs: t.sweep });

  // Winner: the chime comes with the gold banner, after the showdown flips and the last bets have slid in.
  if (live.has("win")) {
    // In a run-out it waits for the river's flip, which comes with the result.
    const after = runOut ? runOutWait(input.runOutRiver ?? null, runOutT) : 0;
    cues.push({ sound: "win", delayMs: winStart(liveFlips, t.card, t.fast, t.sweep, after) + t.winLift });
  }
  return cues;
}

/** The last seconds of a turn that tick, once a second. */
export const TICK_MS = 5_000;

/**
 * Which second of the last five it is (5 down to 1), or null outside them. Nothing ticks while paused
 * (the time left is frozen). The page plays a tick whenever this changes to a new number.
 */
export function tickSecond(msLeft: number | null, paused: boolean): number | null {
  if (paused || msLeft === null || msLeft <= 0 || msLeft > TICK_MS) return null;
  return Math.ceil(msLeft / 1000);
}

/** Whether to tick: a new second of the last five (the same one again, or leaving them, is silent). */
export const shouldTick = (prev: number | null, next: number | null): boolean => next !== null && next !== prev;
