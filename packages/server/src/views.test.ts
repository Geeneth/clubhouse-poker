import { describe, expect, test } from "vitest";
import { cardId, evaluateHoleAndBoard, seededRandomInt, type Card } from "@clubhouse/engine";
import { RoomStore, type Room } from "./rooms";
import { handResultView, playerView, tableView } from "./views";

/** Every card anywhere in a JSON value, as card ids. */
function cardsIn(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v) => cardsIn(v, out));
  else if (typeof value === "object" && value !== null) {
    const o = value as Record<string, unknown>;
    if (typeof o.rank === "number" && typeof o.suit === "string") out.push(cardId(o as unknown as Card));
    Object.values(o).forEach((v) => cardsIn(v, out));
  }
  return out;
}

/** The fixed clock the views' store reads, in epoch ms. */
const NOW = 1_700_000_000_000;

function setup(nicknames = ["Ada", "Bob", "Cy"], seed = 7) {
  const store = new RoomStore({ shuffleRandomInt: seededRandomInt(seed), now: () => NOW });
  const code = store.createRoom();
  const joined = nicknames.map((n) => store.joinRoom(code, n));
  store.startGame(code);
  const room = () => store.getRoom(code)!;
  const toAct = () => {
    const h = room().hand!.hand;
    return h.players.find((p) => p.seat === h.toAct)!.id;
  };
  return { store, code, joined, room, toAct };
}

const holeOf = (room: Room, id: string) => room.hand!.hand.players.find((p) => p.id === id)!.hole.map(cardId);
/** Every player in the room, as connected. */
const everyone = (room: Room) => new Set(room.players.map((p) => p.id));
const deckOf = (room: Room) => room.hand!.hand.deck.map(cardId);

