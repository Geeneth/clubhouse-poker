import { describe, expect, it } from "vitest";
import type { ErrorCode, Lobby, ServerMessage } from "@clubhouse/server/protocol";
import {
  canSubmit,
  codeFromSearch,
  cooldownOver,
  initialState,
  joinAgain,
  loadMemory,
  reduce,
  saveMemory,
  submitted,
  typed,
  type PhoneState,
} from "./joinState";

const lobby = (names: string[], phase: Lobby["phase"] = "lobby"): Lobby => ({
  roomCode: "ABCD",
  phase,
  players: names.map((n, i) => ({ id: `p${i}`, nickname: n, connected: true })),
  settings: { startingStack: 1000, blindSpeed: "normal", turnTimerSeconds: 30 },
});
const error = (code: ErrorCode, message: string, requestType?: "joinRoom" | "reconnect"): ServerMessage => ({
  type: "error",
  code,
  message,
  ...(requestType ? { requestType } : {}),
});
const form = (code = "ABCD", nickname = "Ada"): PhoneState => ({ ...initialState(false, null, null), code, nickname });
const joined: ServerMessage = { type: "joined", roomCode: "ABCD", playerId: "p0", nickname: "Ada", token: "t" };

describe("the join form", () => {
  it("starts empty, or filled from the link and memory", () => {
    expect(initialState(false, null, null)).toMatchObject({ screen: "join", code: "", nickname: "" });
    expect(initialState(false, "wxyz", null).code).toBe("WXYZ");
    expect(initialState(false, null, { code: "ABCD", nickname: "Ada" })).toMatchObject({ code: "ABCD", nickname: "Ada" });
    // The link's code wins; the remembered nickname is still offered.
    expect(initialState(false, "WXYZ", { code: "ABCD", nickname: "Ada" })).toMatchObject({ code: "WXYZ", nickname: "Ada" });
    expect(initialState(true, null, null).screen).toBe("resuming");
  });

  it("reads ?code= from the address", () => {
    expect(codeFromSearch("?code=abcd")).toBe("ABCD");
    expect(codeFromSearch("?code=")).toBeNull();
    expect(codeFromSearch("")).toBeNull();
  });

  it("upper-cases the code as it is typed", () => {
    expect(typed(form(""), "code", "ab1").code).toBe("AB1");
  });

  it("asks for both fields before sending anything", () => {
    const r = submitted(form("", " "));
    expect(r.send).toBeNull();
    expect(r.state).toMatchObject({ codeError: "Enter the room code.", nicknameError: "Enter a nickname.", joining: false });
  });

  it("sends the trimmed code and nickname and waits for the answer", () => {
    const r = submitted(form(" abcd ", " Ada "));
    expect(r.send).toEqual({ roomCode: "ABCD", nickname: "Ada" });
    expect(r.state.joining).toBe(true);
    expect(canSubmit(r.state)).toBe(false);
  });
});

