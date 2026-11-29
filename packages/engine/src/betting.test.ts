import { describe, expect, test } from "vitest";
import {
  applyAction, createDeck, createTable, legalActions, settleHand, settleShowdown, shuffle, seededRandomInt, startHand,
  type Action, type HandState, type Seat,
} from "./index";

const blinds = { small: 5, big: 10 };
const mk = (stacks: number[]): HandState =>
  settleHand(startHand(createTable(stacks.map((stack, i): Seat => ({ id: `p${i}`, stack }))), shuffle(createDeck(), seededRandomInt(7)), blinds));
const total = (h: HandState) => h.pot + h.players.reduce((s, p) => s + p.stack + p.bet, 0);
const act = (h: HandState, id: string, a: Action): HandState => {
  const r = applyAction(h, id, a);
  if (!r.ok) throw new Error(r.reason);
  return r.hand;
};
const who = (h: HandState) => h.players.find((p) => p.seat === h.toAct)!.id;
const types = (h: HandState) => legalActions(h).map((a) => a.type);
const find = (h: HandState, t: string) => legalActions(h).find((a) => a.type === t);

describe("legal actions", () => {
  test("preflop facing the big blind: fold, call, raise, all-in with min and max", () => {
    const h = mk([100, 100, 100]); // p0 button acts first
    expect(who(h)).toBe("p0");
    expect(types(h)).toEqual(["fold", "call", "raise", "allIn"]);
    expect(find(h, "call")).toEqual({ type: "call", amount: 10 });
    expect(find(h, "raise")).toEqual({ type: "raise", min: 20, max: 100 });
    expect(find(h, "allIn")).toEqual({ type: "allIn", amount: 100 });
  });
  test("big blind option: check or raise", () => {
    let h = mk([100, 100, 100]);
    h = act(h, "p0", { type: "call" });
    h = act(h, "p1", { type: "call" });
    expect(who(h)).toBe("p2");
    expect(types(h)).toEqual(["fold", "check", "raise", "allIn"]);
  });
  test("no bet yet: check or bet (min is the big blind)", () => {
    let h = mk([100, 100, 100]);
    h = act(h, "p0", { type: "call" });
    h = act(h, "p1", { type: "call" });
    h = act(h, "p2", { type: "check" });
    expect(h.street).toBe("flop");
    expect(types(h)).toEqual(["fold", "check", "bet", "allIn"]);
    expect(find(h, "bet")).toEqual({ type: "bet", min: 10, max: 90 });
  });
  test("short stack: call is capped and no raise is offered", () => {
    const h = mk([100, 100, 100]);
    const r = act(h, "p0", { type: "raise", amount: 50 });
    const p1 = act(r, "p1", { type: "fold" });
    expect(types(p1)).toEqual(["fold", "call", "raise", "allIn"]);
    const small = mk([100, 100, 25]);
    const raised = act(small, "p0", { type: "raise", amount: 50 });
    const f = act(raised, "p1", { type: "fold" });
    expect(find(f, "call")).toEqual({ type: "call", amount: 15 });
    expect(find(f, "raise")).toBeUndefined();
    expect(find(f, "allIn")).toEqual({ type: "allIn", amount: 15 });
  });
  test("nothing is legal when the hand is over", () => {
    const h = act(mk([100, 100]), "p0", { type: "fold" });
    expect(legalActions(h)).toEqual([]);
  });
});

