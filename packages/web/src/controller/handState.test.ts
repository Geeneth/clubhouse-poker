import { describe, expect, it } from "vitest";
import type { LegalActionView, PlayerView, TablePlayerView } from "@clubhouse/server/protocol";
import {
  myTurnKey,
  noWarnBuzz,
  warnBuzz,
  actMessage,
  amountToCall,
  applyError,
  applyView,
  betButton,
  betSlider,
  emptyHand,
  footerFor,
  waitingText,
  sizedAction,
  simpleButtons,
  sliderMaxLabel,
  sliderPercent,
  sliderStops,
  turnControls,
  phoneFxKeys,
  applyResult,
  resultSummary,
} from "./handState";
import type { HandResultView } from "@clubhouse/server/protocol";

function player(id: string, stack: number, bet = 0): TablePlayerView {
  return { id, nickname: id, seat: 0, stack, bet, status: "active", connected: true, kicked: false };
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
      turnMs: 30_000,
      players: [player("me", 980, 10), player("you", 980, 20)],
      waitingForRebuy: false,
      paused: over.paused ?? false,
      pausedTurnMsLeft: null,
      pausedBlindMsLeft: null,
      runOut: null,
      kickedNicknames: [],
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

  it("works out the amount to call", () => {
    expect(amountToCall(view({ legal }))).toBe(10);
    expect(amountToCall(view({ toAct: "you" }))).toBe(10);
  });

  it("sends the turnId of the view with an action", () => {
    expect(actMessage(view({ legal }), { type: "raise", amount: 60 })).toEqual({ type: "act", action: { type: "raise", amount: 60 }, turnId: 3 });
    expect(actMessage(view({ turnId: null }), { type: "fold" })).toEqual({ type: "act", action: { type: "fold" } });
  });
});

