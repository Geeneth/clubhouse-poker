// Deleting a room from the store (CLB-64). The server decides when; the store just forgets the room.
import { describe, expect, test } from "vitest";
import { RoomError, RoomStore } from "./rooms";

const reasonOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    if (e instanceof RoomError) return e.reason;
    throw e;
  }
  return undefined;
};

describe("deleting a room", () => {
  test("its code and tokens stop working, and joining says the room was not found", () => {
    const store = new RoomStore();
    const code = store.createRoom();
    const hostToken = store.getRoom(code)!.hostToken;
    const ada = store.joinRoom(code, "Ada");
    store.joinRoom(code, "Bob");
    store.startGame(code);

    expect(store.deleteRoom(code.toLowerCase())).toBe(true);

    expect(store.getRoom(code)).toBeUndefined();
    expect(store.tokenOwner(code, hostToken)).toBeUndefined();
    expect(store.tokenOwner(code, ada.token)).toBeUndefined();
    expect(store.playerByToken(code, ada.token)).toBeUndefined();
    expect(reasonOf(() => store.joinRoom(code, "Cy"))).toBe("ROOM_NOT_FOUND");
    expect(reasonOf(() => store.act(code, ada.playerId, { type: "fold" }))).toBe("ROOM_NOT_FOUND");
    try {
      store.joinRoom(code, "Cy");
    } catch (e) {
      expect((e as RoomError).message).toMatch(/room not found/i);
    }
  });

  test("returns false for a room that doesn't exist, and leaves other rooms alone", () => {
    const store = new RoomStore();
    const keep = store.createRoom();
    const gone = store.createRoom();
    expect(store.deleteRoom(gone)).toBe(true);
    expect(store.deleteRoom(gone)).toBe(false);
    expect(store.deleteRoom("OOOO")).toBe(false); // O is never used in codes
    expect(store.getRoom(keep)).toBeDefined();
  });
});
