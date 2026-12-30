// Host pause and resume in the room store (CLB-76). The store never waits: time is a fake `now` the
// tests move by hand. The server's timers are tested over WebSockets in pause.server.test.ts.
import { describe, expect, test } from "vitest";
import { legalActions, seededRandomInt } from "@clubhouse/engine";
import { RoomError, RoomStore } from "./rooms";
import { playerView, tableView } from "./views";

const MIN = 60_000;
const START = 1_800_000_000_000;

const reasonOf = (f: () => unknown): string | undefined => {
  try {
    f();
  } catch (e) {
    if (e instanceof RoomError) return e.reason;
    throw e;
  }
  return undefined;
};

/** Reveal the rest of an all-in run-out (CLB-117), as the server's timer does street by street. */
const finishRunOut = (store: RoomStore, code: string): void => {
  while (store.advanceRunOut(code)?.done === false);
};

function started(nicknames = ["Ada", "Bob", "Cy"], seed = 11, startingStack = 1000) {
  let now = START;
  const store = new RoomStore({ shuffleRandomInt: seededRandomInt(seed), now: () => now });
  const code = store.createRoom();
  // Normal speed: blinds double every 15 minutes. 30-second turns.
  store.updateSettings(code, { startingStack, blindSpeed: "normal", turnTimerSeconds: 30 });
  const ids = nicknames.map((n) => store.joinRoom(code, n).playerId);
  store.startGame(code);
  const room = () => store.getRoom(code)!;
  const toAct = () => {
    const h = room().hand!.hand;
    return h.players.find((p) => p.seat === h.toAct)!.id;
  };
  const tick = (ms: number) => {
    now += ms;
  };
  /** Play the current hand to its end: everyone folds to the last player. */
  const foldOut = () => {
    for (let guard = 0; guard < 20 && room().hand!.result === null; guard++) {
      expect(store.act(code, toAct(), { type: "fold" }).ok).toBe(true);
    }
    expect(room().hand!.result).not.toBeNull();
  };
  return { store, code, ids, room, toAct, tick, foldOut, now: () => now };
}

