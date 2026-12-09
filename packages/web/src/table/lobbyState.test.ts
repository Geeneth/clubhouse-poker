import { describe, expect, test } from "vitest";
import type { HandResultView, Lobby, ServerMessage, TableView } from "@clubhouse/server/protocol";
import { canStart, errorText, initialState, joinUrl, reduce, sentHostAction, sentSetting, startHint } from "./lobbyState";

const settings = { startingStack: 1000, blindSpeed: "normal", turnTimerSeconds: 30 } as const;
const lobby = (n: number, phase: Lobby["phase"] = "lobby"): Lobby => ({
  roomCode: "ABCD",
  phase,
  settings,
  players: Array.from({ length: n }, (_, i) => ({ id: `p${i}`, nickname: `P${i}`, connected: true })),
});
const error = (code: string, requestType: string, message = "msg") =>
  ({ type: "error", code, message, requestType }) as unknown as ServerMessage;

describe("table screen state", () => {
  test("starts on Create room, or resuming when a room is saved", () => {
    expect(initialState(false).screen).toBe("create");
    expect(initialState(true).screen).toBe("resuming");
  });

  test("creating a room shows the lobby, and lobby messages replace the player list", () => {
    let s = reduce(initialState(false), { type: "roomCreated", roomCode: "ABCD", hostToken: "t" });
    expect(s.screen).toBe("lobby");
    s = reduce(s, { type: "lobby", lobby: lobby(3) });
    expect(s.lobby?.players).toHaveLength(3);
    expect(s.roomCode).toBe("ABCD");
  });

  test("reconnecting shows the lobby, or the game when it has started", () => {
    let s = reduce(initialState(true), { type: "reconnected", roomCode: "ABCD", role: "host" });
    expect(s.screen).toBe("lobby");
    s = reduce(s, { type: "lobby", lobby: lobby(2, "playing") });
    expect(s.screen).toBe("game");
    s = reduce(s, { type: "lobby", lobby: lobby(2, "over") });
    expect(s.screen).toBe("over");
  });

  test("a failed reconnect goes back to Create room", () => {
    const s = reduce(initialState(true), error("RECONNECT_FAILED", "reconnect"));
    expect(s.screen).toBe("create");
    expect(s.lobby).toBeNull();
  });

  test("ROOM_LIMIT_REACHED is shown in plain words next to Create room", () => {
    const s = reduce(initialState(false), error("ROOM_LIMIT_REACHED", "createRoom"));
    expect(s.createError).toMatch(/too many rooms/i);
    expect(s.createError).not.toMatch(/ROOM_LIMIT_REACHED/);
    expect(s.screen).toBe("create");
  });

  test("INVALID_SETTINGS lands on the field that was changed, and clears when accepted", () => {
    let s = reduce(initialState(false), { type: "lobby", lobby: lobby(1) });
    s = sentSetting(s, "startingStack");
    s = reduce(s, error("INVALID_SETTINGS", "updateSettings", "Starting stack must be a whole number from 100 to 1000000."));
    expect(s.settingErrors.startingStack).toMatch(/Starting stack/);
    expect(s.settingErrors.turnTimerSeconds).toBeUndefined();
    s = sentSetting(s, "startingStack");
    expect(s.settingErrors.startingStack).toBeUndefined();
    s = reduce(s, error("INVALID_SETTINGS", "updateSettings", "again"));
    s = reduce(s, { type: "lobby", lobby: lobby(1) });
    expect(s.settingErrors.startingStack).toBeUndefined();
  });

  test("CANNOT_START shows its reason", () => {
    let s = reduce(initialState(false), { type: "lobby", lobby: lobby(2) });
    s = reduce(s, error("CANNOT_START", "startGame", "Need at least 2 players."));
    expect(s.startError).toBe("Need at least 2 players.");
  });

  test("the game starting, and the night ending, change the screen", () => {
    let s = reduce(initialState(false), { type: "lobby", lobby: lobby(2) });
    s = reduce(s, { type: "lobby", lobby: lobby(2, "playing") });
    expect(s.screen).toBe("game");
    s = reduce(s, { type: "gameOver", reason: "hostEnded", winner: null, standings: [] });
    expect(s.screen).toBe("over");
  });

  test("the gameOver message is kept for the standings", () => {
    const message = { type: "gameOver", reason: "winner", winner: "a", standings: [] } as const;
    const s = reduce(initialState(false), message);
    expect(s.gameOver).toBe(message);
    expect(initialState(false).gameOver).toBeNull();
  });

  test("a table view is kept for the game screen, and ignored after the night ends", () => {
    const game = { handNumber: 3 } as unknown as TableView;
    let s = reduce(initialState(false), { type: "tableView", view: game, serverNow: 1 });
    expect(s.screen).toBe("game");
    expect(s.game).toBe(game);
    s = reduce(s, { type: "gameOver", reason: "hostEnded", winner: null, standings: [] });
    s = reduce(s, { type: "tableView", view: { handNumber: 4 } as unknown as TableView, serverNow: 2 });
    expect(s.screen).toBe("over");
    expect(s.game).toBe(game);
  });

  test("Start needs 2 to 8 players", () => {
    expect([0, 1, 2, 8, 9].map((n) => canStart(lobby(n)))).toEqual([false, false, true, true, false]);
    expect(canStart(lobby(3, "playing"))).toBe(false);
    expect(startHint(lobby(1))).toMatch(/2 to 8/);
    expect(startHint(lobby(4))).toBeNull();
  });

  test("the join link points at /play/ on this site with the code", () => {
    expect(joinUrl("https://club.example", "AB CD")).toBe("https://club.example/play/?code=AB%20CD");
  });

  test("other errors keep the server's own words", () => {
    expect(errorText({ type: "error", code: "NOT_HOST", message: "Only the host can do that." })).toBe("Only the host can do that.");
  });
});

