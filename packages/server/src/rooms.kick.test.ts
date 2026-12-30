// The room store's in-game kick (CLB-78): errors change nothing, and over many random nights with kicks,
// the chips on the table always equal starting stacks + rebuys − chips that left with kicked players.
import { describe, expect, test } from "vitest";
import { legalActions, seededRandomInt } from "@clubhouse/engine";
import { RoomError, RoomStore } from "./rooms";

const expectRoomError = (fn: () => unknown, reason: string) => {
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(RoomError);
  expect((caught as RoomError).reason).toBe(reason);
};

/** Reveal the rest of an all-in run-out (CLB-117), as the server's timer does street by street. */
const finishRunOut = (store: RoomStore, code: string): void => {
  while (store.advanceRunOut(code)?.done === false);
};

function game(names: string[], seed = 3, startingStack = 1000) {
  let time = 1_000_000;
  const store = new RoomStore({ shuffleRandomInt: seededRandomInt(seed), now: () => time });
  const code = store.createRoom();
  store.updateSettings(code, { startingStack });
  const ids = names.map((n) => store.joinRoom(code, n).playerId);
  return { store, code, ids, tick: (ms: number) => (time += ms) };
}

/** Chips on the table: the hand's stacks, bets and pot while it is played, otherwise the table's stacks. */
function chipsInPlay(store: RoomStore, code: string): number {
  const room = store.getRoom(code)!;
  if (room.hand && room.hand.result === null) {
    const h = room.hand.hand;
    return h.pot + h.players.reduce((s, p) => s + p.stack + p.bet, 0);
  }
  return room.table!.seats.reduce((s, p) => s + (p ? p.stack : 0), 0);
}

describe("kicking during a game (room store)", () => {
  test("in the lobby it is NO_GAME (removePlayer is the lobby's kick); after the night GAME_OVER", () => {
    const { store, code, ids } = game(["Ada", "Bob"]);
    expectRoomError(() => store.kickPlayer(code, ids[0]), "NO_GAME");
    store.endNight(code);
    expectRoomError(() => store.kickPlayer(code, ids[0]), "GAME_OVER");
  });

  test("an unknown id, a non-string or an unknown room are rejected and nothing changes", () => {
    const { store, code } = game(["Ada", "Bob", "Cy"]);
    store.startGame(code);
    const before = JSON.stringify(store.getRoom(code));
    expectRoomError(() => store.kickPlayer(code, "nobody"), "PLAYER_NOT_FOUND");
    expectRoomError(() => store.kickPlayer(code, 42), "PLAYER_NOT_FOUND");
    expectRoomError(() => store.kickPlayer("ZZZZ", "nobody"), "ROOM_NOT_FOUND");
    expect(JSON.stringify(store.getRoom(code))).toBe(before);
  });

  test("their token stops working at once, and they leave the players list", () => {
    const { store, code, ids } = game(["Ada", "Bob", "Cy"]);
    store.startGame(code);
    const token = store.getRoom(code)!.players[1]!.token;
    const out = store.kickPlayer(code, ids[1]);
    expect(out.player).toMatchObject({ id: ids[1], token });
    expect(store.tokenOwner(code, token)).toBeUndefined();
    expect(store.playerByToken(code, token)).toBeUndefined();
    expect(store.getRoom(code)!.players.map((p) => p.id)).toEqual([ids[0], ids[2]]);
  });

  test("a kicked player whose rebuy was waiting loses it, and is never busted or rebuyable", () => {
    // At 100 chips each, find a hand that busts one player, then kick them with their rebuy in.
    for (let seed = 1; seed < 200; seed++) {
      const { store, code } = game(["Ada", "Bob", "Cy"], seed, 100);
      store.startGame(code);
      while (store.getRoom(code)!.hand!.result === null) {
        const h = store.getRoom(code)!.hand!.hand;
        const actor = h.players.find((p) => p.seat === h.toAct)!;
        store.act(code, actor.id, legalActions(h).some((a) => a.type === "allIn") ? { type: "allIn" } : { type: "call" });
      }
      finishRunOut(store, code);
      const room = store.getRoom(code)!;
      if (room.busted.length !== 1) continue;
      const busted = room.busted[0]!;
      store.rebuy(code, busted);
      store.kickPlayer(code, busted);
      const after = store.getRoom(code)!;
      expect(after.pendingRebuys).toEqual([]);
      expect(after.busted).not.toContain(busted);
      expect(after.rebuyable).not.toContain(busted);
      store.nextHand(code);
      const next = store.getRoom(code)!;
      expect(next.hand!.hand.players.map((p) => p.id)).not.toContain(busted);
      expect(next.kicked).toEqual([expect.objectContaining({ id: busted, chips: 0 })]);
      expect(chipsInPlay(store, code)).toBe(300);
      return;
    }
    throw new Error("no seed found");
  });

  test("random nights with kicks: chips = starting stacks + rebuys − kicked chips, every step (invariant 2)", () => {
    for (let night = 1; night <= 60; night++) {
      const rand = seededRandomInt(1000 + night);
      const count = 2 + rand(7);
      const names = Array.from({ length: count }, (_, i) => `P${i}`);
      const { store, code, tick } = game(names, night, 100 + rand(5) * 100);
      const start = store.getRoom(code)!.settings.startingStack;
      store.startGame(code);
      const check = () => {
        const room = store.getRoom(code)!;
        if (room.phase !== "playing") return;
        const expected = count * start + room.rebuys.length * start - room.kickedChips;
        expect(chipsInPlay(store, code)).toBe(expected);
      };
      for (let step = 0; step < 400 && store.getRoom(code)!.phase === "playing"; step++) {
        const room = store.getRoom(code)!;
        if (room.players.length > 0 && rand(12) === 0) {
          store.kickPlayer(code, room.players[rand(room.players.length)]!.id);
          check();
          continue;
        }
        // A run-out (CLB-117) is revealed a street at a time, so kicks can land in the middle of it.
        if (!room.waitingForRebuy && room.runOutBoard !== null) {
          store.advanceRunOut(code);
          check();
          continue;
        }
        if (room.waitingForRebuy || room.hand!.result !== null) {
          for (const id of room.rebuyable) if (rand(2) === 0) store.rebuy(code, id);
          const r = store.getRoom(code)!;
          if (r.phase === "playing" && !r.waitingForRebuy && r.hand!.result !== null) store.nextHand(code);
          else if (r.waitingForRebuy && r.rebuyable.length > 0) store.rebuy(code, r.rebuyable[0]!);
          else if (r.waitingForRebuy) throw new Error("waiting for a rebuy nobody can take");
          check();
          continue;
        }
        const h = room.hand!.hand;
        const actor = h.players.find((p) => p.seat === h.toAct)!;
        const legal = legalActions(h);
        const a = legal[rand(legal.length)]!;
        const action = a.type === "bet" || a.type === "raise" ? { type: a.type, amount: a.min } : { type: a.type };
        tick(1000);
        expect(store.act(code, actor.id, action as never).ok).toBe(true);
        check();
      }
      const room = store.getRoom(code)!;
      if (room.phase === "over") {
        // Everyone who joined is in the standings exactly once, kicked players last and marked.
        const s = room.gameOver!.standings;
        expect(s.map((x) => x.playerId).sort()).toEqual([...room.players.map((p) => p.id), ...room.kicked.map((k) => k.id)].sort());
        const firstKicked = s.findIndex((x) => x.kicked);
        if (firstKicked !== -1) expect(s.slice(firstKicked).every((x) => x.kicked)).toBe(true);
        expect(s.filter((x) => x.kicked).length).toBe(room.kicked.length);
      }
    }
  });
});