describe("rejections change nothing", () => {
  const h = mk([100, 100, 100]);
  const expectReject = (hand: HandState, id: string, a: Action, re: RegExp) => {
    const snapshot = JSON.stringify(hand);
    const r = applyAction(hand, id, a);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(re);
    expect(JSON.stringify(hand)).toBe(snapshot);
  };
  test("out of turn", () => expectReject(h, "p1", { type: "call" }, /not your turn/));
  test("unknown player", () => expectReject(h, "zz", { type: "call" }, /Unknown/));
  test("check facing a bet", () => expectReject(h, "p0", { type: "check" }, /cannot check/));
  test("below the minimum raise", () => expectReject(h, "p0", { type: "raise", amount: 15 }, /minimum raise is to 20/));
  test("more than the stack", () => expectReject(h, "p0", { type: "raise", amount: 101 }, /only have 100/));
  test("unknown action type", () => {
    expectReject(h, "p0", { type: "bogus" } as unknown as Action, /Unknown action/);
    expectReject(h, "p0", {} as unknown as Action, /Unknown action/);
    expectReject(h, "p0", null as unknown as Action, /Unknown action/);
  });
  test("bet or raise with a missing or non-numeric amount", () => {
    expectReject(h, "p0", { type: "raise" } as unknown as Action, /whole number/);
    expectReject(h, "p0", { type: "raise", amount: "50" } as unknown as Action, /whole number/);
    expectReject(h, "p0", { type: "bet" } as unknown as Action, /whole number|already a bet/);
  });
  test("fractional or negative amounts", () => {
    expectReject(h, "p0", { type: "raise", amount: 20.5 }, /whole number/);
    expectReject(h, "p0", { type: "raise", amount: -1 }, /whole number/);
  });
  test("bet when there is already a bet; raise when there is none", () => {
    expectReject(h, "p0", { type: "bet", amount: 30 }, /raise instead/);
    let f = act(h, "p0", { type: "call" });
    f = act(f, "p1", { type: "call" });
    f = act(f, "p2", { type: "check" });
    expectReject(f, "p1", { type: "raise", amount: 30 }, /bet instead/);
    expectReject(f, "p1", { type: "call" }, /nothing to call/);
    expectReject(f, "p1", { type: "bet", amount: 5 }, /minimum bet is to 10/);
  });
  test("acting after folding, and acting while all-in", () => {
    const f = act(h, "p0", { type: "fold" });
    expectReject(f, "p0", { type: "check" }, /folded/);
    const a = act(mk([100, 100, 100]), "p0", { type: "allIn" });
    const c = act(a, "p1", { type: "call" });
    expectReject(c, "p0", { type: "fold" }, /all-in/);
  });
  test("acting after the hand is over", () => {
    const f = act(mk([100, 100]), "p0", { type: "fold" });
    expectReject(f, "p1", { type: "check" }, /over/);
  });
});

describe("minimum raise", () => {
  test("a raise must be at least the previous raise size", () => {
    let h = mk([200, 200, 200]);
    h = act(h, "p0", { type: "raise", amount: 40 }); // raise of 30
    expect(find(h, "raise")).toMatchObject({ min: 70 });
    const r = applyAction(h, "p1", { type: "raise", amount: 60 });
    expect(r.ok).toBe(false);
    h = act(h, "p1", { type: "raise", amount: 70 });
    expect(h.minRaise).toBe(30);
    expect(find(h, "raise")).toMatchObject({ min: 100 });
  });
  test("a short all-in does not reopen betting for players who already acted", () => {
    let h = mk([200, 200, 35]);
    h = act(h, "p0", { type: "raise", amount: 30 }); // raise of 20
    h = act(h, "p1", { type: "call" });
    h = act(h, "p2", { type: "allIn" }); // to 35: only +5, a short raise
    expect(h.currentBet).toBe(35);
    expect(h.minRaise).toBe(20);
    expect(who(h)).toBe("p0");
    expect(types(h)).toEqual(["fold", "call"]);
    expect(applyAction(h, "p0", { type: "raise", amount: 100 }).ok).toBe(false);
    h = act(h, "p0", { type: "call" });
    expect(types(h)).toEqual(["fold", "call"]);
  });
  test("after a short all-in, a player not reopened cannot raise or shove (full-stack too)", () => {
    let h = mk([1000, 1000, 130]);
    h = act(h, "p0", { type: "raise", amount: 100 });
    h = act(h, "p1", { type: "fold" });
    h = act(h, "p2", { type: "allIn" }); // to 130, +30 < 90: short
    expect(who(h)).toBe("p0");
    expect(legalActions(h)).toEqual([{ type: "fold" }, { type: "call", amount: 30 }]);
    for (const a of [{ type: "raise", amount: 1000 }, { type: "raise", amount: 500 }, { type: "allIn" }] as Action[]) {
      const r = applyAction(h, "p0", a);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(/not reopened/);
    }
    expect(applyAction(h, "p0", { type: "call" }).ok).toBe(true);
  });
  test("a short all-in call is still allowed when not reopened", () => {
    let h = mk([1000, 1000, 130]);
    h = act(h, "p0", { type: "raise", amount: 100 });
    h = act(h, "p1", { type: "call" });
    h = act(h, "p2", { type: "allIn" });
    expect(who(h)).toBe("p0");
    expect(types(h)).toEqual(["fold", "call"]);
  });
  test("a short all-in still lets players who have not acted raise", () => {
    let h = mk([200, 200, 200, 14]);
    // seats: p0 button, p1 SB, p2 BB, p3 first to act with 14 chips (all-in short)
    expect(who(h)).toBe("p3");
    h = act(h, "p3", { type: "allIn" }); // to 14, +4 short
    expect(h.currentBet).toBe(14);
    expect(types(h)).toContain("raise");
    expect(find(h, "raise")).toMatchObject({ min: 24 });
  });
  test("a full all-in raise reopens betting", () => {
    let h = mk([200, 200, 60]);
    h = act(h, "p0", { type: "raise", amount: 30 });
    h = act(h, "p1", { type: "call" });
    h = act(h, "p2", { type: "allIn" }); // to 60, +30 >= 20: full
    expect(h.minRaise).toBe(30);
    expect(who(h)).toBe("p0");
    expect(types(h)).toContain("raise");
  });
});