describe("tableView", () => {
  test("is null before the game starts", () => {
    const store = new RoomStore();
    const code = store.createRoom();
    expect(tableView(store.getRoom(code)!, new Set())).toBeNull();
    expect(playerView(store.getRoom(code)!, "x", new Set())).toBeNull();
  });

  test("shows the public state: blinds, nicknames, stacks, bets, statuses and whose turn", () => {
    const { room, joined } = setup();
    const view = tableView(room(), everyone(room()))!;
    const h = room().hand!.hand;
    const idAt = (seat: number) => h.players.find((p) => p.seat === seat)!.id;
    expect(view).toEqual({
      handNumber: 1,
      street: "preflop",
      stage: "betting",
      board: [],
      pot: 0,
      pots: [],
      currentBet: 10,
      blinds: { small: 5, big: 10 },
      blindLevel: 1,
      nextBlindLevelAt: NOW + 15 * 60_000,
      button: idAt(h.button),
      smallBlind: idAt(h.smallBlindSeat),
      bigBlind: idAt(h.bigBlindSeat),
      toAct: idAt(h.toAct!),
      turnEndsAt: NOW + 30_000,
      turnId: room().turn!.id,
      turnMs: 30_000,
      players: joined.map((j, seat) => ({
        id: j.playerId,
        nickname: j.nickname,
        seat,
        stack: h.players[seat]!.stack,
        bet: h.players[seat]!.bet,
        status: "active",
        connected: true,
        kicked: false,
      })),
      waitingForRebuy: false,
      paused: false,
      pausedTurnMsLeft: null,
      pausedBlindMsLeft: null,
      runOut: null,
      kickedNicknames: [],
    });
  });

  test("includes when the acting player's time runs out, in the table and player views (CLB-60)", () => {
    const { store, code, room, toAct } = setup();
    const first = room().turn!;
    expect(first.playerId).toBe(toAct());
    const view = tableView(room(), everyone(room()))!;
    expect(view.turnEndsAt).toBe(NOW + 30_000);
    expect(view.turnId).toBe(first.id);
    for (const p of room().players) {
      const pv = playerView(room(), p.id, everyone(room()))!;
      expect(pv.table.turnEndsAt).toBe(NOW + 30_000);
      expect(pv.table.turnId).toBe(first.id);
    }
    // After an action it's a new turn.
    expect(store.act(code, toAct(), { type: "call" }).ok).toBe(true);
    const next = tableView(room(), everyone(room()))!;
    expect(next.turnId).not.toBe(first.id);
    expect(next.turnEndsAt).toBe(NOW + 30_000);
  });

  test("has no turn deadline once nobody can act", () => {
    const { store, code, room, toAct } = setup(["Ada", "Bob"]);
    expect(store.act(code, toAct(), { type: "fold" }).ok).toBe(true);
    const view = tableView(room(), everyone(room()))!;
    expect(view.toAct).toBeNull();
    expect(view.turnEndsAt).toBeNull();
    expect(view.turnId).toBeNull();
  });

  test("shows which players are disconnected (CLB-59)", () => {
    const { room, joined } = setup();
    const connected = new Set([joined[0]!.playerId, joined[2]!.playerId]);
    const view = tableView(room(), connected)!;
    expect(view.players.map((p) => p.connected)).toEqual([true, false, true]);
    // A player's own view carries the same flags, and still has their cards while others are away.
    const bobView = playerView(room(), joined[1]!.playerId, connected)!;
    expect(bobView.table.players.map((p) => p.connected)).toEqual([true, false, true]);
    expect(bobView.hole).toHaveLength(2);
  });

  test("marks a player kicked mid-hand as kicked until the hand is settled and their seat leaves (CLB-105)", () => {
    const { store, code, joined, room, toAct } = setup();
    const ids = joined.map((j) => j.playerId);
    expect(tableView(room(), everyone(room()))!.players.map((p) => p.kicked)).toEqual([false, false, false]);
    // Kick someone who is not the player to act: their seat stays, folded and disconnected, until the hand ends.
    const bob = ids.find((id) => id !== toAct())!;
    store.kickPlayer(code, bob);
    const kickedView = (connected = everyone(room())) => tableView(room(), connected)!.players.find((p) => p.id === bob);
    expect(kickedView()).toMatchObject({ status: "folded", connected: false, kicked: true });
    expect(tableView(room(), everyone(room()))!.players.filter((p) => p.id !== bob).map((p) => p.kicked)).toEqual([false, false]);
    // Every player's view carries the same public flag.
    const other = ids.find((id) => id !== bob)!;
    expect(playerView(room(), other, everyone(room()))!.table.players.find((p) => p.id === bob)!.kicked).toBe(true);
    // Kicking them again is still refused by the server (the safety net).
    expect(() => store.kickPlayer(code, bob)).toThrow(expect.objectContaining({ reason: "PLAYER_NOT_FOUND" }));
    // Still marked once the hand is over but not yet settled.
    store.act(code, toAct(), { type: "fold" });
    expect(room().hand!.result).not.toBeNull();
    expect(kickedView()).toMatchObject({ kicked: true });
    // The next hand: their seat has left the table, and nobody is marked as kicked.
    store.nextHand(code);
    const next = tableView(room(), everyone(room()))!;
    expect(next.players.map((p) => p.id)).not.toContain(bob);
    expect(next.players.map((p) => p.kicked)).toEqual([false, false]);
  });

  test("names every player kicked during the night, even after their seat has left the table (CLB-126)", () => {
    const { store, code, joined, room, toAct } = setup();
    const ids = joined.map((j) => j.playerId);
    const bob = ids.find((id) => id !== toAct())!;
    const nick = joined.find((j) => j.playerId === bob)!.nickname;
    store.kickPlayer(code, bob);
    expect(tableView(room(), everyone(room()))!.kickedNicknames).toEqual([{ playerId: bob, nickname: nick }]);
    store.act(code, toAct(), { type: "fold" });
    store.nextHand(code);
    const next = tableView(room(), everyone(room()))!;
    expect(next.players.map((p) => p.id)).not.toContain(bob);
    expect(next.kickedNicknames).toEqual([{ playerId: bob, nickname: nick }]);
    // Every phone gets the same public list, and it carries nothing but the nickname (no token, no chips).
    const other = ids.find((id) => id !== bob)!;
    expect(playerView(room(), other, everyone(room()))!.table.kickedNicknames).toEqual(next.kickedNicknames);
    const kickedToken = joined.find((j) => j.playerId === bob)!.token;
    expect(JSON.stringify(next)).not.toContain(kickedToken);
  });

  test("never contains a hole card, a deck card or a token", () => {
    const { room, joined } = setup();
    const view = tableView(room(), everyone(room()))!;
    expect(cardsIn(view)).toEqual([]);
    const text = JSON.stringify(view);
    for (const j of joined) expect(text).not.toContain(j.token);
    expect(text).not.toContain("deck");
    expect(text).not.toContain("hole");
  });

  test("shows the dealt board and nothing else after the flop", () => {
    const { store, code, room, toAct } = setup(["Ada", "Bob"]);
    store.act(code, toAct(), { type: "call" });
    store.act(code, toAct(), { type: "check" });
    const view = tableView(room(), everyone(room()))!;
    expect(view.street).toBe("flop");
    expect(view.board.map((c) => cardId(c as Card))).toEqual(room().hand!.hand.board.map(cardId));
    expect(cardsIn(view)).toEqual(room().hand!.hand.board.map(cardId));
    expect(view.pot).toBe(20);
  });
});

