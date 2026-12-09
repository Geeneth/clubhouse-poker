import { describe, expect, it } from "vitest";
import type { GameOverMessage, StandingView } from "@clubhouse/server/protocol";
import { gameOverDisplay, placeLabel } from "./gameOverState";

const standing = (place: number, id: string, nickname: string, chips: number, kicked = false): StandingView => ({ place, playerId: id, nickname, chips, kicked });
const standings = [standing(1, "a", "Ada", 300), standing(2, "b", "Bob", 0), standing(3, "c", "Cy", 40, true)];
const over = (reason: GameOverMessage["reason"], winner: string | null): GameOverMessage => ({ type: "gameOver", reason, winner, standings });

describe("gameOverDisplay", () => {
  it("names the winner", () => {
    const d = gameOverDisplay(over("winner", "a"));
    expect(d.headline).toBe("Winner of the night");
    expect(d.winnerName).toBe("Ada");
    expect(d.standings).toHaveLength(3);
  });
  it("says the host ended the night, with no winner", () => {
    const d = gameOverDisplay(over("hostEnded", null));
    expect(d.headline).toBe("The host ended the night");
    expect(d.winnerName).toBeNull();
    expect(d.standings).toHaveLength(3);
  });
  it("copes with a missing message (reloaded before it arrived)", () => {
    expect(gameOverDisplay(null)).toEqual({ headline: "The night is over", winnerName: null, standings: [] });
  });
  it("falls back when the winner is not in the standings", () => {
    expect(gameOverDisplay(over("winner", "zzz")).winnerName).toBeNull();
  });
});

describe("placeLabel", () => {
  it("shows places, and a dash for kicked players", () => {
    expect(placeLabel(standings[1]!)).toBe("2");
    expect(placeLabel(standings[2]!)).toBe("–");
  });
});
