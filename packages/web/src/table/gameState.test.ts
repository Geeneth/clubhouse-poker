import { describe, expect, test } from "vitest";
import type { TablePlayerView, TableView } from "@clubhouse/server/protocol";
import type { HandResultView } from "@clubhouse/server/protocol";
import { BET_PILL, betRect, BOARD_CARD, formatChips, MIDDLE, OVAL, overlaps, seatLayout, seatRect, SEAT, sidePotLine, STAGE } from "./gameState";
import { SEAT_PANEL, seatOptionsLabel, seatPanelRect, tableFxKeys } from "./gameState";
import { cardKey, handName, heldStack, POT_POINT, potFlyOffset, tableNames, WIN_FX_KEY, winCardState, winMoment, winStart, winTimeline } from "./gameState";
import { blindClock, categoryName, formatClock, potLabels, resultDisplay, seatBadges, seatDisplay, seatFolded, statusText, totalPot, turnMsLeft, turnShare, turnWarning, warnSecond, TURN_WARN_MS } from "./gameState";

function player(id: string, over: Partial<TablePlayerView> = {}): TablePlayerView {
  return { id, nickname: id, seat: 0, stack: 100, bet: 0, status: "active", connected: true, kicked: false, ...over };
}

function view(over: Partial<TableView> = {}): TableView {
  return {
    handNumber: 1, street: "flop", stage: "betting", board: [], pot: 0, pots: [], currentBet: 0,
    blinds: { small: 1, big: 2 }, blindLevel: 1, nextBlindLevelAt: null, button: "a", smallBlind: "b", bigBlind: "c",
    toAct: "a", turnEndsAt: null, turnId: 1, turnMs: 30_000, players: [player("a"), player("b"), player("c")],
    waitingForRebuy: false, paused: false, pausedTurnMsLeft: null, pausedBlindMsLeft: null, runOut: null, kickedNicknames: [], ...over,
  };
}

const left = (deadline: number) => Math.max(0, deadline - 1000);

