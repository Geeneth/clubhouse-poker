import { describe, expect, test } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HandResultView, TablePlayerView, TableView } from "@clubhouse/server/protocol";
import { initialFx, trackFx, type FxState } from "../lib/liveFx";
import { initialBetFx, trackBets, type BetFxState } from "./betFx";
import { tableFxKeys } from "./gameState";
import { newLiveKeys, shouldTick, SOUND_LEVEL, soundCues, tickSecond, type SoundCue, type SoundTimings } from "./sound";

function player(id: string, over: Partial<TablePlayerView> = {}): TablePlayerView {
  return { id, nickname: id, seat: 0, stack: 100, bet: 0, status: "active", connected: true, kicked: false, ...over };
}

function view(over: Partial<TableView> = {}): TableView {
  return {
    handNumber: 1, street: "preflop", stage: "betting", board: [], pot: 0, pots: [], currentBet: 0,
    blinds: { small: 1, big: 2 }, blindLevel: 1, nextBlindLevelAt: null, button: "a", smallBlind: "b", bigBlind: "c",
    toAct: "a", turnEndsAt: null, turnId: 1, turnMs: 30_000, players: [player("a"), player("b"), player("c")],
    waitingForRebuy: false, paused: false, pausedTurnMsLeft: null, pausedBlindMsLeft: null, runOut: null, ...over,
  };
}

const T: SoundTimings = { card: 400, dealGap: 200, flopGap: 400, fast: 250, sweep: 600, winLift: 300 };
const ZERO: SoundTimings = { card: 0, dealGap: 0, flopGap: 0, fast: 0, sweep: 0, winLift: 0 };

type Msg = { type: "tableView"; view: TableView } | { type: "handResult"; result: HandResultView } | { type: "reconnected" };

/**
 * A fake table page: it runs the same trackers the real one does, and records every sound asked for
 * instead of playing it (the faked audio output).
 */
function table(timings: SoundTimings = T) {
  let fx: FxState = initialFx;
  let bets: BetFxState = initialBetFx;
  let shown: TableView | null = null;
  let result: HandResultView | null = null;
  const played: SoundCue[][] = [];
  return {
    played,
    send(message: Msg): SoundCue[] {
      if (message.type === "tableView") shown = message.view;
      if (message.type === "handResult") result = message.result;
      const fxBefore = fx, betsBefore = bets;
      fx = trackFx(fx, message, shown ? tableFxKeys(shown, result, message.type === "tableView") : null);
      bets = trackBets(bets, message, shown);
      const cues = soundCues({
        prev: betsBefore.prev,
        next: message.type === "tableView" ? shown : null,
        live: newLiveKeys(fxBefore, fx),
        sweepStarted: bets.sweep !== null && bets.sweep !== betsBefore.sweep,
        timings,
      });
      played.push(cues);
      return cues;
    },
  };
}

const tv = (v: TableView): Msg => ({ type: "tableView", view: v });
const names = (cues: readonly SoundCue[]) => cues.map((c) => c.sound);
const card = (rank: number) => ({ rank, suit: "spades" as const });

