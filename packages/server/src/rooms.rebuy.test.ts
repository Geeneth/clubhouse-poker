// Rebuy once, or stay as a spectator (CLB-62): the room store's side. The engine decides who may rebuy.
import { describe, expect, test } from "vitest";
import { legalActions, seededRandomInt, type Table } from "@clubhouse/engine";
import { RoomError, RoomStore } from "./rooms";
import { playerView, tableView } from "./views";

const total = (t: Table): number => t.seats.reduce((s, p) => s + (p ? p.stack : 0), 0);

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

function started(n: number, seed: number, stack = 100) {
  const store = new RoomStore({ shuffleRandomInt: seededRandomInt(seed) });
  const code = store.createRoom();
  store.updateSettings(code, { startingStack: stack });
  const ids = Array.from({ length: n }, (_, i) => store.joinRoom(code, `P${i + 1}`).playerId);
  store.startGame(code);
  return { store, code, ids };
}

/** Reveal the rest of an all-in run-out (CLB-117), as the server's timer does street by street. */
const finishRunOut = (store: RoomStore, code: string): void => {
  while (store.advanceRunOut(code)?.done === false);
};

/** Everyone still able to act goes all-in (or calls one) until the hand is over and its board run out. */
function shoveOut(store: RoomStore, code: string): void {
  for (let guard = 0; guard < 100; guard++) {
    const live = store.getRoom(code)!.hand!;
    if (live.result !== null) return finishRunOut(store, code);
    const h = live.hand;
    const actor = h.players.find((p) => p.seat === h.toAct)!;
    const types = legalActions(h).map((a) => a.type);
    const r = store.act(code, actor.id, types.includes("allIn") ? { type: "allIn" } : { type: "call" });
    expect(r.ok).toBe(true);
  }
  throw new Error("hand did not end");
}

/** A game of `n` players whose first hand, all-in for everyone, busts exactly `busts` of them. */
function afterFirstHandBusts(n: number, busts: number) {
  for (let seed = 1; seed < 500; seed++) {
    const g = started(n, seed);
    shoveOut(g.store, g.code);
    const out = g.store.getRoom(g.code)!.hand!.hand.players.filter((p) => p.stack === 0).map((p) => p.id);
    if (out.length === busts) return { ...g, out };
  }
  throw new Error("no seed found");
}

const everyone = (ids: readonly string[]) => new Set(ids);

