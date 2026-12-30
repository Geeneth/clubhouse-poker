import { describe, expect, it } from "vitest";
import type { GameOverMessage, HandResultView, PlayerView, TablePlayerView } from "@clubhouse/server/protocol";
import { applyResult, applyView, clearResult, emptyHand, handMode, ordinal, rebuyMessage, resultSummary, standingsFor } from "./handState";

function seat(id: string, stack: number, bet = 0, status: TablePlayerView["status"] = "active"): TablePlayerView {
  return { id, nickname: id === "me" ? "Me" : id, seat: 0, stack, bet, status, connected: true, kicked: false };
}

function view(
  over: {
    hand?: number;
    street?: "preflop" | "flop";
    stage?: "betting" | "complete";
    me?: TablePlayerView;
    busted?: boolean;
    canRebuy?: boolean;
    rebuyPending?: boolean;
  } = {},
): PlayerView {
  return {
    playerId: "me",
    hole: over.busted ? null : [{ rank: 14, suit: "spades" }, { rank: 13, suit: "hearts" }],
    legalActions: [],
    busted: over.busted ?? false,
    canRebuy: over.canRebuy ?? false,
    rebuyPending: over.rebuyPending ?? false,
    table: {
      handNumber: over.hand ?? 1,
      street: over.street ?? "preflop",
      stage: over.stage ?? "betting",
      board: [],
      pot: 0,
      pots: [],
      currentBet: 20,
      blinds: { small: 10, big: 20 },
      blindLevel: 1,
      nextBlindLevelAt: null,
      button: "me",
      smallBlind: "me",
      bigBlind: "you",
      toAct: "you",
      turnEndsAt: 1000,
      turnId: 3,
      turnMs: 30_000,
      players: [over.me ?? seat("me", 980, 20), seat("you", 980, 20)],
      waitingForRebuy: false,
      paused: false,
      pausedTurnMsLeft: null,
      pausedBlindMsLeft: null,
      runOut: null,
      kickedNicknames: [],
    },
  };
}

const result = (hand: number, winners: { playerId: string; amount: number }[]): HandResultView => ({
  handNumber: hand,
  endedBy: "fold",
  board: [],
  pots: [],
  winners,
  returned: [],
  revealed: [],
});

describe("handMode", () => {
  it("tells folded, all-in, busted and normal play apart", () => {
    expect(handMode(view())).toBe("playing");
    expect(handMode(view({ me: seat("me", 0, 0, "folded") }))).toBe("folded");
    expect(handMode(view({ me: seat("me", 0, 0, "allIn") }))).toBe("allIn");
    expect(handMode(view({ busted: true, me: seat("me", 0, 0, "out") }))).toBe("spectator");
  });
  it("shows no folded or all-in state once the hand is over", () => {
    expect(handMode(view({ stage: "complete", me: seat("me", 0, 0, "allIn") }))).toBe("playing");
  });
});

describe("rebuy", () => {
  it("sends a plain rebuy message", () => {
    expect(rebuyMessage()).toEqual({ type: "rebuy" });
  });
});

