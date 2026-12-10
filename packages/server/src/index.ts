// Authoritative game server. Talks to clients over WebSockets and uses the engine for all rules.
import { ENGINE_NAME } from "@clubhouse/engine";

export const SERVER_NAME = `clubhouse-server (${ENGINE_NAME})`;
export * from "./rooms";
// BlindSpeed is the same type in rooms.ts and protocol.ts; rooms.ts's is exported above.
export { HEALTH_PATH, JOIN_RATE_LIMITED_CLOSE_CODE, REPLACED_CLOSE_CODE, WS_PATH } from "./protocol";
export type {
  ActMessage,
  EndNightMessage,
  GameOverMessage,
  StandingView,
  CardSuit,
  CardView,
  HandCategory,
  HandResultMessage,
  HandResultView,
  LegalActionView,
  PlayerAction,
  PlayerAmount,
  PlayerView,
  PlayerViewMessage,
  RevealedHandView,
  Street,
  TablePlayerView,
  TableView,
  TableViewMessage,
  ClientMessage,
  ClientMessageType,
  CreateRoomMessage,
  ErrorCode,
  ErrorMessage,
  JoinedMessage,
  JoinRoomMessage,
  Lobby,
  LobbyMessage,
  LobbyPlayer,
  LobbySettings,
  RoomCreatedMessage,
  ServerMessage,
  ServerMessageType,
  StartGameMessage,
  UpdateSettingsMessage,
} from "./protocol";
export * from "./server";
export * from "./client-ip";
export * from "./join-limit";
export * from "./play";
export * from "./views";
