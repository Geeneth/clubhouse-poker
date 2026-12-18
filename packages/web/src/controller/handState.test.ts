import { describe, expect, it } from "vitest";
import type { LegalActionView, PlayerView, TablePlayerView } from "@clubhouse/server/protocol";
import {
  actMessage,
  amountToCall,
  applyError,
  applyView,
  clampAmount,
  emptyHand,
  footerFor,
  waitingText,
  quickAmounts,
  sizedAction,
  simpleButtons,
} from "./handState";

function player(id: string, stack: number, bet = 0): TablePlayerView {
  return { id, nickname: id, seat: 0, stack, bet, status: "active", connected: true };
}

function view(over: { legal?: LegalActionView[]; toAct?: string | null; turnId?: number | null; paused?: boolean; currentBet?: number; pot?: number } = {}): PlayerView {
  return {
    playerId: "me",
    hole: [
      { rank: 14, suit: "spades" },
      { rank: 13, suit: "hearts" },
    ],
    legalActions: over.legal ?? [],
    busted: false,
    canRebuy: false,
    rebuyPending: false,
    table: {
      handNumber: 1,
      street: "preflop",
      stage: "betting",
      board: [],
      pot: over.pot ?? 0,
      pots: [],
      currentBet: over.currentBet ?? 20,
      blinds: { small: 10, big: 20 },
      blindLevel: 1,
      nextBlindLevelAt: null,
      button: "me",
      smallBlind: "me",
      bigBlind: "you",
      toAct: over.toAct === undefined ? "me" : over.toAct,
      turnEndsAt: 1000,
      turnId: over.turnId === undefined ? 3 : over.turnId,
      players: [player("me", 980, 10), player("you", 980, 20)],
      waitingForRebuy: false,
      paused: over.paused ?? false,
      pausedTurnMsLeft: null,
      pausedBlindMsLeft: null,
    },
  };
}

const legal: LegalActionView[] = [
  { type: "fold" },
  { type: "call", amount: 10 },
  { type: "raise", min: 40, max: 990 },
  { type: "allIn", amount: 990 },
];

describe("applyView", () => {
  it("shows the legal actions the server sent and flags the start of the turn", () => {
    const r = applyView(emptyHand, view({ legal }));
    expect(r.state.actions).toEqual(legal);
    expect(r.startsTurn).toBe(true);
  });

  it("does not flag a repeated view of the same turn", () => {
    const first = applyView(emptyHand, view({ legal })).state;
    expect(applyView(first, view({ legal })).startsTurn).toBe(false);
  });

  it("flags a new turn", () => {
    const first = applyView(emptyHand, view({ legal })).state;
    expect(applyView(first, view({ legal, turnId: 5 })).startsTurn).toBe(true);
  });

  it("shows no buttons when it is someone else's turn", () => {
    const r = applyView(emptyHand, view({ toAct: "you" }));
    expect(r.state.actions).toEqual([]);
    expect(r.startsTurn).toBe(false);
  });

  it("keeps the buttons of the current turn while paused, and does not vibrate", () => {
    const running = applyView(emptyHand, view({ legal })).state;
    const paused = applyView(running, view({ legal: [], paused: true }));
    expect(paused.state.actions).toEqual(legal);
    expect(paused.startsTurn).toBe(false);
    const resumed = applyView(paused.state, view({ legal }));
    expect(resumed.startsTurn).toBe(false);
  });

  it("has no buttons when first seeing a paused turn (nothing to keep)", () => {
    expect(applyView(emptyHand, view({ legal: [], paused: true })).state.actions).toEqual([]);
  });

  it("drops a stale error when the turn changes", () => {
    let s = applyView(emptyHand, view({ legal })).state;
    s = applyError(s, { type: "error", code: "ACTION_REJECTED", message: "Nope", requestType: "act" });
    expect(s.error).toBe("Nope");
    expect(applyView(s, view({ legal })).state.error).toBe("Nope");
    expect(applyView(s, view({ legal, turnId: 9 })).state.error).toBeNull();
  });
});

describe("applyError", () => {
  it("is quiet about TURN_OVER", () => {
    const s = applyError(emptyHand, { type: "error", code: "TURN_OVER", message: "Too late", requestType: "act" });
    expect(s.error).toBeNull();
  });
  it("shows the server's message for other rejections of an action", () => {
    expect(applyError(emptyHand, { type: "error", code: "PAUSED", message: "The game is paused.", requestType: "act" }).error).toBe("The game is paused.");
  });
  it("ignores errors about other requests", () => {
    expect(applyError(emptyHand, { type: "error", code: "ROOM_NOT_FOUND", message: "x", requestType: "joinRoom" }).error).toBeNull();
  });
});