describe("game view helpers", () => {
  test("formatClock rounds up and never goes negative", () => {
    expect(formatClock(65_000)).toBe("1:05");
    expect(formatClock(100)).toBe("0:01");
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(-5)).toBe("0:00");
  });

  test("turn countdown uses the server-corrected clock, and null when nobody acts", () => {
    expect(turnMsLeft(view({ turnEndsAt: 31_000 }), left)).toBe(30_000);
    expect(turnMsLeft(view(), left)).toBeNull();
  });

  test("paused: countdowns freeze at the paused values, ignoring stale deadlines", () => {
    const paused = view({ paused: true, turnEndsAt: 5000, nextBlindLevelAt: 5000, pausedTurnMsLeft: 12_000, pausedBlindMsLeft: 90_000 });
    expect(turnMsLeft(paused, left)).toBe(12_000);
    expect(blindClock(paused, left)).toEqual({ kind: "counting", msLeft: 90_000 });
    expect(turnMsLeft(view({ paused: true }), left)).toBeNull();
  });

  test("blind clock: stopped, counting, or the next level applying from the next hand", () => {
    expect(blindClock(view({ nextBlindLevelAt: null }), left)).toEqual({ kind: "stopped" });
    expect(blindClock(view({ nextBlindLevelAt: 61_000 }), left)).toEqual({ kind: "counting", msLeft: 60_000 });
    expect(blindClock(view({ nextBlindLevelAt: 500 }), left)).toEqual({ kind: "nextHand" });
    expect(blindClock(view({ paused: true, pausedBlindMsLeft: 0 }), left)).toEqual({ kind: "nextHand" });
    expect(blindClock(view({ paused: true, pausedBlindMsLeft: null }), left)).toEqual({ kind: "stopped" });
  });

  test("pots are labelled main then side pots", () => {
    const labels = potLabels([{ amount: 30, eligible: ["a", "b"] }, { amount: 20, eligible: ["a"] }, { amount: 5, eligible: ["a"] }]);
    expect(labels.map((l) => l.label)).toEqual(["Main pot", "Side pot 1", "Side pot 2"]);
    expect(potLabels([{ amount: 30, eligible: ["a", "b"] }, { amount: 20, eligible: ["a"] }]).map((l) => l.label)).toEqual(["Main pot", "Side pot"]);
    expect(potLabels([])).toEqual([]);
  });

  test("total pot adds this street's bets to the earlier pot", () => {
    expect(totalPot(view({ pot: 10, players: [player("a", { bet: 4 }), player("b", { bet: 6 })] }))).toBe(20);
  });

  test("badges for dealer and blinds, several at once heads-up", () => {
    const v = view({ button: "a", smallBlind: "a", bigBlind: "b" });
    expect(seatBadges(v, "a")).toEqual(["D", "SB"]);
    expect(seatBadges(v, "b")).toEqual(["BB"]);
    expect(seatBadges(v, "c")).toEqual([]);
  });

  test("status text", () => {
    expect(statusText(player("a"))).toBeNull();
    expect(statusText(player("a", { status: "folded" }))).toBe("Folded");
    expect(statusText(player("a", { status: "allIn" }))).toBe("All-in");
    expect(statusText(player("a", { status: "out" }))).toBe("Out");
  });

  test("a player who loses their last chips at showdown has no status until the next deal, then is Out (CLB-106)", () => {
    const broke = player("a", { status: "allIn", stack: 0 });
    expect(statusText(broke, { stage: "betting" })).toBe("All-in");
    // The hand is over and its result is up: not Out yet, and not All-in either.
    expect(statusText(broke, { stage: "complete" })).toBeNull();
    expect(statusText(broke, { stage: "complete", waitingForRebuy: false })).toBeNull();
    // The next hand is dealt: the server says "out".
    expect(statusText(player("a", { status: "out", stack: 0 }), { stage: "betting" })).toBe("Out");
    // Instead of a deal, the night waits for a rebuy: the table has moved on, so they are Out now.
    expect(statusText(broke, { stage: "complete", waitingForRebuy: true })).toBe("Out");
  });

  test("once the hand is over nobody shows All-in or Folded, and a folded seat is not dimmed", () => {
    const over = { stage: "complete" } as const;
    expect(statusText(player("a", { status: "allIn", stack: 40 }), over)).toBeNull();
    expect(statusText(player("a", { status: "folded" }), over)).toBeNull();
    expect(statusText(player("a", { status: "out" }), over)).toBe("Out");
    expect(statusText(player("a", { status: "folded" }), { stage: "betting" })).toBe("Folded");
    expect(seatFolded(player("a", { status: "folded" }), over)).toBe(false);
    expect(seatFolded(player("a", { status: "folded" }), { stage: "betting" })).toBe(true);
  });

  test("chips read with thousands separators", () => {
    expect(formatChips(1240)).toBe("1,240");
    expect(formatChips(40)).toBe("40");
    expect(formatChips(1_000_000)).toBe("1,000,000");
  });

  test("the side pot line shows only when there is a side pot", () => {
    expect(sidePotLine([])).toBeNull();
    expect(sidePotLine([{ amount: 1000, eligible: ["a", "b"] }])).toBeNull();
    expect(sidePotLine([{ amount: 1000, eligible: ["a", "b"] }, { amount: 240, eligible: ["a"] }])).toBe("Main pot 1,000 · Side pot 240");
    expect(sidePotLine([{ amount: 30, eligible: ["a", "b", "c"] }, { amount: 20, eligible: ["a", "b"] }, { amount: 5, eligible: ["a"] }])).toBe(
      "Main pot 30 · Side pot 1 20 · Side pot 2 5",
    );
  });
});

