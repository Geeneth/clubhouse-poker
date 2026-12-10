// What the game-over screen says, as pure functions of the server's gameOver message.
import type { GameOverMessage, StandingView } from "@clubhouse/server/protocol";

export interface GameOverDisplay {
  /** "Ada wins the night" or "The host ended the night". */
  readonly headline: string;
  /** Winner's name when one player held every chip; null when the host ended the night. */
  readonly winnerName: string | null;
  readonly standings: readonly StandingView[];
}

export function gameOverDisplay(over: GameOverMessage | null): GameOverDisplay {
  if (!over) return { headline: "The night is over", winnerName: null, standings: [] };
  if (over.reason === "hostEnded") return { headline: "The host ended the night", winnerName: null, standings: over.standings };
  const winnerName = over.standings.find((s) => s.playerId === over.winner)?.nickname ?? null;
  return { headline: winnerName === null ? "The night is over" : "Winner of the night", winnerName, standings: over.standings };
}

export function placeLabel(standing: StandingView): string {
  return standing.kicked ? "–" : String(standing.place);
}
