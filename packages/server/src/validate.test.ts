import { describe, expect, test } from "vitest";
import {
  MAX_NICKNAME_INPUT_LENGTH,
  MAX_PLAYER_ID_INPUT_LENGTH,
  MAX_ROOM_CODE_INPUT_LENGTH,
  MAX_TOKEN_INPUT_LENGTH,
  parseClientMessage,
} from "./validate";

describe("parseClientMessage", () => {
  test("accepts each client message and keeps only known fields", () => {
    expect(parseClientMessage('{"type":"createRoom","isHost":true}')).toEqual({ ok: true, message: { type: "createRoom" } });
    expect(parseClientMessage('{"type":"startGame","roomCode":"ABCD"}')).toEqual({ ok: true, message: { type: "startGame" } });
    expect(parseClientMessage('{"type":"endNight","roomCode":"ABCD"}')).toEqual({ ok: true, message: { type: "endNight" } });
    // A rebuy carries nothing: any player id in it is ignored (CLB-62).
    expect(parseClientMessage('{"type":"rebuy","playerId":"someone-else"}')).toEqual({ ok: true, message: { type: "rebuy" } });
    // Pause and resume carry nothing (CLB-76); extra fields are ignored.
    expect(parseClientMessage('{"type":"pause","isHost":true}')).toEqual({ ok: true, message: { type: "pause" } });
    expect(parseClientMessage('{"type":"resume"}')).toEqual({ ok: true, message: { type: "resume" } });
    expect(parseClientMessage('{"type":"joinRoom","roomCode":"abcd","nickname":"Ada","extra":1}')).toEqual({
      ok: true,
      message: { type: "joinRoom", roomCode: "abcd", nickname: "Ada" },
    });
    expect(
      parseClientMessage('{"type":"updateSettings","settings":{"startingStack":500,"blindSpeed":"slow","turnTimerSeconds":20}}'),
    ).toEqual({
      ok: true,
      message: { type: "updateSettings", settings: { startingStack: 500, blindSpeed: "slow", turnTimerSeconds: 20 } },
    });
  });

  test.each([
    ["", "BAD_JSON"],
    ["{", "BAD_JSON"],
    ["[1]", "BAD_JSON"],
    ["42", "BAD_JSON"],
    ["{}", "UNKNOWN_TYPE"],
    ['{"type":"CREATEROOM"}', "UNKNOWN_TYPE"],
    ['{"type":["createRoom"]}', "UNKNOWN_TYPE"],
    ['{"type":"toString"}', "UNKNOWN_TYPE"],
    ['{"type":"joinRoom","nickname":"Ada"}', "BAD_MESSAGE"],
    ['{"type":"joinRoom","roomCode":null,"nickname":"Ada"}', "BAD_MESSAGE"],
    [`{"type":"joinRoom","roomCode":"${"A".repeat(MAX_ROOM_CODE_INPUT_LENGTH + 1)}","nickname":"Ada"}`, "BAD_MESSAGE"],
    [`{"type":"joinRoom","roomCode":"ABCD","nickname":"${"a".repeat(MAX_NICKNAME_INPUT_LENGTH + 1)}"}`, "BAD_MESSAGE"],
    ['{"type":"updateSettings"}', "BAD_MESSAGE"],
    ['{"type":"updateSettings","settings":[]}', "BAD_MESSAGE"],
    ['{"type":"updateSettings","settings":{"startingStack":"1000"}}', "BAD_MESSAGE"],
    ['{"type":"updateSettings","settings":{"blindSpeed":null}}', "BAD_MESSAGE"],
    ['{"type":"updateSettings","settings":{"__proto__":{"startingStack":1}}}', "BAD_MESSAGE"],
    ['{"type":"updateSettings","settings":{"isHost":true}}', "BAD_MESSAGE"],
  ])("rejects %s with %s", (raw, code) => {
    const result = parseClientMessage(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(code);
      expect(result.message.length).toBeGreaterThan(0);
    }
  });

  test("a type inherited from Object.prototype is not read", () => {
    expect(parseClientMessage('{"constructor":"createRoom"}')).toMatchObject({ ok: false, code: "UNKNOWN_TYPE" });
  });
});