describe("rebuy (CLB-62)", () => {
  test("a busted player rebuys once for the starting stack and is dealt in from the next hand", () => {
    const { store, code, ids, out } = afterFirstHandBusts(3, 1);
    const busted = out[0]!;
    // Busted as soon as the hand they lost everything in is over, before the next hand is dealt.
    const before = store.getRoom(code)!;
    expect(before.busted).toEqual([busted]);
    expect(before.rebuyable).toEqual([busted]);
    expect(playerView(before, busted, everyone(ids))).toMatchObject({ busted: true, canRebuy: true, rebuyPending: false });

    expect(store.rebuy(code, busted)).toEqual({ dealt: false });
    const pending = store.getRoom(code)!;
    expect(pending.pendingRebuys).toEqual([busted]);
    expect(pending.rebuyable).toEqual([]);
    expect(playerView(pending, busted, everyone(ids))).toMatchObject({ busted: true, canRebuy: false, rebuyPending: true });
    // Nothing is added to the table until the hand is settled.
    expect(total(pending.table!)).toBe(300);

    const outcome = store.nextHand(code);
    expect(outcome).toEqual({ knockedOut: [busted], gameOver: null, waitingForRebuy: false });
    const after = store.getRoom(code)!;
    // Total chips grow by exactly the rebuy.
    expect(total(after.table!)).toBe(300 + 100);
    expect(after.table!.seats.find((s) => s?.id === busted)!.stack).toBe(100);
    expect(after.rebuys).toEqual([busted]);
    expect(after.pendingRebuys).toEqual([]);
    expect(after.busted).toEqual([]);
    expect(after.hand!.hand.players.map((p) => p.id)).toContain(busted);
    expect(playerView(after, busted, everyone(ids))).toMatchObject({ busted: false, canRebuy: false, rebuyPending: false });
    expect(playerView(after, busted, everyone(ids))!.hole).toHaveLength(2);
  });

  test("a second rebuy is rejected, both while the first is waiting and after busting again", () => {
    const { store, code, out } = afterFirstHandBusts(3, 1);
    const busted = out[0]!;
    store.rebuy(code, busted);
    expectRoomError(() => store.rebuy(code, busted), "REBUY_NOT_ALLOWED");
    store.nextHand(code);
    // Play on until the rebought player busts again.
    for (let guard = 0; guard < 500; guard++) {
      const room = store.getRoom(code)!;
      if (room.phase === "over" || room.busted.includes(busted)) break;
      shoveOut(store, code);
      if (store.getRoom(code)!.busted.includes(busted)) break;
      const o = store.nextHand(code);
      if (o.waitingForRebuy) store.rebuy(code, store.getRoom(code)!.rebuyable[0]!);
    }
    const room = store.getRoom(code)!;
    // With this seed the rebought player busts again while the other two play on.
    expect(room.phase).toBe("playing");
    expect(room.busted).toContain(busted);
    expect(room.rebuyable).not.toContain(busted);
    const chips = total(room.table!);
    expectRoomError(() => store.rebuy(code, busted), "REBUY_NOT_ALLOWED");
    expect(store.getRoom(code)!.rebuys.filter((id) => id === busted)).toHaveLength(1);
    expect(total(store.getRoom(code)!.table!)).toBe(chips);
  });

  test("a player who isn't busted can't rebuy, and nothing changes", () => {
    const { store, code, ids } = started(3, 1);
    for (const id of ids) expectRoomError(() => store.rebuy(code, id), "REBUY_NOT_ALLOWED");
    // A player all-in mid-hand has a stack of 0 but isn't busted.
    const h = store.getRoom(code)!.hand!.hand;
    const actor = h.players.find((p) => p.seat === h.toAct)!;
    store.act(code, actor.id, { type: "allIn" });
    expectRoomError(() => store.rebuy(code, actor.id), "REBUY_NOT_ALLOWED");
    const room = store.getRoom(code)!;
    expect(room.rebuys).toEqual([]);
    expect(room.pendingRebuys).toEqual([]);
    expect(total(room.table!)).toBe(300);
    expectRoomError(() => store.rebuy(code, "stranger"), "REBUY_NOT_ALLOWED");
  });

  test("rebuy is rejected before the game starts", () => {
    const store = new RoomStore();
    const code = store.createRoom();
    const p = store.joinRoom(code, "Ada").playerId;
    expectRoomError(() => store.rebuy(code, p), "NO_GAME");
  });
});

