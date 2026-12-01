// The lobby message protocol between clients (table screen, phones) and the game server (CLB-56).
// Types only, plus a couple of plain constants. This file must not import ws, node:* or any other
// server code, so the web app can import it: `import type { ... } from "@clubhouse/server/protocol"`.
//
// Every message is a JSON object with a `type` field. The server checks every field of every
// incoming message; anything it can't accept gets an `error` message back and changes nothing.

/** The WebSocket endpoint's path on the game server. */
export const WS_PATH = "/ws";
/** The health check's path (GET). */
export const HEALTH_PATH = "/health";

export type BlindSpeed = "slow" | "normal" | "fast";

export interface LobbySettings {
  /** Chips each player starts with (whole number). */
  readonly startingStack: number;
  /** How often blinds rise. */
  readonly blindSpeed: BlindSpeed;
  /** Seconds the acting player has to act (whole number). */
  readonly turnTimerSeconds: number;
}

/** A player as every client in the room sees them. Never includes the player's secret token. */
export interface LobbyPlayer {
  readonly id: string;
  readonly nickname: string;
}

export interface Lobby {
  readonly roomCode: string;
  /** "lobby" while waiting for the host to start, "playing" once the game has started. */
  readonly phase: "lobby" | "playing";
  /** Players in join order. */
  readonly players: readonly LobbyPlayer[];
  readonly settings: LobbySettings;
}

// ---------------------------------------------------------------------------------------------
// Client to server
// ---------------------------------------------------------------------------------------------

/** Table screen: create a room. The connection that sends this becomes the room's host. */
export interface CreateRoomMessage {
  readonly type: "createRoom";
}

/** Phone: join a room's lobby. The room code is matched ignoring case and surrounding spaces. */
export interface JoinRoomMessage {
  readonly type: "joinRoom";
  readonly roomCode: string;
  readonly nickname: string;
}

/** Host only: change some of the room's settings. Omitted settings stay as they are. */
export interface UpdateSettingsMessage {
  readonly type: "updateSettings";
  readonly settings: Partial<LobbySettings>;
}

/** Host only: start the game. Needs 2 to 8 players. */
export interface StartGameMessage {
  readonly type: "startGame";
}

export type ClientMessage = CreateRoomMessage | JoinRoomMessage | UpdateSettingsMessage | StartGameMessage;
export type ClientMessageType = ClientMessage["type"];

// ---------------------------------------------------------------------------------------------
// Server to client
// ---------------------------------------------------------------------------------------------

/** Sent only to the connection that created the room (followed by a `lobby` message). */
export interface RoomCreatedMessage {
  readonly type: "roomCreated";
  readonly roomCode: string;
}

/**
 * Sent only to the phone that joined (followed by a `lobby` message to everyone in the room).
 * `token` is the player's secret for reconnecting: keep it on this device and never show it.
 */
export interface JoinedMessage {
  readonly type: "joined";
  readonly roomCode: string;
  readonly playerId: string;
  readonly nickname: string;
  readonly token: string;
}

/** Sent to every connection in the room after any lobby change (create, join, settings, start). */
export interface LobbyMessage {
  readonly type: "lobby";
  readonly lobby: Lobby;
}

export type ErrorCode =
  /** The message was not valid JSON, or not a JSON object. */
  | "BAD_JSON"
  /** The message's `type` is missing or not one of the client message types. */
  | "UNKNOWN_TYPE"
  /** A field is missing or has the wrong type. */
  | "BAD_MESSAGE"
  /** Only the host (the connection that created the room) can send this message. */
  | "NOT_HOST"
  /** This connection has already created or joined a room. */
  | "ALREADY_IN_ROOM"
  /** The game can't start (for example, fewer than 2 players). */
  | "CANNOT_START"
  // Room errors:
  | "ROOM_NOT_FOUND"
  | "ROOM_CODES_EXHAUSTED"
  | "INVALID_NICKNAME"
  | "NICKNAME_TAKEN"
  | "ROOM_FULL"
  | "GAME_STARTED"
  | "INVALID_SETTINGS"
  /** Something went wrong on the server. Nothing changed. */
  | "INTERNAL_ERROR";

/** Sent only to the connection whose message was rejected. Nothing changed; the connection stays open. */
export interface ErrorMessage {
  readonly type: "error";
  readonly code: ErrorCode;
  /** A short message that can be shown to the player as is. */
  readonly message: string;
  /** The `type` of the rejected message, when it had a known one. */
  readonly requestType?: ClientMessageType;
}

export type ServerMessage = RoomCreatedMessage | JoinedMessage | LobbyMessage | ErrorMessage;
export type ServerMessageType = ServerMessage["type"];