describe("turn order and streets", () => {
  test("preflop with 4 players starts left of the big blind; later streets left of the button", () => {
    let h = mk([100, 100, 100, 100]);
    expect(who(h)).toBe("p3");
    h = act(h, "p3", { type: "call" });
    h = act(h, "p0", { type: "call" });
    h = act(h, "p1", { type: "call" });
    h = act(h, "p2", { type: "check" });
    expect(h.street).toBe("flop");
    expect(h.board).toHaveLength(3);
    expect(who(h)).toBe("p1");
  });
  test("heads-up: dealer acts first preflop and second on later streets", () => {
    let h = mk([100, 100]);
    expect(who(h)).toBe("p0");
    expect(h.smallBlindSeat).toBe(0);
    h = act(h, "p0", { type: "call" });
    h = act(h, "p1", { type: "check" });
    expect(h.street).toBe("flop");
    expect(who(h)).toBe("p1");
    h = act(h, "p1", { type: "check" });
    expect(who(h)).toBe("p0");
  });
  test("folded and all-in players are skipped", () => {
    let h = mk([100, 100, 100, 100]);
    h = act(h, "p3", { type: "fold" });
    h = act(h, "p0", { type: "allIn" });
    h = act(h, "p1", { type: "fold" });
    expect(who(h)).toBe("p2");
    h = act(h, "p2", { type: "call" });
    expect(h.street).toBe("river"); // only all-in p0 and active p2: board runs out
    expect(h.stage).toBe("showdown");
  });
  test("streets advance in order through to showdown", () => {
    let h = mk([100, 100]);
    h = act(h, "p0", { type: "call" });
    h = act(h, "p1", { type: "check" });
    const seen: string[] = [h.street];
    for (let i = 0; i < 3; i++) {
      h = act(h, who(h), { type: "check" });
      h = act(h, who(h), { type: "check" });
      seen.push(h.street);
    }
    expect(seen).toEqual(["flop", "turn", "river", "river"]);
    expect(h.stage).toBe("showdown");
    expect(h.board).toHaveLength(5);
    expect(h.toAct).toBeNull();
  });
});

describe("end of round and hand", () => {
  test("round continues until the raise is matched", () => {
    let h = mk([100, 100, 100]);
    h = act(h, "p0", { type: "raise", amount: 30 });
    h = act(h, "p1", { type: "call" });
    expect(h.street).toBe("preflop");
    h = act(h, "p2", { type: "raise", amount: 60 });
    h = act(h, "p0", { type: "call" });
    expect(h.street).toBe("preflop");
    h = act(h, "p1", { type: "call" });
    expect(h.street).toBe("flop");
    expect(h.pot).toBe(180);
    expect(h.players.every((p) => p.bet === 0)).toBe(true);
  });
  test("the hand ends early when all but one fold", () => {
    let h = mk([100, 100, 100]);
    h = act(h, "p0", { type: "fold" });
    h = act(h, "p1", { type: "fold" });
    expect(h.stage).toBe("fold");
    expect(h.toAct).toBeNull();
    expect(h.board).toHaveLength(0);
    expect(h.pot).toBe(15);
    expect(total(h)).toBe(300);
  });
  test("everyone all-in runs the board out", () => {
    let h = mk([100, 100]);
    h = act(h, "p0", { type: "allIn" });
    h = act(h, "p1", { type: "call" });
    expect(h.stage).toBe("showdown");
    expect(h.board).toHaveLength(5);
    expect(h.pot).toBe(200);
  });
  test("blinds that put everyone all-in settle immediately", () => {
    const h = mk([3, 7]);
    expect(h.stage).toBe("showdown");
    expect(h.board).toHaveLength(5);
  });
  test("chips are conserved and contributions tracked", () => {
    let h = mk([100, 150, 80]);
    expect(total(h)).toBe(330);
    h = act(h, "p0", { type: "raise", amount: 30 });
    h = act(h, "p1", { type: "call" });
    h = act(h, "p2", { type: "call" });
    expect(total(h)).toBe(330);
    h = act(h, "p1", { type: "bet", amount: 50 });
    h = act(h, "p2", { type: "allIn" });
    h = act(h, "p0", { type: "call" });
    expect(total(h)).toBe(330);
    expect(h.players.map((p) => p.contributed)).toEqual([80, 80, 80]);
  });
});

