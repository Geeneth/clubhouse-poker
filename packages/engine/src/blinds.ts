import { TableError, type Blinds } from "./table";

/** The smallest big blind of the first level (spec Decisions). */
export const MIN_STARTING_BIG_BLIND = 2;

/**
 * The first blind level for a starting stack (spec Decisions): the big blind is 1% of the starting
 * stack, rounded to a whole chip and at least 2; the small blind is half the big blind, rounded down.
 * The stack must be a whole number of at least 1 chip (otherwise TableError).
 */
export function startingBlinds(startingStack: number): Blinds {
  if (typeof startingStack !== "number" || !Number.isInteger(startingStack) || startingStack < 1) {
    throw new TableError(`Invalid starting stack: ${String(startingStack)} (must be a whole number of at least 1)`);
  }
  const big = Math.max(MIN_STARTING_BIG_BLIND, Math.round(startingStack / 100));
  return { small: Math.floor(big / 2), big };
}
