// Hand after hand until one player has all the chips, and the host ending the night (CLB-58).
// Plays whole games through the room store with the engine deciding everything.
import { describe, expect, test } from "vitest";
import { legalActions, seededRandomInt, type Action, type LegalAction, type Table } from "@clubhouse/engine";
import { finalStandings, RoomError, RoomStore } from "./rooms";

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

/** A legal action picked with `rand`, leaning towards all-ins so games end quickly. */
function pick(legal: readonly LegalAction[], rand: (n: number) => number): Action {
  const a = legal[rand(legal.length)]!;
  const allIn = legal.find((x) => x.type === "allIn");
  if (allIn && rand(3) === 0) return { type: "allIn" };
  switch (a.type) {
    case "bet":
    case "raise":
      return { type: a.type, amount: a.min + rand(a.max - a.min + 1) };
    default:
      return { type: a.type };
  }
}

/** Reveal the rest of an all-in run-out (CLB-117), as the server's timer does street by street. */
const finishRunOut = (store: RoomStore, code: string): void => {
  while (store.advanceRunOut(code)?.done === false);
};

/** Play the room's current hand to the end with random legal actions, and run out its board. */
function playOut(store: RoomStore, code: string, rand: (n: number) => number): void {
  for (let guard = 0; guard < 1000; guard++) {
    const live = store.getRoom(code)!.hand!;
    if (live.result !== null) return finishRunOut(store, code);
    const h = live.hand;
    const actor = h.players.find((p) => p.seat === h.toAct)!;
    const r = store.act(code, actor.id, pick(legalActions(h), rand));
    expect(r.ok).toBe(true);
  }
  throw new Error("hand did not end");
}

