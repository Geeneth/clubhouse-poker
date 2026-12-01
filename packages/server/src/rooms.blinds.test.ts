// The blind schedule in the room store (CLB-61). The store reads the clock (Date.now by default),
// which vitest's fake timers control, so the tests move time by hand.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { MAX_TABLE_CHIPS, seededRandomInt } from "@clubhouse/engine";
import { MAX_STARTING_STACK, RoomStore, type BlindSpeed } from "./rooms";

const MIN = 60_000;
const START = Date.UTC(2026, 10, 30, 20, 0, 0);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.useRealTimers();
});

function started(blindSpeed: BlindSpeed, nicknames = ["Ada", "Bob"], startingStack = 1000) {
  // No `now` option: the store uses Date.now, which the fake timers control.
  const store = new RoomStore({ shuffleRandomInt: seededRandomInt(3) });
  const code = store.createRoom();
  store.updateSettings(code, { blindSpeed, startingStack });
  for (const n of nicknames) store.joinRoom(code, n);
  store.startGame(code);
  const room = () => store.getRoom(code)!;
  const toAct = () => {
    const h = room().hand!.hand;
    return h.players.find((p) => p.seat === h.toAct)!.id;
  };
  /** The player to act folds; heads-up that ends the hand. */
  const fold = () => expect(store.act(code, toAct(), { type: "fold" }).ok).toBe(true);
  /** Act without ending the hand: call or check. */
  const callOrCheck = () => {
    const ok = store.act(code, toAct(), { type: "call" }).ok || store.act(code, toAct(), { type: "check" }).ok;
    expect(ok).toBe(true);
  };
  const handBlinds = () => room().hand!.hand.blinds;
  return { store, code, room, toAct, fold, callOrCheck, handBlinds };
}

describe("blind schedule in a room", () => {
  test.each([
    ["slow", 20],
    ["normal", 15],
    ["fast", 10],
  ] as const)("%s: the first hand is level 1 and the next level starts %i minutes after the game starts", (speed, minutes) => {
    const { room, handBlinds } = started(speed);
    expect(handBlinds()).toEqual({ small: 5, big: 10 });
    expect(room().startedAt).toBe(START);
    expect(room().blinds).toEqual({ level: 1, small: 5, big: 10, nextLevelAt: START + minutes * MIN });
  });

  test("the lobby has no blind clock", () => {
    const store = new RoomStore();
    const code = store.createRoom();
    expect(store.getRoom(code)!.blinds).toBeNull();
    expect(store.getRoom(code)!.startedAt).toBeNull();
  });

  test("the first level comes from the starting stack: 1% big blind, at least 2, small half rounded down", () => {
    expect(started("normal", ["A", "B"], 250).handBlinds()).toEqual({ small: 1, big: 3 });
    expect(started("normal", ["A", "B"], 100).handBlinds()).toEqual({ small: 1, big: 2 });
    expect(started("normal", ["A", "B"], 1500).handBlinds()).toEqual({ small: 7, big: 15 });
  });

  test("a level that starts between hands applies to the next hand", () => {
    const { store, code, room, fold, handBlinds } = started("fast");
    fold();
    vi.advanceTimersByTime(10 * MIN);
    store.nextHand(code);
    expect(room().hand!.number).toBe(2);
    expect(handBlinds()).toEqual({ small: 10, big: 20 });
    expect(room().blinds).toEqual({ level: 2, small: 10, big: 20, nextLevelAt: START + 20 * MIN });
  });

  test("a hand dealt just before a level starts keeps its blinds", () => {
    const { store, code, room, fold, handBlinds } = started("fast");
    fold();
    vi.advanceTimersByTime(10 * MIN - 1);
    store.nextHand(code);
    expect(handBlinds()).toEqual({ small: 5, big: 10 });
    expect(room().blinds!.level).toBe(1);
  });

  test("a level that starts during a hand never changes that hand; it applies from the next hand", () => {
    const { store, code, room, fold, callOrCheck, handBlinds } = started("normal", ["Ada", "Bob", "Cy"]);
    vi.advanceTimersByTime(14 * MIN);
    callOrCheck();
    vi.advanceTimersByTime(2 * MIN); // the level boundary (15 minutes) passes mid-hand
    callOrCheck();
    callOrCheck();
    expect(room().hand!.result).toBeNull();
    expect(room().hand!.hand.street).toBe("flop");
    expect(handBlinds()).toEqual({ small: 5, big: 10 });
    expect(room().blinds).toEqual({ level: 1, small: 5, big: 10, nextLevelAt: START + 15 * MIN });
    // Finish the hand: everyone but one folds.
    while (room().hand!.result === null) fold();
    expect(handBlinds()).toEqual({ small: 5, big: 10 });
    store.nextHand(code);
    expect(handBlinds()).toEqual({ small: 10, big: 20 });
    expect(room().blinds).toEqual({ level: 2, small: 10, big: 20, nextLevelAt: START + 30 * MIN });
  });

  test("a long hand can skip levels: the next hand gets the level for the time it is dealt", () => {
    const { store, code, room, fold, handBlinds } = started("fast");
    vi.advanceTimersByTime(35 * MIN);
    fold();
    store.nextHand(code);
    expect(handBlinds()).toEqual({ small: 40, big: 80 });
    expect(room().blinds).toEqual({ level: 4, small: 40, big: 80, nextLevelAt: START + 40 * MIN });
  });

  test("blinds keep doubling hand after hand as time passes", () => {
    const { store, code, room, fold } = started("normal");
    const seen: number[] = [];
    for (let i = 0; i < 6; i++) {
      seen.push(room().hand!.hand.blinds.big);
      vi.advanceTimersByTime(15 * MIN);
      fold();
      store.nextHand(code);
    }
    expect(seen).toEqual([10, 20, 40, 80, 160, 320]);
    expect(room().blinds!.level).toBe(7);
  });

  test("blinds never go down, even if the clock goes backwards", () => {
    const { store, code, room, fold, handBlinds } = started("fast");
    vi.advanceTimersByTime(25 * MIN);
    fold();
    store.nextHand(code);
    expect(room().blinds!.level).toBe(3);
    vi.setSystemTime(START - 60 * MIN);
    fold();
    store.nextHand(code);
    expect(handBlinds()).toEqual({ small: 20, big: 40 });
    expect(room().blinds!.level).toBe(3);
  });

  test("blinds stop rising at the cap, and the view has no next level", () => {
    const { store, code, room, fold, handBlinds } = started("fast", ["Ada", "Bob"], MAX_STARTING_STACK);
    fold();
    vi.advanceTimersByTime(24 * 60 * MIN);
    store.nextHand(code);
    const capped = room().blinds!;
    expect(capped.big).toBeLessThanOrEqual(MAX_TABLE_CHIPS);
    expect(capped.big * 2).toBeGreaterThan(MAX_TABLE_CHIPS);
    expect(capped.nextLevelAt).toBeNull();
    expect(handBlinds()).toEqual({ small: capped.small, big: capped.big });
  });
});
