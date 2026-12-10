import { describe, expect, test } from "vitest";
import type { TablePlayerView, TableView } from "@clubhouse/server/protocol";
import type { HandResultView } from "@clubhouse/server/protocol";
import { blindClock, categoryName, formatClock, potLabels, resultDisplay, seatBadges, seatFolded, seatPosition, statusText, totalPot, turnMsLeft } from "./gameState";

function player(id: string, over: Partial<TablePlayerView> = {}): TablePlayerView {
  return { id, nickname: id, seat: 0, stack: 100, bet: 0, status: "active", connected: true, ...over };
}

function view(over: Partial<TableView> = {}): TableView {
  return {
    handNumber: 1, street: "flop", stage: "betting", board: [], pot: 0, pots: [], currentBet: 0,
    blinds: { small: 1, big: 2 }, blindLevel: 1, nextBlindLevelAt: null, button: "a", smallBlind: "b", bigBlind: "c",
    toAct: "a", turnEndsAt: null, turnId: 1, players: [player("a"), player("b"), player("c")],
    waitingForRebuy: false, paused: false, pausedTurnMsLeft: null, pausedBlindMsLeft: null, ...over,
  };
}

const left = (deadline: number) => Math.max(0, deadline - 1000);

describe("game view helpers", () => {
  test("formatClock rounds up and never goes negative", () => {
    expect(formatClock(65_000)).toBe("1:05");
    expect(formatClock(100)).toBe("0:01");
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(-5)).toBe("0:00");
  });

  test("turn countdown uses the server-corrected clock, and null when nobody acts", () => {
    expect(turnMsLeft(view({ turnEndsAt: 31_000 }), left)).toBe(30_000);
    expect(turnMsLeft(view(), left)).toBeNull();
  });

  test("paused: countdowns freeze at the paused values, ignoring stale deadlines", () => {
    const paused = view({ paused: true, turnEndsAt: 5000, nextBlindLevelAt: 5000, pausedTurnMsLeft: 12_000, pausedBlindMsLeft: 90_000 });
    expect(turnMsLeft(paused, left)).toBe(12_000);
    expect(blindClock(paused, left)).toEqual({ kind: "counting", msLeft: 90_000 });
    expect(turnMsLeft(view({ paused: true }), left)).toBeNull();
  });

  test("blind clock: stopped, counting, or the next level applying from the next hand", () => {
    expect(blindClock(view({ nextBlindLevelAt: null }), left)).toEqual({ kind: "stopped" });
    expect(blindClock(view({ nextBlindLevelAt: 61_000 }), left)).toEqual({ kind: "counting", msLeft: 60_000 });
    expect(blindClock(view({ nextBlindLevelAt: 500 }), left)).toEqual({ kind: "nextHand" });
    expect(blindClock(view({ paused: true, pausedBlindMsLeft: 0 }), left)).toEqual({ kind: "nextHand" });
    expect(blindClock(view({ paused: true, pausedBlindMsLeft: null }), left)).toEqual({ kind: "stopped" });
  });

  test("pots are labelled main then side pots", () => {
    const labels = potLabels([{ amount: 30, eligible: ["a", "b"] }, { amount: 20, eligible: ["a"] }, { amount: 5, eligible: ["a"] }]);
    expect(labels.map((l) => l.label)).toEqual(["Main pot", "Side pot 1", "Side pot 2"]);
    expect(potLabels([])).toEqual([]);
  });

  test("total pot adds this street's bets to the earlier pot", () => {
    expect(totalPot(view({ pot: 10, players: [player("a", { bet: 4 }), player("b", { bet: 6 })] }))).toBe(20);
  });

  test("badges for dealer and blinds, several at once heads-up", () => {
    const v = view({ button: "a", smallBlind: "a", bigBlind: "b" });
    expect(seatBadges(v, "a")).toEqual(["D", "SB"]);
    expect(seatBadges(v, "b")).toEqual(["BB"]);
    expect(seatBadges(v, "c")).toEqual([]);
  });

  test("status text", () => {
    expect(statusText(player("a"))).toBeNull();
    expect(statusText(player("a", { status: "folded" }))).toBe("Folded");
    expect(statusText(player("a", { status: "allIn" }))).toBe("All-in");
    expect(statusText(player("a", { status: "out" }))).toBe("Out");
  });

  test("a player with nothing left after the hand is over reads as Out, not All-in", () => {
    const broke = player("a", { status: "allIn", stack: 0 });
    expect(statusText(broke, { stage: "complete" })).toBe("Out");
    expect(statusText(broke, { stage: "betting" })).toBe("All-in");
  });

  test("once the hand is over nobody shows All-in or Folded, and a folded seat is not dimmed", () => {
    const over = { stage: "complete" } as const;
    expect(statusText(player("a", { status: "allIn", stack: 40 }), over)).toBeNull();
    expect(statusText(player("a", { status: "folded" }), over)).toBeNull();
    expect(statusText(player("a", { status: "out" }), over)).toBe("Out");
    expect(statusText(player("a", { status: "folded" }), { stage: "betting" })).toBe("Folded");
    expect(seatFolded(player("a", { status: "folded" }), over)).toBe(false);
    expect(seatFolded(player("a", { status: "folded" }), { stage: "betting" })).toBe(true);
  });

  test("seat 0 is at the bottom and seats are distinct", () => {
    const p0 = seatPosition(0, 8);
    expect(p0.x).toBeCloseTo(50);
    expect(p0.y).toBeGreaterThan(80);
    const keys = new Set(Array.from({ length: 8 }, (_, i) => JSON.stringify(seatPosition(i, 8))));
    expect(keys.size).toBe(8);
  });
});