describe("which sound each game event asks for", () => {
  test("a new deal snaps once per card dealt, each as its card lands", () => {
    const t = table();
    const cues = t.send(tv(view({ players: [player("a"), player("b", { bet: 1 }), player("c", { bet: 2 })], currentBet: 2 })));
    const deals = cues.filter((c) => c.sound === "deal");
    expect(deals).toHaveLength(6);
    expect(deals.map((c) => c.delayMs)).toEqual([400, 600, 800, 1000, 1200, 1400]);
    // The blinds posted with the deal are not a bet or raise.
    expect(names(cues)).not.toContain("chips");
  });

  test("a folded or busted seat gets no cards, so no snap", () => {
    const t = table();
    const cues = t.send(tv(view({ players: [player("a"), player("b"), player("c", { status: "out", stack: 0 })] })));
    expect(names(cues).filter((n) => n === "deal")).toHaveLength(4);
  });

  test("each board card that flips makes a heavier snap as it turns over", () => {
    const t = table();
    t.send(tv(view({ street: "preflop", toAct: null })));
    const flop = t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], toAct: "a", turnId: 2 })));
    expect(flop.filter((c) => c.sound === "flip").map((c) => c.delayMs)).toEqual([400, 800, 1200]);
    const turn = t.send(tv(view({ street: "turn", board: [card(2), card(3), card(4), card(5)], toAct: "a", turnId: 3 })));
    expect(turn.filter((c) => c.sound === "flip")).toEqual([{ sound: "flip", delayMs: 400 }]);
  });

  test("a bet or raise sets chips down; a call doesn't", () => {
    const t = table();
    t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], toAct: "a" })));
    const bet = t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], toAct: "b", turnId: 2, currentBet: 10, players: [player("a", { bet: 10, stack: 90 }), player("b"), player("c")] })));
    expect(names(bet)).toEqual(["chips"]);
    const raise = t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], toAct: "c", turnId: 3, currentBet: 30, players: [player("a", { bet: 10, stack: 90 }), player("b", { bet: 30, stack: 70 }), player("c")] })));
    expect(names(raise)).toEqual(["chips"]);
    const call = t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], toAct: "a", turnId: 4, currentBet: 30, players: [player("a", { bet: 10, stack: 90 }), player("b", { bet: 30, stack: 70 }), player("c", { bet: 30, stack: 70 })] })));
    expect(names(call)).toEqual([]);
  });

  test("a check is two knuckle taps", () => {
    const t = table();
    t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], toAct: "a" })));
    const cues = t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], toAct: "b", turnId: 2 })));
    expect(names(cues)).toEqual(["check"]);
  });

  test("the big blind's check that ends preflop taps too, and the flop flips after it", () => {
    const t = table();
    const players = [player("a", { bet: 2, stack: 98 }), player("b", { bet: 2, stack: 98 }), player("c", { bet: 2, stack: 98 })];
    t.send(tv(view({ toAct: "c", currentBet: 2, players })));
    const cues = t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], pot: 6, toAct: "a", turnId: 2, players: players.map((p) => ({ ...p, bet: 0 })) })));
    expect(names(cues)).toEqual(["check", "flip", "flip", "flip", "clatter"]);
  });

  test("a fold, a disconnect, a pause or a resume is not a check", () => {
    const t = table();
    t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], toAct: "a" })));
    expect(names(t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], toAct: "b", turnId: 2, players: [player("a", { status: "folded" }), player("b"), player("c")] }))))).toEqual([]);
    expect(names(t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], toAct: "b", turnId: 2, players: [player("a", { status: "folded" }), player("b", { connected: false }), player("c")] }))))).toEqual([]);
    expect(names(t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], toAct: "b", turnId: 2, paused: true, players: [player("a", { status: "folded" }), player("b"), player("c")] }))))).toEqual([]);
    expect(names(t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], toAct: "b", turnId: 3, players: [player("a", { status: "folded" }), player("b"), player("c")] }))))).toEqual([]);
  });

  test("bets going to the pot clatter as they land", () => {
    const t = table();
    t.send(tv(view({ toAct: "b", currentBet: 10, players: [player("a", { bet: 10, stack: 90 }), player("b", { bet: 10, stack: 90 }), player("c", { status: "folded" })] })));
    const cues = t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], pot: 20, toAct: "a", turnId: 2, players: [player("a", { stack: 90 }), player("b", { stack: 90 }), player("c", { status: "folded" })] })));
    expect(cues.find((c) => c.sound === "clatter")).toEqual({ sound: "clatter", delayMs: 600 });
  });

  test("a winner gets the big chime, with the banner: after the showdown flips and the last bets", () => {
    const t = table();
    const river = view({ street: "river", board: [card(2), card(3), card(4), card(5), card(9)], toAct: "a" });
    t.send(tv(river));
    const over = { ...river, stage: "complete" as const, toAct: null, turnId: null };
    t.send(tv(over));
    const result: HandResultView = {
      handNumber: 1,
      endedBy: "showdown",
      winners: [{ playerId: "a", amount: 30 }],
      pots: [{ amount: 30, winners: [{ playerId: "a", amount: 30 }] }],
      revealed: [
        { playerId: "a", hole: [card(14), card(14)], category: "pair", ranks: [14], cards: [] },
        { playerId: "b", hole: [card(13), card(12)], category: "high-card", ranks: [13], cards: [] },
      ],
      returned: [],
    } as unknown as HandResultView;
    const cues = t.send({ type: "handResult", result });
    // Two hands flip 250ms apart, each taking 400ms: 650ms, then the 300ms lift.
    expect(cues).toEqual([{ sound: "win", delayMs: 950 }]);
    expect(SOUND_LEVEL.win).toBe("big");
  });

  test("a win by everyone folding chimes too", () => {
    const t = table();
    t.send(tv(view({ toAct: "a" })));
    t.send(tv(view({ stage: "complete", toAct: null, turnId: null, players: [player("a", { status: "folded" }), player("b", { status: "folded" }), player("c")] })));
    const result = { handNumber: 1, endedBy: "fold", winners: [{ playerId: "c", amount: 3 }], pots: [], revealed: [], returned: [] } as unknown as HandResultView;
    expect(names(t.send({ type: "handResult", result }))).toEqual(["win"]);
  });

  test("blinds going up ring a single bell as the hand at the new level is dealt", () => {
    const t = table();
    t.send(tv(view({ blindLevel: 1 })));
    const same = t.send(tv(view({ handNumber: 2, blindLevel: 1 })));
    expect(names(same)).not.toContain("bell");
    const up = t.send(tv(view({ handNumber: 3, blindLevel: 2, blinds: { small: 2, big: 4 } })));
    expect(names(up).filter((n) => n === "bell")).toEqual(["bell"]);
  });

  test("a reload's snapshot is silent; the next live change sounds again", () => {
    const t = table();
    t.send({ type: "reconnected" });
    const snapshot = t.send(tv(view({ handNumber: 4, blindLevel: 3, street: "flop", board: [card(2), card(3), card(4)], toAct: "a" })));
    expect(snapshot).toEqual([]);
    const check = t.send(tv(view({ handNumber: 4, blindLevel: 3, street: "flop", board: [card(2), card(3), card(4)], toAct: "b", turnId: 2 })));
    expect(names(check)).toEqual(["check"]);
  });

  test("under reduced motion the sounds still play, just at once", () => {
    const t = table(ZERO);
    const cues = t.send(tv(view()));
    expect(cues.length).toBe(6);
    expect(cues.every((c) => c.delayMs === 0)).toBe(true);
  });

  test("the all-in drum roll and hit are big sounds (CLB-113 wires them to the run-out)", () => {
    expect(SOUND_LEVEL.drumroll).toBe("big");
    expect(SOUND_LEVEL.hit).toBe("big");
    const soft = Object.entries(SOUND_LEVEL).filter(([, l]) => l === "soft").map(([n]) => n).sort();
    expect(soft).toEqual(["bell", "check", "chips", "clatter", "deal", "flip", "tick"]);
  });
});

