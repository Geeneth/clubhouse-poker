// Views of a hand for each client (CLB-57). Every view is built from an explicit allow-list of
// fields, picked one by one; nothing is spread or copied wholesale from the engine's HandState, so
// the deck and other players' hole cards can never slip in (invariants 20, 21, 22 and 25).
import type { Card, HandResult, HandSeat, LegalAction, Street } from "@clubhouse/engine";
import { legalActions, middlePots } from "@clubhouse/engine";
import type { LiveHand } from "./play";
import type {
  CardView,
  HandResultView,
  LegalActionView,
  PlayerAmount,
  PlayerView,
  RevealedHandView,
  TablePlayerView,
  TableView,
} from "./protocol";
import type { Room } from "./rooms";

export const cardView = (c: Card): CardView => ({ rank: c.rank, suit: c.suit });

// A player kicked during a hand (CLB-78) still shows, folded, until that hand is over.
const nicknameOf = (room: Room, id: string): string =>
  room.players.find((p) => p.id === id)?.nickname ?? room.kicked.find((k) => k.id === id)?.nickname ?? "";

function idAtSeat(live: LiveHand, seat: number): string {
  const p = live.hand.players.find((x) => x.seat === seat);
  if (!p) throw new Error(`No player in seat ${seat}`);
  return p.id;
}

function tablePlayer(
  room: Room,
  seat: number,
  inHand: HandSeat | undefined,
  id: string,
  tableStack: number,
  connected: ReadonlySet<string>,
): TablePlayerView {
  // While the night waits for a rebuy (CLB-120), the finished hand is already applied to the table and
  // rebuys go straight onto it: the table holds everyone's current stack. A player who rebought has
  // chips again, so they are no longer out (busted earlier) or all-in for nothing (busted in that hand).
  if (room.waitingForRebuy) {
    const rebought = tableStack > 0 && (!inHand || inHand.stack === 0);
    return {
      id,
      nickname: nicknameOf(room, id),
      seat,
      stack: tableStack,
      bet: inHand ? inHand.bet : 0,
      status: rebought ? "active" : inHand ? inHand.status : "out",
      connected: connected.has(id),
      kicked: room.pendingKicks.includes(id),
    };
  }
  return {
    id,
    nickname: nicknameOf(room, id),
    seat,
    stack: inHand ? inHand.stack : tableStack,
    bet: inHand ? inHand.bet : 0,
    status: inHand ? inHand.status : "out",
    connected: connected.has(id),
    kicked: room.pendingKicks.includes(id),
  };
}

/**
 * The public view of the room's hand: what the table screen shows. Null before the game starts.
 * `connected` holds the ids of players whose phone is connected right now.
 */
export function tableView(room: Room, connected: ReadonlySet<string>): TableView | null {
  const live = room.hand;
  if (!live || !room.table) return null;
  // During an all-in run-out (CLB-117) the hand is shown as it was at showdown, before the payout, with
  // only the board cards revealed so far: the result stays hidden until the river is out.
  const runOut = room.runOutBoard !== null && live.runOut ? live.runOut : null;
  const h = runOut ? runOut.hand : live.hand;
  const board = runOut ? h.board.slice(0, room.runOutBoard!) : h.board;
  const players: TablePlayerView[] = [];
  room.table.seats.forEach((s, seat) => {
    if (!s) return;
    const inHand = h.players.find((p) => p.seat === seat);
    players.push(tablePlayer(room, seat, inHand, s.id, s.stack, connected));
  });
  return {
    handNumber: live.number,
    street: runOut ? streetFor(board.length) : h.street,
    stage: runOut || h.stage === "betting" ? "betting" : "complete",
    board: board.map(cardView),
    pot: h.pot,
    pots: h.stage === "complete" ? [] : middlePots(h.players).map((p) => ({ amount: p.amount, eligible: [...p.eligible] })),
    currentBet: h.currentBet,
    blinds: { small: h.blinds.small, big: h.blinds.big },
    blindLevel: room.blinds ? room.blinds.level : 1,
    nextBlindLevelAt: room.blinds ? room.blinds.nextLevelAt : null,
    button: idAtSeat(live, h.button),
    smallBlind: idAtSeat(live, h.smallBlindSeat),
    bigBlind: idAtSeat(live, h.bigBlindSeat),
    toAct: h.toAct === null ? null : idAtSeat(live, h.toAct),
    turnEndsAt: room.turn ? room.turn.endsAt : null,
    turnId: room.turn ? room.turn.id : null,
    turnMs: room.settings.turnTimerSeconds * 1000,
    players,
    waitingForRebuy: room.waitingForRebuy,
    paused: room.pausedAt !== null,
    pausedTurnMsLeft: room.pausedClocks ? room.pausedClocks.turnMsLeft : null,
    pausedBlindMsLeft: room.pausedClocks ? room.pausedClocks.blindMsLeft : null,
    // Hole cards of the players still in, never a folded hand (invariants 21 and 22).
    runOut: runOut
      ? {
          hands: h.players
            .filter((p) => p.status !== "folded")
            .map((p) => ({ playerId: p.id, hole: p.hole.map(cardView) })),
        }
      : null,
    kickedNicknames: room.kicked.map((k) => ({ playerId: k.id, nickname: k.nickname })),
  };
}

