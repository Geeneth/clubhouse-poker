import { describe, expect, test } from "vitest";
import { BLIND_LEVEL_MS, BLIND_SPEEDS, blindLevel, MIN_STARTING_BIG_BLIND, startingBlinds, type BlindSpeed } from "./blinds";
import { MAX_STACK, MAX_TABLE_CHIPS, TableError } from "./table";

describe("startingBlinds", () => {
  test.each([
    [100, 1, 2],
    [150, 1, 2],
    [249, 1, 2],
    [250, 1, 3],
    [1000, 5, 10],
    [1049, 5, 10],
    [1050, 5, 11],
    [1500, 7, 15],
    [20_000, 100, 200],
    [MAX_STACK, 5_000_000, 10_000_000],
  ])("a starting stack of %i gives %i/%i", (stack, small, big) => {
    expect(startingBlinds(stack)).toEqual({ small, big });
  });

  test("the big blind is never below the minimum and the small blind is at least 1", () => {
    for (const stack of [1, 2, 50, 99, 149]) {
      const b = startingBlinds(stack);
      expect(b.big).toBe(MIN_STARTING_BIG_BLIND);
      expect(b.small).toBe(1);
    }
  });

  test("rejects stacks that are not whole positive numbers", () => {
    for (const bad of [0, -100, 1.5, NaN, Infinity, "1000" as unknown as number]) {
      expect(() => startingBlinds(bad)).toThrow(TableError);
    }
  });
});

const MIN = 60_000;

describe("blindLevel", () => {
  test("blinds double every 20, 15 or 10 minutes for slow, normal and fast", () => {
    expect(BLIND_LEVEL_MS).toEqual({ slow: 20 * MIN, normal: 15 * MIN, fast: 10 * MIN });
    for (const speed of BLIND_SPEEDS) {
      const step = BLIND_LEVEL_MS[speed];
      expect(blindLevel(1000, speed, 0)).toEqual({ level: 1, small: 5, big: 10, nextLevelAtMs: step });
      expect(blindLevel(1000, speed, step - 1)).toEqual({ level: 1, small: 5, big: 10, nextLevelAtMs: step });
      expect(blindLevel(1000, speed, step)).toEqual({ level: 2, small: 10, big: 20, nextLevelAtMs: 2 * step });
      expect(blindLevel(1000, speed, 2 * step)).toEqual({ level: 3, small: 20, big: 40, nextLevelAtMs: 3 * step });
      expect(blindLevel(1000, speed, 3 * step + 1)).toEqual({ level: 4, small: 40, big: 80, nextLevelAtMs: 4 * step });
    }
  });

  test("normal speed reaches level 5 after an hour", () => {
    expect(blindLevel(1000, "normal", 60 * MIN)).toEqual({ level: 5, small: 80, big: 160, nextLevelAtMs: 75 * MIN });
    expect(blindLevel(1000, "slow", 60 * MIN).level).toBe(4);
    expect(blindLevel(1000, "fast", 60 * MIN).level).toBe(7);
  });

  test("level 1 is the starting blinds: 1% of the stack, rounded, at least 2, small half rounded down", () => {
    for (const stack of [100, 150, 250, 1000, 1050, 1500, 20_000, MAX_STACK]) {
      const { small, big } = blindLevel(stack, "normal", 0);
      expect({ small, big }).toEqual(startingBlinds(stack));
    }
    expect(blindLevel(250, "fast", 0)).toMatchObject({ small: 1, big: 3 });
    expect(blindLevel(1050, "fast", 0)).toMatchObject({ small: 5, big: 11 });
  });

  test("later levels double the first big blind; the small blind is half, rounded down", () => {
    // 250 chips: big 3, then 6, 12, 24; small 1, 3, 6, 12.
    const step = BLIND_LEVEL_MS.fast;
    expect([0, 1, 2, 3].map((n) => blindLevel(250, "fast", n * step))).toEqual([
      { level: 1, small: 1, big: 3, nextLevelAtMs: step },
      { level: 2, small: 3, big: 6, nextLevelAtMs: 2 * step },
      { level: 3, small: 6, big: 12, nextLevelAtMs: 3 * step },
      { level: 4, small: 12, big: 24, nextLevelAtMs: 4 * step },
    ]);
  });

  test("blinds never go down as time passes", () => {
    for (const speed of BLIND_SPEEDS) {
      let prev = blindLevel(1000, speed, 0);
      for (let t = 0; t < 24 * 60 * MIN; t += 37_000) {
        const cur = blindLevel(1000, speed, t);
        expect(cur.level).toBeGreaterThanOrEqual(prev.level);
        expect(cur.big).toBeGreaterThanOrEqual(prev.big);
        expect(cur.small).toBeGreaterThanOrEqual(prev.small);
        expect(cur.small).toBe(Math.floor(cur.big / 2));
        prev = cur;
      }
    }
  });

  test("blinds stop rising at the cap: the last doubling at most MAX_TABLE_CHIPS", () => {
    const capped = blindLevel(MAX_STACK, "fast", Number.MAX_SAFE_INTEGER);
    expect(capped.big).toBeLessThanOrEqual(MAX_TABLE_CHIPS);
    expect(capped.big * 2).toBeGreaterThan(MAX_TABLE_CHIPS);
    expect(capped.nextLevelAtMs).toBeNull();
    expect(capped.small).toBe(Math.floor(capped.big / 2));
    // 10,000,000 doubled 10 times is 10,240,000,000, under 16,000,000,000; once more is over.
    expect(capped).toMatchObject({ level: 11, big: 10_240_000_000 });
    // The level before the cap still says when the cap level starts.
    expect(blindLevel(MAX_STACK, "fast", 9 * BLIND_LEVEL_MS.fast)).toMatchObject({
      level: 10,
      nextLevelAtMs: 10 * BLIND_LEVEL_MS.fast,
    });
    expect(blindLevel(MAX_STACK, "fast", 10 * BLIND_LEVEL_MS.fast)).toEqual(capped);
    expect(blindLevel(MAX_STACK, "fast", Infinity)).toEqual(capped);
    // A small stack's blinds also stop at the cap and stay there.
    const small = blindLevel(100, "fast", 1e15);
    expect(small.big).toBeLessThanOrEqual(MAX_TABLE_CHIPS);
    expect(small.big * 2).toBeGreaterThan(MAX_TABLE_CHIPS);
    expect(blindLevel(100, "fast", 1e16)).toEqual(small);
  });

  test("rejects a bad stack, speed or elapsed time", () => {
    expect(() => blindLevel(0, "normal", 0)).toThrow(TableError);
    expect(() => blindLevel(1.5, "normal", 0)).toThrow(TableError);
    expect(() => blindLevel(1000, "ludicrous" as BlindSpeed, 0)).toThrow(TableError);
    for (const bad of [-1, NaN, "5" as unknown as number]) {
      expect(() => blindLevel(1000, "normal", bad)).toThrow(TableError);
    }
  });
});