describe("hand result", () => {
  it("says who won and what this player won, from the stack the hand started with", () => {
    // Started with 1000 (980 + 20 bet), now 1200 after winning.
    let s = applyView(emptyHand, view()).state;
    s = applyView(s, view({ stage: "complete", me: seat("me", 1200) })).state;
    const r = applyResult(s, result(1, [{ playerId: "me", amount: 400 }]));
    expect(r.result?.winners).toBe("Pot: You won 400");
    expect(r.result?.mine).toEqual({ outcome: "won", text: "You won 200" });
  });

  it("says what this player lost, and names the winner", () => {
    let s = applyView(emptyHand, view()).state;
    s = applyView(s, view({ stage: "complete", me: seat("me", 700) })).state;
    const r = applyResult(s, result(1, [{ playerId: "you", amount: 500 }]));
    expect(r.result?.winners).toBe("Pot: you won 500");
    expect(r.result?.mine).toEqual({ outcome: "lost", text: "You lost 300" });
  });

  it("says break even, and joins several winners", () => {
    let s = applyView(emptyHand, view()).state;
    s = applyView(s, view({ stage: "complete", me: seat("me", 1000) })).state;
    const r = applyResult(s, result(1, [{ playerId: "me", amount: 20 }, { playerId: "you", amount: 20 }]));
    expect(r.result?.winners).toBe("Pot: You won 20, you won 20");
    expect(r.result?.mine?.outcome).toBe("even");
  });

  it("doesn't guess the loss when the hand was first seen after the preflop betting", () => {
    let s = applyView(emptyHand, view({ street: "flop" })).state;
    s = applyView(s, view({ street: "flop", stage: "complete", me: seat("me", 500) })).state;
    expect(applyResult(s, result(1, [{ playerId: "you", amount: 900 }])).result?.mine).toBeNull();
  });

  it("gives a spectator the winners but no personal line", () => {
    const spectator = view({ busted: true, me: seat("me", 0, 0, "out") });
    expect(applyView(emptyHand, spectator).state.startStack).toBeNull();
    const s = applyView(emptyHand, spectator).state;
    expect(applyResult(s, result(1, [{ playerId: "you", amount: 40 }])).result?.mine).toBeNull();
  });

  it("is shown once per hand (a reconnect sends it again), and goes when the next hand starts or time is up", () => {
    let s = applyView(emptyHand, view()).state;
    s = applyResult(s, result(1, [{ playerId: "you", amount: 40 }]));
    expect(s.result).not.toBeNull();
    expect(clearResult(s, 1).result).toBeNull();
    expect(clearResult(s, 7).result).not.toBeNull();
    const gone = clearResult(s, 1);
    expect(applyResult(gone, result(1, [{ playerId: "you", amount: 40 }])).result).toBeNull();
    expect(applyView(s, view({ hand: 2 })).state.result).toBeNull();
  });

  it("ignores a result before any view", () => {
    expect(applyResult(emptyHand, result(1, [])).result).toBeNull();
  });

  it("falls back for an unknown winner and an empty result", () => {
    const v = view();
    expect(resultSummary(v, result(1, [{ playerId: "ghost", amount: 5 }]), null).winners).toBe("Pot: Someone won 5");
    expect(resultSummary(v, result(1, []), null).winners).toBe("No winner");
  });
});

describe("final standings", () => {
  const over = (reason: "winner" | "hostEnded", winner: string | null): GameOverMessage => ({
    type: "gameOver",
    reason,
    winner,
    standings: [
      { place: 1, playerId: "a", nickname: "Ada", chips: 3000, kicked: false },
      { place: 2, playerId: "b", nickname: "Bob", chips: 0, kicked: false },
      { place: 3, playerId: "c", nickname: "Cy", chips: 0, kicked: true },
    ],
  });

  it("congratulates the winner and highlights their row", () => {
    const s = standingsFor(over("winner", "a"), "a");
    expect(s.headline).toBe("You won the night!");
    expect(s.rows.filter((r) => r.mine).map((r) => r.standing.nickname)).toEqual(["Ada"]);
  });

  it("tells everyone else their place and who won", () => {
    const s = standingsFor(over("winner", "a"), "b");
    expect(s.headline).toBe("Game over");
    expect(s.subline).toBe("Ada won the night. You finished 2nd");
    expect(s.rows.find((r) => r.mine)?.standing.nickname).toBe("Bob");
  });

  it("says when the host ended the night", () => {
    expect(standingsFor(over("hostEnded", null), "b").subline).toBe("The host ended the night. You finished 2nd");
  });

  it("highlights nobody for an unknown player", () => {
    expect(standingsFor(over("winner", "a"), null).rows.some((r) => r.mine)).toBe(false);
  });

  it("writes places as ordinals", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 103].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "103rd"]);
  });
});
