import type { Card } from "./cards";
import { compareHands, evaluateHoleAndBoard, type HandValue } from "./evaluator";
import { assertValidPlayerIds, TableError, type HandSeat, type HandState } from "./table";

/** A pot and the players (ids) who may win it. */
export interface Pot {
  readonly amount: number;
  readonly eligible: readonly string[];
}

export interface PotAward {
  readonly pot: Pot;
  /** Chips paid out per player id from this pot (winners only). Keyed by opaque id. */
  readonly payouts: ReadonlyMap<string, number>;
}

export interface ShowdownReveal {
  readonly id: string;
  readonly hole: readonly [Card, Card];
  readonly value: HandValue;
}

export interface HandResult {
  /** The hand with every pot paid into stacks: pot is 0, stage is "complete". */
  readonly hand: HandState;
  /** Main pot first, then side pots. */
  readonly awards: readonly PotAward[];
  /**
   * Total won per player id (only players who won something). A Map, so any id string
   * (even "__proto__") is just a key and can never touch the engine's own objects.
   */
  readonly winnings: ReadonlyMap<string, number>;
  /**
   * Uncalled chips given back to the player who put them in (an uncalled bet, or the part of an
   * all-in nobody could match), per player id. These are not a pot: they are in no award and not
   * in `winnings`. Empty when every chip was called. A Map for the same reason as `winnings`.
   */
  readonly returned: ReadonlyMap<string, number>;
  /** Hands shown at showdown. Empty when everyone else folded (nothing is revealed). */
  readonly revealed: readonly ShowdownReveal[];
}

type PotPlayer = Pick<HandSeat, "id" | "contributed" | "status">;

/**
 * The uncalled chips of a hand, per player id: what the top contributor put in above the
 * second-highest contribution of anyone (folded players included). At most one player has any.
 * A folded player's chips are never returned (they cannot have an uncalled bet in a real hand).
 * Player ids must be valid and unique (otherwise InvalidPlayerIdError / DuplicatePlayerIdError).
 */
export function uncalledChips(players: readonly PotPlayer[]): ReadonlyMap<string, number> {
  assertValidPlayerIds(players.map((p) => p.id));
  const returned = new Map<string, number>();
  const sorted = [...players].sort((a, b) => b.contributed - a.contributed);
  const top = sorted[0];
  if (!top || top.status === "folded") return returned;
  const excess = top.contributed - (sorted[1]?.contributed ?? 0);
  if (excess > 0) returned.set(top.id, excess);
  return returned;
}

/**
 * Build the main pot and side pots from each player's total contribution.
 * A pot is made for each distinct all-in/contribution level among players still in the hand;
 * folded players' chips go into the pots up to their contribution but they can win none.
 * Uncalled chips (see `uncalledChips`) are not in any pot: they go back to whoever bet them.
 * A folded contribution above every live level is put in the last pot. When no player still in the
 * hand has put in a chip (a kick folded the blinds out of turn), every chip goes into one pot that
 * every live player can win.
 * Player ids must be valid and unique (otherwise InvalidPlayerIdError / DuplicatePlayerIdError).
 */
export function buildPots(players: readonly PotPlayer[]): Pot[] {
  const returned = uncalledChips(players);
  players = players.map((p) => ({ ...p, contributed: p.contributed - (returned.get(p.id) ?? 0) }));
  const live = players.filter((p) => p.status !== "folded");
  const levels = [...new Set(live.map((p) => p.contributed))].filter((l) => l > 0).sort((a, b) => a - b);
  const pots: { amount: number; eligible: string[] }[] = [];
  let prev = 0;
  levels.forEach((level, i) => {
    const last = i === levels.length - 1;
    let amount = 0;
    for (const p of players) {
      const upper = last ? p.contributed : Math.min(p.contributed, level);
      amount += Math.max(0, upper - prev);
    }
    const eligible = live.filter((p) => p.contributed >= level).map((p) => p.id);
    const before = pots[pots.length - 1];
    if (before && before.eligible.join() === eligible.join()) before.amount += amount;
    else pots.push({ amount, eligible });
    prev = level;
  });
  if (levels.length === 0 && live.length > 0) {
    const amount = players.reduce((s, p) => s + p.contributed, 0);
    if (amount > 0) pots.push({ amount, eligible: live.map((p) => p.id) });
  }
  return pots;
}