describe("bet slider (CLB-101)", () => {
  it("runs from the minimum raise to all-in in big-blind steps, ending on all-in", () => {
    expect(sliderStops(40, 100, 20)).toEqual([40, 60, 80, 100]);
    expect(sliderStops(40, 990, 20).slice(0, 3)).toEqual([40, 60, 80]);
    expect(sliderStops(40, 990, 20).at(-1)).toBe(990);
    expect(sliderStops(40, 990, 20).at(-2)).toBe(980);
    // All-in that isn't a whole number of steps away is still the top stop.
    expect(sliderStops(40, 95, 20)).toEqual([40, 60, 80, 95]);
    // A broken step never loops forever.
    expect(sliderStops(40, 43, 0)).toEqual([40, 41, 42, 43]);
  });

  it("every stop is legal: inside the server's range, rising, one big blind apart except the last", () => {
    const s = betSlider(legal, 20)!;
    expect(s).toMatchObject({ type: "raise", min: 40, max: 990 });
    expect(s.stops[0]).toBe(40);
    expect(s.stops.at(-1)).toBe(990);
    for (let i = 1; i < s.stops.length; i++) {
      expect(s.stops[i]!).toBeGreaterThan(s.stops[i - 1]!);
      expect(s.stops[i]!).toBeLessThanOrEqual(990);
      if (i < s.stops.length - 1) expect(s.stops[i]! - s.stops[i - 1]!).toBe(20);
    }
  });

  it("labels the button with exactly the amount it sends", () => {
    const raise = betSlider(legal, 20)!;
    expect(betButton(raise, 0)).toEqual({ testid: "act-raise", label: "Raise to 40", action: { type: "raise", amount: 40 } });
    expect(betButton(raise, 3)).toEqual({ testid: "act-raise", label: "Raise to 100", action: { type: "raise", amount: 100 } });
    expect(betButton(raise, raise.stops.length - 1)).toEqual({ testid: "act-raise", label: "All-in 990", action: { type: "allIn" } });
    const bet = betSlider([{ type: "check" }, { type: "bet", min: 20, max: 500 }, { type: "allIn", amount: 500 }], 20)!;
    expect(betButton(bet, 1)).toEqual({ testid: "act-bet", label: "Bet 40", action: { type: "bet", amount: 40 } });
    expect(betButton(bet, bet.stops.length - 1).label).toBe("All-in 500");
    for (let i = 0; i < raise.stops.length - 1; i++) {
      const b = betButton(raise, i);
      const amount = (b.action as { amount: number }).amount;
      expect(b.label.endsWith(` ${amount}`)).toBe(true);
    }
  });

  // CLB-106: the big blind has 10 in already and 990 behind, so the raise runs up to 1000 in total.
  const bigBlind: LegalActionView[] = [
    { type: "fold" },
    { type: "call", amount: 10 },
    { type: "raise", min: 40, max: 1000 },
    { type: "allIn", amount: 990 },
  ];

  it("labels every all-in with the chips left, not the raise-to total (CLB-106)", () => {
    const s = betSlider(bigBlind, 20)!;
    expect(s.max).toBe(1000);
    expect(s.allIn).toBe(990);
    expect(sliderMaxLabel(s)).toBe("All-in 990");
    expect(betButton(s, s.stops.length - 1).label).toBe("All-in 990");
    // The stop below the top is still a plain raise to that total.
    expect(betButton(s, s.stops.length - 2)).toEqual({ testid: "act-raise", label: "Raise to 980", action: { type: "raise", amount: 980 } });
    // The all-in-only button too.
    expect(turnControls([{ type: "fold" }, { type: "call", amount: 20 }, { type: "allIn", amount: 30 }], 20).allIn?.label).toBe("All-in 30");
  });

  it("the top of the slider sends the all-in action, not a raise or bet to the maximum (CLB-106)", () => {
    const raise = betSlider(bigBlind, 20)!;
    expect(betButton(raise, raise.stops.length - 1).action).toEqual({ type: "allIn" });
    expect(betButton(raise, 9999).action).toEqual({ type: "allIn" });
    const bet = betSlider([{ type: "fold" }, { type: "check" }, { type: "bet", min: 20, max: 500 }, { type: "allIn", amount: 500 }], 20)!;
    expect(betButton(bet, bet.stops.length - 1)).toEqual({ testid: "act-bet", label: "All-in 500", action: { type: "allIn" } });
    // Every other stop sends exactly the amount it shows.
    for (let i = 0; i < raise.stops.length - 1; i++) expect(betButton(raise, i).action).toEqual({ type: "raise", amount: raise.stops[i] });
  });

  it("without all-in on offer, the top of the slider is a plain raise to the maximum", () => {
    const s = betSlider([{ type: "fold" }, { type: "raise", min: 40, max: 100 }], 20)!;
    expect(s.allIn).toBeNull();
    expect(sliderMaxLabel(s)).toBe("Max 100");
    expect(betButton(s, s.stops.length - 1)).toEqual({ testid: "act-raise", label: "Raise to 100", action: { type: "raise", amount: 100 } });
  });

  it("facing a bet you can only call all in, shows one button for it: Call N (CLB-106)", () => {
    // Facing a shove for more than the stack: calling puts the last 990 in.
    const shoved = turnControls([{ type: "fold" }, { type: "call", amount: 990 }, { type: "allIn", amount: 990 }], 20);
    expect(shoved).toEqual({
      slider: null,
      allIn: null,
      fold: { testid: "act-fold", label: "Fold", action: { type: "fold" } },
      checkCall: { testid: "act-call", label: "Call 990", action: { type: "call" } },
    });
    // Calling exactly the whole stack (the raise still open) is the same move: still one button.
    const exact = turnControls([{ type: "fold" }, { type: "call", amount: 50 }, { type: "allIn", amount: 50 }], 20);
    expect(exact.allIn).toBeNull();
    expect(exact.checkCall?.label).toBe("Call 50");
    // With chips left over after calling, All-in is a different move and keeps its own button.
    expect(turnControls([{ type: "fold" }, { type: "call", amount: 20 }, { type: "allIn", amount: 30 }], 20).allIn).not.toBeNull();
  });

  it("keeps an out-of-range stop on the slider", () => {
    const s = betSlider(legal, 20)!;
    expect(betButton(s, -3).label).toBe("Raise to 40");
    expect(betButton(s, 9999).label).toBe("All-in 990");
    expect(betButton(s, NaN).label).toBe("Raise to 40");
  });

  it("fills the track up to the thumb", () => {
    const s = betSlider([{ type: "bet", min: 20, max: 60 }], 20)!;
    expect(sliderPercent(s, 0)).toBe(0);
    expect(sliderPercent(s, 1)).toBe(50);
    expect(sliderPercent(s, 2)).toBe(100);
  });

  it("shows the slider, Fold and Call, and no separate all-in button when a raise is legal", () => {
    const c = turnControls(legal, 20);
    expect(c.slider).not.toBeNull();
    expect(c.allIn).toBeNull();
    expect(c.fold?.label).toBe("Fold");
    expect(c.checkCall).toEqual({ testid: "act-call", label: "Call 10", action: { type: "call" } });
    expect(turnControls([{ type: "fold" }, { type: "check" }, { type: "bet", min: 20, max: 500 }], 20).checkCall?.label).toBe("Check");
  });

  it("hides the slider and offers All-in when the stack only reaches the minimum raise", () => {
    // Stack below the minimum raise: the server sends no raise at all.
    const short = turnControls([{ type: "fold" }, { type: "call", amount: 20 }, { type: "allIn", amount: 30 }], 20);
    expect(short.slider).toBeNull();
    expect(short.allIn).toEqual({ testid: "act-allIn", label: "All-in 30", action: { type: "allIn" } });
    expect(short.checkCall?.label).toBe("Call 20");
    // Stack exactly the minimum raise: a one-stop slider would be pointless.
    const exact = turnControls([{ type: "fold" }, { type: "call", amount: 20 }, { type: "raise", min: 40, max: 40 }, { type: "allIn", amount: 30 }], 20);
    expect(exact.slider).toBeNull();
    expect(exact.allIn?.label).toBe("All-in 30");
  });

  it("shows only Fold and Call when the raise wasn't reopened", () => {
    const c = turnControls([{ type: "fold" }, { type: "call", amount: 50 }], 20);
    expect(c).toEqual({ slider: null, allIn: null, fold: { testid: "act-fold", label: "Fold", action: { type: "fold" } }, checkCall: { testid: "act-call", label: "Call 50", action: { type: "call" } } });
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

describe("phone effect keys (CLB-109)", () => {
  it("your hole cards are one thing that arrives (they flip together); none when you're not dealt in", () => {
    expect(phoneFxKeys(view({ toAct: "you" }), true)).toEqual({ hand: 1, fromView: true, stageComplete: false, keys: ["hole:cards"] });
    expect(phoneFxKeys({ ...view({ toAct: "you" }), hole: null }, true).keys).toEqual([]);
  });

  it("your turn is a thing that arrives, once per turn (CLB-111)", () => {
    expect(phoneFxKeys(view(), true).keys).toEqual(["hole:cards", "turn:3"]);
    expect(phoneFxKeys(view({ turnId: 4 }), true).keys).toEqual(["hole:cards", "turn:4"]);
    expect(phoneFxKeys(view({ toAct: "you" }), true).keys).toEqual(["hole:cards"]);
    expect(phoneFxKeys(view({ turnId: null }), true).keys).toEqual(["hole:cards"]);
  });
});

describe("warnBuzz (CLB-111)", () => {
  const run = (samples: Array<[string | null, number | null]>) => {
    let state = noWarnBuzz;
    const buzzes: number[] = [];
    samples.forEach(([turn, left], i) => {
      const next = warnBuzz(state, turn, left);
      state = next.state;
      if (next.buzz) buzzes.push(i);
    });
    return buzzes;
  };

  it("buzzes once when the time left reaches 10 seconds", () => {
    expect(run([["1:3", 30_000], ["1:3", 10_250], ["1:3", 10_000], ["1:3", 9_750], ["1:3", 5_000], ["1:3", 0]])).toEqual([2]);
  });

  it("buzzes at most once per turn, even across a pause and resume", () => {
    // Paused at 12s (no time left while paused), resumed with 12s, then reaches 10s once.
    expect(run([["1:3", 15_000], ["1:3", 12_000], ["1:3", null], ["1:3", null], ["1:3", 12_000], ["1:3", 9_900], ["1:3", null], ["1:3", 9_900], ["1:3", 4_000]])).toEqual([5]);
  });

  it("buzzes again on the next turn of this player", () => {
    expect(run([["1:3", 11_000], ["1:3", 9_000], [null, null], ["1:5", 30_000], ["1:5", 10_000]])).toEqual([1, 4]);
  });

  it("does not buzz for a turn first seen with 10 seconds or less left", () => {
    expect(run([["1:3", 9_000], ["1:3", 8_000], ["1:3", 1_000]])).toEqual([]);
    expect(run([["1:3", null], ["1:3", 9_000], ["1:3", 8_000]])).toEqual([]);
  });

  it("never buzzes when it isn't this player's turn", () => {
    expect(run([[null, 30_000], [null, 9_000]])).toEqual([]);
  });

  it("keys the turn by hand and turn id, only on this player's turn", () => {
    expect(myTurnKey(view({ legal }))).toBe("1:3");
    expect(myTurnKey(view({ toAct: "you" }))).toBeNull();
    expect(myTurnKey(view({ turnId: null }))).toBeNull();
  });
});

describe("net result after a preflop all-in run-out (CLB-122)", () => {
  type Table = PlayerView["table"];
  function withTable(v: PlayerView, over: Partial<Table>): PlayerView {
    return { ...v, table: { ...v.table, ...over } };
  }
  function result(handNumber: number, winners: { playerId: string; amount: number }[], returned: { playerId: string; amount: number }[] = []): HandResultView {
    return { handNumber, endedBy: "showdown", board: [], pots: [{ amount: 198, winners }], winners, returned, revealed: [] };
  }
  const runOut: Table["runOut"] = { hands: [] };

  it("case A: the hand's first view is already a preflop run-out (bets swept, pot 200): no false net line", () => {
    // Ada (me) started with 99, Bob with 101; both all-in from the blinds, bets swept into the pot.
    const first = withTable(view({ toAct: null, turnId: null }), {
      handNumber: 2,
      pot: 200,
      currentBet: 0,
      runOut,
      players: [player("me", 0, 0), player("you", 0, 0)],
    });
    let s = applyView(emptyHand, first).state;
    expect(s.startStack).toBeNull();
    // After the river: Ada has 198, Bob got 2 back.
    const done = withTable(first, { stage: "complete", street: "river", pot: 0, runOut: null, players: [player("me", 198, 0), player("you", 2, 0)] });
    s = applyView(s, done).state;
    s = applyResult(s, result(2, [{ playerId: "me", amount: 198 }]));
    expect(s.result?.mine).toBeNull();
    expect(s.result?.winners).toBe("Pot: You won 198");

    // Bob's phone: before the fix it said "You won 2" after losing 99.
    const bobFirst = { ...first, playerId: "you" };
    let b = applyView(emptyHand, bobFirst).state;
    expect(b.startStack).toBeNull();
    b = applyView(b, { ...done, playerId: "you" }).state;
    b = applyResult(b, result(2, [{ playerId: "me", amount: 198 }], [{ playerId: "you", amount: 2 }]));
    expect(b.result?.mine).toBeNull();
  });

  it("case B: a reload mid-run-out (fresh state, stacks 0, pot 2000) shows no false net line", () => {
    const mid = withTable(view({ toAct: null, turnId: null }), {
      pot: 2000,
      currentBet: 0,
      runOut,
      players: [player("me", 0, 0), player("you", 0, 0)],
    });
    for (const id of ["me", "you"]) {
      let s = applyView(emptyHand, { ...mid, playerId: id }).state;
      expect(s.startStack).toBeNull();
      const end = withTable(mid, { stage: "complete", street: "river", pot: 0, runOut: null, players: [player("me", 2000, 0), player("you", 0, 0)] });
      s = applyView(s, { ...end, playerId: id }).state;
      s = applyResult(s, result(1, [{ playerId: "me", amount: 2000 }]));
      // Before the fix: "You won 2000" for the winner and "You broke even" for the busted loser.
      expect(s.result?.mine).toBeNull();
    }
  });

  it("a completed preflop hand seen first (stage complete, pot 0) records no starting stack", () => {
    const done = withTable(view({ toAct: null, turnId: null }), { stage: "complete", players: [player("me", 1010, 0), player("you", 990, 0)] });
    expect(applyView(emptyHand, done).state.startStack).toBeNull();
  });

  it("a hand first seen in preflop betting with an empty pot still shows the net result", () => {
    // me: stack 980 + bet 10 = started with 990.
    let s = applyView(emptyHand, view({ legal })).state;
    expect(s.startStack).toEqual({ handNumber: 1, stack: 990 });
    // Later in the same hand the pot fills; the starting stack is kept.
    s = applyView(s, withTable(view({ toAct: "you" }), { street: "flop", pot: 40, players: [player("me", 970, 0), player("you", 970, 0)] })).state;
    expect(s.startStack).toEqual({ handNumber: 1, stack: 990 });
    const end = withTable(view({ toAct: null, turnId: null }), { stage: "complete", street: "flop", pot: 0, players: [player("me", 1010, 0), player("you", 970, 0)] });
    s = applyView(s, end).state;
    s = applyResult(s, result(1, [{ playerId: "me", amount: 40 }]));
    expect(s.result?.mine).toEqual({ outcome: "won", text: "You won 20" });
  });
});

describe("result line for a kicked winner (CLB-132)", () => {
  const result: HandResultView = {
    handNumber: 1,
    endedBy: "showdown",
    board: [],
    pots: [{ amount: 40, winners: [{ playerId: "gone", amount: 40 }] }],
    winners: [{ playerId: "gone", amount: 40 }],
    returned: [],
    revealed: [],
  };

  it("names a winner the host kicked, whose seat has left the table, by their nickname", () => {
    const v = view();
    const kicked = { ...v, table: { ...v.table, stage: "complete" as const, kickedNicknames: [{ playerId: "gone", nickname: "Zed" }] } };
    expect(resultSummary(kicked, result, null).winners).toBe("Pot: Zed won 40");
    expect(applyResult(applyView(emptyHand, kicked).state, result).result?.winners).toBe("Pot: Zed won 40");
  });

  it("still says Someone for a winner it has no name for", () => {
    expect(resultSummary(view(), result, null).winners).toBe("Pot: Someone won 40");
  });

  it("prefers the seated nickname while the kicked player is still at the table", () => {
    const v = view();
    const seated = { ...v, table: { ...v.table, players: [...v.table.players, { ...player("gone", 0), nickname: "Zed2", kicked: true }], kickedNicknames: [{ playerId: "gone", nickname: "Zed" }] } };
    expect(resultSummary(seated, result, null).winners).toBe("Pot: Zed2 won 40");
  });
});