describe("short all-in big blind (CLB-31): everyone else still calls the full big blind", () => {
  const start = (seats: Seat[], seed = 1) => settleHand(startHand(createTable(seats), shuffle(createDeck(), seededRandomInt(seed)), blinds));
  const stack = (h: HandState, id: string) => h.players.find((p) => p.id === id)!.stack;
  const chips = (seats: Seat[]) => seats.reduce((s, p) => s + p.stack, 0);
  const shortBB: Seat[] = [{ id: "btn", stack: 100 }, { id: "sb", stack: 100 }, { id: "bb", stack: 3 }];

  test("ticket repro: bb all-in for 3 of 10, the button must call 10 and can raise to at least 20", () => {
    const h = start(shortBB);
    expect(h.players.find((p) => p.id === "bb")).toMatchObject({ bet: 3, status: "allIn" });
    expect(h.currentBet).toBe(10);
    expect(h.minRaise).toBe(10);
    expect(who(h)).toBe("btn");
    expect(find(h, "call")).toEqual({ type: "call", amount: 10 });
    expect(find(h, "raise")).toEqual({ type: "raise", min: 20, max: 100 });
    expect(types(h)).not.toContain("check");
    expect(applyAction(h, "btn", { type: "raise", amount: 19 }).ok).toBe(false);
  });

  test("the small blind completes to the full big blind and the street closes", () => {
    let h = start(shortBB);
    h = act(h, "btn", { type: "call" });
    expect(who(h)).toBe("sb");
    expect(find(h, "call")).toEqual({ type: "call", amount: 5 });
    h = act(h, "sb", { type: "call" });
    // bb is all-in, so nobody is left to act preflop: on to the flop with 10 + 10 + 3 in the pot.
    expect(h.street).toBe("flop");
    expect(h.pot).toBe(23);
    expect(total(h)).toBe(chips(shortBB));
  });

  test("a full hand through settleShowdown conserves chips and never pays bb more than 3 from each player", () => {
    let h = start(shortBB);
    h = act(h, "btn", { type: "call" });
    h = act(h, "sb", { type: "call" });
    while (h.stage === "betting") h = act(h, who(h), { type: "check" });
    const r = settleShowdown(h);
    const after = r.hand.players.reduce((s, p) => s + p.stack, 0);
    expect(after).toBe(chips(shortBB));
    expect(stack(r.hand, "bb")).toBeLessThanOrEqual(9);
    expect(r.hand.pot).toBe(0);
  });

  test("button folds: the small blind already covers bb's 3, so nobody is left to bet against and the board runs out", () => {
    let h = start(shortBB);
    h = act(h, "btn", { type: "fold" });
    expect(h.stage).toBe("showdown");
    const r = settleShowdown(h);
    expect(r.hand.players.reduce((s, p) => s + p.stack, 0)).toBe(chips(shortBB));
    expect(stack(r.hand, "btn")).toBe(100);
    // bb can win at most 3 from sb; the rest of sb's blind comes back either way.
    expect([97, 102]).toContain(stack(r.hand, "sb"));
  });

  test("everyone folds to a short big blind above the small blind: chips are conserved", () => {
    const seats: Seat[] = [{ id: "btn", stack: 100 }, { id: "sb", stack: 100 }, { id: "bb", stack: 8 }];
    let h = start(seats);
    expect(find(h, "call")).toEqual({ type: "call", amount: 10 });
    h = act(h, "btn", { type: "fold" });
    expect(find(h, "call")).toEqual({ type: "call", amount: 5 });
    h = act(h, "sb", { type: "fold" });
    expect(h.stage).toBe("fold");
    const r = settleShowdown(h);
    expect(r.hand.players.reduce((s, p) => s + p.stack, 0)).toBe(chips(seats));
    expect(stack(r.hand, "bb")).toBe(13);
    expect(stack(r.hand, "sb")).toBe(95);
    expect(stack(r.hand, "btn")).toBe(100);
  });

  test("a short call all-in below the big blind is allowed and does not raise the amount to call", () => {
    const seats: Seat[] = [{ id: "btn", stack: 7 }, { id: "sb", stack: 100 }, { id: "bb", stack: 3 }];
    let h = start(seats);
    expect(find(h, "call")).toEqual({ type: "call", amount: 7 });
    h = act(h, "btn", { type: "allIn" });
    expect(h.currentBet).toBe(10);
    expect(who(h)).toBe("sb");
    expect(find(h, "call")).toEqual({ type: "call", amount: 5 });
  });

  test("heads-up: the dealer's small blind already covers a short big blind, so the board runs out", () => {
    const seats: Seat[] = [{ id: "btn", stack: 100 }, { id: "bb", stack: 3 }];
    const h = start(seats);
    // Nobody is left to bet against: the dealer is not asked to call chips that would only come back.
    expect(h.stage).toBe("showdown");
    const r = settleShowdown(h);
    expect(r.hand.players.reduce((s, p) => s + p.stack, 0)).toBe(103);
    // bb can win at most 3 from the dealer; the rest of the dealer's small blind comes back.
    expect([97, 100, 103]).toContain(stack(r.hand, "btn"));
  });

  test("heads-up: the dealer must still call the full big blind when the big blind is short but above the small blind", () => {
    const seats: Seat[] = [{ id: "btn", stack: 100 }, { id: "bb", stack: 8 }];
    const h = start(seats);
    expect(h.currentBet).toBe(10);
    expect(who(h)).toBe("btn");
    expect(find(h, "call")).toEqual({ type: "call", amount: 5 });
    expect(find(h, "raise")).toEqual({ type: "raise", min: 20, max: 100 });
  });

  test("a full big blind still works as before", () => {
    const h = mk([100, 100, 100]);
    expect(h.currentBet).toBe(10);
  });
});