describe("buttons and amounts", () => {
  it("builds one button per simple legal action, only those", () => {
    expect(simpleButtons(legal).map((b) => b.label)).toEqual(["Fold", "Call 10", "All-in 990"]);
    expect(simpleButtons([{ type: "check" }]).map((b) => b.action)).toEqual([{ type: "check" }]);
  });

  it("labels bet and raise", () => {
    expect(sizedAction(legal)).toMatchObject({ type: "raise", label: "Raise to", min: 40, max: 990 });
    expect(sizedAction([{ type: "bet", min: 20, max: 500 }])).toMatchObject({ type: "bet", label: "Bet" });
    expect(sizedAction([{ type: "fold" }])).toBeNull();
  });

  it("clamps to the legal range and whole chips", () => {
    expect(clampAmount(5, 40, 990)).toBe(40);
    expect(clampAmount(5000, 40, 990)).toBe(990);
    expect(clampAmount(100.6, 40, 990)).toBe(101);
    expect(clampAmount(NaN, 40, 990)).toBe(40);
  });

  it("makes quick amounts that are always inside the range", () => {
    const v = view({ legal, pot: 0 });
    const sized = sizedAction(legal)!;
    const q = quickAmounts(v, sized);
    expect(q.map((x) => x.id)).toEqual(["min", "half", "pot", "allIn"]);
    expect(q[0]!.amount).toBe(40);
    // pot = 30 in the middle, 10 to call: pot-size raise to 20 + 40 = 60; half = 20 + 20 = 40
    expect(q[1]!.amount).toBe(40);
    expect(q[2]!.amount).toBe(60);
    expect(q[3]!.amount).toBe(990);
    for (const x of q) expect(x.amount).toBeGreaterThanOrEqual(40);
  });

  it("clamps quick amounts that fall outside a short range", () => {
    const v = view({ legal: [{ type: "bet", min: 20, max: 30 }], currentBet: 0, pot: 400 });
    const q = quickAmounts(v, sizedAction(v.legalActions)!);
    expect(q.map((x) => x.amount)).toEqual([20, 30, 30, 30]);
  });

  it("works out the amount to call", () => {
    expect(amountToCall(view({ legal }))).toBe(10);
    expect(amountToCall(view({ toAct: "you" }))).toBe(10);
  });

  it("sends the turnId of the view with an action", () => {
    expect(actMessage(view({ legal }), { type: "raise", amount: 60 })).toEqual({ type: "act", action: { type: "raise", amount: 60 }, turnId: 3 });
    expect(actMessage(view({ turnId: null }), { type: "fold" })).toEqual({ type: "act", action: { type: "fold" } });
  });
});

describe("footerFor (CLB-100 waiting screen)", () => {
  const folded = (v: PlayerView, status: TablePlayerView["status"]): PlayerView => ({
    ...v,
    table: { ...v.table, players: v.table.players.map((p) => (p.id === "me" ? { ...p, status } : p)) },
  });

  it("is your turn with your actions when you're up", () => {
    expect(footerFor(view({ legal }))).toEqual({ kind: "myTurn", turnName: "me", myBet: 10 });
  });

  it("waits for whoever has the turn, with your bet this round", () => {
    const f = footerFor(view({ toAct: "you" }));
    expect(f).toEqual({ kind: "waiting", turnName: "you", myBet: 10 });
    expect(waitingText(f)).toEqual({ lead: "Waiting for ", name: "you" });
  });

  it("follows the turn as it moves", () => {
    expect(footerFor(view({ toAct: "you" })).turnName).toBe("you");
    expect(footerFor(view({ toAct: "me" })).kind).toBe("myTurn");
  });

  it("says just 'Waiting…' between turns", () => {
    const f = footerFor(view({ toAct: null, turnId: null }));
    expect(f.kind).toBe("waiting");
    expect(waitingText(f)).toEqual({ lead: "Waiting…", name: null });
  });

  it("shows folded and all-in in place of the waiting box", () => {
    expect(footerFor(folded(view({ toAct: "you" }), "folded")).kind).toBe("folded");
    expect(footerFor(folded(view({ toAct: "you" }), "allIn")).kind).toBe("allIn");
  });

  it("shows paused over waiting, folded and all-in, but keeps your own turn (its buttons show the pause)", () => {
    expect(footerFor(view({ toAct: "you", paused: true })).kind).toBe("paused");
    expect(footerFor(folded(view({ toAct: "you", paused: true }), "folded")).kind).toBe("paused");
    expect(footerFor(folded(view({ toAct: "you", paused: true }), "allIn")).kind).toBe("paused");
    expect(footerFor(view({ legal, paused: true })).kind).toBe("myTurn");
  });

  it("has no bet for a player who isn't seated in the view", () => {
    const v = view({ toAct: "you" });
    expect(footerFor({ ...v, playerId: "ghost" }).myBet).toBe(0);
  });
});
