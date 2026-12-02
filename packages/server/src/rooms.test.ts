import { describe, expect, test } from "vitest";
import { MAX_PLAYER_ID_LENGTH, TableError } from "@clubhouse/engine";
import {
  DEFAULT_SETTINGS,
  MAX_ROOM_CODE_ATTEMPTS,
  MAX_STARTING_STACK,
  ROOM_CODE_ALPHABET,
  RoomError,
  RoomStore,
  type RandomInt,
} from "./rooms";

const expectRoomError = (fn: () => unknown, reason: string) => {
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(RoomError);
  expect((caught as RoomError).reason).toBe(reason);
  expect((caught as RoomError).message.length).toBeGreaterThan(0);
};

/** A RandomInt that returns the given values in order. */
const sequence = (values: number[]): RandomInt => {
  let i = 0;
  return () => values[i++ % values.length]!;
};

const roomWith = (n: number) => {
  const store = new RoomStore();
  const code = store.createRoom();
  for (let i = 0; i < n; i++) store.joinRoom(code, `Player ${i + 1}`);
  return { store, code };
};

describe("creating a room", () => {
  test("returns a 4-letter uppercase code without easily confused letters", () => {
    const store = new RoomStore();
    for (let i = 0; i < 200; i++) {
      const code = store.createRoom();
      expect(code).toMatch(/^[A-Z]{4}$/);
      expect(code).not.toMatch(/[OIL0-9]/);
      for (const ch of code) expect(ROOM_CODE_ALPHABET).toContain(ch);
    }
  });

  test("the alphabet leaves out O, I and L", () => {
    for (const ch of "OIL") expect(ROOM_CODE_ALPHABET).not.toContain(ch);
  });

  test("codes are unique", () => {
    const store = new RoomStore();
    const codes = new Set<string>();
    for (let i = 0; i < 500; i++) codes.add(store.createRoom());
    expect(codes.size).toBe(500);
  });

  test("retries when a new code collides with an existing room", () => {
    // First room AAAA, then the generator offers AAAA again before BBBB.
    const store = new RoomStore({ randomInt: sequence([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1]) });
    expect(store.createRoom()).toBe("AAAA");
    expect(store.createRoom()).toBe("BBBB");
  });

  test("gives up with a clear error if no free code is found", () => {
    const store = new RoomStore({ randomInt: () => 0 });
    store.createRoom();
    expectRoomError(() => store.createRoom(), "ROOM_CODES_EXHAUSTED");
    expect(MAX_ROOM_CODE_ATTEMPTS).toBeGreaterThan(1);
  });

  test("a new room is in the lobby with default settings and no players", () => {
    const store = new RoomStore();
    const room = store.getRoom(store.createRoom())!;
    expect(room.phase).toBe("lobby");
    expect(room.players).toEqual([]);
    expect(room.table).toBeNull();
    expect(room.settings).toEqual(DEFAULT_SETTINGS);
    expect(room.settings.turnTimerSeconds).toBe(30);
    expect(room.settings.blindSpeed).toBe("normal");
  });

  test("the host does not take a seat by creating a room", () => {
    const { store, code } = roomWith(0);
    expect(store.getRoom(code)!.players).toHaveLength(0);
  });
});