describe("hand after hand (CLB-58)", () => {
  test.each([
    [2, 1],
    [3, 2],
    [5, 3],
    [8, 4],
  ])("%i players play to a winner, each rebuying once; chips change only by the rebuys", (n, seed) => {
    const { store, code, ids } = started(n, seed);
    const rand = seededRandomInt(seed + 100);
    const startTotal = n * 100;
    const out = new Set<string>();
    const rebought = new Set<string>();
    let hands = 0;
    for (;;) {
      const room = store.getRoom(code)!;
      expect(room.phase).toBe("playing");
      const rebuys = room.rebuys.length;
      // The table the hand starts from holds every chip plus the rebuys (summed before startHand).
      expect(total(room.table!)).toBe(startTotal + rebuys * 100);
      // Busted players are not dealt in.
      const dealt = room.hand!.hand.players.map((p) => p.id);
      for (const id of out) expect(dealt).not.toContain(id);
      expect(dealt).toEqual(room.table!.seats.filter((s) => s && s.stack > 0).map((s) => s!.id));

      playOut(store, code, rand);
      hands++;
      const outcome = store.nextHand(code);
      const after = store.getRoom(code)!;
      // Rebuys that were waiting for the hand to end are applied now: those players are back in.
      for (const id of after.rebuys) if (!rebought.has(id)) (rebought.add(id), out.delete(id));
      // ...and the table nextHand returns still holds every chip.
      expect(total(after.table!)).toBe(startTotal + after.rebuys.length * 100);
      for (const id of outcome.knockedOut) {
        expect(out.has(id)).toBe(false);
        expect(after.table!.seats.find((s) => s?.id === id)!.stack).toBe(0);
        out.add(id);
      }
      if (outcome.waitingForRebuy) {
        // One player has every chip, but busted players can still rebuy: the night waits for them.
        expect(after.phase).toBe("playing");
        expect(after.hand!.number).toBe(hands);
        expect(after.rebuyable.length).toBeGreaterThan(0);
        const [first, ...rest] = after.rebuyable;
        // The first rebuy deals the next hand straight away; the others are dealt in from the hand after.
        expect(store.rebuy(code, first!)).toEqual({ dealt: true });
        for (const id of rest) expect(store.rebuy(code, id)).toEqual({ dealt: false });
        out.delete(first!);
        rebought.add(first!);
        expect(store.getRoom(code)!.hand!.number).toBe(hands + 1);
      }
      if (outcome.gameOver) {
        const over = outcome.gameOver;
        expect(after.phase).toBe("over");
        expect(after.gameOver).toEqual(over);
        expect(over.reason).toBe("winner");
        expect(over.standings.map((s) => s.place)).toEqual(ids.map((_, i) => i + 1));
        expect(new Set(over.standings.map((s) => s.playerId))).toEqual(new Set(ids));
        expect(over.standings[0]).toMatchObject({ playerId: over.winner, chips: startTotal + after.rebuys.length * 100 });
        expect(over.standings.slice(1).every((s) => s.chips === 0)).toBe(true);
        expect(out.size).toBe(n - 1);
        // The game ends only once nobody can rebuy: everyone else used theirs.
        for (const id of ids) if (id !== over.winner) expect(after.rebuys).toContain(id);
        expect(after.rebuyable).toEqual([]);
        break;
      }
      expect(store.getRoom(code)!.hand!.number).toBe(hands + 1);
      expect(hands).toBeLessThan(2000);
    }
    // No more hands start once the game is over.
    expectRoomError(() => store.nextHand(code), "GAME_OVER");
    expectRoomError(() => store.act(code, ids[0]!, { type: "fold" }), "GAME_OVER");
    expectRoomError(() => store.endNight(code), "GAME_OVER");
    expectRoomError(() => store.startGame(code), "GAME_OVER");
    expectRoomError(() => store.joinRoom(code, "Late"), "GAME_OVER");
    expectRoomError(() => store.updateSettings(code, { startingStack: 500 }), "GAME_OVER");
  });

  test("the button moves on every hand", () => {
    const { store, code } = started(3, 7, 1000);
    const buttons: number[] = [];
    for (let i = 0; i < 4; i++) {
      const live = store.getRoom(code)!.hand!;
      buttons.push(live.hand.button);
      const actor = live.hand.players.find((p) => p.seat === live.hand.toAct)!;
      store.act(code, actor.id, { type: "fold" });
      const h2 = store.getRoom(code)!.hand!.hand;
      if (h2.stage === "betting") store.act(code, h2.players.find((p) => p.seat === h2.toAct)!.id, { type: "fold" });
      expect(store.nextHand(code).gameOver).toBeNull();
    }
    expect(buttons).toEqual([0, 1, 2, 0]);
  });

  test("a busted player is skipped by the button and not dealt in", () => {
    // Look for a 3-player game where one player busts and two play on (a few seeds are enough).
    for (let seed = 1; seed < 50; seed++) {
      const { store, code, ids } = started(3, seed);
      const rand = seededRandomInt(seed + 1000);
      for (let guard = 0; guard < 500; guard++) {
        playOut(store, code, rand);
        const outcome = store.nextHand(code);
        if (outcome.gameOver) break;
        if (outcome.knockedOut.length === 1) {
          const busted = outcome.knockedOut[0]!;
          const hand = store.getRoom(code)!.hand!.hand;
          expect(hand.players.map((p) => p.id)).not.toContain(busted);
          expect(hand.players).toHaveLength(2);
          expect(hand.button).not.toBe(ids.indexOf(busted));
          return;
        }
      }
    }
    throw new Error("no game had a single bust");
  });

  test("moving on before the hand is over throws and changes nothing", () => {
    const { store, code } = started(2, 1);
    const before = store.getRoom(code)!;
    expect(() => store.nextHand(code)).toThrow();
    expect(store.getRoom(code)!.hand).toBe(before.hand);
    expect(store.getRoom(code)!.table).toBe(before.table);
  });

  test("moving on is rejected before the game starts", () => {
    const store = new RoomStore();
    const code = store.createRoom();
    expectRoomError(() => store.nextHand(code), "NO_GAME");
    expectRoomError(() => store.nextHand("ZZZZ"), "ROOM_NOT_FOUND");
  });
});