describe("table layout", () => {
  const sides = (count: number) => seatLayout(count).map((s) => s.side);
  const inside = (r: { x: number; y: number; width: number; height: number }) =>
    r.x >= 0 && r.y >= 0 && r.x + r.width <= STAGE.width && r.y + r.height <= STAGE.height;

  test("8 players: 3 along the top, 1 on each side and 3 along the bottom; seat 0 at the bottom centre, then clockwise", () => {
    const seats = seatLayout(8);
    expect(sides(8)).toEqual(["bottom", "bottom", "left", "top", "top", "top", "right", "bottom"]);
    expect(seats[0]!.x).toBe(OVAL.cx);
    expect(seats.filter((s) => s.side === "top").map((s) => s.x)).toEqual([620, 960, 1300]);
    // Clockwise: along the bottom to the left first, then up the left side.
    expect(seats[1]!.x).toBeLessThan(seats[0]!.x);
    expect(seats[7]!.x).toBeGreaterThan(seats[0]!.x);
  });

  test("every count from 2 to 8 has that many distinct seats, with the bottom row first", () => {
    for (let count = 2; count <= 8; count++) {
      const seats = seatLayout(count);
      expect(seats).toHaveLength(count);
      expect(seats[0]!.side).toBe("bottom");
      expect(new Set(seats.map((s) => `${s.x},${s.y}`)).size).toBe(count);
    }
    expect(sides(2)).toEqual(["bottom", "top"]);
  });

  test("top and bottom seats sit on the oval's edge; side seats on its left and right ends", () => {
    for (let count = 2; count <= 8; count++) {
      for (const s of seatLayout(count)) {
        const onEdge = ((s.x - OVAL.cx) / OVAL.rx) ** 2 + ((s.y - OVAL.cy) / OVAL.ry) ** 2;
        expect(onEdge).toBeCloseTo(1, 9);
        if (s.side === "top") expect(s.y).toBeLessThan(OVAL.cy);
        if (s.side === "bottom") expect(s.y).toBeGreaterThan(OVAL.cy);
      }
    }
  });

  test("the oval is 1420x720 and centred slightly below the middle of the 1920x1080 screen", () => {
    expect([OVAL.rx * 2, OVAL.ry * 2]).toEqual([1420, 720]);
    expect(OVAL.cx).toBe(960);
    expect(OVAL.cy + 64).toBeGreaterThan(540);
    expect(OVAL.cy + 64).toBeLessThan(600);
  });

  test("the middle is as wide as five 132px cards with 16px gaps, centred", () => {
    expect(MIDDLE.width).toBe(5 * BOARD_CARD.width + 4 * BOARD_CARD.gap);
    expect(MIDDLE.x + MIDDLE.width / 2).toBe(OVAL.cx);
    // Room for the cards, the 52px pot line and the 22px side pot line.
    expect(MIDDLE.height).toBeGreaterThanOrEqual(BOARD_CARD.height + 8 + 52 * 1.1 + 22 * 1.3);
  });

  test("with 2 to 8 players no seat, bet pill or the middle overlaps another, and all are on screen", () => {
    for (let count = 2; count <= 8; count++) {
      const seats = seatLayout(count);
      const boxes = [
        { what: "middle", r: MIDDLE },
        ...seats.map((s, i) => ({ what: `seat ${i}`, r: seatRect(s) })),
        // The widest pill the layout allows, at every seat at once.
        ...seats.map((s, i) => ({ what: `bet ${i}`, r: betRect(s) })),
      ];
      for (const b of boxes) expect(inside(b.r), `${count} players: ${b.what} is on screen`).toBe(true);
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          expect(overlaps(boxes[i]!.r, boxes[j]!.r), `${count} players: ${boxes[i]!.what} and ${boxes[j]!.what} overlap`).toBe(false);
        }
      }
    }
  });

  test("a bet pill sits between its seat and the centre", () => {
    for (let count = 2; count <= 8; count++) {
      for (const s of seatLayout(count)) {
        const pill = betRect(s, 100);
        const px = pill.x + pill.width / 2, py = pill.y + pill.height / 2;
        expect(Math.hypot(px - OVAL.cx, py - OVAL.cy)).toBeLessThan(Math.hypot(s.x - OVAL.cx, s.y - OVAL.cy));
        expect(overlaps(pill, seatRect(s))).toBe(false);
        expect(pill.height).toBe(BET_PILL.height);
      }
    }
  });

  test("seat boxes are the 240px seats from CLB-102", () => {
    expect(seatRect(seatLayout(2)[0]!)).toMatchObject({ width: SEAT.width, height: SEAT.height });
    expect(overlaps({ x: 0, y: 0, width: 10, height: 10 }, { x: 10, y: 0, width: 10, height: 10 })).toBe(false);
    expect(overlaps({ x: 0, y: 0, width: 10, height: 10 }, { x: 9, y: 9, width: 10, height: 10 })).toBe(true);
  });
});

const c = (rank: number, suit: "clubs" | "hearts" | "spades" | "diamonds") => ({ rank, suit });
const names = new Map([["a", "Ada"], ["b", "Bob"], ["c", "Cy"]]);

