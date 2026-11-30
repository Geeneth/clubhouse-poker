import { describe, expect, test } from "vitest";
import { cardId, createTable, legalActions, seededRandomInt, type HandState, type Table } from "@clubhouse/engine";
import { blindsForHand, dealHand, playAction, type LiveHand } from "./play";

const table = (...stacks: number[]): Table => createTable(stacks.map((stack, i) => ({ id: `p${i}`, stack })));
const chips = (h: HandState) => h.pot + h.players.reduce((s, p) => s + p.stack + p.bet, 0);
const toActId = (live: LiveHand) => live.hand.players.find((p) => p.seat === live.hand.toAct)!.id;

/** Act for whoever's turn it is, failing the test if the engine rejects it. */
const act = (live: LiveHand, action: Parameters<typeof playAction>[2]): LiveHand => {
  const r = playAction(live, toActId(live), action);
  if (!r.ok) throw new Error(r.reason);
  return r.live;
};

describe("blindsForHand", () => {
  const MIN = 60_000;
  test("uses the engine's blind schedule for the time since the game started", () => {
    expect(blindsForHand(1000, "normal", 0, null)).toEqual({ level: 1, small: 5, big: 10, nextLevelAtMs: 15 * MIN });
    expect(blindsForHand(100, "fast", 0, null)).toEqual({ level: 1, small: 1, big: 2, nextLevelAtMs: 10 * MIN });
    expect(blindsForHand(1000, "normal", 31 * MIN, null)).toMatchObject({ level: 3, small: 20, big: 40 });
    expect(blindsForHand(1000, "slow", 31 * MIN, null)).toMatchObject({ level: 2, small: 10, big: 20 });
  });

  test("never goes down, even if the clock goes backwards", () => {
    const later = blindsForHand(1000, "fast", 25 * MIN, null);
    expect(later.level).toBe(3);
    expect(blindsForHand(1000, "fast", 5 * MIN, later)).toBe(later);
    expect(blindsForHand(1000, "fast", -5 * MIN, later)).toBe(later);
    expect(blindsForHand(1000, "fast", -5 * MIN, null)).toMatchObject({ level: 1 });
    expect(blindsForHand(1000, "fast", 30 * MIN, later)).toMatchObject({ level: 4, big: 80 });
  });
});

describe("dealHand", () => {
  test("deals a fresh hand from a shuffled 52-card deck with the given blinds", () => {
    const live = dealHand(table(1000, 1000, 1000), { small: 5, big: 10 }, seededRandomInt(1), 1);
    expect(live.number).toBe(1);
    expect(live.result).toBeNull();
    expect(live.endedBy).toBeNull();
    expect(live.hand.stage).toBe("betting");
    expect(live.hand.blinds).toEqual({ small: 5, big: 10 });
    const ids = [...live.hand.players.flatMap((p) => p.hole), ...live.hand.deck].map(cardId);
    expect(ids).toHaveLength(52);
    expect(new Set(ids).size).toBe(52);
    expect(chips(live.hand)).toBe(3000);
  });

  test("uses the random source it is given: different sources give different decks", () => {
    const a = dealHand(table(1000, 1000), { small: 5, big: 10 }, seededRandomInt(1), 1);
    const b = dealHand(table(1000, 1000), { small: 5, big: 10 }, seededRandomInt(2), 1);
    const again = dealHand(table(1000, 1000), { small: 5, big: 10 }, seededRandomInt(1), 1);
    expect(a.hand.deck.map(cardId)).not.toEqual(b.hand.deck.map(cardId));
    expect(again.hand.deck.map(cardId)).toEqual(a.hand.deck.map(cardId));
  });

  test("pays the hand out straight away when everyone is all-in from the blinds", () => {
    const live = dealHand(table(1, 2), { small: 1, big: 2 }, seededRandomInt(3), 1);
    expect(live.hand.stage).toBe("complete");
    expect(live.endedBy).toBe("showdown");
    expect(live.result).not.toBeNull();
    expect(live.hand.board).toHaveLength(5);
    expect(live.hand.players.reduce((s, p) => s + p.stack, 0)).toBe(3);
  });
});

describe("playAction", () => {
  test("passes the engine's rejection on unchanged and changes nothing", () => {
    const live = dealHand(table(1000, 1000, 1000), { small: 5, big: 10 }, seededRandomInt(4), 1);
    const notTurn = live.hand.players.find((p) => p.seat !== live.hand.toAct)!;
    expect(playAction(live, notTurn.id, { type: "fold" })).toEqual({ ok: false, reason: "It is not your turn" });
    const check = playAction(live, toActId(live), { type: "check" });
    expect(check.ok).toBe(false);
    expect((check as { reason: string }).reason).toMatch(/cannot check/);
    expect(playAction(live, "nobody", { type: "fold" })).toEqual({ ok: false, reason: "Unknown player nobody" });
  });

  test("a hand ending in folds is paid out with nothing revealed", () => {
    let live = dealHand(table(1000, 1000, 1000), { small: 5, big: 10 }, seededRandomInt(5), 1);
    live = act(live, { type: "fold" });
    expect(live.result).toBeNull();
    live = act(live, { type: "fold" });
    expect(live.endedBy).toBe("fold");
    expect(live.hand.stage).toBe("complete");
    expect(live.result!.revealed).toEqual([]);
    // The big blind wins the small blind; the 5 nobody called comes back to them.
    expect([...live.result!.winnings.values()]).toEqual([10]);
    expect([...live.result!.returned.values()]).toEqual([5]);
    expect(live.hand.players.reduce((s, p) => s + p.stack, 0)).toBe(3000);
  });

  test("a hand checked down to showdown is paid out with the live hands revealed", () => {
    let live = dealHand(table(1000, 1000), { small: 5, big: 10 }, seededRandomInt(6), 1);
    live = act(live, { type: "call" });
    while (live.hand.stage === "betting") {
      expect(legalActions(live.hand).some((a) => a.type === "check")).toBe(true);
      live = act(live, { type: "check" });
    }
    expect(live.endedBy).toBe("showdown");
    expect(live.hand.board).toHaveLength(5);
    expect(live.result!.revealed.map((r) => r.id).sort()).toEqual(["p0", "p1"]);
    expect(live.hand.players.reduce((s, p) => s + p.stack, 0)).toBe(2000);
    // Acting after the hand is over is rejected by the engine.
    expect(playAction(live, "p0", { type: "check" })).toEqual({ ok: false, reason: "The betting is over for this hand" });
  });
});