describe("game over with rebuys (CLB-62)", () => {
  test("heads-up: the bust doesn't end the night while the loser can rebuy; their rebuy deals the next hand", () => {
    const { store, code, ids, out } = afterFirstHandBusts(2, 1);
    const loser = out[0]!;
    const outcome = store.nextHand(code);
    expect(outcome).toEqual({ knockedOut: [loser], gameOver: null, waitingForRebuy: true });
    const waiting = store.getRoom(code)!;
    expect(waiting.phase).toBe("playing");
    expect(waiting.waitingForRebuy).toBe(true);
    expect(waiting.turn).toBeNull();
    expect(waiting.hand!.number).toBe(1);
    expect(tableView(waiting, everyone(ids))!.waitingForRebuy).toBe(true);
    // Moving on again does nothing while waiting.
    expect(store.nextHand(code)).toEqual({ knockedOut: [], gameOver: null, waitingForRebuy: true });
    expect(total(store.getRoom(code)!.table!)).toBe(200);

    expect(store.rebuy(code, loser)).toEqual({ dealt: true });
    const dealt = store.getRoom(code)!;
    expect(dealt.waitingForRebuy).toBe(false);
    expect(dealt.hand!.number).toBe(2);
    expect(dealt.hand!.hand.players.map((p) => p.id)).toContain(loser);
    expect(total(dealt.table!)).toBe(300);
    expect(tableView(dealt, everyone(ids))!.waitingForRebuy).toBe(false);
  });

  test("the night ends with a winner only once no busted player can rebuy", () => {
    const { store, code, ids, out } = afterFirstHandBusts(2, 1);
    store.nextHand(code);
    store.rebuy(code, out[0]!);
    for (let guard = 0; guard < 500; guard++) {
      shoveOut(store, code);
      const o = store.nextHand(code);
      if (o.gameOver) {
        expect(o.gameOver.reason).toBe("winner");
        // Both players' chips plus the one rebuy, all with the winner.
        expect(o.gameOver.standings[0]!.chips).toBe(200 + 100 * store.getRoom(code)!.rebuys.length);
        expect(store.getRoom(code)!.rebuys.filter((id) => id !== o.gameOver!.winner)).toHaveLength(1);
        return;
      }
      if (o.waitingForRebuy) {
        // The other player busted now and has their own rebuy left.
        const [next] = store.getRoom(code)!.rebuyable;
        expect(next).not.toBe(out[0]);
        expect(ids).toContain(next);
        store.rebuy(code, next!);
      }
    }
    throw new Error("the night never ended");
  });

  test("the host can end the night while it waits for a rebuy", () => {
    const { store, code, out } = afterFirstHandBusts(2, 1);
    store.nextHand(code);
    const over = store.endNight(code);
    expect(over.reason).toBe("hostEnded");
    expect(over.standings.map((s) => s.chips)).toEqual([200, 0]);
    expect(over.standings[1]!.playerId).toBe(out[0]);
    expectRoomError(() => store.rebuy(code, out[0]!), "GAME_OVER");
  });

  test("a rebuy waiting when the host ends the night is dropped: no chips are added", () => {
    const { store, code, out } = afterFirstHandBusts(3, 1);
    store.rebuy(code, out[0]!);
    const over = store.endNight(code);
    expect(over.standings.reduce((s, x) => s + x.chips, 0)).toBe(300);
    expect(store.getRoom(code)!.rebuys).toEqual([]);
  });
});

/**
 * Play all-in hands, taking each rebuy as it comes, until the night waits for a rebuy with one player
 * holding every chip and `rebuyableLeft` busted players still able to rebuy (the rest already rebought).
 */
function waitingWithLeader(rebuyableLeft: number) {
  for (let seed = 1; seed < 500; seed++) {
    const g = started(3, seed);
    for (let guard = 0; guard < 50; guard++) {
      const r = g.store.getRoom(g.code)!;
      if (r.phase !== "playing") break;
      if (r.waitingForRebuy) {
        if (r.rebuyable.length === rebuyableLeft && r.busted.length === 2) {
          const leader = r.table!.seats.find((s) => s !== null && s.stack > 0)!.id;
          return { ...g, leader, rebuyable: [...r.rebuyable] };
        }
        g.store.rebuy(g.code, r.rebuyable[0]!);
        continue;
      }
      shoveOut(g.store, g.code);
      g.store.nextHand(g.code);
    }
  }
  throw new Error("no seed found");
}

