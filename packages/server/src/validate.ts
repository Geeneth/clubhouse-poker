// Checks every incoming client message by hand (CLB-56). This is the trust boundary: nothing a
// client sends is used until it has passed these checks. Ranges and game rules are checked later
// by the room store and the engine; this file checks shapes and types.
import type { ClientMessage, ClientMessageType, ErrorCode, LobbySettings, PlayerAction } from "./protocol";

/** Longest room code string accepted before trimming (codes are 4 letters; leave room for spaces). */
export const MAX_ROOM_CODE_INPUT_LENGTH = 16;
/**
 * Longest nickname string accepted before trimming, in UTF-16 units. The room store then limits it to
 * 20 user-visible characters (CLB-83), and one emoji like a couple with skin tones takes up to 15 units,
 * so this leaves room for 20 of those plus spaces.
 */
export const MAX_NICKNAME_INPUT_LENGTH = 400;
/** Longest token string accepted. Tokens are 43 characters; anything much longer is not one. */
export const MAX_TOKEN_INPUT_LENGTH = 128;
/** Longest player id string accepted. Player ids are 36-character UUIDs. */
export const MAX_PLAYER_ID_INPUT_LENGTH = 64;

export type ParseResult =
  | { readonly ok: true; readonly message: ClientMessage }
  | { readonly ok: false; readonly code: ErrorCode; readonly message: string; readonly requestType?: ClientMessageType };

const CLIENT_MESSAGE_TYPES: readonly ClientMessageType[] = [
  "createRoom",
  "joinRoom",
  "updateSettings",
  "startGame",
  "act",
  "reconnect",
  "endNight",
  "rebuy",
  "kickPlayer",
  "pause",
  "resume",
];

const SIMPLE_ACTIONS = ["fold", "check", "call", "allIn"] as const;
const SIZED_ACTIONS = ["bet", "raise"] as const;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const has = (o: Record<string, unknown>, key: string): boolean => Object.prototype.hasOwnProperty.call(o, key);

const bad = (requestType: ClientMessageType, message: string): ParseResult => ({
  ok: false,
  code: "BAD_MESSAGE",
  message,
  requestType,
});

/** Parse and check one incoming text frame. Extra top-level fields are ignored. */
export function parseClientMessage(raw: string): ParseResult {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, code: "BAD_JSON", message: "Messages must be valid JSON." };
  }
  if (!isPlainObject(data)) return { ok: false, code: "BAD_JSON", message: "Messages must be JSON objects." };

  const type = has(data, "type") ? data.type : undefined;
  if (typeof type !== "string" || !CLIENT_MESSAGE_TYPES.includes(type as ClientMessageType)) {
    return { ok: false, code: "UNKNOWN_TYPE", message: "Unknown message type." };
  }

  switch (type as ClientMessageType) {
    case "createRoom":
      return { ok: true, message: { type: "createRoom" } };

    case "startGame":
      return { ok: true, message: { type: "startGame" } };

    case "endNight":
      return { ok: true, message: { type: "endNight" } };

    case "pause":
      return { ok: true, message: { type: "pause" } };

    case "resume":
      return { ok: true, message: { type: "resume" } };

    case "rebuy":
      // Nothing else is read: the server rebuys for the player this connection joined as.
      return { ok: true, message: { type: "rebuy" } };

    case "kickPlayer": {
      const playerId = has(data, "playerId") ? data.playerId : undefined;
      if (typeof playerId !== "string" || playerId.length > MAX_PLAYER_ID_INPUT_LENGTH) {
        return bad("kickPlayer", "Pick a player to kick.");
      }
      return { ok: true, message: { type: "kickPlayer", playerId } };
    }

    case "joinRoom": {
      const roomCode = has(data, "roomCode") ? data.roomCode : undefined;
      const nickname = has(data, "nickname") ? data.nickname : undefined;
      if (typeof roomCode !== "string" || roomCode.length > MAX_ROOM_CODE_INPUT_LENGTH) {
        return bad("joinRoom", "Enter a room code.");
      }
      if (typeof nickname !== "string" || nickname.length > MAX_NICKNAME_INPUT_LENGTH) {
        return bad("joinRoom", "Enter a nickname.");
      }
      return { ok: true, message: { type: "joinRoom", roomCode, nickname } };
    }

    case "reconnect": {
      const roomCode = has(data, "roomCode") ? data.roomCode : undefined;
      const token = has(data, "token") ? data.token : undefined;
      if (typeof roomCode !== "string" || roomCode.length > MAX_ROOM_CODE_INPUT_LENGTH) {
        return bad("reconnect", "Enter a room code.");
      }
      if (typeof token !== "string" || token.length > MAX_TOKEN_INPUT_LENGTH) {
        return bad("reconnect", "A reconnect needs a token.");
      }
      return { ok: true, message: { type: "reconnect", roomCode, token } };
    }

    case "act": {
      // Only the action is read. Any player id, seat or token in the message is ignored: the server
      // acts for the player this connection joined as. Amount rules are the engine's to check.
      const action = has(data, "action") ? data.action : undefined;
      if (!isPlainObject(action)) return bad("act", "The action must be an object.");
      const kind = has(action, "type") ? action.type : undefined;
      let checked: PlayerAction;
      if ((SIMPLE_ACTIONS as readonly unknown[]).includes(kind)) {
        checked = { type: kind as (typeof SIMPLE_ACTIONS)[number] };
      } else if ((SIZED_ACTIONS as readonly unknown[]).includes(kind)) {
        const amount = has(action, "amount") ? action.amount : undefined;
        if (typeof amount !== "number") return bad("act", `A ${String(kind)} needs an amount.`);
        checked = { type: kind as (typeof SIZED_ACTIONS)[number], amount };
      } else {
        return bad("act", "Unknown action.");
      }
      const turnId = has(data, "turnId") ? data.turnId : undefined;
      if (turnId === undefined) return { ok: true, message: { type: "act", action: checked } };
      if (typeof turnId !== "number" || !Number.isSafeInteger(turnId)) return bad("act", "turnId must be a whole number.");
      return { ok: true, message: { type: "act", action: checked, turnId } };
    }

    case "updateSettings": {
      const settings = has(data, "settings") ? data.settings : undefined;
      if (!isPlainObject(settings)) return bad("updateSettings", "Settings must be an object.");
      const checked: { -readonly [K in keyof LobbySettings]?: LobbySettings[K] } = {};
      for (const key of Object.keys(settings)) {
        const value = settings[key];
        switch (key) {
          case "startingStack":
          case "turnTimerSeconds":
            if (typeof value !== "number") return bad("updateSettings", `${key} must be a number.`);
            checked[key] = value;
            break;
          case "blindSpeed":
            if (typeof value !== "string") return bad("updateSettings", "blindSpeed must be a string.");
            // The room store checks it is one of the allowed speeds.
            checked.blindSpeed = value as LobbySettings["blindSpeed"];
            break;
          default:
            return bad("updateSettings", "Unknown setting.");
        }
      }
      return { ok: true, message: { type: "updateSettings", settings: checked } };
    }
  }
}
