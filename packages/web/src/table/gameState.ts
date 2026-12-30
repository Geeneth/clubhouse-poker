// What the game view shows, as pure functions of the server's TableView (unit tested without a
// browser). The page decides nothing about the game: it formats what the server says.
import type { CardView, HandCategory, HandResultView, PotView, TablePlayerView, TableView } from "@clubhouse/server/protocol";
import type { FxKeys } from "../lib/liveFx";
import { RUN_OUT_FX_KEY } from "./runOut";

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

/** The last seconds of a turn (CLB-111): the TV bar turns orange and the chips box nudges, the phone edge turns orange and buzzes once. */
export const TURN_WARN_MS = 10_000;

/**
 * The share of the turn still left, from 1 (it just started) down to 0 (time's up): the TV turn bar's
 * scaleX. `msLeft` is turnMsLeft() (so it is frozen while paused) and `turnMs` the view's whole turn length.
 */
export function turnShare(msLeft: number, turnMs: number): number {
  if (!(turnMs > 0)) return 0;
  return Math.min(1, Math.max(0, msLeft / turnMs));
}

/** True in the last TURN_WARN_MS of a turn (null: nobody is to act, so no warning). */
export function turnWarning(msLeft: number | null): boolean {
  return msLeft !== null && msLeft <= TURN_WARN_MS;
}

/**
 * Which second of the warning it is, so the TV chips box nudges once each second; null outside the
 * warning. While paused the time left is frozen, so this stays the same and the box stops nudging.
 */