describe("the chip leader is kicked while the night waits for a rebuy (CLB-119)", () => {
  test("the last rebuy left ends the night with the rebuyer as the winner", () => {
    const { store, code, ids, leader, rebuyable } = waitingWithLeader(1);
    const bob = rebuyable[0]!;
    const alice = ids.find((id) => id !== leader && id !== bob)!;
    const rebuysBefore = store.getRoom(code)!.rebuys;
    expect(rebuysBefore).toContain(alice);
    expect(rebuysBefore).not.toContain(bob);

    expect(store.kickPlayer(code, leader).gameOver).toBeNull();
    const kicked = store.getRoom(code)!;
    expect(kicked.phase).toBe("playing");
    expect(kicked.waitingForRebuy).toBe(true);
    expect(kicked.rebuyable).toEqual([bob]);

    const outcome = store.rebuy(code, bob);
    expect(outcome.dealt).toBe(false);
    expect(outcome.gameOver).toBeDefined();
    expect(outcome.gameOver!.reason).toBe("winner");
    expect(outcome.gameOver!.winner).toBe(bob);
    const over = store.getRoom(code)!;
    expect(over.phase).toBe("over");
    expect(over.gameOver).toEqual(outcome.gameOver);
    expect(over.waitingForRebuy).toBe(false);
    expect(over.turn).toBeNull();
    // Bob is first with his rebuy; the kicked leader's chips left with them.
    expect(outcome.gameOver!.standings[0]).toMatchObject({ playerId: bob, chips: 100 });
    expect(outcome.gameOver!.standings.find((s) => s.playerId === leader)!.chips).toBe(300 + 100 * rebuysBefore.length);
    expectRoomError(() => store.rebuy(code, bob), "GAME_OVER");
    expectRoomError(() => store.nextHand(code), "GAME_OVER");
  });

  test("with two rebuys left, the first keeps the night waiting and the second deals the next hand", () => {
    const { store, code, leader, rebuyable } = waitingWithLeader(2);
    store.kickPlayer(code, leader);
    const [first, second] = rebuyable as [string, string];

    expect(store.rebuy(code, first)).toEqual({ dealt: false });
    const waiting = store.getRoom(code)!;
    expect(waiting.phase).toBe("playing");
    expect(waiting.waitingForRebuy).toBe(true);
    expect(waiting.rebuyable).toEqual([second]);

    expect(store.rebuy(code, second)).toEqual({ dealt: true });
    const dealt = store.getRoom(code)!;
    expect(dealt.waitingForRebuy).toBe(false);
    expect(dealt.hand!.hand.players.map((p) => p.id).sort()).toEqual([first, second].sort());
  });
});

/**
 * Three players; the night ends up waiting for a rebuy with one leader and both others busted, neither
 * rebought yet. `sameHand`: both busted in hand 1. Otherwise one busted in hand 1 (sitting out hand 2)
 * and the other in hand 2.
 */
function bothBustedWaiting(sameHand: boolean) {
  for (let seed = 1; seed < 500; seed++) {
    const g = started(3, seed);
    shoveOut(g.store, g.code);
    const firstOut = g.store.getRoom(g.code)!.hand!.hand.players.filter((p) => p.stack === 0).map((p) => p.id);
    if (firstOut.length !== (sameHand ? 2 : 1)) continue;
    let o = g.store.nextHand(g.code);
    if (!sameHand) {
      if (o.waitingForRebuy) continue;
      shoveOut(g.store, g.code);
      o = g.store.nextHand(g.code);
    }
    const r = g.store.getRoom(g.code)!;
    if (!o.waitingForRebuy || r.busted.length !== 2 || r.rebuyable.length !== 2) continue;
    const leader = r.table!.seats.find((s) => s !== null && s.stack > 0)!.id;
    const laterOut = r.busted.find((id) => !firstOut.includes(id));
    return { ...g, leader, earlier: sameHand ? null : firstOut[0]!, later: laterOut ?? null, busted: [...r.busted] };
  }
  throw new Error("no seed found");
}

