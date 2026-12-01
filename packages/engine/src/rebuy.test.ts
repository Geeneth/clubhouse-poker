import { describe, expect, test } from "vitest";
import {
  applyAction, canRebuy, createDeck, createTable, legalActions, MAX_REBUYS, nextHand, nightStatus, rebuy, rebuyablePlayers,
  RebuyError, InvalidStackError, seededRandomInt, settleHand, settleShowdown, shuffle, startHand, type Table,
} from "./index";

const total = (t: Table) => t.seats.reduce((s, p) => s + (p ? p.stack : 0), 0);

/** a has every chip, b and c are busted. */
const busted: Table = { seats: [{ id: "a", stack: 3000 }, { id: "b", stack: 0 }, { id: "c", stack: 0 }], button: 0 };

describe("rebuy", () => {
  test("a busted player rebuys once for the starting stack; the total grows by exactly that", () => {
    const r = rebuy(busted, "b", 1000, []);
    expect(r.table.seats.map((s) => s?.stack)).toEqual([3000, 1000, 0]);
    expect(r.table.button).toBe(0);
    expect(r.rebuysTaken).toEqual(["b"]);
    expect(total(r.table)).toBe(total(busted) + 1000);
    // Inputs are untouched.
    expect(busted.seats[1]!.stack).toBe(0);
  });

  test("a second rebuy is rejected", () => {
    expect(MAX_REBUYS).toBe(1);
    // b rebought, busted again.
    const again: Table = { seats: [{ id: "a", stack: 4000 }, { id: "b", stack: 0 }, { id: "c", stack: 0 }], button: 1 };
    expect(canRebuy(again, "b", ["b"])).toBe(false);
    expect(() => rebuy(again, "b", 1000, ["b"])).toThrow(RebuyError);
    expect(() => rebuy(again, "b", 1000, ["b"])).toThrow(/already used your rebuy/);
    // Someone else's rebuy doesn't count against b.
    expect(canRebuy(again, "b", ["c"])).toBe(true);
  });

  test("a player with chips, or who isn't seated, can't rebuy", () => {
    expect(canRebuy(busted, "a", [])).toBe(false);
    expect(() => rebuy(busted, "a", 1000, [])).toThrow(/Only a busted player/);
    expect(() => rebuy(busted, "zed", 1000, [])).toThrow(RebuyError);
  });

  test("the amount must be a valid starting stack", () => {
    for (const bad of [0, -5, 1.5, Number.NaN, 2_000_000_000]) {
      expect(() => rebuy(busted, "b", bad, [])).toThrow(InvalidStackError);
    }
  });

  test("rebuyablePlayers lists busted players with a rebuy left, in seat order", () => {
    expect(rebuyablePlayers(busted, [])).toEqual(["b", "c"]);
    expect(rebuyablePlayers(busted, ["b"])).toEqual(["c"]);
    expect(rebuyablePlayers(busted, ["b", "c"])).toEqual([]);
  });

  test("a rebought player is dealt into the next hand", () => {
    const { table } = rebuy(busted, "c", 1000, []);
    const hand = startHand(table, shuffle(createDeck(), seededRandomInt(3)), { small: 5, big: 10 });
    expect(hand.players.map((p) => p.id)).toEqual(["a", "c"]);
  });
});

describe("nightStatus", () => {
  test("playing while two or more players have chips", () => {
    const t: Table = { seats: [{ id: "a", stack: 10 }, { id: "b", stack: 5 }, { id: "c", stack: 0 }], button: 0 };
    expect(nightStatus(t, [])).toEqual({ kind: "playing" });
  });

  test("waits for a rebuy while a busted player can still rebuy", () => {
    expect(nightStatus(busted, [])).toEqual({ kind: "waitingForRebuy", rebuyable: ["b", "c"] });
    expect(nightStatus(busted, ["b"])).toEqual({ kind: "waitingForRebuy", rebuyable: ["c"] });
  });

  test("over only when one player has every chip and nobody can rebuy", () => {
    expect(nightStatus(busted, ["b", "c"])).toEqual({ kind: "over", winner: "a" });
  });

  test("after a rebuy the night plays on", () => {
    const { table, rebuysTaken } = rebuy(busted, "b", 1000, []);
    expect(nightStatus(table, rebuysTaken)).toEqual({ kind: "playing" });
  });

  test("a heads-up bust found by nextHand waits for the rebuy, then the night ends after the second bust", () => {
    let t: Table = createTable([{ id: "a", stack: 100 }, { id: "b", stack: 100 }]);
    let taken: readonly string[] = [];
    const startTotal = total(t);
    let rebuys = 0;
    for (let seed = 1; seed < 200; seed++) {
      const start = startHand(t, shuffle(createDeck(), seededRandomInt(seed)), { small: 5, big: 10 });
      let h = settleHand(start);
      while (h.stage === "betting") {
        const p = h.players.find((x) => x.seat === h.toAct)!;
        const types = legalActions(h).map((a) => a.type);
        const action = types.includes("allIn") ? { type: "allIn" as const } : types.includes("call") ? { type: "call" as const } : { type: "check" as const };
        const r = applyAction(h, p.id, action);
        if (!r.ok) throw new Error(r.reason);
        h = r.hand;
      }
      const next = nextHand(t, settleShowdown(h).hand);
      t = next.table;
      expect(total(t)).toBe(startTotal + rebuys * 100);
      const status = nightStatus(t, taken);
      if (status.kind === "over") {
        expect(taken).toHaveLength(1);
        return;
      }
      if (status.kind === "waitingForRebuy") {
        const r = rebuy(t, status.rebuyable[0]!, 100, taken);
        t = r.table;
        taken = r.rebuysTaken;
        rebuys += 1;
        expect(total(t)).toBe(startTotal + rebuys * 100);
      }
    }
    throw new Error("the night never ended");
  });
});
