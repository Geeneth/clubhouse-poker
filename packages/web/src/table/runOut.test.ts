import { describe, expect, test } from "vitest";
import type { TablePlayerView, TableView } from "@clubhouse/server/protocol";
import { RUN_OUT_FX_KEY, runOutDims, runOutFor, runOutHole, runOutWait, trackRunOut } from "./runOut";
import { seatDisplay, tableFxKeys, winStart } from "./gameState";

function player(id: string, over: Partial<TablePlayerView> = {}): TablePlayerView {
  return { id, nickname: id, seat: 0, stack: 100, bet: 0, status: "active", connected: true, kicked: false, ...over };
}

function view(over: Partial<TableView> = {}): TableView {
  return {
    handNumber: 1, street: "preflop", stage: "betting", board: [], pot: 0, pots: [], currentBet: 0,
    blinds: { small: 1, big: 2 }, blindLevel: 1, nextBlindLevelAt: null, button: "a", smallBlind: "b", bigBlind: "c",
    toAct: null, turnEndsAt: null, turnId: null, turnMs: 30_000, players: [player("a", { status: "allIn", stack: 0 }), player("b", { status: "allIn", stack: 0 }), player("c", { status: "folded" })],
    waitingForRebuy: false, paused: false, pausedTurnMsLeft: null, pausedBlindMsLeft: null, runOut: null, kickedNicknames: [], ...over,
  };
}

const card = (rank: number) => ({ rank, suit: "hearts" as const });
const hands = [
  { playerId: "a", hole: [card(14), card(13)] },
  { playerId: "b", hole: [card(9), card(9)] },
];

describe("remembering the run-out", () => {
  test("starts with a run-out view and lasts through the river, which comes without one", () => {
    const start = trackRunOut(null, view({ runOut: { hands } }));
    expect(start).toEqual({ hand: 1, hands });
    const river = trackRunOut(start, view({ stage: "complete", board: [card(2), card(3), card(4), card(5), card(6)] }));
    expect(river).toBe(start);
  });

  test("a new hand forgets it, and a hand without one never has it", () => {
    const start = trackRunOut(null, view({ runOut: { hands } }));
    expect(trackRunOut(start, view({ handNumber: 2 }))).toBeNull();
    expect(trackRunOut(null, view())).toBeNull();
  });

  test("a message without a table view keeps it", () => {
    const start = trackRunOut(null, view({ runOut: { hands } }));
    expect(trackRunOut(start, null)).toBe(start);
  });

  test("only counts for its own hand", () => {
    const state = trackRunOut(null, view({ runOut: { hands } }));
    expect(runOutFor(state, 1)).toBe(state);
    expect(runOutFor(state, 2)).toBeNull();
  });
});

describe("what the seats show", () => {
  const state = trackRunOut(null, view({ runOut: { hands } }));

  test("players still in have their cards; folded or absent players dim", () => {
    expect(runOutHole(state, "a")).toEqual(hands[0]!.hole);
    expect(runOutHole(state, "c")).toBeNull();
    expect(runOutDims(state, "a")).toBe(false);
    expect(runOutDims(state, "c")).toBe(true);
    expect(runOutDims(null, "c")).toBe(false);
  });

  test("their cards are face up from the start, with no hand name, and the seat's ALL IN banner doesn't cover them", () => {
    const v = view({ runOut: { hands } });
    const seat = seatDisplay(v.players[0]!, v, null, runOutHole(state, "a"));
    expect(seat.cards).toEqual({ kind: "faceUp", hole: hands[0]!.hole, handName: null });
    expect(seat.allInBanner).toBe(false);
    expect(seat.chips).toEqual({ kind: "label", text: "All in" });
    expect(seatDisplay(v.players[2]!, v, null, runOutHole(state, "c")).cards).toEqual({ kind: "empty" });
  });
});

describe("live effects", () => {
  test("the run-out start flips the hands still in under their showdown keys, so the result doesn't flip them again", () => {
    const keys = tableFxKeys(view({ runOut: { hands } }), null, true).keys;
    expect(keys).toContain(RUN_OUT_FX_KEY);
    expect(keys).toContain("show:a");
    expect(keys).toContain("show:b");
    expect(keys).not.toContain("show:c");
    expect(tableFxKeys(view(), null, true).keys).not.toContain(RUN_OUT_FX_KEY);
  });

  test("the showdown waits for the river's flip", () => {
    const t = { card: 1000, flip: 700, gap: 150 };
    expect(runOutWait(0, t)).toBe(1000);
    // The rest of the board at once (the night ended mid run-out): the river is the third of the batch.
    expect(runOutWait(2, t)).toBe(1300);
    expect(runOutWait(null, t)).toBe(0);
    expect(runOutWait(0, { card: 0, flip: 0, gap: 0 })).toBe(0);
    expect(winStart(0, 400, 250, 600, 1000)).toBe(1000);
    expect(winStart(2, 400, 250, 600, 1000)).toBe(1650);
    expect(winStart(0, 400, 250, 600)).toBe(600);
  });
});