describe("views after a rebuy while the night waits for one (CLB-120)", () => {
  test("a player who busted in the finished hand and rebuys shows their new stack, not all-in for 0", () => {
    const { store, code, ids, leader, busted } = bothBustedWaiting(true);
    const [alice, bob] = busted as [string, string];
    // The ticket's steps: the chip leader is kicked, then Alice rebuys while Bob can still rebuy.
    store.kickPlayer(code, leader);
    expect(store.rebuy(code, alice)).toEqual({ dealt: false });
    const room = store.getRoom(code)!;
    expect(room.waitingForRebuy).toBe(true);
    expect(room.table!.seats.find((s) => s?.id === alice)!.stack).toBe(100);

    const tv = tableView(room, everyone(ids))!;
    const pv = playerView(room, alice, everyone(ids))!;
    expect(pv).toMatchObject({ busted: false, canRebuy: false, rebuyPending: false });
    for (const players of [tv.players, pv.table.players]) {
      expect(players.find((p) => p.id === alice)).toMatchObject({ stack: 100, bet: 0, status: "active" });
      // Bob hasn't rebought: still 0 chips, as he lost them in the finished hand.
      expect(players.find((p) => p.id === bob)).toMatchObject({ stack: 0, status: "allIn" });
    }
  });

  test("a player who busted in an earlier hand and rebuys is no longer shown out", () => {
    const { store, code, ids, leader, earlier, later } = bothBustedWaiting(false);
    const before = tableView(store.getRoom(code)!, everyone(ids))!;
    expect(before.players.find((p) => p.id === earlier)).toMatchObject({ stack: 0, status: "out" });

    store.kickPlayer(code, leader);
    expect(store.rebuy(code, earlier!)).toEqual({ dealt: false });
    const room = store.getRoom(code)!;
    expect(room.waitingForRebuy).toBe(true);

    const tv = tableView(room, everyone(ids))!;
    const pv = playerView(room, later!, everyone(ids))!;
    for (const players of [tv.players, pv.table.players]) {
      expect(players.find((p) => p.id === earlier)).toMatchObject({ stack: 100, bet: 0, status: "active" });
      expect(players.find((p) => p.id === later)).toMatchObject({ stack: 0, status: "allIn" });
    }
  });

  test("every seat's stack matches the table while waiting", () => {
    const { store, code, ids } = bothBustedWaiting(false);
    const room = store.getRoom(code)!;
    const tv = tableView(room, everyone(ids))!;
    for (const s of room.table!.seats) if (s) expect(tv.players.find((p) => p.id === s.id)!.stack).toBe(s.stack);
  });
});

describe("a finished night never waits for a rebuy (CLB-123)", () => {
  test("the host ending the night mid run-out, with the loser's rebuy unused, leaves waitingForRebuy false", () => {
    const { store, code, ids } = started(2, 4, 1000);
    const toAct = () => {
      const h = store.getRoom(code)!.hand!.hand;
      return h.players.find((p) => p.seat === h.toAct)!.id;
    };
    store.act(code, toAct(), { type: "allIn" });
    store.act(code, toAct(), { type: "call" });
    const mid = store.getRoom(code)!;
    expect(mid.runOutBoard).not.toBeNull();
    // One player wins every chip and the loser still has their rebuy.
    expect(mid.hand!.hand.players.map((p) => p.stack).sort((a, b) => a - b)).toEqual([0, 2000]);
    expect(mid.rebuys).toEqual([]);

    const over = store.endNight(code);
    expect(over.reason).toBe("hostEnded");
    const room = store.getRoom(code)!;
    expect(room.phase).toBe("over");
    expect(room.waitingForRebuy).toBe(false);
    expect(tableView(room, everyone(ids))!.waitingForRebuy).toBe(false);
    for (const id of ids) expect(playerView(room, id, everyone(ids))!.table.waitingForRebuy).toBe(false);
  });

  test("a waiting rebuy that wins the night after the chip leader is kicked mid-hand leaves waitingForRebuy false", () => {
    for (let seed = 1; seed < 200; seed++) {
      const { store, code, ids } = started(3, seed);
      shoveOut(store, code);
      store.nextHand(code);
      const first = store.getRoom(code)!;
      if (!first.waitingForRebuy || first.rebuyable.length !== 2) continue;
      const [rebuyer, spectator] = first.rebuyable as [string, string];
      expect(store.rebuy(code, rebuyer)).toEqual({ dealt: true });
      shoveOut(store, code);
      const hand2 = store.getRoom(code)!.hand!.hand;
      // The chip leader wins every chip from the rebuyer.
      const winner = hand2.players.find((p) => p.stack === 400);
      if (!winner || winner.id === rebuyer) continue;
      // The spectator's rebuy waits for the hand to be settled; the chip leader is kicked before then.
      expect(store.rebuy(code, spectator)).toEqual({ dealt: false });
      expect(store.kickPlayer(code, winner.id).gameOver).toBeNull();
      const outcome = store.nextHand(code);
      expect(outcome.gameOver).not.toBeNull();
      expect(outcome.gameOver!.winner).toBe(spectator);
      const room = store.getRoom(code)!;
      expect(room.phase).toBe("over");
      expect(room.waitingForRebuy).toBe(false);
      const left = ids.filter((id) => id !== winner.id);
      expect(tableView(room, everyone(left))!.waitingForRebuy).toBe(false);
      return;
    }
    throw new Error("no seed found");
  });
});