describe("hand result display", () => {
  const showdown: HandResultView = {
    handNumber: 3, endedBy: "showdown", board: [],
    pots: [{ amount: 100, winners: [{ playerId: "a", amount: 100 }] }, { amount: 40, winners: [{ playerId: "a", amount: 20 }, { playerId: "b", amount: 20 }] }],
    winners: [{ playerId: "a", amount: 120 }, { playerId: "b", amount: 20 }],
    returned: [{ playerId: "c", amount: 50 }],
    revealed: [{ playerId: "a", hole: [c(14, "spades"), c(14, "hearts")], category: "full-house", cards: [c(14, "spades"), c(14, "hearts"), c(14, "clubs"), c(13, "spades"), c(13, "hearts")], ranks: [14, 13] }],
  };

  test("category names read as words", () => {
    expect(categoryName("full-house")).toBe("Full house");
    expect(categoryName("straight-flush")).toBe("Straight flush");
    expect(categoryName("pair")).toBe("Pair");
  });

  test("a showdown lists the hand name, its five cards, each pot's winners and returned chips", () => {
    const d = resultDisplay(showdown, names);
    expect(d.headline).toBe("Ada and Bob won");
    expect(d.pots.map((p) => [p.label, p.amount, p.winners])).toEqual([
      ["Main pot", 100, "Ada 100"],
      ["Side pot 1", 40, "Ada 20, Bob 20"],
    ]);
    expect(d.hands).toHaveLength(1);
    expect(d.hands[0]).toMatchObject({ name: "Ada", category: "Full house", won: 120 });
    expect(d.hands[0]!.cards).toHaveLength(5);
    expect(d.returned).toBe("Chips returned: Cy 50");
  });

  test("a win by folds names the winner and shows no cards", () => {
    const folds: HandResultView = { ...showdown, endedBy: "fold", pots: [{ amount: 6, winners: [{ playerId: "b", amount: 6 }] }], winners: [{ playerId: "b", amount: 6 }], returned: [] };
    const d = resultDisplay({ ...folds, revealed: showdown.revealed }, names);
    expect(d.headline).toBe("Bob won, everyone else folded");
    expect(d.hands).toEqual([]);
    expect(d.returned).toBeNull();
  });
});

describe("seat display", () => {
  const betting = { stage: "betting" } as const;
  const complete = { stage: "complete" } as const;
  const shownA = resultDisplay(
    {
      handNumber: 1, endedBy: "showdown", board: [], pots: [{ amount: 20, winners: [{ playerId: "a", amount: 20 }] }],
      winners: [{ playerId: "a", amount: 20 }], returned: [],
      revealed: [
        { playerId: "a", hole: [c(14, "spades"), c(13, "hearts")], category: "two-pair", cards: [], ranks: [] },
        { playerId: "b", hole: [c(2, "clubs"), c(3, "clubs")], category: "pair", cards: [], ranks: [] },
      ],
    },
    names,
  );

  test("an active player shows two card backs and their stack", () => {
    expect(seatDisplay(player("a", { stack: 740 }), betting, null)).toEqual({
      cards: { kind: "backs" }, allInBanner: false, chips: { kind: "amount", amount: 740 }, muted: false, out: false,
    });
  });

  test("folded: empty outlines and muted while the hand is played; still no cards once it is over", () => {
    const folded = player("a", { status: "folded" });
    expect(seatDisplay(folded, betting, null)).toMatchObject({ cards: { kind: "empty" }, muted: true, chips: { kind: "amount", amount: 100 } });
    expect(seatDisplay(folded, complete, null)).toMatchObject({ cards: { kind: "empty" }, muted: false });
  });

  test("all in: the banner and 'All in' in the chips box, until the hand is over", () => {
    const allIn = player("a", { status: "allIn", stack: 0, bet: 100 });
    expect(seatDisplay(allIn, betting, null)).toMatchObject({ cards: { kind: "backs" }, allInBanner: true, chips: { kind: "label", text: "All in" } });
    expect(seatDisplay(player("a", { status: "allIn", stack: 200, bet: 0 }), complete, null)).toMatchObject({ allInBanner: false, chips: { kind: "amount", amount: 200 } });
  });

  test("out: faded, no cards and 'Out' in the chips box", () => {
    expect(seatDisplay(player("a", { status: "out", stack: 0 }), betting, null)).toEqual({
      cards: { kind: "empty" }, allInBanner: false, chips: { kind: "label", text: "Out" }, muted: false, out: true,
    });
    // Waiting for a rebuy instead of the next deal: the player who lost everything is out now.
    expect(seatDisplay(player("a", { status: "allIn", stack: 0, bet: 0 }), { stage: "complete", waitingForRebuy: true }, null)).toMatchObject({
      out: true, chips: { kind: "label", text: "Out" },
    });
  });

  test("busted at showdown: full strength with the cards face up until the next deal, then Out (CLB-106)", () => {
    const broke = player("b", { status: "allIn", stack: 0, bet: 0 });
    expect(seatDisplay(broke, complete, shownA)).toEqual({
      cards: { kind: "faceUp", hole: [c(2, "clubs"), c(3, "clubs")], handName: "PAIR" },
      allInBanner: false,
      chips: { kind: "amount", amount: 0 },
      muted: false,
      out: false,
    });
    expect(seatDisplay(player("b", { status: "out", stack: 0 }), betting, null)).toMatchObject({ cards: { kind: "empty" }, out: true, chips: { kind: "label", text: "Out" } });
  });

  test("showdown: shown hands turn face up with the hand name in capitals; others don't", () => {
    expect(seatDisplay(player("a"), complete, shownA).cards).toEqual({ kind: "faceUp", hole: [c(14, "spades"), c(13, "hearts")], handName: "TWO PAIR" });
    expect(seatDisplay(player("b", { status: "allIn", stack: 0, bet: 0 }), complete, shownA)).toMatchObject({ cards: { kind: "faceUp", handName: "PAIR" }, out: false });
    expect(seatDisplay(player("c", { status: "folded" }), complete, shownA).cards).toEqual({ kind: "empty" });
  });

  test("a win by folds shows no cards face up, even if the result carried some", () => {
    const folds = { ...shownA, endedBy: "fold" as const };
    expect(seatDisplay(player("a"), complete, folds).cards).toEqual({ kind: "backs" });
  });
});

