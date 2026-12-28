// The turn timer's state in the room store (CLB-60): turn clocks, the auto check-or-fold, and late
// actions. The store never waits: the caller says when time is up, and the clock here is a fake.
import { describe, expect, test } from "vitest";
import { legalActions, seededRandomInt } from "@clubhouse/engine";
import { RoomError, RoomStore } from "./rooms";
import { tableView } from "./views";

function setup(nicknames: string[], turnTimerSeconds?: number) {
  let now = 1_000_000;
  const store = new RoomStore({ shuffleRandomInt: seededRandomInt(11), now: () => now });
  const code = store.createRoom();
  const ids = nicknames.map((n) => store.joinRoom(code, n).playerId);
  if (turnTimerSeconds !== undefined) store.updateSettings(code, { turnTimerSeconds });
  store.startGame(code);
  const room = () => store.getRoom(code)!;
  const toAct = () => {
    const h = room().hand!.hand;
    return h.players.find((p) => p.seat === h.toAct)!.id;
  };
  const statusOf = (id: string) => room().hand!.hand.players.find((p) => p.id === id)!.status;
  const tick = (ms: number) => {
    now += ms;
  };
  return { store, code, ids, room, toAct, statusOf, tick, now: () => now };
}

const reasonOf = (f: () => unknown): string | undefined => {
  try {
    f();
  } catch (e) {
    if (e instanceof RoomError) return e.reason;
    throw e;
  }
  return undefined;
};

describe("turn clock", () => {
  test("the table view says how long a whole turn lasts, so screens can draw the time left as a bar (CLB-111)", () => {
    const { room, tick } = setup(["Ada", "Bob", "Cy"], 15);
    const everyone = new Set(room().players.map((p) => p.id));
    expect(tableView(room(), everyone)!.turnMs).toBe(15_000);
    tick(4_000);
    // The whole turn's length stays the same while the time left runs down.
    expect(tableView(room(), everyone)!.turnMs).toBe(15_000);
  });

  test("starts for the first player to act, with the host's timer length", () => {
    const { room, toAct, now } = setup(["Ada", "Bob", "Cy"], 15);
    expect(room().turn).toEqual({ id: expect.any(Number), playerId: toAct(), endsAt: now() + 15_000 });
  });

  test("defaults to 30 seconds", () => {
    const { room, now } = setup(["Ada", "Bob"]);
    expect(room().turn!.endsAt).toBe(now() + 30_000);
  });

  test("every action starts a new turn with the full time, read from the clock at that moment", () => {
    const { store, code, room, toAct, tick, now } = setup(["Ada", "Bob", "Cy"]);
    const first = room().turn!;
    tick(12_000);
    expect(store.act(code, toAct(), { type: "call" }).ok).toBe(true);
    const second = room().turn!;
    expect(second.id).toBeGreaterThan(first.id);
    expect(second.playerId).toBe(toAct());
    expect(second.endsAt).toBe(now() + 30_000);
  });

  test("a rejected action doesn't touch the clock", () => {
    const { store, code, ids, room, toAct } = setup(["Ada", "Bob", "Cy"]);
    const before = room().turn;
    const notMe = ids.find((id) => id !== toAct())!;
    expect(store.act(code, notMe, { type: "fold" }).ok).toBe(false);
    expect(room().turn).toEqual(before);
  });

  test("is null once the hand is over, and back for the next hand", () => {
    const { store, code, room, toAct } = setup(["Ada", "Bob"]);
    const before = room().turn!.id;
    store.act(code, toAct(), { type: "fold" });
    expect(room().hand!.result).not.toBeNull();
    expect(room().turn).toBeNull();
    store.nextHand(code);
    expect(room().turn!.playerId).toBe(toAct());
    expect(room().turn!.id).toBeGreaterThan(before);
  });

  test("is null after the host ends the night", () => {
    const { store, code, room } = setup(["Ada", "Bob"]);
    store.endNight(code);
    expect(room().turn).toBeNull();
  });
});