/** The street a board of this many cards belongs to. */
const streetFor = (cards: number): Street => (cards >= 5 ? "river" : cards === 4 ? "turn" : cards === 3 ? "flop" : "preflop");

const legalActionView = (a: LegalAction): LegalActionView => {
  switch (a.type) {
    case "fold":
    case "check":
      return { type: a.type };
    case "call":
    case "allIn":
      return { type: a.type, amount: a.amount };
    case "bet":
    case "raise":
      return { type: a.type, min: a.min, max: a.max };
  }
};

/**
 * One player's view: the table view plus their own hole cards and, on their turn, the engine's
 * legal actions. Null before the game starts. `connected` is as for tableView.
 * A busted player (a spectator, CLB-62) gets the same table view with no hole cards, since they
 * are not dealt in, plus whether they can still rebuy.
 */
export function playerView(room: Room, playerId: string, connected: ReadonlySet<string>): PlayerView | null {
  const fullTable = tableView(room, connected);
  const live = room.hand;
  if (!fullTable || !live) return null;
  // A phone never gets anyone else's hole cards, not even in a run-out (invariants 20 and 23).
  const table: TableView = fullTable.runOut ? { ...fullTable, runOut: { hands: [] } } : fullTable;
  const me = live.hand.players.find((p) => p.id === playerId);
  const myTurn = me !== undefined && live.hand.toAct === me.seat;
  return {
    table,
    playerId,
    hole: me ? me.hole.map(cardView) : null,
    // Still sent while paused (CLB-92), so a phone opened or reconnected during a pause can show the
    // buttons disabled. Acting while paused is rejected with PAUSED (CLB-76).
    legalActions: myTurn ? legalActions(live.hand).map(legalActionView) : [],
    busted: room.busted.includes(playerId),
    canRebuy: room.rebuyable.includes(playerId),
    rebuyPending: room.pendingRebuys.includes(playerId),
  };
}

const amounts = (live: LiveHand, map: ReadonlyMap<string, number>): PlayerAmount[] =>
  live.hand.players.filter((p) => map.has(p.id)).map((p) => ({ playerId: p.id, amount: map.get(p.id)! }));

/**
 * The result of a finished hand, sent to everyone. Null while the hand is being played, and while its
 * board is still being run out (CLB-117): pass the room's `runOutBoard`.
 */
export function handResultView(live: LiveHand, runOutBoard: number | null): HandResultView | null {
  if (runOutBoard !== null) return null;
  const r: HandResult | null = live.result;
  if (!r || !live.endedBy) return null;
  const seatOrder = live.hand.players.map((p) => p.id);
  const revealed: RevealedHandView[] = [...r.revealed]
    .sort((a, b) => seatOrder.indexOf(a.id) - seatOrder.indexOf(b.id))
    .map((x) => ({
      playerId: x.id,
      hole: x.hole.map(cardView),
      category: x.value.category,
      cards: x.value.cards.map(cardView),
      ranks: [...x.value.tiebreak],
    }));
  return {
    handNumber: live.number,
    endedBy: live.endedBy,
    board: live.hand.board.map(cardView),
    pots: r.awards.map((a) => ({ amount: a.pot.amount, winners: amounts(live, a.payouts) })),
    winners: amounts(live, r.winnings),
    returned: amounts(live, r.returned),
    // Only hands that reached showdown, never a folded one (invariant 22). The engine reveals only
    // players still in the hand; check it again here so a folded hand can never be sent.
    revealed: revealed.filter((x) => live.hand.players.find((p) => p.id === x.playerId)?.status !== "folded"),
  };
}
