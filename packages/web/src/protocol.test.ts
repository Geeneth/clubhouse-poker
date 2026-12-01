// The web app imports the lobby protocol types from the server's shared, node-free protocol file.
import { expect, test } from "vitest";
import { HEALTH_PATH, WS_PATH, type ClientMessage, type ServerMessage } from "@clubhouse/server/protocol";

test("the web app can import the shared protocol", () => {
  const join: ClientMessage = { type: "joinRoom", roomCode: "ABCD", nickname: "Ada" };
  const lobby: ServerMessage = {
    type: "lobby",
    lobby: {
      roomCode: "ABCD",
      phase: "lobby",
      players: [{ id: "p1", nickname: "Ada", connected: true }],
      settings: { startingStack: 1000, blindSpeed: "normal", turnTimerSeconds: 30 },
    },
  };
  expect(JSON.parse(JSON.stringify(join)).type).toBe("joinRoom");
  expect(lobby.type).toBe("lobby");
  expect(WS_PATH).toBe("/ws");
  expect(HEALTH_PATH).toBe("/health");
});