describe("pause (CLB-76)", () => {
  test("freezes the time left on the turn and blind clocks", () => {
    const { store, code, room, tick, now } = started();
    tick(10_000);
    expect(store.pause(code)).toEqual({ turnMsLeft: 20_000, blindMsLeft: 15 * MIN - 10_000 });
    const r = room();
    expect(r.pausedAt).toBe(now());
    expect(r.pausedClocks).toEqual({ turnMsLeft: 20_000, blindMsLeft: 15 * MIN - 10_000 });
    // Time passing while paused doesn't change what's left.
    tick(5 * MIN);
    expect(room().pausedClocks).toEqual({ turnMsLeft: 20_000, blindMsLeft: 15 * MIN - 10_000 });
  });

  test("is not paused when the game starts", () => {
    const { room } = started();
    expect(room().pausedAt).toBeNull();
    expect(room().pausedClocks).toBeNull();
  });

  test("rejects player actions while paused and changes nothing", () => {
    const { store, code, room, toAct } = started();
    store.pause(code);
    const before = room();
    for (const action of [{ type: "fold" }, { type: "call" }, { type: "allIn" }] as const) {
      expect(reasonOf(() => store.act(code, toAct(), action))).toBe("PAUSED");
    }
    expect(reasonOf(() => store.act(code, toAct(), { type: "fold" }, before.turn!.id))).toBe("PAUSED");
    expect(room()).toEqual(before);
  });

  test("the turn timer can't play for anyone while paused", () => {
    const { store, code, room, tick } = started();
    const turn = room().turn!;
    store.pause(code);
    tick(10 * MIN);
    expect(store.timeOut(code, turn.id)).toBeNull();
    expect(room().turn).toEqual(turn);
    expect(room().hand!.hand.players.every((p) => p.status === "active")).toBe(true);
  });

  test("no next hand is dealt while paused", () => {
    const { store, code, room, foldOut } = started();
    foldOut();
    store.pause(code);
    const before = room();
    expect(reasonOf(() => store.nextHand(code))).toBe("PAUSED");
    expect(room()).toEqual(before);
    store.resume(code);
    store.nextHand(code);
    expect(room().hand!.number).toBe(2);
  });

  test("rejects rebuys while paused and changes nothing", () => {
    // Find a seed where an all-in first hand busts someone, so a rebuy would otherwise be allowed.
    for (let seed = 1; seed < 500; seed++) {
      const g = started(["Ada", "Bob", "Cy"], seed, 100);
      for (let guard = 0; guard < 20 && g.room().hand!.result === null; guard++) {
        const h = g.room().hand!.hand;
        const types = legalActions(h).map((a) => a.type);
        g.store.act(g.code, g.toAct(), types.includes("allIn") ? { type: "allIn" } : { type: "call" });
      }
      finishRunOut(g.store, g.code);
      const busted = g.room().rebuyable;
      if (busted.length === 0 || g.room().phase !== "playing") continue;
      g.store.pause(g.code);
      const before = g.room();
      expect(reasonOf(() => g.store.rebuy(g.code, busted[0]!))).toBe("PAUSED");
      expect(g.room()).toEqual(before);
      g.store.resume(g.code);
      expect(g.store.rebuy(g.code, busted[0]!)).toEqual({ dealt: false });
      return;
    }
    throw new Error("no seed found");
  });

  test("pausing twice is rejected and doesn't touch the clocks", () => {
    const { store, code, room, tick } = started();
    tick(5_000);
    store.pause(code);
    const before = room();
    tick(7_000);
    expect(reasonOf(() => store.pause(code))).toBe("ALREADY_PAUSED");
    expect(room()).toEqual(before);
    // Resuming still counts from the first pause.
    store.resume(code);
    expect(room().turn!.endsAt).toBe(START + 7_000 + 30_000);
  });

  test("resuming a game that isn't paused is rejected and doesn't touch the clocks", () => {
    const { store, code, room, tick } = started();
    tick(5_000);
    const before = room();
    expect(reasonOf(() => store.resume(code))).toBe("NOT_PAUSED");
    expect(room()).toEqual(before);
    store.pause(code);
    store.resume(code);
    expect(reasonOf(() => store.resume(code))).toBe("NOT_PAUSED");
  });

  test("is rejected in the lobby and after the night is over", () => {
    const store = new RoomStore();
    const code = store.createRoom();
    store.joinRoom(code, "Ada");
    store.joinRoom(code, "Bob");
    expect(reasonOf(() => store.pause(code))).toBe("NO_GAME");
    expect(reasonOf(() => store.resume(code))).toBe("NOT_PAUSED");
    expect(store.getRoom(code)!.pausedAt).toBeNull();
    store.startGame(code);
    store.endNight(code);
    expect(reasonOf(() => store.pause(code))).toBe("GAME_OVER");
    expect(reasonOf(() => store.resume(code))).toBe("GAME_OVER");
  });

  test("the host can end the night while paused, and the room is no longer paused", () => {
    const { store, code, room } = started();
    store.pause(code);
    expect(store.endNight(code).reason).toBe("hostEnded");
    expect(room().phase).toBe("over");
    expect(room().pausedAt).toBeNull();
  });
});

