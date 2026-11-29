import { describe, expect, test } from "vitest";
import {
  applyAction, assertValidPlayerId, assertValidPlayerIds, createDeck, createTable, DuplicatePlayerIdError,
  InvalidPlayerIdError, isValidPlayerId, legalActions, MAX_PLAYER_ID_LENGTH, nextHand, settleHand,
  buildPots, seededRandomInt, settleShowdown, shuffle, startHand, TableError, type HandState, type Seat, type Table,
} from "./index";

const blinds = { small: 1, big: 2 };
/** Seats with ids that skip the type system, the way untrusted input would arrive. */
const raw = (...ids: unknown[]): Seat[] => ids.map((id) => ({ id, stack: 100 }) as unknown as Seat);
const total = (t: Table) => t.seats.reduce((s, p) => s + (p ? p.stack : 0), 0);

/** Everyone shoves or calls until the hand reaches showdown, then it is paid out. */
function shoveDown(t: Table, seed: number) {
  let h: HandState = settleHand(startHand(t, shuffle(createDeck(), seededRandomInt(seed)), blinds));
  while (h.stage === "betting") {
    const p = h.players.find((x) => x.seat === h.toAct)!;
    const types = legalActions(h).map((a) => a.type);
    const r = applyAction(h, p.id, { type: types.includes("allIn") ? "allIn" : types.includes("call") ? "call" : "check" });
    if (!r.ok) throw new Error(r.reason);
    h = r.hand;
  }
  return settleShowdown(h);
}

const BAD_IDS: unknown[] = [
  1, 0, NaN, 1n, "", "x".repeat(MAX_PLAYER_ID_LENGTH + 1), null, undefined, true, {}, [], ["a"], Symbol("a"), () => "a",
  { toString: () => "a" }, new String("a"),
];

describe("isValidPlayerId / assertValidPlayerId", () => {
  test("accepts strings of 1 to 64 characters, including a crypto.randomUUID()", () => {
    for (const id of ["a", "1", " ", "__proto__", "x".repeat(MAX_PLAYER_ID_LENGTH), crypto.randomUUID()]) {
      expect(isValidPlayerId(id), id).toBe(true);
      expect(() => assertValidPlayerId(id)).not.toThrow();
    }
    expect(MAX_PLAYER_ID_LENGTH).toBe(64);
  });

  test("rejects numbers, empty or over-long strings and every other type with InvalidPlayerIdError", () => {
    for (const id of BAD_IDS) {
      expect(isValidPlayerId(id), String(typeof id)).toBe(false);
      expect(() => assertValidPlayerId(id)).toThrow(InvalidPlayerIdError);
      expect(() => assertValidPlayerId(id)).toThrow(TableError);
    }
  });

  test("the error names the rule and keeps the bad value", () => {
    try {
      assertValidPlayerId(1);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(InvalidPlayerIdError);
      expect((e as InvalidPlayerIdError).value).toBe(1);
      expect((e as Error).name).toBe("InvalidPlayerIdError");
      expect((e as Error).message).toMatch(/number 1.*string of 1 to 64 characters/);
    }
    // a huge id is not echoed back in full
    expect(() => assertValidPlayerId("x".repeat(10_000))).toThrow(/a 10000-character string/);
  });

  test("assertValidPlayerIds also rejects duplicates", () => {
    expect(() => assertValidPlayerIds(["a", "b", "c"])).not.toThrow();
    expect(() => assertValidPlayerIds(["a", "b", "a"])).toThrow(DuplicatePlayerIdError);
    expect(() => assertValidPlayerIds(["a", "b", "a"])).toThrow(InvalidPlayerIdError);
    expect(() => assertValidPlayerIds(["a", 1])).toThrow(InvalidPlayerIdError);
  });
});

describe("createTable validates player ids", () => {
  test("regression (CLB-26): ids 1 and \"1\" are rejected instead of both being paid the whole pot", () => {
    expect(() => createTable(raw(1, "1"))).toThrow(InvalidPlayerIdError);
    expect(() => createTable(raw("1", 1))).toThrow(InvalidPlayerIdError);
    expect(() => createTable(raw("1", 1))).toThrow(/number 1/);
  });

  test("every kind of bad id is rejected, in any seat", () => {
    for (const bad of BAD_IDS) {
      expect(() => createTable(raw(bad, "b")), String(typeof bad)).toThrow(InvalidPlayerIdError);
      expect(() => createTable([...raw("a", "b"), null, ...raw(bad)]), String(typeof bad)).toThrow(InvalidPlayerIdError);
    }
  });

  test("duplicate ids are rejected with DuplicatePlayerIdError (still a TableError)", () => {
    expect(() => createTable(raw("a", "b", "a"))).toThrow(DuplicatePlayerIdError);
    expect(() => createTable(raw("a", "a"))).toThrow(TableError);
    expect(() => createTable(raw("a", "a"))).toThrow(/"a" appears more than once/);
  });

  test("ids are checked before stacks, so a stack error never prints a non-string id", () => {
    expect(() => createTable([{ id: 7, stack: -1 } as unknown as Seat, { id: "b", stack: 5 }])).toThrow(InvalidPlayerIdError);
  });

  test("valid ids, including 64-character and UUID ids, make a table", () => {
    expect(() => createTable(raw("x".repeat(64), crypto.randomUUID(), "1"))).not.toThrow();
  });
});

