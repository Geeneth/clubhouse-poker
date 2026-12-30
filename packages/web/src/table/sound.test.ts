import { describe, expect, test } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HandResultView, TablePlayerView, TableView } from "@clubhouse/server/protocol";
import { initialFx, trackFx, type FxState } from "../lib/liveFx";
import { initialBetFx, trackBets, type BetFxState } from "./betFx";
import { tableFxKeys } from "./gameState";
import { liveIndex } from "../lib/liveFx";
import { runOutFor, trackRunOut, type RunOutState } from "./runOut";
import { newLiveKeys, shouldTick, SOUND_LEVEL, soundCues, tickSecond, trackHandEnd, type HandEnd, type SoundCue, type SoundTimings } from "./sound";

function player(id: string, over: Partial<TablePlayerView> = {}): TablePlayerView {
  return { id, nickname: id, seat: 0, stack: 100, bet: 0, status: "active", connected: true, kicked: false, ...over };
}

function view(over: Partial<TableView> = {}): TableView {
  return {
    handNumber: 1, street: "preflop", stage: "betting", board: [], pot: 0, pots: [], currentBet: 0,
    blinds: { small: 1, big: 2 }, blindLevel: 1, nextBlindLevelAt: null, button: "a", smallBlind: "b", bigBlind: "c",
    toAct: "a", turnEndsAt: null, turnId: 1, turnMs: 30_000, players: [player("a"), player("b"), player("c")],
    waitingForRebuy: false, paused: false, pausedTurnMsLeft: null, pausedBlindMsLeft: null, runOut: null, kickedNicknames: [], ...over,
  };
}