describe("joining", () => {
  test("joins by room code with a trimmed nickname", () => {
    const { store, code } = roomWith(0);
    const res = store.joinRoom(code, "  Ada  ");
    expect(res.nickname).toBe("Ada");
    expect(store.getRoom(code)!.players.map((p) => p.nickname)).toEqual(["Ada"]);
  });

  test("the room code is matched ignoring case and surrounding spaces", () => {
    const { store, code } = roomWith(0);
    store.joinRoom(` ${code.toLowerCase()} `, "Ada");
    expect(store.getRoom(code)!.players).toHaveLength(1);
  });

  test("an unknown room code is rejected", () => {
    const store = new RoomStore();
    expectRoomError(() => store.joinRoom("ZZZZ", "Ada"), "ROOM_NOT_FOUND");
    expectRoomError(() => store.joinRoom(42, "Ada"), "ROOM_NOT_FOUND");
  });

  test("nicknames of 1 and 20 characters are accepted", () => {
    const { store, code } = roomWith(0);
    expect(store.joinRoom(code, "A").nickname).toBe("A");
    expect(store.joinRoom(code, "B".repeat(20)).nickname).toBe("B".repeat(20));
    // Length is checked after trimming.
    expect(store.joinRoom(code, `   ${"C".repeat(20)}   `).nickname).toBe("C".repeat(20));
  });

  test("an emoji counts as one character", () => {
    const { store, code } = roomWith(0);
    expect(store.joinRoom(code, "🃏".repeat(20)).nickname).toBe("🃏".repeat(20));
  });

  test("empty, blank, too long and non-string nicknames are rejected", () => {
    const { store, code } = roomWith(0);
    expectRoomError(() => store.joinRoom(code, ""), "INVALID_NICKNAME");
    expectRoomError(() => store.joinRoom(code, "    "), "INVALID_NICKNAME");
    expectRoomError(() => store.joinRoom(code, "D".repeat(21)), "INVALID_NICKNAME");
    expectRoomError(() => store.joinRoom(code, undefined), "INVALID_NICKNAME");
    expectRoomError(() => store.joinRoom(code, 7), "INVALID_NICKNAME");
    expect(store.getRoom(code)!.players).toHaveLength(0);
  });

  test("a nickname already taken in the room, ignoring case, is rejected", () => {
    const { store, code } = roomWith(0);
    store.joinRoom(code, "Ada");
    expectRoomError(() => store.joinRoom(code, "ada"), "NICKNAME_TAKEN");
    expectRoomError(() => store.joinRoom(code, " ADA "), "NICKNAME_TAKEN");
    expect(store.getRoom(code)!.players).toHaveLength(1);
  });

  test("CLB-75: invisible and lookalike nicknames from the playtest are rejected", () => {
    const { store, code } = roomWith(0);
    store.joinRoom(code, "A");
    expectRoomError(() => store.joinRoom(code, "\u0000\u0000"), "INVALID_NICKNAME");
    expectRoomError(() => store.joinRoom(code, "A\u200b"), "INVALID_NICKNAME");
    expectRoomError(() => store.joinRoom(code, "a\nb"), "INVALID_NICKNAME");
    expectRoomError(() => store.joinRoom(code, "\u202Eevil"), "INVALID_NICKNAME");
    expectRoomError(() => store.joinRoom(code, "\uff21"), "NICKNAME_TAKEN");
    expect(store.getRoom(code)!.players.map((p) => p.nickname)).toEqual(["A"]);
  });

  test("CLB-75: a fullwidth name blocks the plain one too, and the stored name is the original", () => {
    const { store, code } = roomWith(0);
    expect(store.joinRoom(code, "\uff21\uff44\uff41").nickname).toBe("\uff21\uff44\uff41");
    expectRoomError(() => store.joinRoom(code, "ada"), "NICKNAME_TAKEN");
  });

  test("CLB-75: family and heart emoji nicknames are accepted", () => {
    const { store, code } = roomWith(0);
    expect(store.joinRoom(code, "👨\u200D👩\u200D👧").nickname).toBe("👨\u200D👩\u200D👧");
    expect(store.joinRoom(code, "❤\uFE0F").nickname).toBe("❤\uFE0F");
    expectRoomError(() => store.joinRoom(code, "❤"), "NICKNAME_TAKEN");
  });

  test("CLB-83: runs of spaces collapse in the stored name, and duplicates use the collapsed form", () => {
    const { store, code } = roomWith(0);
    expect(store.joinRoom(code, "  Ada    Lovelace ").nickname).toBe("Ada Lovelace");
    expect(store.getRoom(code)!.players.map((p) => p.nickname)).toEqual(["Ada Lovelace"]);
    expectRoomError(() => store.joinRoom(code, "Ada Lovelace"), "NICKNAME_TAKEN");
    expectRoomError(() => store.joinRoom(code, "ada  lovelace"), "NICKNAME_TAKEN");
    expectRoomError(() => store.joinRoom(code, "ADA" + " ".repeat(9) + "LOVELACE"), "NICKNAME_TAKEN");
    // The heart with and without its selector is still one name.
    expect(store.joinRoom(code, "Ada  ❤\uFE0F").nickname).toBe("Ada ❤\uFE0F");
    expectRoomError(() => store.joinRoom(code, "ada ❤"), "NICKNAME_TAKEN");
  });

  test("CLB-83: the England, Scotland and Wales flags are names of their own", () => {
    const { store, code } = roomWith(0);
    for (const name of ["🏴󠁧󠁢󠁥󠁮󠁧󠁿", "🏴󠁧󠁢󠁳󠁣󠁴󠁿", "🏴󠁧󠁢󠁷󠁬󠁳󠁿", "\u{1F3F4}"]) expect(store.joinRoom(code, name).nickname).toBe(name);
    expectRoomError(() => store.joinRoom(code, "🏴󠁧󠁢󠁥󠁮󠁧󠁿"), "NICKNAME_TAKEN");
  });

  test("the same nickname is fine in a different room", () => {
    const store = new RoomStore();
    const a = store.createRoom();
    const b = store.createRoom();
    store.joinRoom(a, "Ada");
    expect(store.joinRoom(b, "Ada").nickname).toBe("Ada");
  });

  test("a room holds at most 8 players; a 9th join is rejected", () => {
    const { store, code } = roomWith(8);
    expectRoomError(() => store.joinRoom(code, "Ninth"), "ROOM_FULL");
    expect(store.getRoom(code)!.players).toHaveLength(8);
  });

  test("joining returns a random, unguessable token separate from the player id", () => {
    const { store, code } = roomWith(0);
    const tokens = new Set<string>();
    const ids = new Set<string>();
    for (let i = 0; i < 8; i++) {
      const res = store.joinRoom(code, `P${i}`);
      // 32 random bytes, base64url: 43 characters, 256 bits.
      expect(res.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(res.token).not.toBe(res.playerId);
      expect(res.token).not.toContain(res.playerId);
      expect(res.playerId.length).toBeGreaterThan(0);
      expect(res.playerId.length).toBeLessThanOrEqual(MAX_PLAYER_ID_LENGTH);
      tokens.add(res.token);
      ids.add(res.playerId);
    }
    expect(tokens.size).toBe(8);
    expect(ids.size).toBe(8);
    const room = store.getRoom(code)!;
    expect(new Set(room.players.map((p) => p.token))).toEqual(tokens);
  });
});

describe("settings", () => {
  test("the host can change each setting in the lobby", () => {
    const { store, code } = roomWith(0);
    expect(store.updateSettings(code, { startingStack: 5000 })).toEqual({ ...DEFAULT_SETTINGS, startingStack: 5000 });
    expect(store.updateSettings(code, { blindSpeed: "fast" }).blindSpeed).toBe("fast");
    expect(store.updateSettings(code, { turnTimerSeconds: 45 }).turnTimerSeconds).toBe(45);
    expect(store.getRoom(code)!.settings).toEqual({ startingStack: 5000, blindSpeed: "fast", turnTimerSeconds: 45 });
  });

  test("boundary values are accepted", () => {
    const { store, code } = roomWith(0);
    store.updateSettings(code, { startingStack: 100, turnTimerSeconds: 10, blindSpeed: "slow" });
    store.updateSettings(code, { startingStack: MAX_STARTING_STACK, turnTimerSeconds: 120 });
    expect(store.getRoom(code)!.settings).toEqual({
      startingStack: MAX_STARTING_STACK,
      blindSpeed: "slow",
      turnTimerSeconds: 120,
    });
  });

  test.each([
    ["startingStack", 99],
    ["startingStack", 0],
    ["startingStack", -1000],
    ["startingStack", 1000.5],
    ["startingStack", MAX_STARTING_STACK + 1],
    ["startingStack", Number.NaN],
    ["startingStack", Number.POSITIVE_INFINITY],
    ["startingStack", "1000"],
    ["startingStack", null],
    ["blindSpeed", "turbo"],
    ["blindSpeed", "Normal"],
    ["blindSpeed", 1],
    ["turnTimerSeconds", 9],
    ["turnTimerSeconds", 121],
    ["turnTimerSeconds", 30.5],
    ["turnTimerSeconds", "30"],
    ["unknownSetting", 1],
  ])("rejects %s = %s and changes nothing", (key, value) => {
    const { store, code } = roomWith(0);
    expectRoomError(() => store.updateSettings(code, { [key]: value }), "INVALID_SETTINGS");
    expect(store.getRoom(code)!.settings).toEqual(DEFAULT_SETTINGS);
  });

  test("one invalid value in a batch changes nothing", () => {
    const { store, code } = roomWith(0);
    expectRoomError(() => store.updateSettings(code, { startingStack: 5000, turnTimerSeconds: 5 }), "INVALID_SETTINGS");
    expect(store.getRoom(code)!.settings).toEqual(DEFAULT_SETTINGS);
  });

  test("settings that are not an object are rejected", () => {
    const { store, code } = roomWith(0);
    for (const bad of [null, undefined, 5, "fast", []]) {
      expectRoomError(() => store.updateSettings(code, bad), "INVALID_SETTINGS");
    }
  });

  test("changing a returned settings object does not change the room", () => {
    const { store, code } = roomWith(0);
    const s = store.getRoom(code)!.settings as { startingStack: number };
    s.startingStack = 7;
    expect(store.getRoom(code)!.settings).toEqual(DEFAULT_SETTINGS);
  });
});

describe("starting the game", () => {
  test("needs at least 2 players", () => {
    for (const n of [0, 1]) {
      const { store, code } = roomWith(n);
      expect(() => store.startGame(code)).toThrow(TableError);
      expect(store.getRoom(code)!.phase).toBe("lobby");
      // Still in the lobby, so more players can join.
      store.joinRoom(code, "Late");
    }
  });

  test.each([2, 5, 8])("starts with %i players, each at the starting stack", (n) => {
    const { store, code } = roomWith(n);
    store.updateSettings(code, { startingStack: 2500 });
    const table = store.startGame(code);
    const room = store.getRoom(code)!;
    expect(room.phase).toBe("playing");
    expect(room.table).toEqual(table);
    expect(table.button).toBeNull();
    expect(table.seats).toEqual(room.players.map((p) => ({ id: p.id, stack: 2500 })));
  });

  test("the engine table uses player ids, never tokens", () => {
    const { store, code } = roomWith(3);
    const table = store.startGame(code);
    const tokens = store.getRoom(code)!.players.map((p) => p.token);
    for (const seat of table.seats) expect(tokens).not.toContain(seat!.id);
    expect(JSON.stringify(table)).not.toMatch(new RegExp(tokens.map((t) => t.replace(/[-_]/g, "\\$&")).join("|")));
  });

  test("after starting, joins, setting changes and a second start are rejected", () => {
    const { store, code } = roomWith(2);
    store.startGame(code);
    expectRoomError(() => store.joinRoom(code, "Late"), "GAME_STARTED");
    expectRoomError(() => store.updateSettings(code, { turnTimerSeconds: 60 }), "GAME_STARTED");
    expectRoomError(() => store.startGame(code), "GAME_STARTED");
    const room = store.getRoom(code)!;
    expect(room.players).toHaveLength(2);
    expect(room.settings).toEqual(DEFAULT_SETTINGS);
  });

  test("starting an unknown room is rejected", () => {
    expectRoomError(() => new RoomStore().startGame("ZZZZ"), "ROOM_NOT_FOUND");
  });

  test("rooms are independent", () => {
    const store = new RoomStore();
    const a = store.createRoom();
    const b = store.createRoom();
    store.joinRoom(a, "Ada");
    store.joinRoom(a, "Bo");
    store.startGame(a);
    store.joinRoom(b, "Cy");
    store.updateSettings(b, { blindSpeed: "slow" });
    expect(store.getRoom(b)!.phase).toBe("lobby");
  });
});

describe("playing a hand (CLB-57)", () => {
  const started = (stack = 1000) => {
    const store = new RoomStore();
    const code = store.createRoom();
    store.updateSettings(code, { startingStack: stack });
    const ada = store.joinRoom(code, "Ada");
    const bob = store.joinRoom(code, "Bob");
    store.startGame(code);
    return { store, code, ada, bob };
  };

  test("starting the game deals the first hand at the starting blinds", () => {
    const { store, code, ada, bob } = started(2000);
    const live = store.getRoom(code)!.hand!;
    expect(live.number).toBe(1);
    expect(live.hand.stage).toBe("betting");
    expect(live.hand.blinds).toEqual({ small: 10, big: 20 });
    expect(live.hand.players.map((p) => p.id)).toEqual([ada.playerId, bob.playerId]);
    expect(live.hand.deck).toHaveLength(48);
  });

  test("a failed start deals nothing", () => {
    const store = new RoomStore();
    const code = store.createRoom();
    store.joinRoom(code, "Ada");
    expect(() => store.startGame(code)).toThrow(TableError);
    expect(store.getRoom(code)!.hand).toBeNull();
  });

  test("each new game gets its own shuffle", () => {
    const decks = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const { store, code } = started();
      decks.add(JSON.stringify(store.getRoom(code)!.hand!.hand.deck));
    }
    expect(decks.size).toBe(5);
  });

  test("acting before the game starts is rejected", () => {
    const store = new RoomStore();
    const code = store.createRoom();
    const ada = store.joinRoom(code, "Ada");
    expectRoomError(() => store.act(code, ada.playerId, { type: "fold" }), "NO_GAME");
    expectRoomError(() => store.act("ZZZZ", ada.playerId, { type: "fold" }), "ROOM_NOT_FOUND");
  });

  test("act applies the engine's decision; a rejection changes nothing", () => {
    const { store, code, ada, bob } = started();
    const before = store.getRoom(code)!.hand;
    const toAct = before!.hand.players.find((p) => p.seat === before!.hand.toAct)!.id;
    const other = toAct === ada.playerId ? bob.playerId : ada.playerId;
    expect(store.act(code, other, { type: "fold" })).toEqual({ ok: false, reason: "It is not your turn" });
    expect(store.getRoom(code)!.hand).toBe(before);
    const r = store.act(code, toAct, { type: "fold" });
    expect(r.ok).toBe(true);
    expect(store.getRoom(code)!.hand!.endedBy).toBe("fold");
    expect(store.getRoom(code)!.hand!.hand.stage).toBe("complete");
  });

  test("playerByToken finds only the token's owner in that room", () => {
    const { store, code, ada, bob } = started();
    expect(store.playerByToken(code, ada.token)?.id).toBe(ada.playerId);
    expect(store.playerByToken(code, bob.token)?.id).toBe(bob.playerId);
    expect(store.playerByToken(code, "nope")).toBeUndefined();
    expect(store.playerByToken(code, null)).toBeUndefined();
    expect(store.playerByToken(code, ada.playerId)).toBeUndefined();
    const other = store.createRoom();
    expect(store.playerByToken(other, ada.token)).toBeUndefined();
  });

  test("tokenOwner tells the host's token from a player's, and knows nothing else (CLB-59)", () => {
    const { store, code, ada, bob } = started();
    const hostToken = store.getRoom(code)!.hostToken;
    expect(hostToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hostToken).not.toBe(ada.token);
    expect(store.tokenOwner(code, hostToken)).toEqual({ role: "host" });
    expect(store.tokenOwner(code.toLowerCase(), ada.token)).toEqual({
      role: "player",
      player: { id: ada.playerId, nickname: ada.nickname, token: ada.token },
    });
    expect(store.tokenOwner(code, bob.token)).toMatchObject({ role: "player", player: { id: bob.playerId } });
    for (const bad of ["nope", "", null, 42, ada.playerId, ada.token + "x", ada.token.slice(1)]) {
      expect(store.tokenOwner(code, bad)).toBeUndefined();
    }
    const other = store.createRoom();
    expect(store.getRoom(other)!.hostToken).not.toBe(hostToken);
    expect(store.tokenOwner(other, ada.token)).toBeUndefined();
    expect(store.tokenOwner(other, hostToken)).toBeUndefined();
    expect(store.tokenOwner("ZZZZ" === code ? "YYYY" : "ZZZZ", hostToken)).toBeUndefined();
    expect(store.tokenOwner(undefined, hostToken)).toBeUndefined();
  });
});

