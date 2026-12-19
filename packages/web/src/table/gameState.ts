// What the game view shows, as pure functions of the server's TableView (unit tested without a
// browser). The page decides nothing about the game: it formats what the server says.
import type { CardView, HandCategory, HandResultView, PotView, TablePlayerView, TableView } from "@clubhouse/server/protocol";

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
  const over = view?.stage === "complete";
  // A player who lost their last chips stays "allIn" in the server's view until the next hand; once the
  // hand is over with nothing left behind, they are out.
  if (over && player.status === "allIn" && player.stack === 0 && player.bet === 0) return "Out";
  switch (player.status) {
    case "folded":
      // Once the hand is over, the fold and the all-in are history: the result says what happened.
      return over ? null : "Folded";
    case "allIn":
      return over ? null : "All-in";
    case "out":
      return "Out";
    default:
      return null;
  }
}

/** Whether a seat is dimmed as folded: only while the hand is still being played. */
export function seatFolded(player: TablePlayerView, view: Pick<TableView, "stage">): boolean {
  return player.status === "folded" && view.stage !== "complete";
}

const RANKS: Record<number, string> = { 11: "J", 12: "Q", 13: "K", 14: "A" };
export const SUIT_SYMBOLS = { clubs: "♣", diamonds: "♦", hearts: "♥", spades: "♠" } as const;

export const cardRank = (card: CardView): string => RANKS[card.rank] ?? String(card.rank);
export const cardText = (card: CardView): string => `${cardRank(card)}${SUIT_SYMBOLS[card.suit]}`;
export const cardIsRed = (card: CardView): boolean => card.suit === "hearts" || card.suit === "diamonds";

/** "full-house" -> "Full house". */
export function categoryName(category: HandCategory): string {
  const words = category.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export interface ResultPot {
  readonly label: string;
  readonly amount: number;
  /** "Ada wins 40" or "Ada 20, Bob 20" for a split pot. */
  readonly winners: string;
}

export interface ResultHand {
  readonly playerId: string;
  readonly name: string;
  readonly category: string;
  readonly hole: readonly CardView[];
  /** The five cards that make the hand. */
  readonly cards: readonly CardView[];
  readonly won: number;
}

export interface ResultDisplay {
  readonly handNumber: number;
  readonly endedBy: "showdown" | "fold";
  /** "Ada wins 120" / "Ada and Bob split the pot" style headline, in plain words. */
  readonly headline: string;
  readonly pots: readonly ResultPot[];
  /** Showdown hands only; always empty when everyone else folded. */
  readonly hands: readonly ResultHand[];
  /** "Chips returned: Ada 50" or null. */
  readonly returned: string | null;
}

/** The hand result the table keeps on screen, as plain text and card lists. Shows only what the server sent. */
export function resultDisplay(result: HandResultView, names: ReadonlyMap<string, string>): ResultDisplay {
  const name = (id: string) => names.get(id) ?? "Someone";
  const won = new Map(result.winners.map((w) => [w.playerId, w.amount]));
  const winnerNames = result.winners.map((w) => name(w.playerId));
  const headline =
    result.endedBy === "fold"
      ? `${winnerNames.join(" and ") || "Nobody"} won, everyone else folded`
      : winnerNames.length === 0
        ? "Hand over"
        : `${winnerNames.join(" and ")} won`;
  const pots = result.pots.map((pot, i) => ({
    label: i === 0 ? "Main pot" : `Side pot ${i}`,
    amount: pot.amount,
    winners: pot.winners.map((w) => `${name(w.playerId)} ${w.amount}`).join(", "),
  }));
  const hands =
    result.endedBy === "fold"
      ? []
      : result.revealed.map((r) => ({
          playerId: r.playerId,
          name: name(r.playerId),
          category: categoryName(r.category),
          hole: r.hole,
          cards: r.cards,
          won: won.get(r.playerId) ?? 0,
        }));
  const returned = result.returned.length
    ? `Chips returned: ${result.returned.map((r) => `${name(r.playerId)} ${r.amount}`).join(", ")}`
    : null;
  return { handNumber: result.handNumber, endedBy: result.endedBy, headline, pots, hands, returned };
}

/**
 * Seats laid out round an ellipse, as percentages of the table area; seat 0 at the bottom, clockwise.
 * The seat centres stay within 13.5%..86.5% of the height so a full-size seat (about a quarter of the
 * table area's height) fits on screen at the top and bottom.
 */
export function seatPosition(index: number, count: number): { x: number; y: number } {
  const angle = Math.PI / 2 + (2 * Math.PI * index) / Math.max(1, count);
  return { x: 50 + 42 * Math.cos(angle), y: 50 + 36.5 * Math.sin(angle) };
}

/** What the seat's two card slots show: card backs, empty dashed outlines (no cards), or the shown hand. */
export type SeatCards =
  | { readonly kind: "backs" }
  | { readonly kind: "empty" }
  | { readonly kind: "faceUp"; readonly hole: readonly CardView[]; readonly handName: string };

export interface SeatDisplay {
  readonly cards: SeatCards;
  /** The pink "ALL IN" banner across the cards. */
  readonly allInBanner: boolean;
  /** The chips box: the stack, or a word ("All in", "Out") instead of it. */
  readonly chips: { readonly kind: "amount"; readonly amount: number } | { readonly kind: "label"; readonly text: "All in" | "Out" };
  /** Name and chips muted (folded while the hand is played). */
  readonly muted: boolean;
  /** The whole seat faded (busted). */
  readonly out: boolean;
}

/**
 * How one seat looks, from the table view and the hand result (if it is this hand's). Face-up cards come
 * only from the result's revealed hands, which the server sends to the table only at showdown.
 */
export function seatDisplay(player: TablePlayerView, view: Pick<TableView, "stage">, display: ResultDisplay | null): SeatDisplay {
  const status = statusText(player, view);
  const shown = display?.endedBy === "showdown" ? display.hands.find((h) => h.playerId === player.id) : undefined;
  const cards: SeatCards = shown
    ? { kind: "faceUp", hole: shown.hole, handName: shown.category.toUpperCase() }
    : player.status === "folded" || status === "Out"
      ? { kind: "empty" }
      : { kind: "backs" };
  const chips: SeatDisplay["chips"] =
    status === "All-in" ? { kind: "label", text: "All in" } : status === "Out" ? { kind: "label", text: "Out" } : { kind: "amount", amount: player.stack };
  return { cards, allInBanner: status === "All-in", chips, muted: seatFolded(player, view), out: status === "Out" };
}