describe("the host ends the night (CLB-58)", () => {
  test("mid-hand: the hand is called off and everyone keeps the chips they started it with", () => {
    const { store, code, ids } = started(3, 1, 1000);
    const live = store.getRoom(code)!.hand!;
    const actor = live.hand.players.find((p) => p.seat === live.hand.toAct)!;
    store.act(code, actor.id, { type: "call" });
    const over = store.endNight(code);
    expect(over.reason).toBe("hostEnded");
    expect(over.winner).toBeNull();
    expect(over.standings.map((s) => s.chips)).toEqual([1000, 1000, 1000]);
    expect(over.standings.map((s) => s.playerId)).toEqual(ids);
    expect(store.getRoom(code)!.phase).toBe("over");
    expectRoomError(() => store.act(code, ids[0]!, { type: "fold" }), "GAME_OVER");
  });

  test("between hands: the finished hand's payouts count", () => {
    const { store, code } = started(2, 1, 1000);
    const live = store.getRoom(code)!.hand!;
    const actor = live.hand.players.find((p) => p.seat === live.hand.toAct)!;
    store.act(code, actor.id, { type: "fold" });
    const over = store.endNight(code);
    expect(over.reason).toBe("hostEnded");
    expect(over.standings.map((s) => s.chips).reduce((a, b) => a + b)).toBe(2000);
    // The folder lost their blind.
    expect(over.standings[1]).toMatchObject({ playerId: actor.id, place: 2 });
    expect(over.standings[1]!.chips).toBeLessThan(1000);
  });

  test("in the lobby: everyone is ranked at the starting stack in join order", () => {
    const store = new RoomStore();
    const code = store.createRoom();
    const a = store.joinRoom(code, "Ada").playerId;
    const b = store.joinRoom(code, "Bob").playerId;
    const over = store.endNight(code);
    expect(over.standings).toEqual([
      { place: 1, playerId: a, nickname: "Ada", chips: 1000, kicked: false },
      { place: 2, playerId: b, nickname: "Bob", chips: 1000, kicked: false },
    ]);
    expectRoomError(() => store.startGame(code), "GAME_OVER");
  });
});

describe("final standings", () => {
  const room = { players: ["a", "b", "c", "d"].map((id) => ({ id, nickname: id.toUpperCase(), token: "t" })) };
  const table = (stacks: number[]): Table => ({ seats: stacks.map((stack, i) => ({ id: "abcd"[i]!, stack })), button: 0 });

  test("most chips first, then the most recent bust", () => {
    const busts = [
      { id: "b", handNumber: 3, startingStack: 50 },
      { id: "d", handNumber: 9, startingStack: 10 },
      { id: "a", handNumber: 12, startingStack: 5 },
    ];
    const s = finalStandings(room, table([0, 0, 400, 0]), busts);
    expect(s.map((x) => x.playerId)).toEqual(["c", "a", "d", "b"]);
    expect(s.map((x) => x.place)).toEqual([1, 2, 3, 4]);
    expect(s[0]).toEqual({ place: 1, playerId: "c", nickname: "C", chips: 400, kicked: false });
  });

  test("players busted in the same hand: the one who started it with more chips ranks higher", () => {
    const busts = [
      { id: "a", handNumber: 4, startingStack: 30 },
      { id: "b", handNumber: 4, startingStack: 90 },
      { id: "d", handNumber: 4, startingStack: 30 },
    ];
    const s = finalStandings(room, table([0, 0, 400, 0]), busts);
    expect(s.map((x) => x.playerId)).toEqual(["c", "b", "a", "d"]);
  });

  test("players with chips are ranked by chips, then seat order", () => {
    const s = finalStandings(room, table([100, 300, 100, 0]), [{ id: "d", handNumber: 1, startingStack: 10 }]);
    expect(s.map((x) => x.playerId)).toEqual(["b", "a", "c", "d"]);
  });
});