describe("timeOut", () => {
  test("folds for the player when checking isn't legal", () => {
    const { store, code, room, toAct, statusOf } = setup(["Ada", "Bob", "Cy"]);
    const slow = toAct();
    expect(legalActions(room().hand!.hand).some((a) => a.type === "check")).toBe(false);
    const outcome = store.timeOut(code, room().turn!.id);
    expect(outcome?.ok).toBe(true);
    expect(statusOf(slow)).toBe("folded");
    expect(toAct()).not.toBe(slow);
  });

  test("checks for the player when checking is legal", () => {
    const { store, code, room, toAct, statusOf } = setup(["Ada", "Bob"]);
    // Heads-up: the small blind calls, so the big blind may check.
    store.act(code, toAct(), { type: "call" });
    const bb = toAct();
    expect(legalActions(room().hand!.hand).some((a) => a.type === "check")).toBe(true);
    const chipsBefore = room().hand!.hand.players.find((p) => p.id === bb)!.stack;
    expect(store.timeOut(code, room().turn!.id)?.ok).toBe(true);
    expect(statusOf(bb)).toBe("active");
    expect(room().hand!.hand.street).toBe("flop");
    expect(room().hand!.hand.players.find((p) => p.id === bb)!.stack).toBe(chipsBefore);
  });

  test("does nothing for a turn that has already ended", () => {
    const { store, code, room, toAct } = setup(["Ada", "Bob", "Cy"]);
    const old = room().turn!.id;
    store.act(code, toAct(), { type: "call" });
    const before = room();
    expect(store.timeOut(code, old)).toBeNull();
    expect(room().hand).toBe(before.hand);
    expect(room().turn).toEqual(before.turn);
  });

  test("does nothing once the night is over, or for an unknown room", () => {
    const { store, code, room } = setup(["Ada", "Bob"]);
    const id = room().turn!.id;
    store.endNight(code);
    expect(store.timeOut(code, id)).toBeNull();
    expect(store.timeOut("ZZZZ", id)).toBeNull();
    expect(store.timeOut(undefined, id)).toBeNull();
  });

  test("ends the hand when the timed-out fold leaves one player", () => {
    const { store, code, room } = setup(["Ada", "Bob"]);
    expect(store.timeOut(code, room().turn!.id)?.ok).toBe(true);
    expect(room().hand!.endedBy).toBe("fold");
    expect(room().turn).toBeNull();
  });
});

describe("late actions", () => {
  test("after the timer folded for a player, their action is rejected and changes nothing", () => {
    const { store, code, room, toAct } = setup(["Ada", "Bob", "Cy"]);
    const slow = toAct();
    store.timeOut(code, room().turn!.id);
    const before = room();
    const late = store.act(code, slow, { type: "call" });
    expect(late.ok).toBe(false);
    expect(room().hand).toBe(before.hand);
  });

  test("an action sent for an ended turn is rejected even when the same player is acting again", () => {
    const { store, code, room, toAct } = setup(["Ada", "Bob"]);
    store.act(code, toAct(), { type: "call" });
    const bb = toAct();
    const oldTurn = room().turn!.id;
    store.timeOut(code, oldTurn); // checks preflop; heads-up the big blind is first on the flop
    expect(room().hand!.hand.street).toBe("flop");
    expect(toAct()).toBe(bb);
    const before = room();
    expect(reasonOf(() => store.act(code, bb, { type: "check" }, oldTurn))).toBe("TURN_OVER");
    expect(room().hand).toBe(before.hand);
    expect(room().turn).toEqual(before.turn);
    // With the current turn's id it goes through.
    expect(store.act(code, bb, { type: "check" }, room().turn!.id).ok).toBe(true);
  });
});

describe("timeout fallbacks (CLB-82)", () => {
  test("foldTimedOut folds the timed-out player even when they could check", () => {
    const { store, code, room, toAct, statusOf } = setup(["Ada", "Bob"]);
    // Heads-up: the small blind calls, then the big blind could check.
    store.act(code, toAct(), { type: "call" });
    const bb = toAct();
    expect(legalActions(room().hand!.hand).some((a) => a.type === "check")).toBe(true);
    const outcome = store.foldTimedOut(code, room().turn!.id);
    expect(outcome?.ok).toBe(true);
    expect(statusOf(bb)).toBe("folded");
  });

  test("foldTimedOut moves the turn on with a fresh clock", () => {
    const { store, code, room, toAct, statusOf, tick, now } = setup(["Ada", "Bob", "Cy"]);
    const slow = toAct();
    const turn = room().turn!;
    tick(30_000);
    expect(store.foldTimedOut(code, turn.id)?.ok).toBe(true);
    expect(statusOf(slow)).toBe("folded");
    expect(room().turn!.id).toBeGreaterThan(turn.id);
    expect(room().turn!.playerId).toBe(toAct());
    expect(room().turn!.endsAt).toBe(now() + 30_000);
  });

  test("foldTimedOut does nothing for a turn that already ended, or while paused", () => {
    const { store, code, room, toAct } = setup(["Ada", "Bob", "Cy"]);
    const old = room().turn!.id;
    store.act(code, toAct(), { type: "call" });
    const before = room().hand;
    expect(store.foldTimedOut(code, old)).toBeNull();
    expect(room().hand).toBe(before);
    store.pause(code);
    expect(store.foldTimedOut(code, room().turn!.id)).toBeNull();
    expect(room().hand).toBe(before);
    expect(store.foldTimedOut("ZZZZ", 1)).toBeNull();
  });

  test("haltAfterError marks the night over with no turn, and changes no chips", () => {
    const { store, code, room } = setup(["Ada", "Bob", "Cy"]);
    const table = room().table;
    store.haltAfterError(code);
    expect(room().phase).toBe("over");
    expect(room().turn).toBeNull();
    expect(room().table).toBe(table);
    expect(reasonOf(() => store.act(code, "x", { type: "fold" }))).toBe("GAME_OVER");
    expect(() => store.haltAfterError("ZZZZ")).not.toThrow();
  });
});