describe("removing a player from the lobby (CLB-77)", () => {
  test("removes them, keeps everyone else in join order, and returns the removed player", () => {
    const { store, code } = roomWith(3);
    const [p1, p2, p3] = store.getRoom(code)!.players;
    const removed = store.removePlayer(code, p2!.id);
    expect(removed).toEqual(p2);
    expect(store.getRoom(code)!.players).toEqual([p1, p3]);
  });

  test("their token stops working and their nickname is free to join again as a new player", () => {
    const { store, code } = roomWith(2);
    const p2 = store.getRoom(code)!.players[1]!;
    store.removePlayer(code.toLowerCase(), p2.id);
    expect(store.tokenOwner(code, p2.token)).toBeUndefined();
    expect(store.playerByToken(code, p2.token)).toBeUndefined();
    const again = store.joinRoom(code, p2.nickname);
    expect(again.playerId).not.toBe(p2.id);
    expect(again.token).not.toBe(p2.token);
  });

  test.each([["not-a-player"], [""], [42], [null]])("an unknown id (%j) is PLAYER_NOT_FOUND and changes nothing", (id) => {
    const { store, code } = roomWith(2);
    const before = store.getRoom(code)!.players;
    expectRoomError(() => store.removePlayer(code, id), "PLAYER_NOT_FOUND");
    expectRoomError(() => store.removePlayer(code, store.getRoom(code)!.hostToken), "PLAYER_NOT_FOUND");
    expect(store.getRoom(code)!.players).toEqual(before);
  });

  test("an unknown room is ROOM_NOT_FOUND", () => {
    const { store, code } = roomWith(1);
    const id = store.getRoom(code)!.players[0]!.id;
    expectRoomError(() => store.removePlayer(code === "ZZZZ" ? "YYYY" : "ZZZZ", id), "ROOM_NOT_FOUND");
  });

  test("only in the lobby: GAME_STARTED once playing, GAME_OVER once over, and nothing changes", () => {
    const { store, code } = roomWith(2);
    const id = store.getRoom(code)!.players[0]!.id;
    store.startGame(code);
    expectRoomError(() => store.removePlayer(code, id), "GAME_STARTED");
    expect(store.getRoom(code)!.players).toHaveLength(2);
    store.endNight(code);
    expectRoomError(() => store.removePlayer(code, id), "GAME_OVER");
    expect(store.getRoom(code)!.players).toHaveLength(2);
  });
});
