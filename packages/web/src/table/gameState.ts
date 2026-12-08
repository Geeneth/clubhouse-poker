// What the game view shows, as pure functions of the server's TableView (unit tested without a
// browser). The page decides nothing about the game: it formats what the server says.
import type { PotView, TablePlayerView, TableView } from "@clubhouse/server/protocol";

/** "1:05" for 65 seconds; rounds up so a countdown reads 0:00 only when time is truly up. */
export function formatClock(ms: number): string {
  const total = Math.ceil(Math.max(0, ms) / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** Milliseconds left on the acting player's turn, or null if nobody is to act. Frozen while paused. */
export function turnMsLeft(view: TableView, timeLeft: (deadline: number) => number): number | null {
  if (view.paused) return view.pausedTurnMsLeft;
  return view.turnEndsAt === null ? null : timeLeft(view.turnEndsAt);
}

export type BlindClock =
  | { readonly kind: "stopped" }
  | { readonly kind: "counting"; readonly msLeft: number }
  /** The next level has begun but applies from the next hand. */
  | { readonly kind: "nextHand" };

/** The time to the next blind level, frozen while paused; null deadline means blinds stopped rising. */
export function blindClock(view: TableView, timeLeft: (deadline: number) => number): BlindClock {
  const left = view.paused ? view.pausedBlindMsLeft : view.nextBlindLevelAt === null ? null : timeLeft(view.nextBlindLevelAt);
  if (left === null) return { kind: "stopped" };
  return left <= 0 ? { kind: "nextHand" } : { kind: "counting", msLeft: left };
}

export interface PotLabel {
  readonly label: string;
  readonly amount: number;
  readonly eligible: readonly string[];
}

/** "Main pot", then "Side pot 1", "Side pot 2", ... from the server's pots (main pot first). */
export function potLabels(pots: readonly PotView[]): PotLabel[] {
  return pots.map((pot, i) => ({
    label: i === 0 ? "Main pot" : `Side pot ${i}`,
    amount: pot.amount,
    eligible: pot.eligible,
  }));
}

/** Chips in play in the middle: earlier streets' pot plus this street's bets. */
export function totalPot(view: TableView): number {
  return view.pot + view.players.reduce((sum, p) => sum + p.bet, 0);
}

export type SeatBadge = "D" | "SB" | "BB";

/** The dealer button and blinds a player holds this hand (heads-up, one player can hold several). */
export function seatBadges(view: TableView, playerId: string): SeatBadge[] {
  const badges: SeatBadge[] = [];
  if (view.button === playerId) badges.push("D");
  if (view.smallBlind === playerId) badges.push("SB");
  if (view.bigBlind === playerId) badges.push("BB");
  return badges;
}

export function statusText(player: TablePlayerView, view?: Pick<TableView, "stage">): string | null {
  // A player who lost their last chips stays "allIn" in the server's view until the next hand; once the
  // hand is over with nothing left behind, they are out.
  if (view?.stage === "complete" && player.status === "allIn" && player.stack === 0 && player.bet === 0) return "Out";
  switch (player.status) {
    case "folded":
      return "Folded";
    case "allIn":
      return "All-in";
    case "out":
      return "Out";
    default:
      return null;
  }
}

/** Seats laid out round an ellipse, as percentages of the table area; seat 0 at the bottom, clockwise. */
export function seatPosition(index: number, count: number): { x: number; y: number } {
  const angle = Math.PI / 2 + (2 * Math.PI * index) / Math.max(1, count);
  return { x: 50 + 42 * Math.cos(angle), y: 50 + 40 * Math.sin(angle) };
}