describe("the last five seconds of a turn", () => {
  test("tick once each second from 5 down to 1, never outside them", () => {
    expect(tickSecond(null, false)).toBeNull();
    expect(tickSecond(9_000, false)).toBeNull();
    expect(tickSecond(5_001, false)).toBeNull();
    expect(tickSecond(5_000, false)).toBe(5);
    expect(tickSecond(4_200, false)).toBe(5);
    expect(tickSecond(4_000, false)).toBe(4);
    expect(tickSecond(1, false)).toBe(1);
    expect(tickSecond(0, false)).toBeNull();
  });

  test("a whole turn's last five seconds, sampled every 100ms, tick exactly five times", () => {
    let last: number | null = null;
    let ticks = 0;
    for (let ms = 8_000; ms >= -500; ms -= 100) {
      const s = tickSecond(ms, false);
      if (shouldTick(last, s)) ticks++;
      last = s;
    }
    expect(ticks).toBe(5);
  });

  test("nothing ticks while paused", () => {
    expect(tickSecond(3_000, true)).toBeNull();
    expect(shouldTick(3, null)).toBe(false);
    expect(shouldTick(3, 3)).toBe(false);
    expect(shouldTick(null, 3)).toBe(true);
  });
});

describe("phones never play sound", () => {
  test("no phone page code imports the sound modules or Web Audio", () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "controller");
    const files = readdirSync(dir).filter((f) => !f.endsWith(".test.ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = readFileSync(join(dir, file), "utf8");
      expect(text, file).not.toMatch(/lib\/audio|table\/sound|soundSettings|AudioContext/);
    }
  });
});
