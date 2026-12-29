// Which sound each game moment asks for on the TV (CLB-114). Pure: the table page feeds it what
// changed with each server message and plays what comes back through lib/audio.ts. Phones never
// use this module: sound plays only on the shared screen.
//
// The mapping, from the ticket:
//   Card dealt                 quick card snap, one per card        soft   ("deal")
//   Board card flips           slightly heavier snap                soft   ("flip")
//   Bet or raise               a few chips set down                 soft   ("chips")
//   Check                      two knuckle taps                     soft   ("check")
//   Bets to the pot            short chip clatter                   soft   ("clatter")
//   Last 5 seconds of a turn   quiet tick each second               soft   ("tick")
//   Winner                     bright chime, then chips pouring     big    ("win")
//   All-in run-out             low drum roll under each pause,
//                              a hit on each flip                   big    ("drumroll", "hit")
//   Blinds go up               single bell                          soft   ("bell")
//
// The all-in run-out sounds exist but nothing asks for them yet: CLB-113 wires them to the run-out.
//
// Like the effects, only what is seen live makes a sound: what the screen shows when it opens or comes
// back (a reload's snapshot) is silent, because the live-effects tracker and the bets tracker both
// treat it as the baseline.
import type { TableView } from "@clubhouse/server/protocol";
import type { FxState } from "../lib/liveFx";
import { winStart } from "./gameState";

export type SoundName = "deal" | "flip" | "chips" | "check" | "clatter" | "tick" | "win" | "bell" | "drumroll" | "hit";

/** How loud each sound is: short and soft, with the two big ones (winner, all-in run-out) louder. */
export const SOUND_LEVEL: Readonly<Record<SoundName, "soft" | "big">> = {
  deal: "soft",
  flip: "soft",
  chips: "soft",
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
  readonly timings: SoundTimings;
}

/** The sounds one server message asks for, in the order they play. */
export function soundCues(input: SoundInput): SoundCue[] {
  const { prev, next, live, sweepStarted, timings: t } = input;
  const cues: SoundCue[] = [];
  const sameHand = prev !== null && next !== null && prev.handNumber === next.handNumber;

  // Blinds go up: the new level applies from the next hand, so the bell rings as that hand starts.
  if (prev !== null && next !== null && next.handNumber > prev.handNumber && next.blindLevel > prev.blindLevel) {
    cues.push({ sound: "bell", delayMs: 0 });
  }

  // A check: the player whose turn it was is still in, put in no chips, and the turn moved on.
  if (sameHand && prev.stage === "betting" && prev.toAct !== null && prev.paused === next.paused) {
    const before = prev.players.find((p) => p.id === prev.toAct);
    const after = next.players.find((p) => p.id === prev.toAct);
    const moved = next.toAct !== prev.toAct || next.street !== prev.street || next.stage !== prev.stage;
    if (before && after && moved && after.status === "active" && after.stack === before.stack && before.bet === prev.currentBet) {
      cues.push({ sound: "check", delayMs: 0 });
    }
  }

  let liveFlips = 0;
  for (const [key, index] of live) {
    const parts = key.split(":");
    switch (parts[0]) {
      case "deal":
        // Lands as the card does.
        cues.push({ sound: "deal", delayMs: index * t.dealGap + t.card });
        break;
      case "board":
        // The card drops for one --fx-card, then flips: the snap comes as it turns over.
        cues.push({ sound: "flip", delayMs: index * t.flopGap + t.card });
        break;
      case "show":
        liveFlips++;
        break;
      case "bet": {
        // A bet or a raise: a new amount above what was to call. Blinds posted with a new deal, and calls, are silent.
        const amount = Number(parts[3]);
        if (sameHand && amount > prev.currentBet) cues.push({ sound: "chips", delayMs: 0 });
        break;
      }
    }
  }

  // Bets to the pot: the clatter comes as the pills land on it.
  if (sweepStarted) cues.push({ sound: "clatter", delayMs: t.sweep });

  // Winner: the chime comes with the gold banner, after the showdown flips and the last bets have slid in.
  if (live.has("win")) {
    cues.push({ sound: "win", delayMs: winStart(liveFlips, t.card, t.fast, t.sweep) + t.winLift });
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
