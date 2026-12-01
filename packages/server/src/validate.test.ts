import { describe, expect, test } from "vitest";
import { MAX_NICKNAME_INPUT_LENGTH, MAX_ROOM_CODE_INPUT_LENGTH, parseClientMessage } from "./validate";

describe("parseClientMessage", () => {
  test("accepts each client message and keeps only known fields", () => {
    expect(parseClientMessage('{"type":"createRoom","isHost":true}')).toEqual({ ok: true, message: { type: "createRoom" } });
    expect(parseClientMessage('{"type":"startGame","roomCode":"ABCD"}')).toEqual({ ok: true, message: { type: "startGame" } });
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