describe("seat panel (CLB-103)", () => {
  test("every seat's panel stays inside the table area, for 2 to 8 players", () => {
    for (let count = 2; count <= 8; count++) {
      for (const [i, s] of seatLayout(count).entries()) {
        const r = seatPanelRect(s);
        const where = `${count} players, seat ${i} (${s.side})`;
        expect(r.x, where).toBeGreaterThanOrEqual(0);
        expect(r.y, where).toBeGreaterThanOrEqual(0);
        expect(r.x + r.width, where).toBeLessThanOrEqual(STAGE.width);
        expect(r.y + r.height, where).toBeLessThanOrEqual(STAGE.height);
        expect(r).toMatchObject({ width: SEAT_PANEL.width, height: SEAT_PANEL.height });
      }
    }
  });

  test("the panel sits just below top and side seats, and just above bottom seats (no room below them)", () => {
    for (let count = 2; count <= 8; count++) {
      for (const s of seatLayout(count)) {
        const r = seatPanelRect(s);
        const seat = seatRect(s);
        expect(overlaps(r, seat)).toBe(false);
        if (s.side === "bottom") {
          expect(r.placement).toBe("above");
          expect(r.y + r.height).toBe(seat.y - SEAT_PANEL.gap);
        } else {
          expect(r.placement).toBe("below");
          expect(r.y).toBe(seat.y + seat.height + SEAT_PANEL.gap);
        }
        // Centred under (or over) its seat whenever that fits on screen.
        expect(r.x + r.width / 2).toBeCloseTo(s.x);
      }
    }
  });

  test("a seat near an edge gets its panel slid back onto the screen", () => {
    const edge = { x: 40, y: 500, side: "left" as const, bet: { x: 0, y: 0, anchor: "left" as const } };
    expect(seatPanelRect(edge).x).toBe(SEAT_PANEL.margin);
    const right = { ...edge, x: STAGE.width - 10, side: "right" as const };
    const r = seatPanelRect(right);
    expect(r.x + r.width).toBe(STAGE.width - SEAT_PANEL.margin);
  });

  test("the seat button is labelled 'Options for NAME'", () => {
    expect(seatOptionsLabel("Ada")).toBe("Options for Ada");
  });

  test("a kicked seat has no options, and its label says it was kicked (CLB-105)", () => {
    expect(seatOptionsLabel("Bob", true)).toBe("Bob, kicked");
    expect(seatOptionsLabel("Bob", false)).toBe("Options for Bob");
  });
});

