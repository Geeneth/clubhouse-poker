import { describe, expect, test } from "vitest";
import { MIN_STARTING_BIG_BLIND, startingBlinds } from "./blinds";
import { MAX_STACK, TableError } from "./table";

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
