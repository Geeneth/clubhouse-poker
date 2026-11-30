import { MAX_TABLE_CHIPS, TableError, type Blinds } from "./table";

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

/** How fast blinds rise: the host picks one before the game starts (spec Decisions). */
export const BLIND_SPEEDS = ["slow", "normal", "fast"] as const;
export type BlindSpeed = (typeof BLIND_SPEEDS)[number];

/** How long each blind level lasts at each speed: 20, 15 or 10 minutes (spec Decisions). */
export const BLIND_LEVEL_MS: Readonly<Record<BlindSpeed, number>> = Object.freeze({
  slow: 20 * 60 * 1000,
  normal: 15 * 60 * 1000,
  fast: 10 * 60 * 1000,
});

/** A level of the blind schedule. */
export interface BlindLevel {
  /** 1 for the first level, then counting up. */
  readonly level: number;
  readonly small: number;
  readonly big: number;
  /**
   * When the next level starts, in milliseconds from the start of the game, or null when blinds have
   * reached the cap and will not rise again.
   */
  readonly nextLevelAtMs: number | null;
}

/**
 * The blind level in force `elapsedMs` milliseconds after the game started (spec Decisions, invariant 15).
 * Level 1 is startingBlinds(startingStack); every level after that doubles the first level's big
 * blind, and the small blind is half the big blind, rounded down. A new level starts every
 * BLIND_LEVEL_MS[speed]. Blinds stop rising at the last level whose big blind is at most
 * MAX_TABLE_CHIPS (startHand rejects anything bigger); they never go down.
 * Pure: the caller measures the time. Which hand a level applies to is the caller's job (from the next hand).
 */
export function blindLevel(startingStack: number, speed: BlindSpeed, elapsedMs: number): BlindLevel {
  const first = startingBlinds(startingStack);
  if (!BLIND_SPEEDS.includes(speed)) {
    throw new TableError(`Invalid blind speed: ${String(speed)} (must be one of: ${BLIND_SPEEDS.join(", ")})`);
  }
  if (typeof elapsedMs !== "number" || Number.isNaN(elapsedMs) || elapsedMs < 0) {
    throw new TableError(`Invalid elapsed time: ${String(elapsedMs)} (must be a number of at least 0)`);
  }
  // The last level: the highest doubling of the first big blind that startHand still accepts.
  let maxLevel = 1;
  while (first.big * 2 ** maxLevel <= MAX_TABLE_CHIPS) maxLevel++;
  const interval = BLIND_LEVEL_MS[speed];
  const reached = Math.floor(elapsedMs / interval) + 1; // Infinity stays Infinity
  const level = Math.min(reached, maxLevel);
  const big = first.big * 2 ** (level - 1);
  return {
    level,
    small: Math.floor(big / 2),
    big,
    nextLevelAtMs: level < maxLevel ? level * interval : null,
  };
}