describe("kicked seat (CLB-105)", () => {
  // As the server sends a player kicked mid-hand: folded, disconnected, kicked, until the hand is settled.
  const kicked = player("b", { status: "folded", connected: false, kicked: true, stack: 380 });

  test("reads Kicked, not Folded, while the hand is played and once it is over", () => {
    expect(statusText(kicked, { stage: "betting" })).toBe("Kicked");
    expect(statusText(kicked, { stage: "complete" })).toBe("Kicked");
    expect(statusText(player("b", { status: "folded", connected: false }), { stage: "betting" })).toBe("Folded");
  });

  test("shows Kicked in the chips box, dimmed like a folded seat, with no cards", () => {
    for (const stage of ["betting", "complete"] as const) {
      expect(seatDisplay(kicked, { stage }, null)).toEqual({
        cards: { kind: "empty" },
        allInBanner: false,
        chips: { kind: "label", text: "Kicked" },
        muted: true,
        out: false,
      });
    }
    expect(seatFolded(kicked, { stage: "complete" })).toBe(true);
  });

  test("a kicked player who was all in shows Kicked, not All in or Out", () => {
    const wasAllIn = player("b", { status: "allIn", stack: 0, bet: 0, kicked: true });
    expect(seatDisplay(wasAllIn, { stage: "betting" }, null)).toMatchObject({ allInBanner: false, chips: { kind: "label", text: "Kicked" }, out: false });
    expect(seatDisplay(wasAllIn, { stage: "complete" }, null)).toMatchObject({ chips: { kind: "label", text: "Kicked" }, out: false });
  });
});

describe("table effect keys (CLB-109)", () => {
  const reveal = (playerId: string) => ({ playerId, hole: [], category: "pair" as const, cards: [], ranks: [] });
  test("card backs in dealing order, seat by seat from left of the button, skipping seats with no cards", () => {
    const v = view({ button: "b", players: [player("a"), player("b"), player("c", { status: "out", stack: 0 }), player("d")] });
    expect(tableFxKeys(v, null, true).keys).toEqual(["deal:d:0", "deal:d:1", "deal:a:0", "deal:a:1", "deal:b:0", "deal:b:1"]);
  });

  test("board cards, then the hands shown at this hand's showdown only", () => {
    const v = view({ players: [player("a")], board: [{ rank: 2, suit: "clubs" }, { rank: 3, suit: "clubs" }, { rank: 4, suit: "clubs" }], stage: "complete" });
    const showdown: HandResultView = { handNumber: 1, endedBy: "showdown", board: [], pots: [], winners: [], returned: [], revealed: [reveal("a")] };
    expect(tableFxKeys(v, showdown, false)).toEqual({
      hand: 1, fromView: false, stageComplete: true,
      keys: ["deal:a:0", "deal:a:1", "board:0", "board:1", "board:2", "show:a", "win"],
    });
    expect(tableFxKeys(v, { ...showdown, handNumber: 0 }, false).keys).not.toContain("show:a");
    expect(tableFxKeys(v, { ...showdown, endedBy: "fold", revealed: [] }, false).keys).not.toContain("show:a");
  });

  test("the winner moment is one key, for this hand's result only, folds included (CLB-112)", () => {
    const v = view({ players: [player("a")], stage: "complete" });
    const folds: HandResultView = { handNumber: 1, endedBy: "fold", board: [], pots: [], winners: [], returned: [], revealed: [] };
    expect(tableFxKeys(v, folds, false).keys).toContain(WIN_FX_KEY);
    expect(tableFxKeys(v, { ...folds, handNumber: 0 }, false).keys).not.toContain(WIN_FX_KEY);
    expect(tableFxKeys(v, null, true).keys).not.toContain(WIN_FX_KEY);
  });
});