describe("a bet or raise must go past the current bet (CLB-36)", () => {
  const expectUnchangedReject = (hand: HandState, id: string, a: Action) => {
    const snapshot = JSON.stringify(hand);
    const r = applyAction(hand, id, a);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/not more than the current bet of 50; call or go all-in instead/);
    expect(JSON.stringify(hand)).toBe(snapshot);
  };
  const ticketHand = (): HandState => {
    const t = createTable([{ id: "a", stack: 100 }, { id: "b", stack: 30 }, { id: "c", stack: 100 }]);
    const h = settleHand(startHand(t, shuffle(createDeck(), seededRandomInt(7)), blinds));
    return act(h, "a", { type: "raise", amount: 50 });
  };

  test("ticket repro: b (30 chips) cannot 'raise' to 30 facing 50; the hand is unchanged", () => {
    const h = ticketHand();
    expect(who(h)).toBe("b");
    expect(legalActions(h)).toEqual([{ type: "fold" }, { type: "call", amount: 25 }, { type: "allIn", amount: 25 }]);
    expectUnchangedReject(h, "b", { type: "raise", amount: 30 });
  });
  test("call and all-in still work for the short stack", () => {
    for (const a of [{ type: "call" }, { type: "allIn" }] as Action[]) {
      const after = act(ticketHand(), "b", a);
      const b = after.players.find((p) => p.id === "b")!;
      expect(b).toMatchObject({ stack: 0, bet: 30, status: "allIn" });
      expect(after.currentBet).toBe(50);
    }
  });
  test("a whole-stack raise exactly equal to the current bet is rejected too", () => {
    const t = createTable([{ id: "a", stack: 100 }, { id: "b", stack: 50 }, { id: "c", stack: 100 }]);
    let h = settleHand(startHand(t, shuffle(createDeck(), seededRandomInt(7)), blinds));
    h = act(h, "a", { type: "raise", amount: 50 });
    expectUnchangedReject(h, "b", { type: "raise", amount: 50 });
    expect(act(h, "b", { type: "call" }).players.find((p) => p.id === "b")).toMatchObject({ stack: 0, bet: 50 });
  });
  test("a short all-in raise above the current bet is still accepted when betting is open", () => {
    const t = createTable([{ id: "a", stack: 100 }, { id: "b", stack: 60 }, { id: "c", stack: 100 }]);
    let h = settleHand(startHand(t, shuffle(createDeck(), seededRandomInt(7)), blinds));
    h = act(h, "a", { type: "raise", amount: 50 }); // min re-raise is to 90; b has 60 in total
    h = act(h, "b", { type: "raise", amount: 60 });
    expect(h.currentBet).toBe(60);
    expect(h.players.find((p) => p.id === "b")).toMatchObject({ stack: 0, bet: 60, status: "allIn" });
  });

  test("random play: a bet or raise is accepted exactly when legalActions offers that amount", () => {
    const rnd = seededRandomInt(36);
    let checked = 0;
    for (let game = 0; game < 150; game++) {
      const n = 2 + rnd(5);
      const stacks = Array.from({ length: n }, () => 1 + rnd(150));
      let h = mk(stacks);
      for (let step = 0; step < 60 && h.stage === "betting" && h.toAct !== null; step++) {
        const id = who(h);
        const p = h.players.find((x) => x.id === id)!;
        const legal = legalActions(h);
        const range = legal.find((a) => a.type === "bet" || a.type === "raise") as { type: "bet" | "raise"; min: number; max: number } | undefined;
        const allIn = legal.find((a) => a.type === "allIn") as { amount: number } | undefined;
        const type = h.currentBet === 0 ? "bet" : "raise";
        for (let amount = 0; amount <= p.bet + p.stack + 1; amount++) {
          const offered =
            (range !== undefined && range.type === type && amount >= range.min && amount <= range.max) ||
            (allIn !== undefined && amount === p.bet + allIn.amount && amount > h.currentBet);
          const r = applyAction(h, id, { type, amount });
          expect({ stacks, amount, ok: r.ok }).toEqual({ stacks, amount, ok: offered });
          if (r.ok) expect(r.hand.players.find((x) => x.id === id)!.contributed).toBe(p.contributed + amount - p.bet);
          checked++;
        }
        const pick = legal[rnd(legal.length)]!;
        const a: Action = pick.type === "bet" || pick.type === "raise" ? { type: pick.type, amount: pick.min + rnd(pick.max - pick.min + 1) } : { type: pick.type };
        const before = total(h);
        h = act(h, id, a);
        expect(total(h)).toBe(before);
      }
    }
    expect(checked).toBeGreaterThan(1000);
  });
});