describe("tableView pots", () => {
  const sum = (pots: readonly { amount: number }[]) => pots.reduce((n, p) => n + p.amount, 0);

  test("is a single pot with nobody all-in, and adds up to pot on every street", () => {
    const { store, code, room, toAct } = setup(["Ada", "Bob"]);
    expect(tableView(room(), everyone(room()))!.pots).toEqual([]);
    store.act(code, toAct(), { type: "call" });
    store.act(code, toAct(), { type: "check" });
    for (let i = 0; i < 3; i++) {
      const view = tableView(room(), everyone(room()))!;
      expect(sum(view.pots)).toBe(view.pot);
      if (view.pot > 0) expect(view.pots).toHaveLength(1);
      store.act(code, toAct(), { type: "check" });
      store.act(code, toAct(), { type: "check" });
    }
  });

  test("an all-in for less makes a side pot with the right amounts and eligible players", () => {
    const { room, joined } = setup(["Ada", "Bob", "Cy"]);
    const [a, b, c] = joined.map((j) => j.playerId) as [string, string, string];
    const live = room().hand!;
    // Ada all-in for 30, Bob and Cy put in 100 each on earlier streets; Bob has bet 50 more this street.
    const spec: Record<string, { contributed: number; bet: number; status: "active" | "allIn" | "folded" }> = {
      [a]: { contributed: 30, bet: 0, status: "allIn" },
      [b]: { contributed: 150, bet: 50, status: "active" },
      [c]: { contributed: 100, bet: 0, status: "active" },
    };
    (live as { hand: unknown }).hand = { ...live.hand, pot: 230, players: live.hand.players.map((p) => ({ ...p, ...spec[p.id]! })) };
    const view = tableView(room(), everyone(room()))!;
    expect(view.pot).toBe(230);
    expect(view.pots).toEqual([
      { amount: 90, eligible: [a, b, c] },
      { amount: 140, eligible: [b, c] },
    ]);
    expect(sum(view.pots)).toBe(view.pot);
  });

  test("a folded player's chips count in the amounts but they are never eligible", () => {
    const { room, joined } = setup(["Ada", "Bob", "Cy"]);
    const [a, b, c] = joined.map((j) => j.playerId) as [string, string, string];
    const live = room().hand!;
    const spec: Record<string, { contributed: number; bet: number; status: "active" | "allIn" | "folded" }> = {
      [a]: { contributed: 20, bet: 0, status: "folded" },
      [b]: { contributed: 60, bet: 0, status: "active" },
      [c]: { contributed: 60, bet: 0, status: "active" },
    };
    (live as { hand: unknown }).hand = { ...live.hand, pot: 140, players: live.hand.players.map((p) => ({ ...p, ...spec[p.id]! })) };
    const view = tableView(room(), everyone(room()))!;
    expect(view.pots).toEqual([{ amount: 140, eligible: [b, c] }]);
  });

  test("adds nothing hidden", () => {
    const { room } = setup(["Ada", "Bob"]);
    const view = tableView(room(), everyone(room()))!;
    expect(cardsIn(view.pots)).toEqual([]);
    expect(Object.keys(view.pots[0] ?? { amount: 0, eligible: [] }).sort()).toEqual(["amount", "eligible"]);
  });
});