const T: SoundTimings = { card: 400, dealGap: 200, flopGap: 400, fast: 250, sweep: 600, winLift: 300, runOutCard: 1000, runOutFlip: 700, runOutGap: 150 };
const ZERO: SoundTimings = { card: 0, dealGap: 0, flopGap: 0, fast: 0, sweep: 0, winLift: 0, runOutCard: 0, runOutFlip: 0, runOutGap: 0 };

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
  let runOut: RunOutState | null = null;
  let handEnd: HandEnd | null = null;
  const played: SoundCue[][] = [];
  return {
    played,
    send(message: Msg): SoundCue[] {
      if (message.type === "tableView") shown = message.view;
      if (message.type === "handResult") result = message.result;
      const fxBefore = fx, betsBefore = bets, handEndBefore = handEnd;
      fx = trackFx(fx, message, shown ? tableFxKeys(shown, result, message.type === "tableView") : null);
      bets = trackBets(bets, message, shown);
      handEnd = trackHandEnd(handEnd, message, betsBefore.prev, message.type === "tableView" ? shown : null);
      if (message.type === "tableView") runOut = trackRunOut(runOut, shown);
      const inRunOut = shown !== null && runOutFor(runOut, shown.handNumber) !== null;
      const cues = soundCues({
        prev: betsBefore.prev,
        next: message.type === "tableView" ? shown : null,
        live: newLiveKeys(fxBefore, fx),
        sweepStarted: bets.sweep !== null && bets.sweep !== betsBefore.sweep,
        runOut: inRunOut,
        runOutRiver: inRunOut && shown ? liveIndex(fx, shown.handNumber, `board:${shown.board.length - 1}`) : null,
        result: message.type === "handResult" ? message.result : null,
        handEnd: handEndBefore,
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

  test("a bet or raise sets chips down; a call sets them down quieter (CLB-126)", () => {
    const t = table();
    t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], toAct: "a" })));
    const bet = t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], toAct: "b", turnId: 2, currentBet: 10, players: [player("a", { bet: 10, stack: 90 }), player("b"), player("c")] })));
    expect(names(bet)).toEqual(["chips"]);
    const raise = t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], toAct: "c", turnId: 3, currentBet: 30, players: [player("a", { bet: 10, stack: 90 }), player("b", { bet: 30, stack: 70 }), player("c")] })));
    expect(names(raise)).toEqual(["chips"]);
    const call = t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], toAct: "a", turnId: 4, currentBet: 30, players: [player("a", { bet: 10, stack: 90 }), player("b", { bet: 30, stack: 70 }), player("c", { bet: 30, stack: 70 })] })));
    expect(names(call)).toEqual(["call"]);
    expect(SOUND_LEVEL.call).toBe("soft");
  });

  test("a call that ends the betting round sounds too, before its bets clatter to the pot (CLB-126)", () => {
    const t = table();
    t.send(tv(view({ toAct: "b", currentBet: 10, players: [player("a", { bet: 10, stack: 90 }), player("b", { bet: 2, stack: 98 }), player("c", { status: "folded" })] })));
    const cues = t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], pot: 20, toAct: "b", turnId: 2, players: [player("a", { stack: 90 }), player("b", { stack: 90 }), player("c", { status: "folded" })] })));
    expect(names(cues)).toEqual(["call", "flip", "flip", "flip", "clatter"]);
  });

  test("a call for the rest of the stack (all in) is a call; a fold, a check or a raise is not", () => {
    const flop = { street: "flop" as const, board: [card(2), card(3), card(4)] };
    const facing = view({ ...flop, toAct: "b", currentBet: 50, players: [player("a", { bet: 50, stack: 50 }), player("b", { stack: 30 }), player("c")] });
    const after = (b: Partial<TablePlayerView>, over: Partial<TableView> = {}) =>
      view({ ...flop, toAct: "c", turnId: 2, currentBet: 50, players: [player("a", { bet: 50, stack: 50 }), player("b", b), player("c")], ...over });
    const cuesFor = (next: TableView) => {
      const t = table();
      t.send(tv(facing));
      return names(t.send(tv(next)));
    };
    expect(cuesFor(after({ bet: 30, stack: 0, status: "allIn" }))).toEqual(["call"]);
    expect(cuesFor(after({ status: "folded" }))).toEqual([]);
    expect(cuesFor(after({ bet: 30, stack: 0 }, { currentBet: 50, toAct: "b", turnId: 1 }))).not.toContain("call");
    // A raise is chips, never also a call.
    const raise = view({ ...flop, toAct: "c", turnId: 2, currentBet: 100, players: [player("a", { bet: 50, stack: 50 }), player("b", { bet: 100, stack: 100 }), player("c")] });
    const t = table();
    t.send(tv(view({ ...flop, toAct: "b", currentBet: 50, players: [player("a", { bet: 50, stack: 50 }), player("b", { stack: 200 }), player("c")] })));
    expect(names(t.send(tv(raise)))).toEqual(["chips"]);
    // A check (nothing to call) taps, never calls.
    const c2 = table();
    c2.send(tv(view({ ...flop, toAct: "a" })));
    expect(names(c2.send(tv(view({ ...flop, toAct: "b", turnId: 2 }))))).toEqual(["check"]);
  });

  test("kicking an opponent is not a call, even when it ends the hand (CLB-128)", () => {
    // Heads-up preflop: the small blind (a, 5 in) faces the big blind's 10. The host kicks the big blind,
    // which ends the hand: a is paid the pot without putting in another chip.
    const facing = view({ toAct: "a", currentBet: 10, button: "a", smallBlind: "a", bigBlind: "b", players: [player("a", { bet: 5, stack: 95 }), player("b", { bet: 10, stack: 90 })] });
    const t = table();
    t.send(tv(facing));
    const cues = t.send(tv(view({
      ...facing, stage: "complete", toAct: null, turnId: 2, currentBet: 0, pot: 0,
      players: [player("a", { stack: 110 }), player("b", { stack: 90, status: "folded", kicked: true })],
      kickedNicknames: [{ playerId: "b", nickname: "b" }],
    })));
    expect(names(cues)).not.toContain("call");
    expect(names(cues)).not.toContain("check");
    // A kick that moves the turn on mid-hand (three-handed) is silent for the player who had it too.
    const three = view({ toAct: "a", currentBet: 10, players: [player("a", { bet: 5, stack: 95 }), player("b", { bet: 10, stack: 90 }), player("c", { bet: 10, stack: 90 })] });
    const t2 = table();
    t2.send(tv(three));
    const moved = t2.send(tv(view({ ...three, toAct: "c", turnId: 2, players: [player("a", { bet: 5, stack: 95 }), player("b", { bet: 10, stack: 90 }), player("c", { bet: 10, stack: 90 })] })));
    expect(names(moved)).not.toContain("call");
  });

  test("a raise that closes the round against a short all-in big blind sets chips down, not a call (CLB-128)", () => {
    // Blinds 40/80, the big blind (a) all in for 70, the button (c) folded. The small blind (b, 40 in,
    // 950 behind) raises to 200: nobody is left to answer, so the bets are swept and the run-out starts.
    const facing = view({
      toAct: "b", currentBet: 80, blinds: { small: 40, big: 80 }, button: "c", smallBlind: "b", bigBlind: "a",
      players: [player("a", { bet: 70, stack: 0, status: "allIn" }), player("b", { bet: 40, stack: 950 }), player("c", { stack: 1940, status: "folded" })],
    });
    const t = table();
    t.send(tv(facing));
    const cues = t.send(tv(view({
      ...facing, toAct: null, turnId: 2, currentBet: 0, pot: 270, runOut: { hands: [{ playerId: "a", hole: [card(9), card(10)] }, { playerId: "b", hole: [card(11), card(12)] }] },
      players: [player("a", { stack: 0, status: "allIn" }), player("b", { stack: 790 }), player("c", { stack: 1940, status: "folded" })],
    })));
    expect(names(cues)).toContain("chips");
    expect(names(cues).filter((n) => n === "chips")).toHaveLength(1);
    expect(names(cues)).not.toContain("call");
  });

  test("a raise shown by its pill sets chips down once, and a short all-in call is still a call (CLB-128)", () => {
    const flop = { street: "flop" as const, board: [card(2), card(3), card(4)] };
    const t = table();
    t.send(tv(view({ ...flop, toAct: "b", currentBet: 50, players: [player("a", { bet: 50, stack: 50 }), player("b", { stack: 200 }), player("c")] })));
    const raise = t.send(tv(view({ ...flop, toAct: "c", turnId: 2, currentBet: 100, players: [player("a", { bet: 50, stack: 50 }), player("b", { bet: 100, stack: 100 }), player("c")] })));
    expect(names(raise)).toEqual(["chips"]);
    // Short of the amount to call, all in, and it closes the round: still a call.
    const t2 = table();
    t2.send(tv(view({ ...flop, toAct: "b", currentBet: 50, players: [player("a", { bet: 50, stack: 50 }), player("b", { stack: 30 }), player("c", { status: "folded" })] })));
    const short = t2.send(tv(view({ ...flop, toAct: null, turnId: 2, currentBet: 0, pot: 80, players: [player("a", { stack: 50 }), player("b", { stack: 0, status: "allIn" }), player("c", { status: "folded" })] })));
    expect(names(short)).toContain("call");
    expect(names(short)).not.toContain("chips");
  });

  describe("a call or raise that ends the hand on the river (CLB-130)", () => {
    // The playtester's hand: blinds 5/10, heads-up, a (50 chips) and b (1,950) checked and called to the
    // river, 20 in the pot. a goes all in for 40; b either calls 40 or raises to 200, which nobody can
    // answer, so the hand is shown down and paid out at once and b's uncalled 160 comes back. The paid-out
    // views are the same either way: only the hand's result tells them apart.
    const board = [card(2), card(3), card(4), card(5), card(9)];
    const river = { street: "river" as const, board, blinds: { small: 5, big: 10 }, button: "a", smallBlind: "a", bigBlind: "b" };
    const facing = view({
      ...river, pot: 20, toAct: "b", turnId: 8, currentBet: 40,
      players: [player("a", { bet: 40, stack: 0, status: "allIn" }), player("b", { stack: 1940 })],
    });
    // b wins either way: 1,940 - 40 + 100 (or 1,940 - 200 + 160 + 100).
    const ended = view({
      ...river, stage: "complete", pot: 0, toAct: null, turnId: null, currentBet: 0,
      players: [player("a", { stack: 0, status: "out" }), player("b", { stack: 2000 })],
    });
    const resultFor = (returned: number): HandResultView => ({
      handNumber: 1, endedBy: "showdown", board, pots: [{ amount: 100, winners: [{ playerId: "b", amount: 100 }] }],
      winners: [{ playerId: "b", amount: 100 }], returned: returned > 0 ? [{ playerId: "b", amount: returned }] : [],
      revealed: [
        { playerId: "a", hole: [card(7), card(8)], category: "high-card", ranks: [9], cards: [] },
        { playerId: "b", hole: [card(14), card(14)], category: "pair", ranks: [14], cards: [] },
      ],
    }) as unknown as HandResultView;
    const play = (returned: number) => {
      const t = table();
      t.send(tv(facing));
      const view = names(t.send(tv(ended)));
      const result = names(t.send({ type: "handResult", result: resultFor(returned) }));
      return { view, result };
    };

    test("a raise over the all-in sets chips down, not a call", () => {
      const { view, result } = play(160);
      expect(view).toContain("clatter");
      expect([...view, ...result]).not.toContain("call");
      expect([...view, ...result].filter((n) => n === "chips")).toHaveLength(1);
      expect(result[0]).toBe("chips");
    });

    test("a plain call is still a call, once", () => {
      const { view, result } = play(0);
      expect([...view, ...result]).not.toContain("chips");
      expect([...view, ...result].filter((n) => n === "call")).toHaveLength(1);
      expect(result[0]).toBe("call");
    });

    test("a fold, a kick or a reconnect's snapshot is neither", () => {
      // b folds: a wins the pot.
      const t = table();
      t.send(tv(facing));
      t.send(tv(view({ ...ended, players: [player("a", { stack: 100 }), player("b", { stack: 1940, status: "folded" })] })));
      const folded = names(t.send({ type: "handResult", result: { ...resultFor(0), endedBy: "fold", revealed: [] } }));
      expect(folded).not.toContain("call");
      expect(folded).not.toContain("chips");
      // The host kicks b, which ends the hand.
      const k = table();
      k.send(tv(facing));
      k.send(tv(view({ ...ended, kickedNicknames: [{ playerId: "b", nickname: "b" }], players: [player("a", { stack: 100 }), player("b", { stack: 1940, status: "folded", kicked: true })] })));
      expect(names(k.send({ type: "handResult", result: resultFor(0) }))).not.toContain("call");
      // The table screen reconnects to a finished hand: its view and result just appear.
      const r = table();
      r.send(tv(facing));
      r.send({ type: "reconnected" });
      r.send(tv(ended));
      const snapshot = names(r.send({ type: "handResult", result: resultFor(160) }));
      expect(snapshot).not.toContain("chips");
      expect(snapshot).not.toContain("call");
    });
  });

  test("the hand's end is kept until its result, and only for that hand (CLB-130)", () => {
    const facing = view({ street: "river", toAct: "b", currentBet: 40 });
    const ended = view({ street: "river", stage: "complete", toAct: null, turnId: null });
    const end = trackHandEnd(null, { type: "tableView" }, facing, ended);
    expect(end).toEqual({ before: facing, ended });
    // A repeat of the paid-out view (a phone dropping, say) keeps it; the result or a reconnect clears it.
    expect(trackHandEnd(end, { type: "tableView" }, ended, { ...ended, players: [] })).toBe(end);
    expect(trackHandEnd(end, { type: "handResult" }, ended, null)).toBeNull();
    expect(trackHandEnd(end, { type: "reconnected" }, ended, null)).toBeNull();
    // The next hand's deal clears it too, and the middle of a hand never sets it.
    expect(trackHandEnd(end, { type: "tableView" }, ended, view({ handNumber: 2 }))).toBeNull();
    expect(trackHandEnd(null, { type: "tableView" }, view(), view({ toAct: "b", turnId: 2 }))).toBeNull();
    expect(trackHandEnd(null, { type: "tableView" }, null, ended)).toBeNull();
  });

  test("a check is two knuckle taps", () => {
    const t = table();
    t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], toAct: "a" })));
    const cues = t.send(tv(view({ street: "flop", board: [card(2), card(3), card(4)], toAct: "b", turnId: 2 })));
    expect(names(cues)).toEqual(["check"]);
  });

  test("a closing check on the river taps whether the checker wins, splits or loses at showdown (CLB-129)", () => {
    // Heads-up on the river, 40 in the pot, nothing bet: a has checked, and b's check ends the hand, which
    // is paid out in the same view. The tap must not give away who won before the hands are shown.
    const board = [card(2), card(3), card(4), card(5), card(9)];
    const river = { street: "river" as const, board, pot: 40, button: "a", smallBlind: "a", bigBlind: "b" };
    const facing = view({ ...river, toAct: "b", turnId: 5, players: [player("a", { stack: 80 }), player("b", { stack: 80 })] });
    const cuesFor = (aStack: number, bStack: number) => {
      const t = table();
      t.send(tv(facing));
      return names(t.send(tv(view({
        ...river, stage: "complete", toAct: null, turnId: 6, pot: 0,
        players: [player("a", { stack: aStack }), player("b", { stack: bStack })],
      }))));
    };
    expect(cuesFor(80, 120)).toContain("check"); // b wins
    expect(cuesFor(100, 100)).toContain("check"); // split
    expect(cuesFor(120, 80)).toContain("check"); // b loses
    // Still only a tap: never a call or chips.
    for (const cues of [cuesFor(80, 120), cuesFor(100, 100), cuesFor(120, 80)]) {
      expect(cues.filter((n) => n === "check")).toHaveLength(1);
      expect(cues).not.toContain("call");
      expect(cues).not.toContain("chips");
    }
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
    // Each hand snaps as it lands face up, halfway through its 400ms flip, and the hands start 250ms
    // apart (CLB-126, CLB-132): 0 + 200 and 250 + 200.
    // Two hands flip 250ms apart, each taking 400ms: 650ms, then the 300ms lift.
    expect(cues).toEqual([
      { sound: "flip", delayMs: 200 },
      { sound: "flip", delayMs: 450 },
      { sound: "win", delayMs: 950 },
    ]);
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

  test("the all-in drum roll and hit are big sounds", () => {
    expect(SOUND_LEVEL.drumroll).toBe("big");
    expect(SOUND_LEVEL.hit).toBe("big");
    const soft = Object.entries(SOUND_LEVEL).filter(([, l]) => l === "soft").map(([n]) => n).sort();
    expect(soft).toEqual(["bell", "call", "check", "chips", "clatter", "deal", "flip", "tick"]);
  });
});