describe("short all-ins that add up to a full raise reopen betting (CLB-42)", () => {
  const seat = (stacks: Record<string, number>): HandState =>
    settleHand(startHand(createTable(Object.entries(stacks).map(([id, stack]) => ({ id, stack }))), shuffle(createDeck(), seededRandomInt(7)), blinds));
  /** Ticket setup: a 1000, b 160, c 210, d 1000, blinds 5/10, button a; limp to the flop, then b and c check and d bets 100. */
  const flopBet = (): HandState => {
    let h = seat({ a: 1000, b: 160, c: 210, d: 1000 });
    for (const id of ["d", "a", "b"]) h = act(h, id, { type: "call" });
    h = act(h, "c", { type: "check" });
    expect(h.street).toBe("flop");
    h = act(h, "b", { type: "check" });
    h = act(h, "c", { type: "check" });
    return act(h, "d", { type: "bet", amount: 100 });
  };

  test("ticket repro: d bets 100, a calls, b all-in 150, c all-in 200: d and a may re-raise", () => {
    let h = act(flopBet(), "a", { type: "call" });
    h = act(h, "b", { type: "allIn" });
    expect(h.currentBet).toBe(150);
    h = act(h, "c", { type: "allIn" });
    expect(h.currentBet).toBe(200);
    expect(h.minRaise).toBe(100); // the last full raise (d's bet) stays the minimum raise
    expect(who(h)).toBe("d");
    expect(types(h)).toEqual(["fold", "call", "raise", "allIn"]);
    expect(find(h, "raise")).toEqual({ type: "raise", min: 300, max: 990 });
    const total0 = total(h);
    h = act(h, "d", { type: "raise", amount: 300 });
    expect(total(h)).toBe(total0);
    expect(who(h)).toBe("a");
    expect(types(h)).toEqual(["fold", "call", "raise", "allIn"]);
  });

  test("ticket repro: a (who called 100) is reopened too, and can raise after d calls", () => {
    let h = act(flopBet(), "a", { type: "call" });
    h = act(h, "b", { type: "allIn" });
    h = act(h, "c", { type: "allIn" });
    h = act(h, "d", { type: "call" });
    expect(who(h)).toBe("a");
    expect(types(h)).toEqual(["fold", "call", "raise", "allIn"]);
    expect(act(h, "a", { type: "raise", amount: 300 }).currentBet).toBe(300);
  });

  test("a single short all-in alone still does not reopen betting", () => {
    let h = act(flopBet(), "a", { type: "call" });
    h = act(h, "b", { type: "allIn" }); // 150: 50 over d's 100, short
    h = act(h, "c", { type: "fold" });
    expect(who(h)).toBe("d");
    expect(types(h)).toEqual(["fold", "call"]);
    expect(applyAction(h, "d", { type: "raise", amount: 250 }).ok).toBe(false);
    h = act(h, "d", { type: "call" });
    expect(who(h)).toBe("a");
    expect(types(h)).toEqual(["fold", "call"]);
  });

  test("a player who acted between the two short all-ins faces only one of them and is not reopened", () => {
    // Button e; flop order d, b, a, c, e. d bets 100, b all-in 150 (short), a calls 150, c all-in 200 (short).
    // d faces +100 since acting (reopened); a faces only c's +50 (not reopened).
    let h = seat({ e: 1000, d: 1000, b: 160, a: 1000, c: 210 });
    for (const id of ["a", "c", "e", "d"]) h = act(h, id, { type: "call" });
    h = act(h, "b", { type: "check" });
    expect(h.street).toBe("flop");
    h = act(h, "d", { type: "bet", amount: 100 });
    h = act(h, "b", { type: "allIn" }); // 150
    h = act(h, "a", { type: "call" }); // a now at 150
    h = act(h, "c", { type: "allIn" }); // 200
    h = act(h, "e", { type: "fold" });
    expect(who(h)).toBe("d");
    expect(types(h)).toEqual(["fold", "call", "raise", "allIn"]);
    h = act(h, "d", { type: "call" });
    expect(who(h)).toBe("a");
    expect(types(h)).toEqual(["fold", "call"]);
    expect(applyAction(h, "a", { type: "raise", amount: 300 }).ok).toBe(false);
  });

  test("three short all-ins reopen betting only once they add up to a full raise", () => {
    // Flop order after the button p0: p1..p4. p1 bets 100; p2, p3, p4 are short and go all-in for +40 each.
    let h = seat({ p0: 1000, p1: 1000, p2: 150, p3: 190, p4: 230 });
    for (const id of ["p3", "p4", "p0", "p1"]) h = act(h, id, { type: "call" });
    h = act(h, "p2", { type: "check" });
    expect(h.street).toBe("flop");
    h = act(h, "p1", { type: "bet", amount: 100 });
    h = act(h, "p2", { type: "allIn" }); // 140
    h = act(h, "p3", { type: "allIn" }); // 180: +80 over p1's bet, still short
    expect(h.currentBet).toBe(180);
    expect(who(h)).toBe("p4");
    h = act(h, "p4", { type: "allIn" }); // 220: +120 over p1's bet, a full raise in total
    expect(h.currentBet).toBe(220);
    expect(h.minRaise).toBe(100);
    expect(who(h)).toBe("p0");
    expect(types(h)).toEqual(["fold", "call", "raise", "allIn"]); // p0 has not acted on the flop yet
    h = act(h, "p0", { type: "call" });
    expect(who(h)).toBe("p1");
    expect(types(h)).toEqual(["fold", "call", "raise", "allIn"]);
    expect(find(h, "raise")).toEqual({ type: "raise", min: 320, max: 990 });
  });

  test("two short all-ins that do not add up to a full raise do not reopen betting", () => {
    let h = seat({ p0: 1000, p1: 1000, p2: 150, p3: 190, p4: 230 });
    for (const id of ["p3", "p4", "p0", "p1"]) h = act(h, id, { type: "call" });
    h = act(h, "p2", { type: "check" });
    h = act(h, "p1", { type: "bet", amount: 100 });
    h = act(h, "p2", { type: "allIn" }); // 140
    h = act(h, "p3", { type: "allIn" }); // 180: +80 in total
    h = act(h, "p4", { type: "fold" });
    h = act(h, "p0", { type: "call" });
    expect(who(h)).toBe("p1");
    expect(types(h)).toEqual(["fold", "call"]);
  });
});