describe("turn bar and last-seconds warning (CLB-111)", () => {
  test("the bar is the share of the turn left, from the server's deadline", () => {
    const v = view({ turnEndsAt: 21_000, turnMs: 30_000 }); // 20s left on the corrected clock
    expect(turnShare(turnMsLeft(v, left)!, v.turnMs)).toBeCloseTo(2 / 3);
    expect(turnShare(30_000, 30_000)).toBe(1);
    expect(turnShare(0, 30_000)).toBe(0);
    expect(turnShare(40_000, 30_000)).toBe(1);
    expect(turnShare(-5, 30_000)).toBe(0);
    expect(turnShare(5_000, 0)).toBe(0);
  });

  test("paused: the bar freezes at the paused time left, and resumes from the new deadline", () => {
    const paused = view({ paused: true, turnEndsAt: 5000, pausedTurnMsLeft: 12_000, turnMs: 30_000 });
    expect(turnShare(turnMsLeft(paused, left)!, paused.turnMs)).toBeCloseTo(0.4);
    const resumed = view({ turnEndsAt: 13_000, turnMs: 30_000 });
    expect(turnShare(turnMsLeft(resumed, left)!, resumed.turnMs)).toBeCloseTo(0.4);
  });

  test("the warning starts at 10 seconds left and is off when nobody is to act", () => {
    expect(TURN_WARN_MS).toBe(10_000);
    expect(turnWarning(10_001)).toBe(false);
    expect(turnWarning(10_000)).toBe(true);
    expect(turnWarning(0)).toBe(true);
    expect(turnWarning(null)).toBe(false);
  });

  test("the nudge's second changes once a second during the warning only", () => {
    expect(warnSecond(12_000)).toBeNull();
    expect(warnSecond(null)).toBeNull();
    expect(warnSecond(10_000)).toBe(10);
    expect(warnSecond(9_500)).toBe(10);
    expect(warnSecond(9_000)).toBe(9);
    expect(warnSecond(200)).toBe(1);
  });
});