describe("the all-in run-out (CLB-118)", () => {
  const hands = [
    { playerId: "a", hole: [card(14), card(14)] },
    { playerId: "b", hole: [card(13), card(12)] },
  ];
  const allIn = { players: [player("a", { status: "allIn", stack: 0 }), player("b", { status: "allIn", stack: 0 }), player("c", { status: "folded" })], toAct: null, turnId: null };
  const board5 = [card(2), card(3), card(4), card(5), card(9)];
  const result = {
    handNumber: 1,
    endedBy: "showdown",
    winners: [{ playerId: "a", amount: 200 }],
    pots: [{ amount: 200, winners: [{ playerId: "a", amount: 200 }] }],
    revealed: [
      { playerId: "a", hole: [card(14), card(14)], category: "pair", ranks: [14], cards: [] },
      { playerId: "b", hole: [card(13), card(12)], category: "high-card", ranks: [13], cards: [] },
    ],
    returned: [],
  } as unknown as HandResultView;
  /** A preflop all-in run out street by street, as the server sends it: start, flop, turn, then the river with the result. */
  function runOut(timings: SoundTimings = T) {
    const t = table(timings);
    t.send(tv(view({ toAct: "a" })));
    const start = t.send(tv(view({ ...allIn, runOut: { hands } })));
    const flop = t.send(tv(view({ ...allIn, street: "flop", board: board5.slice(0, 3), runOut: { hands } })));
    const turn = t.send(tv(view({ ...allIn, street: "turn", board: board5.slice(0, 4), runOut: { hands } })));
    const river = t.send(tv(view({ ...allIn, street: "river", stage: "complete", board: board5, runOut: null })));
    const win = t.send({ type: "handResult", result });
    return { start, flop, turn, river, win };
  }

  test("bets swept as a run-out starts clatter to the pot, once (CLB-131)", () => {
    // b is all in for 1,000 preflop and a calls: the server sweeps the bets and starts the run-out.
    const t = table();
    t.send(tv(view({ toAct: "a", currentBet: 1000, players: [player("a", { bet: 20, stack: 980 }), player("b", { bet: 1000, stack: 0, status: "allIn" }), player("c", { status: "folded" })] })));
    const start = t.send(tv(view({ ...allIn, pot: 2000, runOut: { hands } })));
    expect(names(start)).toEqual(expect.arrayContaining(["call", "drumroll", "clatter"]));
    expect(start.filter((c) => c.sound === "clatter")).toEqual([{ sound: "clatter", delayMs: 600 }]);
    const flop = t.send(tv(view({ ...allIn, pot: 2000, street: "flop", board: board5.slice(0, 3), runOut: { hands } })));
    expect(names(flop)).not.toContain("clatter");
  });

  test("a drum roll under each pause while more streets are to come", () => {
    const { start, flop, turn, river } = runOut();
    expect(start.filter((c) => c.sound === "drumroll")).toEqual([{ sound: "drumroll", delayMs: 0, durationMs: 1500 }]);
    expect(names(flop).filter((n) => n === "drumroll")).toHaveLength(1);
    expect(names(turn).filter((n) => n === "drumroll")).toHaveLength(1);
    // Nothing is left after the river, so no roll.
    expect(names(river)).not.toContain("drumroll");
  });

  test("the hands still in snap as they flip face up at the run-out's start, and never again (CLB-126)", () => {
    const { start, flop, river, win } = runOut();
    expect(start.filter((c) => c.sound === "flip")).toEqual([{ sound: "flip", delayMs: 200 }, { sound: "flip", delayMs: 450 }]);
    // The flop's snaps are its three board cards; the result flips no hand again.
    expect(names(flop).filter((n) => n === "flip")).toHaveLength(3);
    expect(names(river).filter((n) => n === "flip")).toHaveLength(1);
    expect(names(win)).not.toContain("flip");
  });

  test("each street's cards snap as they start their slow flip, and a hit lands with the last one", () => {
    const { flop, turn, river } = runOut();
    // Each card shakes and lifts for 300ms, then flips for 700ms; the flop's cards are 150ms apart.
    expect(flop.filter((c) => c.sound === "flip").map((c) => c.delayMs)).toEqual([300, 450, 600]);
    expect(flop.filter((c) => c.sound === "hit")).toEqual([{ sound: "hit", delayMs: 1300 }]);
    expect(turn.filter((c) => c.sound === "hit")).toEqual([{ sound: "hit", delayMs: 1000 }]);
    expect(river.filter((c) => c.sound === "hit")).toEqual([{ sound: "hit", delayMs: 1000 }]);
  });

  test("the winner's chime waits for the river's flip, and the hands shown at the start don't flip again", () => {
    const { win } = runOut();
    // The river lands 1000ms after it arrives (with the result), then the 300ms lift.
    expect(win).toEqual([{ sound: "win", delayMs: 1300 }]);
  });

  test("under reduced motion the run-out still rolls and hits, at once", () => {
    const { flop, win } = runOut(ZERO);
    expect(names(flop)).toEqual(expect.arrayContaining(["flip", "hit", "drumroll"]));
    expect(flop.every((c) => c.delayMs === 0)).toBe(true);
    expect(win).toEqual([{ sound: "win", delayMs: 0 }]);
  });

  test("a hand with no run-out never rolls or hits", () => {
    const t = table();
    t.send(tv(view({ toAct: "a" })));
    const flop = t.send(tv(view({ street: "flop", board: board5.slice(0, 3), toAct: "a" })));
    expect(names(flop)).not.toContain("hit");
    expect(names(flop)).not.toContain("drumroll");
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