export function warnSecond(msLeft: number | null): number | null {
  return turnWarning(msLeft) ? Math.ceil(msLeft! / 1000) : null;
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

/** "Main pot", then "Side pot" (or "Side pot 1", "Side pot 2", ... when there are several), main pot first. */
export function potLabels(pots: readonly PotView[]): PotLabel[] {
  return pots.map((pot, i) => ({
    label: i === 0 ? "Main pot" : pots.length === 2 ? "Side pot" : `Side pot ${i}`,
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

/** What the seat helpers need from the table view: the stage, and whether the night is waiting for a rebuy. */
export type SeatContext = Pick<TableView, "stage"> & Partial<Pick<TableView, "waitingForRebuy">>;

export function statusText(player: TablePlayerView, view?: SeatContext): string | null {
  // Kicked mid-hand (CLB-105): the seat stays until the hand is settled, and says so the whole time.
  if (player.kicked) return "Kicked";
  const over = view?.stage === "complete";
  // A player who lost their last chips at showdown stays "allIn" in the server's view until the next
  // hand. They stay at full strength, cards face up, while the hand's result is on screen, and are Out
  // once the next hand is dealt (CLB-106): the server then sends "out". If the next deal instead waits
  // for a rebuy (one player has every chip), that is the moment the table moves on, so they are Out then.
  if (over && player.status === "allIn" && player.stack === 0 && player.bet === 0 && view?.waitingForRebuy === true) return "Out";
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

/** Whether a seat is dimmed as folded: only while the hand is still being played. A kicked seat stays dimmed until it leaves. */
export function seatFolded(player: TablePlayerView, view: SeatContext): boolean {
  if (player.kicked) return true;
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

// ---- The winner moment (CLB-112). Everything here comes from the server's hand result: which cards
// made the hand (`revealed[].cards`), what the hand is (`category`, `ranks`) and who won what.

const RANK_WORDS: Record<number, readonly [string, string]> = {
  2: ["two", "twos"],
  3: ["three", "threes"],
  4: ["four", "fours"],
  5: ["five", "fives"],
  6: ["six", "sixes"],
  7: ["seven", "sevens"],
  8: ["eight", "eights"],
  9: ["nine", "nines"],
  10: ["ten", "tens"],
  11: ["jack", "jacks"],
  12: ["queen", "queens"],
  13: ["king", "kings"],
  14: ["ace", "aces"],
};
const one = (rank: number | undefined): string => (rank === undefined ? "" : (RANK_WORDS[rank]?.[0] ?? String(rank)));
const many = (rank: number | undefined): string => (rank === undefined ? "" : (RANK_WORDS[rank]?.[1] ?? `${rank}s`));

/**
 * The hand's name in words, like "Two pair, aces and sixes", from the server's category and ranks (the
 * engine's ranks that name the hand, most important first). Only wording: nothing is worked out here.
 */
export function handName(category: HandCategory, ranks: readonly number[]): string {
  const [a, b] = ranks;
  if (a === undefined) return categoryName(category);
  switch (category) {
    case "high-card":
      return `High card, ${one(a)}`;
    case "pair":
      return `Pair of ${many(a)}`;
    case "two-pair":
      return `Two pair, ${many(a)} and ${many(b)}`;
    case "three-of-a-kind":
      return `Three of a kind, ${many(a)}`;
    case "straight":
      return `Straight, ${one(a)} high`;
    case "flush":
      return `Flush, ${one(a)} high`;
    case "full-house":
      return `Full house, ${many(a)} over ${many(b)}`;
    case "four-of-a-kind":
      return `Four of a kind, ${many(a)}`;
    case "straight-flush":
      return a === 14 ? "Royal flush" : `Straight flush, ${one(a)} high`;
  }
}

/** One card's identity, for matching the server's best-five cards against the board and the shown hands. */
export const cardKey = (card: CardView): string => `${card.rank}:${card.suit}`;

export interface WinLine {
  readonly playerId: string;
  readonly name: string;
  readonly amount: number;
  /** The winning hand's name, or null when everyone else folded. */
  readonly hand: string | null;
  /** "Dia wins 1,800 · Two pair, aces and sixes", or "Dia wins 1,800" for a win by folds. */
  readonly text: string;
}

export interface WinMoment {
  /** One banner line per winner, in seat order (the server's order). */
  readonly lines: readonly WinLine[];
  /**
   * The cards that lift: every winner's best five, as cardKey()s. Null when no cards lift (a win by
   * folds): then nothing dims either.
   */
  readonly lifted: ReadonlySet<string> | null;
}

/**
 * Every nickname the TV can name a player by: the seated players, then anyone the host kicked during the
 * night (CLB-126), whose seat may already have left the table when their hand's result is on screen.
 */
export function tableNames(view: TableView): Map<string, string> {
  const names = new Map<string, string>();
  for (const k of view.kickedNicknames) names.set(k.playerId, k.nickname);
  for (const p of view.players) names.set(p.id, p.nickname);
  return names;
}

/** What the TV shows for a won hand: the gold banner's lines and which cards lift (the rest dim). */
export function winMoment(result: HandResultView, names: ReadonlyMap<string, string>): WinMoment {
  const showdown = result.endedBy === "showdown";
  const revealed = new Map(result.revealed.map((r) => [r.playerId, r]));
  const lines = result.winners.map((w) => {
    const name = names.get(w.playerId) ?? "Someone";
    const shown = showdown ? revealed.get(w.playerId) : undefined;
    const hand = shown ? handName(shown.category, shown.ranks) : null;
    return { playerId: w.playerId, name, amount: w.amount, hand, text: `${name} wins ${formatChips(w.amount)}${hand ? ` · ${hand}` : ""}` };
  });
  if (!showdown) return { lines, lifted: null };
  const lifted = new Set<string>();
  for (const w of result.winners) for (const card of revealed.get(w.playerId)?.cards ?? []) lifted.add(cardKey(card));
  return { lines, lifted: lifted.size > 0 ? lifted : null };
}

/** How a card looks in the winner moment: lifted (one of the winning five), dimmed, or as usual. */
export function winCardState(moment: WinMoment | null, card: CardView): "lift" | "dim" | null {
  if (moment?.lifted == null) return null;
  return moment.lifted.has(cardKey(card)) ? "lift" : "dim";
}

/** The winner moment's step lengths, in ms (from brand.css, so they're all 0 under reduced motion). */
export interface WinTimings {
  /** When the moment starts: once the showdown hands have flipped and the last bets have slid in. */
  readonly start: number;
  readonly lift: number;
  readonly banner: number;
  readonly fly: number;
  readonly ring: number;
}

/** When each step of the winner moment starts, in ms after the result arrived, and when it is all over. */
export function winTimeline(t: WinTimings): { readonly lift: number; readonly banner: number; readonly fly: number; readonly ring: number; readonly end: number } {
  const lift = t.start;
  const banner = lift + t.lift;
  const fly = banner + t.banner;
  const ring = fly + t.fly;
  return { lift, banner, fly, ring, end: ring + t.ring };
}

/**
 * When the moment can start, in ms: after the showdown hands that flip live have all flipped (they flip
 * one after another, `gap` apart, each taking `flip`), and after the last bets have slid in (`sweep`).
 * In an all-in run-out (CLB-118) the showdown itself waits `after` ms, until the river's flip has finished.
 */
export function winStart(liveFlips: number, flip: number, gap: number, sweep: number, after = 0): number {
  const flips = liveFlips > 0 ? (liveFlips - 1) * gap + flip : 0;
  return Math.max(after + flips, sweep);
}

/** What a winner's chips box shows while the pot is still flying to it: their stack before this hand's winnings. */
export function heldStack(stack: number, won: number): number {
  return Math.max(0, stack - won);
}

// ---- Table layout (CLB-104). Everything is in design px on a 1920x1080 screen; the page multiplies by
// one scale factor, so the layout is the same shape (and never overlaps) at 1440x900 too.

/** The table area under the top bar, in design px. */
export const STAGE = { width: 1920, height: 1016 } as const;
/** Height of the top bar above the table area, in design px (STAGE.height + TOP_BAR = 1080). */
export const TOP_BAR = 64;
/** The oval: 1420x720, centred across, slightly below the middle of the screen. */
export const OVAL = { cx: 960, cy: 508, rx: 710, ry: 360 } as const;
/** A seat (cards, name row, chips box) from CLB-102. */
export const SEAT = { width: 240, height: 240 } as const;
/** Community cards: 132x184 with a 16px gap. */
export const BOARD_CARD = { width: 132, height: 184, gap: 16 } as const;
/** A bet pill's height, and the widest one the layout leaves room for ("999,999" with the chip icon). */
export const BET_PILL = { height: 40, maxWidth: 200, gap: 10 } as const;

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const BOARD_WIDTH = 5 * BOARD_CARD.width + 4 * BOARD_CARD.gap;
/**
 * The board, pot and side pot line (or the hand result), centred in the oval. The pot line is 52px heavy
 * and the side pot line 22px, under the cards; the hand result takes their place and may use all of it.
 */
export const MIDDLE: Rect = { x: OVAL.cx - BOARD_WIDTH / 2, y: 368, width: BOARD_WIDTH, height: 280 };

/** Where bet pills slide to at the end of a betting round (CLB-110): the POT number, under the board. */
export const POT_POINT = { x: OVAL.cx, y: MIDDLE.y + BOARD_CARD.height + 8 + 28 } as const;

/** Where a seat's chips box centre is, from the seat's centre: under the cards (140), name row (32) and two 8px gaps. */
const CHIPS_CENTRE_Y = -SEAT.height / 2 + 140 + 8 + 32 + 8 + 52 / 2;

/** How far the winner's gold pot pill flies (CLB-112), in design px: from POT_POINT to the seat's chips box. */
export function potFlyOffset(s: Pick<SeatSlot, "x" | "y">): { readonly x: number; readonly y: number } {
  return { x: s.x - POT_POINT.x, y: s.y + CHIPS_CENTRE_Y - POT_POINT.y };
}

/** A typical bet pill's width ("1,000" with the chip icon), for aiming a sliding pill's centre at the pot. */
const TYPICAL_PILL_WIDTH = 110;

/**
 * How far a bet pill moves to land on the pot, in design px: from its centre (worked out from its
 * anchor and which way it grows) to POT_POINT.
 */
export function sweepOffset(bet: SeatSlot["bet"]): { readonly x: number; readonly y: number } {
  const half = BET_PILL.height / 2, halfW = TYPICAL_PILL_WIDTH / 2;
  const cx = bet.anchor === "left" ? bet.x + halfW : bet.anchor === "right" ? bet.x - halfW : bet.x;
  const cy = bet.anchor === "top" ? bet.y + half : bet.anchor === "bottom" ? bet.y - half : bet.y;
  return { x: POT_POINT.x - cx, y: POT_POINT.y - cy };
}

export type SeatSide = "top" | "bottom" | "left" | "right";

export interface SeatSlot {
  /** The seat's centre. */
  readonly x: number;
  readonly y: number;
  readonly side: SeatSide;
  /** Where the bet pill goes, between the seat and the centre: its anchor point and which way it grows. */
  readonly bet: { readonly x: number; readonly y: number; readonly anchor: "top" | "bottom" | "left" | "right" };
}

/** How many seats go along the top, down each side and along the bottom, for 2 to 8 players. */
const ROWS: Record<number, { top: number; sides: boolean; bottom: number }> = {
  1: { top: 0, sides: false, bottom: 1 },
  2: { top: 1, sides: false, bottom: 1 },
  3: { top: 2, sides: false, bottom: 1 },
  4: { top: 1, sides: true, bottom: 1 },
  5: { top: 2, sides: true, bottom: 1 },
  6: { top: 2, sides: true, bottom: 2 },
  7: { top: 3, sides: true, bottom: 2 },
  8: { top: 3, sides: true, bottom: 3 },
};
/** Seat centres across a row of 1, 2 or 3 seats. */
const ROW_X: Record<number, number[]> = { 1: [960], 2: [780, 1140], 3: [620, 960, 1300] };

/** The y of the oval's edge at `x`, above (-1) or below (+1) the centre. */
const edgeY = (x: number, dir: -1 | 1) => OVAL.cy + dir * OVAL.ry * Math.sqrt(1 - ((x - OVAL.cx) / OVAL.rx) ** 2);

function slot(x: number, y: number, side: SeatSide): SeatSlot {
  const halfW = SEAT.width / 2, halfH = SEAT.height / 2;
  const bet =
    side === "top" ? { x, y: y + halfH + BET_PILL.gap, anchor: "top" as const }
    : side === "bottom" ? { x, y: y - halfH - BET_PILL.gap, anchor: "bottom" as const }
    : side === "left" ? { x: x + halfW + BET_PILL.gap, y, anchor: "left" as const }
    : { x: x - halfW - BET_PILL.gap, y, anchor: "right" as const };
  return { x, y, side, bet };
}

/**
 * Where each of `count` seats sits, in seat order: seat 0 in the bottom row, then clockwise (along the
 * bottom to the left, up the left side, along the top, down the right side). With 8 players that is 3
 * along the top, 1 on each side and 3 along the bottom. Top and bottom seats sit on the oval's edge.
 */
export function seatLayout(count: number): SeatSlot[] {
  const rows = ROWS[Math.min(8, Math.max(1, count))]!;
  const bottom = [...ROW_X[rows.bottom]!].reverse().map((x) => slot(x, edgeY(x, 1), "bottom"));
  const top = rows.top ? ROW_X[rows.top]!.map((x) => slot(x, edgeY(x, -1), "top")) : [];
  const left = rows.sides ? [slot(OVAL.cx - OVAL.rx, OVAL.cy, "left")] : [];
  const right = rows.sides ? [slot(OVAL.cx + OVAL.rx, OVAL.cy, "right")] : [];
  const ring = [...bottom, ...left, ...top, ...right];
  // Start from the middle of the bottom row, so seat 0 is at the bottom centre when there is one.
  const start = Math.floor(rows.bottom / 2);
  return [...ring.slice(start), ...ring.slice(0, start)].slice(0, count);
}

/** A seat's box. */
export const seatRect = (s: SeatSlot): Rect => ({ x: s.x - SEAT.width / 2, y: s.y - SEAT.height / 2, width: SEAT.width, height: SEAT.height });

/** The box a bet pill of `width` takes up at a seat. */
export function betRect(s: SeatSlot, width: number = BET_PILL.maxWidth): Rect {
  const { x, y, anchor } = s.bet, h = BET_PILL.height;
  if (anchor === "top") return { x: x - width / 2, y, width, height: h };
  if (anchor === "bottom") return { x: x - width / 2, y: y - h, width, height: h };
  if (anchor === "left") return { x, y: y - h / 2, width, height: h };
  return { x: x - width, y: y - h / 2, width, height: h };
}

/** The host's seat panel (CLB-103): "Kick NAME" and "Cancel" on a small cream card. */
export const SEAT_PANEL = { width: 360, height: 76, gap: 12, margin: 16 } as const;

/**
 * Where a seat's panel goes: just below the seat, or just above it when there is no room below (the
 * bottom row), slid sideways if needed, so it always stays inside the table area.
 */
export function seatPanelRect(s: SeatSlot): Rect & { readonly placement: "below" | "above" } {
  const { width, height, gap, margin } = SEAT_PANEL;
  const below = s.y + SEAT.height / 2 + gap;
  const fitsBelow = below + height <= STAGE.height - margin;
  const y = fitsBelow ? below : Math.max(margin, s.y - SEAT.height / 2 - gap - height);
  const x = Math.min(Math.max(margin, s.x - width / 2), STAGE.width - margin - width);
  return { x, y, width, height, placement: fitsBelow ? "below" : "above" };
}

/** The seat button's accessible name: "Options for Ada", or "Ada, kicked" for a kicked seat, which has no options. */
export const seatOptionsLabel = (nickname: string, kicked = false): string =>
  kicked ? `${nickname}, kicked` : `Options for ${nickname}`;

/** Whether two boxes overlap (touching edges don't count). */
export const overlaps = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** "1,240". */
export const formatChips = (n: number): string => n.toLocaleString("en-US");

/** "Main pot 1,000 · Side pot 240" (side pots numbered when there are several), or null with no side pot. */
export function sidePotLine(pots: readonly PotView[]): string | null {
  if (pots.length < 2) return null;
  return potLabels(pots).map((p) => `${p.label} ${formatChips(p.amount)}`).join(" · ");
}

/** What the seat's two card slots show: card backs, empty dashed outlines (no cards), or the shown hand. */
export type SeatCards =
  | { readonly kind: "backs" }
  | { readonly kind: "empty" }
  /** `handName` is null for cards shown during an all-in run-out (CLB-118): the hand is named only by the result. */
  | { readonly kind: "faceUp"; readonly hole: readonly CardView[]; readonly handName: string | null };

export interface SeatDisplay {
  readonly cards: SeatCards;
  /** The pink "ALL IN" banner across the cards. */
  readonly allInBanner: boolean;
  /** The chips box: the stack, or a word ("All in", "Out", "Kicked") instead of it. */
  readonly chips: { readonly kind: "amount"; readonly amount: number } | { readonly kind: "label"; readonly text: "All in" | "Out" | "Kicked" };
  /** Name and chips muted (folded while the hand is played, or kicked). */
  readonly muted: boolean;
  /** The whole seat faded (busted). */
  readonly out: boolean;
}

/**
 * How one seat looks, from the table view and the hand result (if it is this hand's). Face-up cards come
 * only from the result's revealed hands, which the server sends to the table only at showdown, or from
 * the hands of an all-in run-out (`runOutHole`, CLB-118), which it sends when the run-out starts. Face-up
 * cards are never covered by the seat's ALL IN banner.
 */
export function seatDisplay(player: TablePlayerView, view: SeatContext, display: ResultDisplay | null, runOutHole: readonly CardView[] | null = null): SeatDisplay {
  const status = statusText(player, view);
  const shown = display?.endedBy === "showdown" ? display.hands.find((h) => h.playerId === player.id) : undefined;
  const cards: SeatCards = shown
    ? { kind: "faceUp", hole: shown.hole, handName: shown.category.toUpperCase() }
    : runOutHole !== null
      ? { kind: "faceUp", hole: runOutHole, handName: null }
      : player.status === "folded" || status === "Out" || status === "Kicked"
      ? { kind: "empty" }
      : { kind: "backs" };
  const chips: SeatDisplay["chips"] =
    status === "All-in"
      ? { kind: "label", text: "All in" }
      : status === "Out" || status === "Kicked"
        ? { kind: "label", text: status }
        : { kind: "amount", amount: player.stack };
  return { cards, allInBanner: status === "All-in" && cards.kind !== "faceUp", chips, muted: seatFolded(player, view), out: status === "Out" };
}

/** The live-effects key of a seat's bet pill (CLB-110): a new amount on this street is a new pill to pop. */
export const betFxKey = (view: Pick<TableView, "street">, playerId: string, amount: number): string => `bet:${view.street}:${playerId}:${amount}`;

/**
 * What the table shows that can arrive with an effect (CLB-109), as keys for the live-effects tracker:
 * each seat's two card backs in dealing order (seat by seat, starting left of the button), the board
 * cards, and the hands shown at showdown. Only what the table view and result already say: no extra card data.
 * Also each bet pill (CLB-110) as "bet:STREET:ID:AMOUNT", so a new bet or a raise that grows a pill pops it.
 */
/** The live-effects key of the winner moment (CLB-112). */
export const WIN_FX_KEY = "win";

export function tableFxKeys(view: TableView, result: HandResultView | null, fromView: boolean): FxKeys {
  const keys: string[] = [];
  const n = view.players.length;
  const start = view.players.findIndex((p) => p.id === view.button) + 1;
  for (let i = 0; i < n; i++) {
    const player = view.players[(start + i) % n]!;
    if (seatDisplay(player, view, null).cards.kind === "backs") keys.push(`deal:${player.id}:0`, `deal:${player.id}:1`);
  }
  view.board.forEach((_, i) => keys.push(`board:${i}`));
  // An all-in run-out (CLB-118): the hands still in flip face up as it starts, under the same keys as the
  // showdown's, so they don't flip again when the result comes.
  if (view.runOut !== null) {
    keys.push(RUN_OUT_FX_KEY);
    for (const hand of view.runOut.hands) keys.push(`show:${hand.playerId}`);
  }
  if (result && result.handNumber === view.handNumber && result.endedBy === "showdown") {
    for (const hand of result.revealed) keys.push(`show:${hand.playerId}`);
  }
  for (const player of view.players) if (player.bet > 0) keys.push(betFxKey(view, player.id, player.bet));
  // The winner moment (CLB-112): it plays only for a result seen live, never for a reload's snapshot.
  if (result && result.handNumber === view.handNumber) keys.push(WIN_FX_KEY);
  return { hand: view.handNumber, fromView, stageComplete: view.stage === "complete", keys };
}