describe("a finished night has no pending rebuys (CLB-125)", () => {
  test("the host ending the night mid-hand drops a rebuy sent during that hand", () => {
    const { store, code, ids, out } = afterFirstHandBusts(3, 1);
    const busted = out[0]!;
    expect(store.nextHand(code).gameOver).toBeNull();
    const hand2 = store.getRoom(code)!;
    expect(hand2.hand!.result).toBeNull();

    // The rebuy is sent during hand 2, so it waits for that hand to be settled.
    expect(store.rebuy(code, busted)).toEqual({ dealt: false });
    expect(store.getRoom(code)!.pendingRebuys).toEqual([busted]);

    const over = store.endNight(code);
    expect(over.reason).toBe("hostEnded");
    const room = store.getRoom(code)!;
    expect(room.phase).toBe("over");
    expect(room.pendingRebuys).toEqual([]);
    // What a reconnecting phone is sent: no pending rebuy once the night is over.
    expect(playerView(room, busted, everyone(ids))!.rebuyPending).toBe(false);
    for (const id of ids) expect(playerView(room, id, everyone(ids))!.rebuyPending).toBe(false);
  });
});

describe("a night halted after an error (CLB-126)", () => {
  test("is no longer waiting for a rebuy, and tells nobody it is", () => {
    const { store, code, ids, out } = afterFirstHandBusts(2, 1);
    store.nextHand(code);
    expect(store.getRoom(code)!.waitingForRebuy).toBe(true);
    store.haltAfterError(code);
    const room = store.getRoom(code)!;
    expect(room.phase).toBe("over");
    expect(room.waitingForRebuy).toBe(false);
    expect(tableView(room, everyone(ids))!.waitingForRebuy).toBe(false);
    for (const id of ids) expect(playerView(room, id, everyone(ids))!.table.waitingForRebuy).toBe(false);
    expectRoomError(() => store.rebuy(code, out[0]!), "GAME_OVER");
  });
});

describe("a night halted after an error drops pending rebuys (CLB-127)", () => {
  test("a rebuy sent mid-hand is no longer pending, and no phone reports one", () => {
    const { store, code, ids, out } = afterFirstHandBusts(3, 1);
    const busted = out[0]!;
    expect(store.nextHand(code).gameOver).toBeNull();
    expect(store.getRoom(code)!.hand!.result).toBeNull();
    expect(store.rebuy(code, busted)).toEqual({ dealt: false });
    expect(store.getRoom(code)!.pendingRebuys).toEqual([busted]);
    expect(playerView(store.getRoom(code)!, busted, everyone(ids))!.rebuyPending).toBe(true);

    store.haltAfterError(code);
    const room = store.getRoom(code)!;
    expect(room.phase).toBe("over");
    expect(room.waitingForRebuy).toBe(false);
    expect(room.pendingRebuys).toEqual([]);
    for (const id of ids) expect(playerView(room, id, everyone(ids))!.rebuyPending).toBe(false);
  });
});