describe("the winner moment (CLB-112)", () => {
  const dia = new Map([["a", "Ada"], ["b", "Bob"], ["d", "Dia"]]);
  const board = [c(14, "spades"), c(6, "hearts"), c(6, "clubs"), c(9, "diamonds"), c(2, "clubs")];
  const diaFive = [c(14, "spades"), c(14, "hearts"), c(6, "hearts"), c(6, "clubs"), c(13, "spades")];
  const single: HandResultView = {
    handNumber: 4, endedBy: "showdown", board,
    pots: [{ amount: 1800, winners: [{ playerId: "d", amount: 1800 }] }],
    winners: [{ playerId: "d", amount: 1800 }], returned: [],
    revealed: [
      { playerId: "b", hole: [c(9, "spades"), c(8, "spades")], category: "two-pair", cards: [c(9, "spades"), c(9, "diamonds"), c(6, "hearts"), c(6, "clubs"), c(14, "spades")], ranks: [9, 6, 14] },
      { playerId: "d", hole: [c(14, "hearts"), c(13, "spades")], category: "two-pair", cards: diaFive, ranks: [14, 6, 13] },
    ],
  };

  test("hand names read as words, from the server's category and ranks", () => {
    expect(handName("two-pair", [14, 6, 13])).toBe("Two pair, aces and sixes");
    expect(handName("high-card", [14, 12, 9, 5, 3])).toBe("High card, ace");
    expect(handName("pair", [10, 14, 8, 3])).toBe("Pair of tens");
    expect(handName("three-of-a-kind", [7, 14, 2])).toBe("Three of a kind, sevens");
    expect(handName("straight", [9])).toBe("Straight, nine high");
    expect(handName("straight", [5])).toBe("Straight, five high");
    expect(handName("flush", [14, 11, 8, 4, 2])).toBe("Flush, ace high");
    expect(handName("full-house", [13, 4])).toBe("Full house, kings over fours");
    expect(handName("four-of-a-kind", [12, 3])).toBe("Four of a kind, queens");
    expect(handName("straight-flush", [9])).toBe("Straight flush, nine high");
    expect(handName("straight-flush", [14])).toBe("Royal flush");
    expect(handName("pair", [6])).toBe("Pair of sixes");
    // No ranks (an older server): just the category.
    expect(handName("full-house", [])).toBe("Full house");
  });

  test("a single winner: one banner line with the amount and the hand; their five lift and the rest dim", () => {
    const m = winMoment(single, dia);
    expect(m.lines.map((l) => l.text)).toEqual(["Dia wins 1,800 · Two pair, aces and sixes"]);
    expect([...m.lifted!].sort()).toEqual(diaFive.map(cardKey).sort());
    // The board: A♠ 6♥ 6♣ lift, 9♦ and 2♣ dim. Dia's hole cards both lift; Bob's (shown, but losing) dim.
    expect(board.map((card) => winCardState(m, card))).toEqual(["lift", "lift", "lift", "dim", "dim"]);
    expect([c(14, "hearts"), c(13, "spades")].map((card) => winCardState(m, card))).toEqual(["lift", "lift"]);
    expect([c(9, "spades"), c(8, "spades")].map((card) => winCardState(m, card))).toEqual(["dim", "dim"]);
  });

  test("a split pot: one line per winner, and both winners' five lift", () => {
    const bobFive = [c(14, "spades"), c(14, "diamonds"), c(6, "hearts"), c(6, "clubs"), c(13, "hearts")];
    const split: HandResultView = {
      ...single,
      pots: [{ amount: 1800, winners: [{ playerId: "b", amount: 900 }, { playerId: "d", amount: 900 }] }],
      winners: [{ playerId: "b", amount: 900 }, { playerId: "d", amount: 900 }],
      revealed: [
        { playerId: "b", hole: [c(14, "diamonds"), c(13, "hearts")], category: "two-pair", cards: bobFive, ranks: [14, 6, 13] },
        single.revealed[1]!,
      ],
    };
    const m = winMoment(split, dia);
    expect(m.lines.map((l) => l.text)).toEqual(["Bob wins 900 · Two pair, aces and sixes", "Dia wins 900 · Two pair, aces and sixes"]);
    expect(m.lines.map((l) => l.playerId)).toEqual(["b", "d"]);
    for (const card of [...bobFive, ...diaFive]) expect(winCardState(m, card)).toBe("lift");
    expect(winCardState(m, c(9, "diamonds"))).toBe("dim");
  });

  test("a winner kicked before the banner shows keeps their nickname, not \"Someone\" (CLB-126)", () => {
    // Dia won, then the host kicked her: her seat has left the table, but the view still names her.
    const after = view({ players: [player("a", { nickname: "Ada" }), player("b", { nickname: "Bob" })], kickedNicknames: [{ playerId: "d", nickname: "Dia" }] });
    const names = tableNames(after);
    expect(names.get("d")).toBe("Dia");
    expect(names.get("a")).toBe("Ada");
    expect(winMoment(single, names).lines.map((l) => l.text)).toEqual(["Dia wins 1,800 · Two pair, aces and sixes"]);
    expect(resultDisplay(single, names).headline).not.toContain("Someone");
    // Without the kicked list there is nobody to name.
    expect(winMoment(single, tableNames(view({ players: after.players }))).lines[0]!.name).toBe("Someone");
  });

  test("a win by folds: the banner has no hand name, and no card lifts or dims", () => {
    const folds: HandResultView = { ...single, endedBy: "fold", board: [], revealed: [], pots: [{ amount: 30, winners: [{ playerId: "a", amount: 30 }] }], winners: [{ playerId: "a", amount: 30 }] };
    const m = winMoment(folds, dia);
    expect(m.lines).toEqual([{ playerId: "a", name: "Ada", amount: 30, hand: null, text: "Ada wins 30" }]);
    expect(m.lifted).toBeNull();
    expect(winCardState(m, c(14, "spades"))).toBeNull();
    expect(winCardState(null, c(14, "spades"))).toBeNull();
  });

  test("the steps run in order: lift, banner, the pot's flight, then the ring; about 3 seconds in all", () => {
    const start = winStart(3, 400, 250, 600);
    expect(start).toBe(900);
    const t = winTimeline({ start, lift: 300, banner: 400, fly: 700, ring: 500 });
    expect(t).toEqual({ lift: 900, banner: 1200, fly: 1600, ring: 2300, end: 2800 });
    // A win by folds waits only for the last bets to slide in.
    expect(winStart(0, 400, 250, 600)).toBe(600);
    // Reduced motion: every length is 0, so the final state shows at once.
    expect(winTimeline({ start: winStart(3, 0, 0, 0), lift: 0, banner: 0, fly: 0, ring: 0 }).end).toBe(0);
  });

  test("the pot pill flies from the pot to the winner's chips box", () => {
    const slots = seatLayout(4);
    for (const s of slots) {
      const o = potFlyOffset(s);
      expect(POT_POINT.x + o.x).toBe(s.x);
      // The chips box is the seat's bottom 52px (the seat is 240 tall): its centre is 94px below the seat's.
      expect(POT_POINT.y + o.y).toBeCloseTo(s.y + 94);
    }
  });

  test("while the pot flies, the winner's box shows their stack before the winnings", () => {
    expect(heldStack(2300, 1800)).toBe(500);
    expect(heldStack(100, 400)).toBe(0);
  });
});