describe("resume (CLB-76)", () => {
  test("mid-turn: the same turn now ends the time that was left from now", () => {
    const { store, code, room, toAct, tick, now } = started();
    const turn = room().turn!;
    tick(12_000);
    store.pause(code);
    tick(3 * MIN);
    store.resume(code);
    expect(room().pausedAt).toBeNull();
    expect(room().pausedClocks).toBeNull();
    expect(room().turn).toEqual({ id: turn.id, playerId: turn.playerId, endsAt: now() + 18_000 });
    // The same turn id still works for the player's action.
    expect(store.act(code, toAct(), { type: "call" }, turn.id).ok).toBe(true);
  });

  test("mid-turn: the timer plays only once the time that was left has run out after resuming", () => {
    const { store, code, room, tick } = started();
    const turn = room().turn!;
    tick(25_000);
    store.pause(code);
    tick(60_000);
    store.resume(code);
    expect(room().turn!.endsAt).toBe(START + 90_000);
    expect(store.timeOut(code, turn.id)?.ok).toBe(true);
    expect(room().hand!.hand.players.find((p) => p.id === turn.playerId)!.status).toBe("folded");
  });

  test("across a blind level boundary: the level waits for the blind time that was left", () => {
    const { store, code, room, tick, foldOut } = started(["Ada", "Bob"]);
    expect(room().blinds!.level).toBe(1);
    // 14 minutes in, pause with a minute left on level 1, and stay paused well past where level 2 was due.
    tick(14 * MIN);
    expect(store.pause(code).blindMsLeft).toBe(1 * MIN);
    tick(30 * MIN);
    store.resume(code);
    expect(room().blinds!.nextLevelAt).toBe(START + 44 * MIN + 1 * MIN);
    // A hand dealt just before the level is due is still level 1.
    foldOut();
    tick(1 * MIN - 1);
    store.nextHand(code);
    expect(room().blinds!.level).toBe(1);
    expect(room().hand!.hand.blinds).toEqual({ small: 5, big: 10 });
    // Once the minute that was left has passed, the next hand is level 2.
    tick(1);
    foldOut();
    store.nextHand(code);
    expect(room().blinds!.level).toBe(2);
    expect(room().hand!.hand.blinds).toEqual({ small: 10, big: 20 });
  });

  test("pausing more than once adds up every pause", () => {
    const { store, code, room, tick } = started(["Ada", "Bob"]);
    tick(1 * MIN);
    store.pause(code);
    tick(10 * MIN);
    store.resume(code);
    tick(2 * MIN);
    store.pause(code);
    expect(room().pausedClocks!.blindMsLeft).toBe(12 * MIN);
    tick(20 * MIN);
    store.resume(code);
    expect(room().blinds!.nextLevelAt).toBe(START + 33 * MIN + 12 * MIN);
  });

  test("a level that started mid-hand still applies from the next hand after a pause", () => {
    const { store, code, room, tick, foldOut } = started(["Ada", "Bob"]);
    tick(16 * MIN);
    // Level 2 was due during this hand: nothing is left on the blind clock.
    expect(store.pause(code).blindMsLeft).toBe(0);
    tick(5 * MIN);
    store.resume(code);
    foldOut();
    store.nextHand(code);
    expect(room().blinds!.level).toBe(2);
  });
});

describe("views while paused (CLB-76)", () => {
  test("the table view, every player's view and a spectator's view say the game is paused", () => {
    const { store, code, ids, room, toAct, tick } = started();
    const connected = new Set(ids);
    expect(tableView(room(), connected)).toMatchObject({ paused: false, pausedTurnMsLeft: null, pausedBlindMsLeft: null });
    tick(4_000);
    store.pause(code);
    const paused = { paused: true, pausedTurnMsLeft: 26_000, pausedBlindMsLeft: 15 * MIN - 4_000 };
    expect(tableView(room(), connected)).toMatchObject(paused);
    for (const id of ids) {
      const v = playerView(room(), id, connected)!;
      expect(v.table).toMatchObject(paused);
      // The player to act still gets their options while paused (CLB-92); everyone else has none.
      if (id === toAct()) expect(v.legalActions).not.toEqual([]);
      else expect(v.legalActions).toEqual([]);
    }
    store.resume(code);
    expect(tableView(room(), connected)).toMatchObject({ paused: false, pausedTurnMsLeft: null, pausedBlindMsLeft: null });
    expect(playerView(room(), toAct(), connected)!.legalActions).not.toEqual([]);
  });
});