describe("the host ends the night mid-hand after a kick (CLB-81)", () => {
  /** Total chips in the standings, and the seated players' part of it. */
  const sums = (store: RoomStore, code: string) => {
    const s = store.getRoom(code)!.gameOver!.standings;
    const seated = s.filter((x) => !x.kicked).reduce((t, x) => t + x.chips, 0);
    const kicked = s.filter((x) => x.kicked).reduce((t, x) => t + x.chips, 0);
    return { seated, kicked, total: seated + kicked };
  };
  const actor = (store: RoomStore, code: string) => {
    const h = store.getRoom(code)!.hand!.hand;
    return h.players.find((p) => p.seat === h.toAct)!.id;
  };

  test("the playtest repro: a kicked raiser gets their bet back, and the standings total 4,000", () => {
    const { store, code } = game(["Ada", "Bob", "Cy", "Dee"]);
    store.startGame(code);
    const first = actor(store, code);
    expect(store.act(code, first, { type: "raise", amount: 200 }).ok).toBe(true);
    store.kickPlayer(code, first);
    expect(store.getRoom(code)!.kicked).toEqual([expect.objectContaining({ id: first, chips: 800 })]);
    const over = store.endNight(code);
    expect(over).toMatchObject({ reason: "hostEnded", winner: null });
    expect(over.standings.find((x) => x.playerId === first)).toMatchObject({ chips: 1000, kicked: true, place: 4 });
    expect(over.standings.filter((x) => !x.kicked).map((x) => x.chips)).toEqual([1000, 1000, 1000]);
    expect(sums(store, code)).toEqual({ seated: 3000, kicked: 1000, total: 4000 });
    const room = store.getRoom(code)!;
    expect(room.kickedChips).toBe(1000);
    expect(room.kicked).toEqual([expect.objectContaining({ id: first, chips: 1000 })]);
  });

  test("two players kicked in the same hand both leave with their start-of-hand stacks", () => {
    const { store, code } = game(["Ada", "Bob", "Cy", "Dee", "Eve"]);
    store.startGame(code);
    const a = actor(store, code);
    store.act(code, a, { type: "raise", amount: 100 });
    const b = actor(store, code);
    store.act(code, b, { type: "call" });
    store.kickPlayer(code, a);
    store.kickPlayer(code, b);
    const over = store.endNight(code);
    expect(over).toMatchObject({ reason: "hostEnded", winner: null });
    expect(over.standings.filter((x) => x.kicked).map((x) => [x.playerId, x.chips]).sort()).toEqual(
      [[a, 1000], [b, 1000]].sort(),
    );
    expect(sums(store, code)).toEqual({ seated: 3000, kicked: 2000, total: 5000 });
    expect(store.getRoom(code)!.kickedChips).toBe(2000);
  });

  test("a kicked blind gets the blind back; a kicked player who hadn't bet leaves with the same stack", () => {
    const { store, code } = game(["Ada", "Bob", "Cy", "Dee"]);
    store.startGame(code);
    const h = store.getRoom(code)!.hand!.hand;
    const bigBlind = h.players.reduce((m, p) => (p.bet > m.bet ? p : m)).id;
    const idle = h.players.find((p) => p.bet === 0 && p.seat !== h.toAct)!.id;
    store.kickPlayer(code, bigBlind);
    store.kickPlayer(code, idle);
    const over = store.endNight(code);
    expect(over.standings.filter((x) => x.kicked).every((x) => x.chips === 1000)).toBe(true);
    expect(sums(store, code).total).toBe(4000);
    expect(store.getRoom(code)!.kickedChips).toBe(2000);
  });

  test("a kick in an earlier hand keeps the chips counted then; only this hand's kick is returned", () => {
    const { store, code } = game(["Ada", "Bob", "Cy", "Dee"]);
    store.startGame(code);
    const early = actor(store, code);
    store.act(code, early, { type: "raise", amount: 300 });
    store.kickPlayer(code, early);
    // Everyone else folds, so the hand is settled with the kick counted at 700.
    while (store.getRoom(code)!.hand!.result === null) store.act(code, actor(store, code), { type: "fold" });
    store.nextHand(code);
    const firstKicked = store.getRoom(code)!.kickedChips;
    expect(firstKicked).toBe(700);
    const late = actor(store, code);
    store.act(code, late, { type: "allIn" });
    store.kickPlayer(code, late);
    const lateStart = store.getRoom(code)!.table!.seats.find((x) => x?.id === late)!.stack;
    store.endNight(code);
    const room = store.getRoom(code)!;
    expect(room.kicked.find((k) => k.id === early)!.chips).toBe(700);
    expect(room.kicked.find((k) => k.id === late)!.chips).toBe(lateStart);
    expect(room.kickedChips).toBe(700 + lateStart);
    expect(sums(store, code).seated).toBe(4000 - room.kickedChips);
  });

  test("random nights ended by the host at a random point: seated chips = stacks + rebuys − kickedChips", () => {
    for (let night = 1; night <= 80; night++) {
      const rand = seededRandomInt(5000 + night);
      const count = 2 + rand(7);
      const { store, code } = game(Array.from({ length: count }, (_, i) => `P${i}`), night, 100 + rand(5) * 100);
      const start = store.getRoom(code)!.settings.startingStack;
      store.startGame(code);
      const stopAt = rand(120);
      for (let step = 0; step < stopAt && store.getRoom(code)!.phase === "playing"; step++) {
        const room = store.getRoom(code)!;
        if (room.players.length > 0 && rand(6) === 0) {
          store.kickPlayer(code, room.players[rand(room.players.length)]!.id);
          continue;
        }
        if (!room.waitingForRebuy && room.runOutBoard !== null) {
          store.advanceRunOut(code);
          continue;
        }
        if (room.waitingForRebuy || room.hand!.result !== null) {
          const r = store.getRoom(code)!;
          if (r.rebuyable.length > 0 && (r.waitingForRebuy || rand(2) === 0)) store.rebuy(code, r.rebuyable[0]!);
          const r2 = store.getRoom(code)!;
          if (r2.phase === "playing" && !r2.waitingForRebuy && r2.hand!.result !== null) store.nextHand(code);
          continue;
        }
        const h = room.hand!.hand;
        const legal = legalActions(h);
        const a = legal[rand(legal.length)]!;
        const action = a.type === "bet" || a.type === "raise" ? { type: a.type, amount: a.min } : { type: a.type };
        store.act(code, h.players.find((p) => p.seat === h.toAct)!.id, action as never);
      }
      if (store.getRoom(code)!.phase === "playing") store.endNight(code);
      const room = store.getRoom(code)!;
      const { seated, kicked } = sums(store, code);
      expect(seated).toBe(count * start + room.rebuys.length * start - room.kickedChips);
      expect(kicked).toBe(room.kickedChips);
      expect(room.kicked.reduce((t, k) => t + k.chips, 0)).toBe(room.kickedChips);
    }
  });
});