describe("other entry points reject bad ids", () => {
  const t = createTable(raw("a", "b", "c"));
  const h = settleHand(startHand(t, shuffle(createDeck(), seededRandomInt(1)), blinds));

  test("applyAction rejects a non-string id (no loose match) and leaves the hand unchanged", () => {
    const mover = h.players.find((p) => p.seat === h.toAct)!;
    for (const bad of [...BAD_IDS, 1]) {
      const r = applyAction(h, bad as string, { type: "fold" });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(/Invalid player id/);
    }
    expect(applyAction(h, mover.id, { type: "fold" }).ok).toBe(true);
  });

  test("nextHand rejects a hand whose player id is not a valid id", () => {
    const done = shoveDown(t, 1).hand;
    const forged = { ...done, players: done.players.map((p, i) => (i === 0 ? { ...p, id: 1 as unknown as string } : p)) };
    expect(() => nextHand(t, forged)).toThrow(InvalidPlayerIdError);
  });
});

describe("startHand and settleShowdown re-check ids of tables and hands built outside the engine", () => {
  const deck = () => shuffle(createDeck(), seededRandomInt(1));
  const handBuilt = (...ids: unknown[]): Table => ({ seats: ids.map((id) => ({ id, stack: 2 }) as unknown as Seat), button: null });

  test("regression: startHand rejects a hand-built table with two players called 'a' (it used to pay both)", () => {
    expect(() => startHand(handBuilt("a", "a"), deck(), { small: 2, big: 2 })).toThrow(DuplicatePlayerIdError);
  });

  test("startHand rejects a hand-built table with a numeric id next to its string form", () => {
    expect(() => startHand(handBuilt(1, "1"), deck(), { small: 2, big: 2 })).toThrow(InvalidPlayerIdError);
    expect(() => startHand(handBuilt("1", 1), deck(), { small: 2, big: 2 })).toThrow(InvalidPlayerIdError);
  });

  test("startHand rejects every kind of bad id, and the error is a TableError", () => {
    for (const bad of BAD_IDS) {
      expect(() => startHand(handBuilt("a", bad), deck(), blinds)).toThrow(InvalidPlayerIdError);
    }
    expect(() => startHand(handBuilt("a", "a"), deck(), blinds)).toThrow(TableError);
  });

  test("startHand still accepts a valid hand-built table", () => {
    expect(startHand(handBuilt("a", "b"), deck(), blinds).players.map((p) => p.id).sort()).toEqual(["a", "b"]);
  });

  const ready = settleHand(startHand(handBuilt("a", "b"), deck(), { small: 2, big: 2 }));
  const forge = (ids: unknown[]): HandState =>
    ({ ...ready, players: ready.players.map((p, i) => ({ ...p, id: ids[i] as string })) });

  test("settleShowdown rejects a forged hand with duplicate ids before paying anything", () => {
    expect(ready.stage).toBe("showdown");
    expect(() => settleShowdown(forge(["a", "a"]))).toThrow(DuplicatePlayerIdError);
  });

  test("settleShowdown rejects a forged hand with an invalid id", () => {
    for (const bad of BAD_IDS) expect(() => settleShowdown(forge(["a", bad]))).toThrow(InvalidPlayerIdError);
  });

  test("buildPots rejects duplicate and invalid ids", () => {
    const pl = (id: unknown) => ({ id: id as string, contributed: 2, status: "allIn" as const });
    expect(() => buildPots([pl("a"), pl("a")])).toThrow(DuplicatePlayerIdError);
    expect(() => buildPots([pl("a"), pl(1)])).toThrow(InvalidPlayerIdError);
    expect(buildPots([pl("a"), pl("b")])).toEqual([{ amount: 4, eligible: ["a", "b"] }]);
  });

  test("the valid version of the probe hand conserves chips", () => {
    const res = settleShowdown(ready);
    expect(res.hand.players.reduce((s, p) => s + p.stack, 0)).toBe(4);
  });
});

describe("a legal table still conserves chips through showdown and nextHand", () => {
  test.each([1, 2, 3])("heads-up all-in, seed %i: 200 chips stay 200 and the pot goes to an eligible player", (seed) => {
    const t = createTable(raw("1", "2"));
    const result = shoveDown(t, seed);
    expect(result.hand.stage).toBe("complete");
    expect(result.hand.pot).toBe(0);
    const paid = [...result.winnings.values()].reduce((s, n) => s + n, 0);
    expect(paid).toBe(200);
    for (const id of result.winnings.keys()) expect(["1", "2"]).toContain(id);
    expect(result.hand.players.reduce((s, p) => s + p.stack, 0)).toBe(200);
    const next = nextHand(t, result.hand);
    expect(total(next.table)).toBe(200);
  });

  test("three UUID players, several hands in a row", () => {
    let t = createTable([crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()].map((id) => ({ id, stack: 50 })));
    for (let seed = 1; seed <= 10; seed++) {
      const n = nextHand(t, shoveDown(t, seed).hand);
      expect(total(n.table)).toBe(150);
      if (n.gameOver) break;
      t = n.table;
    }
  });
});