describe("parseClientMessage: act", () => {
  test("accepts every action and keeps only the action's own fields", () => {
    for (const type of ["fold", "check", "call", "allIn"]) {
      expect(parseClientMessage(JSON.stringify({ type: "act", action: { type, amount: 50 } }))).toEqual({
        ok: true,
        message: { type: "act", action: { type } },
      });
    }
    for (const type of ["bet", "raise"]) {
      expect(parseClientMessage(JSON.stringify({ type: "act", action: { type, amount: 40, seat: 2 } }))).toEqual({
        ok: true,
        message: { type: "act", action: { type, amount: 40 } },
      });
    }
  });

  test("ignores any player id, seat or token the client sends", () => {
    const raw = JSON.stringify({ type: "act", playerId: "someone", seat: 3, token: "t", action: { type: "fold", playerId: "x" } });
    expect(parseClientMessage(raw)).toEqual({ ok: true, message: { type: "act", action: { type: "fold" } } });
  });

  test("keeps a whole-number turnId and rejects any other (CLB-60)", () => {
    expect(parseClientMessage(JSON.stringify({ type: "act", action: { type: "check" }, turnId: 7 }))).toEqual({
      ok: true,
      message: { type: "act", action: { type: "check" }, turnId: 7 },
    });
    for (const turnId of ["7", 1.5, null, {}, 2 ** 60]) {
      const r = parseClientMessage(JSON.stringify({ type: "act", action: { type: "check" }, turnId }));
      expect(r).toMatchObject({ ok: false, code: "BAD_MESSAGE", requestType: "act" });
    }
  });

  test("passes non-integer amounts on for the engine to reject", () => {
    expect(parseClientMessage('{"type":"act","action":{"type":"bet","amount":12.5}}')).toEqual({
      ok: true,
      message: { type: "act", action: { type: "bet", amount: 12.5 } },
    });
  });

  test.each([
    ['{"type":"act"}'],
    ['{"type":"act","action":"fold"}'],
    ['{"type":"act","action":null}'],
    ['{"type":"act","action":[]}'],
    ['{"type":"act","action":{}}'],
    ['{"type":"act","action":{"type":"shove"}}'],
    ['{"type":"act","action":{"type":"toString"}}'],
    ['{"type":"act","action":{"type":"bet"}}'],
    ['{"type":"act","action":{"type":"raise","amount":"100"}}'],
  ])("rejects %s", (raw) => {
    expect(parseClientMessage(raw)).toMatchObject({ ok: false, code: "BAD_MESSAGE", requestType: "act" });
  });

  test("accepts a reconnect with a room code and token, keeping only those (CLB-59)", () => {
    expect(parseClientMessage('{"type":"reconnect","roomCode":"abcd","token":"t0k","playerId":"x","role":"host"}')).toEqual({
      ok: true,
      message: { type: "reconnect", roomCode: "abcd", token: "t0k" },
    });
  });

  test.each([
    ['{"type":"reconnect","token":"t"}'],
    ['{"type":"reconnect","roomCode":"ABCD"}'],
    ['{"type":"reconnect","roomCode":1,"token":"t"}'],
    ['{"type":"reconnect","roomCode":"ABCD","token":null}'],
    ['{"type":"reconnect","roomCode":"ABCD","token":["t"]}'],
    [JSON.stringify({ type: "reconnect", roomCode: "ABCD", token: "t".repeat(MAX_TOKEN_INPUT_LENGTH + 1) })],
    [JSON.stringify({ type: "reconnect", roomCode: "A".repeat(MAX_ROOM_CODE_INPUT_LENGTH + 1), token: "t" })],
  ])("rejects %s", (raw) => {
    expect(parseClientMessage(raw)).toMatchObject({ ok: false, code: "BAD_MESSAGE", requestType: "reconnect" });
  });
});

describe("parseClientMessage: kickPlayer (CLB-77)", () => {
  test("accepts a player id and keeps only that", () => {
    expect(parseClientMessage('{"type":"kickPlayer","playerId":"abc","roomCode":"ABCD","isHost":true}')).toEqual({
      ok: true,
      message: { type: "kickPlayer", playerId: "abc" },
    });
  });

  test.each([
    ['{"type":"kickPlayer"}'],
    ['{"type":"kickPlayer","playerId":null}'],
    ['{"type":"kickPlayer","playerId":7}'],
    ['{"type":"kickPlayer","playerId":["abc"]}'],
    [`{"type":"kickPlayer","playerId":"${"a".repeat(MAX_PLAYER_ID_INPUT_LENGTH + 1)}"}`],
  ])("rejects %s with BAD_MESSAGE", (raw) => {
    expect(parseClientMessage(raw)).toMatchObject({ ok: false, code: "BAD_MESSAGE", requestType: "kickPlayer" });
  });
});