/** A player's chips for `middlePots`: total put in over the hand, and the part still in front of them this street. */
type MiddlePlayer = Pick<HandSeat, "id" | "contributed" | "bet" | "status">;

/**
 * The pots for the chips already in the middle during a hand: everything put in on earlier streets,
 * not this street's bets (those are still in each player's `bet`). The amounts add up to the hand's
 * `pot`. Built with `buildPots`, so side pots appear when players are all-in for different amounts.
 * Folded players' chips count but they are never eligible. Chips nobody else has matched yet (kept in
 * the middle because the other players are all-in) form their own pot for the player who put them in.
 * Empty while nothing is in the middle (for example preflop before the first street ends).
 * Player ids must be valid and unique (otherwise InvalidPlayerIdError / DuplicatePlayerIdError).
 */
export function middlePots(players: readonly MiddlePlayer[]): Pot[] {
  const earlier = players.map((p) => ({ id: p.id, status: p.status, contributed: p.contributed - p.bet }));
  const pots = buildPots(earlier);
  for (const [id, amount] of uncalledChips(earlier)) pots.push({ amount, eligible: [id] });
  return pots;
}

/**
 * Pay out every pot of a finished hand (stage "showdown" or "fold"). Pure: returns a new hand.
 * Each pot goes to the best hand among its eligible players; ties split evenly and odd chips go
 * one at a time to tied winners starting left of the button.
 * Hands can come from outside the engine, so player ids are checked before anything is paid
 * (InvalidPlayerIdError / DuplicatePlayerIdError).
 */
export function settleShowdown(hand: HandState): HandResult {
  assertValidPlayerIds(hand.players.map((p) => p.id));
  if (hand.stage !== "showdown" && hand.stage !== "fold") {
    throw new TableError(`Cannot pay out a hand in stage "${hand.stage}"`);
  }
  const pots = buildPots(hand.players);
  const returned = uncalledChips(hand.players);
  const potTotal = pots.reduce((s, p) => s + p.amount, 0);
  const returnedTotal = [...returned.values()].reduce((s, n) => s + n, 0);
  const inHand = hand.pot + hand.players.reduce((s, p) => s + p.bet, 0);
  if (potTotal + returnedTotal !== inHand) {
    throw new TableError(`Pots (${potTotal}) and returned chips (${returnedTotal}) do not match the chips in play (${inHand})`);
  }

  const live = hand.players.filter((p) => p.status !== "folded");
  const showdown = hand.stage === "showdown" && live.length > 1;
  const values = new Map<string, HandValue>();
  if (showdown) {
    if (hand.board.length !== 5) throw new TableError("Showdown needs a full board");
    for (const p of live) {
      values.set(p.id, evaluateHoleAndBoard(p.hole, hand.board));
    }
  }
  // Clockwise order starting left of the button.
  const order = [...hand.players]
    .sort((a, b) => (a.seat > hand.button ? a.seat : a.seat + 1000) - (b.seat > hand.button ? b.seat : b.seat + 1000))
    .map((p) => p.id);

  const winnings = new Map<string, number>();
  const awards: PotAward[] = pots.map((pot) => {
    let winners = [...pot.eligible];
    if (showdown) {
      let best: HandValue | undefined;
      winners = [];
      for (const id of pot.eligible) {
        const v = values.get(id)!;
        const c = best ? compareHands(v, best) : 1;
        if (c > 0) { best = v; winners = [id]; } else if (c === 0) winners.push(id);
      }
    }
    winners.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    const share = Math.floor(pot.amount / winners.length);
    const odd = pot.amount - share * winners.length;
    const payouts = new Map<string, number>();
    winners.forEach((id, i) => {
      const paid = share + (i < odd ? 1 : 0);
      payouts.set(id, paid);
      winnings.set(id, (winnings.get(id) ?? 0) + paid);
    });
    return { pot, payouts };
  });

  const players = hand.players.map((p) => ({ ...p, stack: p.stack + (winnings.get(p.id) ?? 0) + (returned.get(p.id) ?? 0), bet: 0 }));
  const revealed: ShowdownReveal[] = showdown
    ? live.map((p) => ({ id: p.id, hole: p.hole, value: values.get(p.id)! }))
    : [];
  return { hand: { ...hand, players, pot: 0, currentBet: 0, stage: "complete", toAct: null }, awards, winnings, returned, revealed };
}