describe("hand result on the table", () => {
  const result: HandResultView = { handNumber: 2, endedBy: "fold", board: [], pots: [], winners: [], returned: [], revealed: [] };
  const viewOf = (handNumber: number) => ({ type: "tableView", view: { handNumber }, serverNow: 0 }) as unknown as ServerMessage;
  const playing = () => reduce(reduce(initialState(false), { type: "lobby", lobby: lobby(2, "playing") }), viewOf(2));

  test("the result is kept through repeat views of the same hand and cleared when the next hand is dealt", () => {
    let s = reduce(playing(), { type: "handResult", result });
    expect(s.result).toBe(result);
    s = reduce(s, viewOf(2));
    expect(s.result).toBe(result);
    s = reduce(s, viewOf(3));
    expect(s.result).toBeNull();
  });

  test("a result that arrives after a reconnect's view is kept", () => {
    const s = reduce(reduce(initialState(true), viewOf(2)), { type: "handResult", result });
    expect(s.result).toBe(result);
  });

  test("server errors for pause, resume, kick and end night in a game are kept to show on the table", () => {
    let s = reduce(initialState(false), { type: "lobby", lobby: lobby(3, "playing") });
    s = reduce(s, error("ALREADY_PAUSED", "pause", "The game is already paused."));
    expect(s.hostError).toBe("The game is already paused.");
    s = sentHostAction(s);
    expect(s.hostError).toBeNull();
    for (const type of ["resume", "kickPlayer", "endNight"]) {
      s = reduce(sentHostAction(s), error("NOT_HOST", type, `bad ${type}`));
      expect(s.hostError).toBe(`bad ${type}`);
    }
    expect(s.kickError).toBeNull();
  });

  test("a kick error in the lobby still goes to the lobby's kick error", () => {
    const s = reduce(reduce(initialState(false), { type: "lobby", lobby: lobby(3) }), error("PLAYER_NOT_FOUND", "kickPlayer", "No such player."));
    expect(s.kickError).toBe("No such player.");
    expect(s.hostError).toBeNull();
  });
});
