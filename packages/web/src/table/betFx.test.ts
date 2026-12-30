import { describe, expect, test } from "vitest";
import type { TablePlayerView, TableView } from "@clubhouse/server/protocol";
import { initialBetFx, trackBets, type BetFxState } from "./betFx";
import { betFxKey, POT_POINT, seatLayout, sweepOffset, tableFxKeys } from "./gameState";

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

const tv = { type: "tableView" } as const;
const feed = (views: TableView[], state: BetFxState = initialBetFx) => views.reduce((s, v) => trackBets(s, tv, v), state);

const preflopBets = view({ players: [player("a", { bet: 10 }), player("b", { bet: 10 }), player("c", { bet: 0, status: "folded" })] });
const flop = view({ street: "flop", pot: 20, pots: [{ amount: 20, eligible: ["a", "b"] }], players: [player("a"), player("b"), player("c", { status: "folded" })] });

describe("bets sliding to the pot", () => {
  test("the end of a betting round sweeps the bets that were on the table, holding the old pot", () => {
    const s = feed([preflopBets, flop]);
    expect(s.sweep).toEqual({
      id: 1,
      hand: 1,
      pills: [{ playerId: "a", amount: 10 }, { playerId: "b", amount: 10 }],
      held: { total: 20, pots: [] },
    });
  });

  test("no sweep while the round goes on, or when the round ended with no bets", () => {
    expect(feed([view(), view({ players: [player("a", { bet: 5 })] })]).sweep).toBeNull();
    expect(feed([view({ street: "flop" }), view({ street: "turn" })]).sweep).toBeNull();
  });

  test("the hand ending sweeps the last bets too", () => {
    const done = view({ stage: "complete", players: [player("a"), player("b"), player("c")] });
    expect(feed([preflopBets, done]).sweep?.pills).toHaveLength(2);
  });

  test("a new hand never sweeps the last hand's bets", () => {
    expect(feed([preflopBets, view({ handNumber: 2, street: "preflop" })]).sweep).toBeNull();
  });

  test("each sweep gets the next id; other messages change nothing", () => {
    const turnBets = view({ street: "flop", pot: 20, players: [player("a", { bet: 30 }), player("b", { bet: 30 })] });
    const turn = view({ street: "turn", pot: 80, players: [player("a"), player("b")] });
    const s = feed([preflopBets, flop, turnBets, turn]);
    expect(s.sweep?.id).toBe(2);
    expect(s.sweep?.held.total).toBe(80);
    expect(trackBets(s, { type: "handResult" }, turn)).toBe(s);
  });

  test("after a reconnect the first view is the baseline: nothing sweeps", () => {
    const before = feed([preflopBets]);
    const reconnected = trackBets(before, { type: "reconnected" }, preflopBets);
    expect(reconnected.prev).toBeNull();
    expect(feed([flop], reconnected).sweep).toBeNull();
  });

  test("an all-in run-out starting sweeps the street's bets, and its later streets sweep nothing more (CLB-131)", () => {
    // Heads-up: b is all in for 1,000 and a calls. The server sweeps the bets into the pot and starts the
    // run-out on the same street, before any board card comes.
    const hands = { hands: [{ playerId: "a", hole: [] }, { playerId: "b", hole: [] }] };
    const facing = view({ toAct: "a", currentBet: 1000, players: [player("a", { bet: 20, stack: 980 }), player("b", { bet: 1000, stack: 0, status: "allIn" })] });
    const allIn = [player("a", { stack: 0, status: "allIn" }), player("b", { stack: 0, status: "allIn" })];
    const start = view({ toAct: null, currentBet: 0, pot: 2000, pots: [{ amount: 2000, eligible: ["a", "b"] }], players: allIn, runOut: hands });
    const s = feed([facing, start]);
    expect(s.sweep).toEqual({
      id: 1,
      hand: 1,
      pills: [{ playerId: "a", amount: 20 }, { playerId: "b", amount: 1000 }],
      held: { total: 1020, pots: [] },
    });
    const flopOut = view({ ...start, street: "flop", runOut: hands });
    expect(feed([flopOut], s).sweep).toBe(s.sweep);
    // A run-out view after a reconnect is only the baseline.
    expect(feed([start], { prev: null, sweep: null }).sweep).toBeNull();
  });

  test("with side pots, the held pot is the one shown before the round ended", () => {
    // c is all-in for 50 on the flop; a and b bet 200 each. Before the turn: main 150 (from 50 each) and side 300.
    const pots = [{ amount: 60, eligible: ["a", "b", "c"] }];
    const flopBets = view({ street: "flop", pot: 60, pots, players: [player("a", { bet: 200 }), player("b", { bet: 200 }), player("c", { bet: 50, status: "allIn", stack: 0 })] });
    const turnPots = [{ amount: 210, eligible: ["a", "b", "c"] }, { amount: 300, eligible: ["a", "b"] }];
    const turn = view({ street: "turn", pot: 510, pots: turnPots, players: [player("a"), player("b"), player("c", { status: "allIn", stack: 0 })] });
    const s = feed([flopBets, turn]);
    expect(s.sweep?.held).toEqual({ total: 510, pots });
    // Once the slide is over the page shows the view's own pots, which add up to the same total.
    expect(turnPots.reduce((sum, p) => sum + p.amount, 0)).toBe(s.sweep?.held.total);
  });
});

describe("bet pill keys and the slide's aim", () => {
  test("each bet pill has a key per street and amount, so a raise is a new pill", () => {
    const v = view({ players: [player("a", { bet: 2 }), player("b")] });
    expect(tableFxKeys(v, null, true).keys).toContain("bet:preflop:a:2");
    expect(tableFxKeys(v, null, true).keys.filter((k) => k.startsWith("bet:"))).toEqual(["bet:preflop:a:2"]);
    expect(betFxKey(view({ street: "flop" }), "a", 2)).not.toBe(betFxKey(v, "a", 2));
  });

  test("every seat's pill lands on the pot", () => {
    for (let n = 2; n <= 8; n++) {
      for (const slot of seatLayout(n)) {
        const to = sweepOffset(slot.bet);
        // Pill centre plus the offset is the pot point, give or take the pill's own size.
        const cx = slot.bet.x + (slot.bet.anchor === "left" ? 55 : slot.bet.anchor === "right" ? -55 : 0);
        const cy = slot.bet.y + (slot.bet.anchor === "top" ? 20 : slot.bet.anchor === "bottom" ? -20 : 0);
        expect([cx + to.x, cy + to.y]).toEqual([POT_POINT.x, POT_POINT.y]);
      }
    }
  });
});