describe("playerView", () => {
  test("adds only the player's own hole cards", () => {
    const { room, joined } = setup();
    for (const j of joined) {
      const view = playerView(room(), j.playerId, everyone(room()))!;
      expect(view.playerId).toBe(j.playerId);
      expect(view.hole!.map((c) => cardId(c as Card))).toEqual(holeOf(room(), j.playerId));
      expect(cardsIn(view)).toEqual(holeOf(room(), j.playerId));
      for (const other of joined) if (other !== j) for (const c of holeOf(room(), other.playerId)) expect(cardsIn(view)).not.toContain(c);
      for (const c of deckOf(room())) expect(cardsIn(view)).not.toContain(c);
      expect(JSON.stringify(view)).not.toContain(j.token);
    }
  });

  test("lists the engine's legal actions only on the player's turn", () => {
    const { room, joined, toAct } = setup();
    for (const j of joined) {
      const view = playerView(room(), j.playerId, everyone(room()))!;
      if (j.playerId === toAct()) {
        expect(view.legalActions).toEqual([
          { type: "fold" },
          { type: "call", amount: 10 },
          { type: "raise", min: 20, max: 1000 },
          { type: "allIn", amount: 1000 },
        ]);
      } else {
        expect(view.legalActions).toEqual([]);
      }
    }
  });

  test("a player not dealt in gets no hole cards", () => {
    const { room } = setup();
    expect(playerView(room(), "someone-else", everyone(room()))!.hole).toBeNull();
  });
});

describe("handResultView", () => {
  test("is null while the hand is being played", () => {
    const { room } = setup();
    expect(handResultView(room().hand!, null)).toBeNull();
  });

  test("a hand ending in folds reveals nothing", () => {
    const { store, code, room, toAct, joined } = setup();
    store.act(code, toAct(), { type: "fold" });
    store.act(code, toAct(), { type: "fold" });
    const result = handResultView(room().hand!, null)!;
    expect(result.endedBy).toBe("fold");
    expect(result.revealed).toEqual([]);
    expect(cardsIn(result)).toEqual([]);
    expect(result.winners).toHaveLength(1);
    expect(result.board).toEqual([]);
    const winner = result.winners[0]!;
    expect(joined.map((j) => j.playerId)).toContain(winner.playerId);
    expect(result.pots).toEqual([{ amount: 10, winners: [winner] }]);
  });

  test("a showdown reveals only the hands still in, never a folded one", () => {
    const { store, code, room, toAct } = setup();
    const folder = toAct();
    store.act(code, folder, { type: "fold" });
    store.act(code, toAct(), { type: "call" });
    store.act(code, toAct(), { type: "check" });
    while (room().hand!.hand.stage === "betting") store.act(code, toAct(), { type: "check" });
    const live = room().hand!;
    const result = handResultView(live, null)!;
    expect(result.endedBy).toBe("showdown");
    const shown = live.hand.players.filter((p) => p.id !== folder).map((p) => p.id);
    expect(result.revealed.map((r) => r.playerId)).toEqual(shown);
    const allowed = new Set([...live.hand.board.map(cardId), ...shown.flatMap((id) => holeOf(room(), id))]);
    for (const c of cardsIn(result)) expect(allowed.has(c)).toBe(true);
    for (const c of holeOf(room(), folder)) expect(cardsIn(result)).not.toContain(c);
    for (const c of deckOf(room())) expect(cardsIn(result)).not.toContain(c);
    for (const r of result.revealed) {
      expect(r.hole.map((c) => cardId(c as Card))).toEqual(holeOf(room(), r.playerId));
      expect(r.cards).toHaveLength(5);
      // The engine's ranks that name the hand (CLB-112), and every one of them is a rank in the five.
      const hole = live.hand.players.find((p) => p.id === r.playerId)!.hole;
      const value = evaluateHoleAndBoard(hole, live.hand.board);
      expect(r.ranks).toEqual(value.tiebreak);
      expect(r.category).toBe(value.category);
      expect(r.ranks.length).toBeGreaterThan(0);
    }
    const paid = result.winners.reduce((s, w) => s + w.amount, 0);
    expect(paid).toBe(20);
    expect(result.pots.reduce((s, p) => s + p.amount, 0)).toBe(20);
  });
});