describe("server errors", () => {
  const sent = () => submitted(form()).state;
  it.each([
    ["ROOM_NOT_FOUND", "Room not found. Check the code and try again."],
    ["ROOM_FULL", "This room is full (8 players)."],
    ["GAME_STARTED", "This game has already started."],
  ] as const)("%s shows next to the code", (code, message) => {
    const s = reduce(sent(), error(code, message, "joinRoom"));
    expect(s).toMatchObject({ codeError: message, nicknameError: null, formError: null, joining: false, screen: "join" });
  });

  it.each([
    ["NICKNAME_TAKEN", '"Ada" is already taken in this room. Pick another nickname.'],
    ["INVALID_NICKNAME", "Nicknames must be 1 to 20 characters."],
  ] as const)("%s shows the server's message next to the nickname", (code, message) => {
    const s = reduce(sent(), error(code, message, "joinRoom"));
    expect(s).toMatchObject({ nicknameError: message, codeError: null, joining: false });
  });

  it("keeps what was typed so it can be fixed", () => {
    const s = reduce(sent(), error("NICKNAME_TAKEN", "taken", "joinRoom"));
    expect(s).toMatchObject({ code: "ABCD", nickname: "Ada" });
    expect(canSubmit(s)).toBe(true);
  });

  it("clears an error once that field is edited", () => {
    const s = typed(reduce(sent(), error("NICKNAME_TAKEN", "taken", "joinRoom")), "nickname", "Adam");
    expect(s.nicknameError).toBeNull();
  });

  it("disables Join after JOIN_RATE_LIMITED until the cooldown is over", () => {
    const text = "Too many failed attempts. Wait a minute and try again.";
    const s = reduce(sent(), error("JOIN_RATE_LIMITED", text, "joinRoom"));
    expect(s).toMatchObject({ formError: text, rateLimited: true, joining: false });
    expect(canSubmit(s)).toBe(false);
    expect(submitted(s).send).toBeNull();
    const later = cooldownOver(s);
    expect(later.formError).toBeNull();
    expect(canSubmit(later)).toBe(true);
  });

  it("ignores errors for other requests", () => {
    const s = form();
    expect(reduce(s, error("NOT_HOST", "x"))).toBe(s);
  });
});

describe("after joining", () => {
  it("shows the waiting screen with the player and the others, live", () => {
    let s = reduce(submitted(form()).state, joined);
    expect(s).toMatchObject({ screen: "waiting", me: { playerId: "p0", nickname: "Ada" }, joining: false });
    s = reduce(s, { type: "lobby", lobby: lobby(["Ada", "Bob"]) });
    expect(s.lobby?.players.map((p) => p.nickname)).toEqual(["Ada", "Bob"]);
    s = reduce(s, { type: "lobby", lobby: lobby(["Ada", "Bob", "Cy"]) });
    expect(s.lobby?.players).toHaveLength(3);
  });

  it("goes straight to waiting when the saved seat is back", () => {
    const s = reduce(initialState(true, null, null), { type: "reconnected", roomCode: "ABCD", role: "player", playerId: "p1", nickname: "Bob" });
    expect(s).toMatchObject({ screen: "waiting", me: { playerId: "p1", nickname: "Bob" }, code: "ABCD" });
  });

  it("goes back to the filled-in form when the saved seat can't be restored", () => {
    const start = initialState(true, null, { code: "ABCD", nickname: "Ada" });
    const s = reduce(start, error("RECONNECT_FAILED", "Could not reconnect.", "reconnect"));
    expect(s).toMatchObject({ screen: "join", code: "ABCD", nickname: "Ada", codeError: null });
    expect(canSubmit(s)).toBe(true);
  });

  it("shows the removed screen when kicked, and Join again returns to the form", () => {
    const waiting = reduce(submitted(form()).state, joined);
    const kicked = reduce(waiting, { type: "kicked" });
    expect(kicked.screen).toBe("kicked");
    const again = joinAgain(kicked);
    expect(again).toMatchObject({ screen: "join", code: "ABCD", nickname: "Ada", me: null });
  });

  it("shows the replaced screen", () => {
    expect(reduce(reduce(form(), joined), { type: "replaced" }).screen).toBe("replaced");
  });
});

describe("remembered form", () => {
  const store = () => {
    const data = new Map<string, string>();
    return {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    };
  };
  it("round-trips and ignores junk", () => {
    const s = store();
    expect(loadMemory(s)).toBeNull();
    saveMemory(s, { code: "ABCD", nickname: "Ada" });
    expect(loadMemory(s)).toEqual({ code: "ABCD", nickname: "Ada" });
    s.setItem("clubhouse:player:form", "{nope");
    expect(loadMemory(s)).toBeNull();
    s.setItem("clubhouse:player:form", '{"code":1}');
    expect(loadMemory(s)).toBeNull();
  });
});