const c = (rank: number, suit: "clubs" | "hearts" | "spades" | "diamonds") => ({ rank, suit });
const names = new Map([["a", "Ada"], ["b", "Bob"], ["c", "Cy"]]);

describe("hand result display", () => {
  const showdown: HandResultView = {
    handNumber: 3, endedBy: "showdown", board: [],
    pots: [{ amount: 100, winners: [{ playerId: "a", amount: 100 }] }, { amount: 40, winners: [{ playerId: "a", amount: 20 }, { playerId: "b", amount: 20 }] }],
    winners: [{ playerId: "a", amount: 120 }, { playerId: "b", amount: 20 }],
    returned: [{ playerId: "c", amount: 50 }],
    revealed: [{ playerId: "a", hole: [c(14, "spades"), c(14, "hearts")], category: "full-house", cards: [c(14, "spades"), c(14, "hearts"), c(14, "clubs"), c(13, "spades"), c(13, "hearts")] }],
  };

  test("category names read as words", () => {
    expect(categoryName("full-house")).toBe("Full house");
    expect(categoryName("straight-flush")).toBe("Straight flush");
    expect(categoryName("pair")).toBe("Pair");
  });

  test("a showdown lists the hand name, its five cards, each pot's winners and returned chips", () => {
    const d = resultDisplay(showdown, names);
    expect(d.headline).toBe("Ada and Bob won");
    expect(d.pots.map((p) => [p.label, p.amount, p.winners])).toEqual([
      ["Main pot", 100, "Ada 100"],
      ["Side pot 1", 40, "Ada 20, Bob 20"],
    ]);
    expect(d.hands).toHaveLength(1);
    expect(d.hands[0]).toMatchObject({ name: "Ada", category: "Full house", won: 120 });
    expect(d.hands[0]!.cards).toHaveLength(5);
    expect(d.returned).toBe("Chips returned: Cy 50");
  });

  test("a win by folds names the winner and shows no cards", () => {
    const folds: HandResultView = { ...showdown, endedBy: "fold", pots: [{ amount: 6, winners: [{ playerId: "b", amount: 6 }] }], winners: [{ playerId: "b", amount: 6 }], returned: [] };
    const d = resultDisplay({ ...folds, revealed: showdown.revealed }, names);
    expect(d.headline).toBe("Bob won, everyone else folded");
    expect(d.hands).toEqual([]);
    expect(d.returned).toBeNull();
  });
});
