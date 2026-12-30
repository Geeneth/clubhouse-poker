// The game server's network layer (CLB-56): an HTTP server with GET /health and a WebSocket
// endpoint that puts the room store on the network. The table screen connects as host (by
// creating a room); phones connect as players (by joining one).
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { TableError } from "@clubhouse/engine";
import { RoomError, RoomStore, type GameOver, type Room, type RoomErrorReason, type RoomSettings } from "./rooms";
import { clientIp } from "./client-ip";
import { JoinLimiter } from "./join-limit";
import {
  HEALTH_PATH,
  HEALTHZ_PATH,
  JOIN_RATE_LIMITED_CLOSE_CODE,
  KICKED_CLOSE_CODE,
  REPLACED_CLOSE_CODE,
  RUN_OUT_STREET_MS,
  WS_PATH,
  type ClientMessage,
  type ClientMessageType,
  type ErrorCode,
  type Lobby,
  type LobbySettings,
  type ServerMessage,
} from "./protocol";
import type { PlayOutcome } from "./play";
import { serveStatic } from "./static";
import { parseClientMessage } from "./validate";
import { handResultView, playerView, tableView } from "./views";

export const DEFAULT_PORT = 3000;
/** Largest incoming WebSocket frame, in bytes. Lobby messages are tiny; bigger frames close the socket. */
export const MAX_MESSAGE_BYTES = 16 * 1024;
/**
 * How long after a hand ends the next one starts (or the game-over message is sent), in ms: the pause
 * after a win by everyone folding, or a showdown of two hands. Long enough for the TV's winner moment
 * (CLB-112), which ends about 2.5s after the result.
 */
export const NEXT_HAND_DELAY_MS = 3000;
/**
 * The extra pause for each hand shown at showdown beyond two, in ms (CLB-116). The TV flips the shown
 * hands one after another (0.25s apart) before the winner moment starts, so the pause grows a bit faster
 * than the flips: with 8 hands the moment ends about 4.05s after the result and the next deal is at 4.8s.
 */
export const NEXT_HAND_DELAY_PER_EXTRA_HAND_MS = 300;

/**
 * The extra pause after a hand that ended in an all-in run-out, in ms (CLB-126). There the TV's winner
 * moment waits for the river's slow flip, so it ends about 2.9s after the result: one more second keeps
 * it at least 0.5s clear of the next deal.
 */
export const NEXT_HAND_DELAY_AFTER_RUN_OUT_MS = 1000;

/**
 * The pause before the next deal after a hand that showed `shownHands` hands (0 for a fold win), in ms,
 * and `runOut` if it ended in an all-in run-out.
 */
export function nextHandDelay(shownHands: number, runOut = false): number {
  return (
    NEXT_HAND_DELAY_MS +
    Math.max(0, shownHands - 2) * NEXT_HAND_DELAY_PER_EXTRA_HAND_MS +
    (runOut ? NEXT_HAND_DELAY_AFTER_RUN_OUT_MS : 0)
  );
}
/** How long a room lives after its last connection (table screen or phone) closes, in ms (CLB-64). */
export const ROOM_EXPIRY_MS = 60 * 60 * 1000;
/**
 * How long a lobby that no player is in lives after its last connection closes, in ms (CLB-74).
 * Also used for a night that ended before any hand was dealt (CLB-84). Other rooms keep ROOM_EXPIRY_MS.
 */
export const EMPTY_LOBBY_EXPIRY_MS = 5 * 60 * 1000;
/**
 * How long a player can be disconnected in the lobby, before the game starts, before they lose their
 * seat, in ms (CLB-79). Long enough that a phone's screen sleeping briefly doesn't drop them. Once the
 * game has started a disconnected player always keeps their seat (invariant 26).
 */
export const LOBBY_SEAT_TIMEOUT_MS = 60 * 1000;
/** Most rooms that can be open at once that were created from one IP address (CLB-74). */
export const MAX_OPEN_ROOMS_PER_IP = 3;

// Compile-time checks that the protocol's types match the room store's.
const _settingsMatch: LobbySettings = {} as RoomSettings;
const _reasonsAreCodes: ErrorCode = "" as RoomErrorReason;
void _settingsMatch;
void _reasonsAreCodes;

/**
 * The port to listen on, from the PORT environment variable. Unset or empty means DEFAULT_PORT.
 * Throws if PORT is set to anything other than a whole number from 0 to 65535.
 */
export function portFromEnv(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return DEFAULT_PORT;
  const trimmed = value.trim();
  const port = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || port > 65535) throw new Error(`PORT must be a whole number from 0 to 65535, got "${value}".`);
  return port;
}

/**
 * The server's clock and timers: the turn timer and the next-hand delay use these. Defaults to the real
 * Date.now, setTimeout and clearTimeout; tests pass a fake one so they never wait in real time.
 * Give the room store the same `now` (RoomStoreOptions.now), since turn deadlines are read from it.
 */
export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface StartServerOptions {
  /** A folder of built web files to serve at / and /play/ (CLB-87). Defaults to none: only /health and /ws. */
  readonly staticDir?: string;
  /** Port to listen on. 0 picks a free port (tests). Defaults to DEFAULT_PORT. */
  readonly port?: number;
  /** Interface to listen on. Defaults to all interfaces. */
  readonly host?: string;
  /** The room store to use. Defaults to a fresh one. */
  readonly store?: RoomStore;
  /**
   * Milliseconds between a hand ending and the next one starting, the same after every hand. Defaults
   * to nextHandDelay(hands shown at showdown, whether it was an all-in run-out); tests pass a fixed one.
   */
  readonly nextHandDelayMs?: number;
  /** Clock and timers. Defaults to realClock. */
  readonly clock?: Clock;
  /** Milliseconds between the streets of an all-in run-out (CLB-117). Defaults to RUN_OUT_STREET_MS. */
  readonly runOutStreetMs?: number;
  /** Milliseconds a room lives after its last connection closes. Defaults to ROOM_EXPIRY_MS. */
  readonly roomExpiryMs?: number;
  /** Milliseconds a lobby with no players lives after its last connection closes. Defaults to EMPTY_LOBBY_EXPIRY_MS. */
  readonly emptyLobbyExpiryMs?: number;
  /** Milliseconds a player can be disconnected in the lobby before losing their seat. Defaults to LOBBY_SEAT_TIMEOUT_MS. */
  readonly lobbySeatTimeoutMs?: number;
  /** Most open rooms created from one IP address. Defaults to MAX_OPEN_ROOMS_PER_IP. */
  readonly maxOpenRoomsPerIp?: number;
  /**
   * Take the client's IP address from X-Forwarded-For (CLB-73): the entry `proxyHops` from the right,
   * which the trusted proxy added, never a client-supplied one further left. Turn on only behind a
   * proxy, like Render's; otherwise clients can fake it. Defaults to false (the socket address).
   */
  readonly trustProxy?: boolean;
  /** How many trusted proxies are in front of the server, when trustProxy is on. Defaults to 1. */
  readonly proxyHops?: number;
  /** Failed joins per IP address. Defaults to MAX_FAILED_JOINS per JOIN_FAILURE_WINDOW_MS, timed with `clock`. */
  readonly joinLimiter?: JoinLimiter;
}

export interface RunningServer {
  /** The port actually listened on (useful when started with port 0). */
  readonly port: number;
  /** Close every connection and stop listening. */
  close(): Promise<void>;
}

/** What the server remembers about one connection. Clients can't change this except through valid messages. */
interface Connection {
  /** "host" if this connection created the room, "player" if it joined it, null if neither yet. */
  role: "host" | "player" | null;
  roomCode: string | null;
  /**
   * The secret token this connection holds: the host token for the table screen, the player's token
   * for a phone. Identifies who acts. Null until the connection creates, joins or reconnects to a room.
   */
  token: string | null;
  /** Set once a newer connection with the same token took over. Everything it sends is ignored. */
  replaced: boolean;
  /** The client's IP address, for the failed-join limit (CLB-73) and the open-room limit (CLB-74). */
  readonly ip: string;
  /** Set once the server has started closing this connection. Everything it sends after that is ignored. */
  closing: boolean;
}

/**
 * Join failures that count towards the per-IP limit (CLB-73): the ones a stranger guessing codes gets.
 * A wrong nickname, a taken nickname or a full room means the code was right, so those don't count.
 */
const COUNTED_JOIN_FAILURES: ReadonlySet<RoomErrorReason> = new Set(["ROOM_NOT_FOUND", "GAME_STARTED", "GAME_OVER"]);

/**
 * Build the lobby every client sees from an allow-list of fields. Never includes tokens.
 * `connected` holds the ids of the players whose phone is connected right now.
 */
export function lobbyView(room: Room, connected: ReadonlySet<string>): Lobby {
  return {
    roomCode: room.code,
    phase: room.phase,
    players: room.players.map((p) => ({ id: p.id, nickname: p.nickname, connected: connected.has(p.id) })),
    settings: {
      startingStack: room.settings.startingStack,
      blindSpeed: room.settings.blindSpeed,
      turnTimerSeconds: room.settings.turnTimerSeconds,
    },
  };
}

export function startServer(options: StartServerOptions = {}): Promise<RunningServer> {
  const clock = options.clock ?? realClock;
  const store = options.store ?? new RoomStore({ now: () => clock.now() });
  const fixedNextHandDelayMs = options.nextHandDelayMs;
  const runOutStreetMs = options.runOutStreetMs ?? RUN_OUT_STREET_MS;
  const roomExpiryMs = options.roomExpiryMs ?? ROOM_EXPIRY_MS;
  const emptyLobbyExpiryMs = options.emptyLobbyExpiryMs ?? EMPTY_LOBBY_EXPIRY_MS;
  const lobbySeatTimeoutMs = options.lobbySeatTimeoutMs ?? LOBBY_SEAT_TIMEOUT_MS;
  const maxOpenRoomsPerIp = options.maxOpenRoomsPerIp ?? MAX_OPEN_ROOMS_PER_IP;
  const trustProxy = options.trustProxy ?? false;
  const proxyHops = options.proxyHops ?? 1;
  const joinLimiter = options.joinLimiter ?? new JoinLimiter({ now: () => clock.now() });
  const connections = new Map<WebSocket, Connection>();
  /** The pending next-hand timer of each room and when it is due, by room code. At most one per room. */
  const nextHandTimers = new Map<string, { readonly handle: unknown; readonly dueAt: number }>();
  /**
   * Rooms paused (CLB-76) while their next hand was waiting to be dealt: how many ms of the next-hand
   * delay were left, by room code. Resuming starts the timer again with that much.
   */
  const pausedNextHand = new Map<string, number>();
  /** The pending next street of each room's all-in run-out (CLB-117) and when it is due, by room code. */
  const runOutTimers = new Map<string, { readonly handle: unknown; readonly dueAt: number }>();
  /** Rooms paused during a run-out: how many ms were left until its next street, by room code. */
  const pausedRunOut = new Map<string, number>();
  /** The running turn timer of each room and the turn it was set for, by room code. At most one per room. */
  const turnTimers = new Map<string, { readonly turnId: number; readonly handle: unknown }>();
  /** The pending deletion of each room with no connections left, by room code (CLB-64). */
  const expiryTimers = new Map<string, unknown>();
  /**
   * The pending seat removal of each player disconnected in the lobby (CLB-79), by player token,
   * with the room it belongs to. At most one per player.
   */
  const seatTimers = new Map<string, { readonly roomCode: string; readonly handle: unknown }>();
  /** The live connection holding each token (host and player tokens). At most one per token. */
  const byToken = new Map<string, WebSocket>();
  /** The codes of the open rooms each IP address created (CLB-74). A code leaves when its room is deleted. */
  const roomsByIp = new Map<string, Set<string>>();
  /** The IP address each open room was created from, by room code. */
  const roomIp = new Map<string, string>();

  /**
   * How many of this IP's rooms count towards its limit: lobbies and games in progress. A room whose
   * night is over no longer counts (CLB-83), even before it is deleted, unless it ended before any hand
   * was dealt (CLB-84): that one keeps counting until it is deleted.
   */
  const openRoomCount = (ip: string): number => {
    let count = 0;
    for (const code of roomsByIp.get(ip) ?? []) {
      const room = store.getRoom(code);
      if (room !== undefined && (room.phase !== "over" || room.hand === null)) count++;
    }
    return count;
  };

  const rememberRoom = (ip: string, roomCode: string): void => {
    let codes = roomsByIp.get(ip);
    if (!codes) roomsByIp.set(ip, (codes = new Set()));
    codes.add(roomCode);
    roomIp.set(roomCode, ip);
  };

  /** The room is gone: give its slot back to the IP address that created it. */
  const forgetRoom = (roomCode: string): void => {
    const ip = roomIp.get(roomCode);
    roomIp.delete(roomCode);
    if (ip === undefined) return;
    const codes = roomsByIp.get(ip);
    codes?.delete(roomCode);
    if (codes?.size === 0) roomsByIp.delete(ip);
  };

  /** Ids of the room's players whose phone is connected right now. */
  const connectedIds = (roomCode: string): Set<string> => {
    const ids = new Set<string>();
    for (const conn of connections.values()) {
      if (conn.roomCode !== roomCode || conn.role !== "player") continue;
      const player = store.playerByToken(roomCode, conn.token);
      if (player) ids.add(player.id);
    }
    return ids;
  };

  const clearNextHand = (roomCode: string): void => {
    const timer = nextHandTimers.get(roomCode);
    if (timer !== undefined) clock.clearTimeout(timer.handle);
    nextHandTimers.delete(roomCode);
    pausedNextHand.delete(roomCode);
  };

  const clearRunOut = (roomCode: string): void => {
    const timer = runOutTimers.get(roomCode);
    if (timer !== undefined) clock.clearTimeout(timer.handle);
    runOutTimers.delete(roomCode);
    pausedRunOut.delete(roomCode);
  };

  const clearTurnTimer = (roomCode: string): void => {
    const timer = turnTimers.get(roomCode);
    if (timer !== undefined) clock.clearTimeout(timer.handle);
    turnTimers.delete(roomCode);
  };

  /** Cancel a room's pending deletion: someone is connected to it again. */
  const cancelExpiry = (roomCode: string): void => {
    const timer = expiryTimers.get(roomCode);
    if (timer !== undefined) clock.clearTimeout(timer);
    expiryTimers.delete(roomCode);
  };

  /** Cancel a player's lobby seat countdown, if one is running: they came back, or it no longer applies. */
  const cancelSeatTimer = (token: string): void => {
    const timer = seatTimers.get(token);
    if (timer !== undefined) clock.clearTimeout(timer.handle);
    seatTimers.delete(token);
  };

  /** Cancel every lobby seat countdown in the room: the game started, the night ended or the room is gone. */
  const cancelSeatTimers = (roomCode: string): void => {
    for (const [token, timer] of seatTimers) {
      if (timer.roomCode !== roomCode) continue;
      clock.clearTimeout(timer.handle);
      seatTimers.delete(token);
    }
  };

  /**
   * If nobody (table screen or phone) is connected to the room any more, delete it after roomExpiryMs,
   * or after emptyLobbyExpiryMs if it's a lobby with no players in it (CLB-74). On deletion every timer
   * the room owns is cleared, so nothing fires on a deleted room, and its creator's slot is freed.
   */
  const expireIfEmpty = (roomCode: string): void => {
    const room = store.getRoom(roomCode);
    if (!room) return;
    for (const conn of connections.values()) if (conn.roomCode === roomCode) return;
    cancelExpiry(roomCode);
    // A night that ended before any hand was dealt (CLB-84) is cleaned up as fast as an empty lobby.
    const emptyLobby = (room.phase === "lobby" && room.players.length === 0) || (room.phase === "over" && room.hand === null);
    const timer = clock.setTimeout(() => {
      expiryTimers.delete(roomCode);
      clearNextHand(roomCode);
      clearRunOut(roomCode);
      clearTurnTimer(roomCode);
      cancelSeatTimers(roomCode);
      store.deleteRoom(roomCode);
      forgetRoom(roomCode);
    }, emptyLobby ? emptyLobbyExpiryMs : roomExpiryMs);
    expiryTimers.set(roomCode, timer);
  };

  const send = (ws: WebSocket, message: ServerMessage): void => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  };

  const sendError = (ws: WebSocket, code: ErrorCode, message: string, requestType?: ClientMessageType): void => {
    send(ws, requestType ? { type: "error", code, message, requestType } : { type: "error", code, message });
  };

  const broadcastLobby = (roomCode: string): void => {
    const room = store.getRoom(roomCode);
    if (!room) return;
    const message: ServerMessage = { type: "lobby", lobby: lobbyView(room, connectedIds(room.code)) };
    for (const [ws, conn] of connections) {
      if (conn.roomCode === room.code) send(ws, message);
    }
  };

  /** Send one connection its own view of the room's hand: the table view to the host, a player's own view to a phone. */
  const sendView = (ws: WebSocket, conn: Connection, room: Room, connected: ReadonlySet<string>): void => {
    if (conn.role === "host") {
      const table = tableView(room, connected);
      if (table) send(ws, { type: "tableView", view: table, serverNow: clock.now() });
    } else if (conn.role === "player") {
      const player = store.playerByToken(room.code, conn.token);
      const view = player ? playerView(room, player.id, connected) : null;
      if (view) send(ws, { type: "playerView", view, serverNow: clock.now() });
    }
  };

  /**
   * Send every connection in the room its own view of the hand, then the result if the hand just ended.
   * If it ended in an all-in run-out (CLB-117), the result waits: the run-out starts instead, and the
   * result is sent with the river.
   */
  const broadcastHand = (roomCode: string, withResult: boolean): void => {
    const room = store.getRoom(roomCode);
    if (!room || !room.hand) return;
    const connected = connectedIds(room.code);
    const result = withResult ? handResultView(room.hand, room.runOutBoard) : null;
    if (withResult && room.runOutBoard !== null && !runOutTimers.has(room.code) && !pausedRunOut.has(room.code)) {
      scheduleRunOutStreet(room.code, runOutStreetMs);
    }
    for (const [ws, conn] of connections) {
      if (conn.roomCode === room.code) sendView(ws, conn, room, connected);
    }
    if (result) {
      const message: ServerMessage = { type: "handResult", result };
      for (const [ws, conn] of connections) if (conn.roomCode === room.code) send(ws, message);
      scheduleNextHand(room.code, fixedNextHandDelayMs ?? nextHandDelay(result.revealed.length, room.hand.runOut !== null));
    }
    syncTurnTimer(room.code);
  };

  /** Tell everyone in the room the night is over, with the final standings. */
  const gameOverMessage = (over: GameOver): ServerMessage => ({
    type: "gameOver",
    reason: over.reason,
    winner: over.winner,
    standings: over.standings.map((s) => ({
      place: s.place,
      playerId: s.playerId,
      nickname: s.nickname,
      chips: s.chips,
      kicked: s.kicked,
    })),
  });

  const broadcastGameOver = (roomCode: string, over: GameOver): void => {
    clearTurnTimer(roomCode);
    broadcastLobby(roomCode);
    const message = gameOverMessage(over);
    for (const [ws, conn] of connections) if (conn.roomCode === roomCode) send(ws, message);
  };

  /** Hand this connection's token over to a newer connection: tell the old one, stop listening to it and close it. */
  const replace = (old: WebSocket): void => {
    const oldConn = connections.get(old);
    if (oldConn) oldConn.replaced = true;
    connections.delete(old);
    send(old, { type: "replaced" });
    old.close(REPLACED_CLOSE_CODE, "Replaced by a newer connection");
  };

  /**
   * The host kicked this player (CLB-77, CLB-78): if their phone is connected, tell it, stop listening to it
   * (anything it still sends is ignored) and close it. Their token is already gone from the store.
   */
  const disconnectKicked = (token: string): void => {
    const ws = byToken.get(token);
    byToken.delete(token);
    if (ws === undefined) return;
    const conn = connections.get(ws);
    if (conn) conn.closing = true;
    connections.delete(ws);
    send(ws, { type: "kicked" });
    ws.close(KICKED_CLOSE_CODE, "Removed by the host");
  };

  /**
   * A player's phone disconnected in the lobby (CLB-79): if it doesn't come back within
   * lobbySeatTimeoutMs, remove them the way a kick does (their token stops working), tell everyone,
   * and let the room expire if that left it empty with nobody connected.
   */
  const startSeatTimer = (roomCode: string, token: string): void => {
    cancelSeatTimer(token);
    const handle = clock.setTimeout(() => {
      seatTimers.delete(token);
      try {
        const room = store.getRoom(roomCode);
        const player = store.playerByToken(roomCode, token);
        // Only still-disconnected players in a room that's still in the lobby lose their seat.
        if (!room || room.phase !== "lobby" || !player || byToken.has(token)) return;
        store.removePlayer(roomCode, player.id);
        broadcastLobby(roomCode);
        expireIfEmpty(roomCode);
      } catch (e) {
        console.error("Unexpected error removing a disconnected lobby player:", e);
      }
    }, lobbySeatTimeoutMs);
    seatTimers.set(token, { roomCode, handle });
  };

  /** A connection closed. If it still held its token the player (or host) is now disconnected; the game carries on. */
  const onClose = (ws: WebSocket): void => {
    const conn = connections.get(ws);
    connections.delete(ws);
    if (conn?.roomCode != null) expireIfEmpty(conn.roomCode);
    if (!conn || conn.token === null || byToken.get(conn.token) !== ws) return;
    byToken.delete(conn.token);
    // In the lobby, everyone sees the player as disconnected at once, and their seat is held for a while (CLB-79).
    if (conn.role === "player" && conn.roomCode !== null && store.getRoom(conn.roomCode)?.phase === "lobby") {
      broadcastLobby(conn.roomCode);
      startSeatTimer(conn.roomCode, conn.token);
      return;
    }
    // Nothing in the game changes (invariant 26); everyone's table view just shows the player as disconnected.
    if (conn.role === "player" && conn.roomCode !== null && store.getRoom(conn.roomCode)?.phase === "playing") {
      broadcastHand(conn.roomCode, false);
    }
  };

  /** Refuse a join or reconnect from an IP with too many recent failures, and close the connection. */
  const refuseRateLimited = (ws: WebSocket, conn: Connection, inReplyTo: "joinRoom" | "reconnect"): void => {
    sendError(ws, "JOIN_RATE_LIMITED", "Too many failed attempts. Wait a minute and try again.", inReplyTo);
    conn.closing = true;
    ws.close(JOIN_RATE_LIMITED_CLOSE_CODE, "Too many failed joins");
  };

  /** Give the connection its seat back from its secret token, then send it everything its screen shows now. */
  const reconnect = (ws: WebSocket, conn: Connection, roomCode: string, token: string): void => {
    // Failed reconnects share the wrong-room-code limit (CLB-83): a blocked IP is refused and closed.
    if (joinLimiter.isBlocked(conn.ip)) return refuseRateLimited(ws, conn, "reconnect");
    const owner = store.tokenOwner(roomCode, token);
    const room = owner ? store.getRoom(roomCode) : undefined;
    if (!owner || !room) {
      joinLimiter.recordFailure(conn.ip);
      // The same answer for an unknown room and a wrong token, so a guess learns nothing.
      return sendError(ws, "RECONNECT_FAILED", "Couldn't get back into that game. Check the code or join again.", "reconnect");
    }
    const old = byToken.get(token);
    if (old !== undefined && old !== ws) replace(old);
    cancelExpiry(room.code);
    cancelSeatTimer(token);
    conn.role = owner.role;
    conn.roomCode = room.code;
    conn.token = token;
    byToken.set(token, ws);
    send(
      ws,
      owner.role === "host"
        ? { type: "reconnected", roomCode: room.code, role: "host" }
        : {
            type: "reconnected",
            roomCode: room.code,
            role: "player",
            playerId: owner.player.id,
            nickname: owner.player.nickname,
          },
    );
    // In the lobby everyone sees the player is back (CLB-79); otherwise only this screen needs the lobby.
    if (owner.role === "player" && room.phase === "lobby") broadcastLobby(room.code);
    else send(ws, { type: "lobby", lobby: lobbyView(room, connectedIds(room.code)) });
    if (room.hand) {
      // A player coming back changes everyone's table view (they show as connected again).
      if (owner.role === "player" && room.phase === "playing") broadcastHand(room.code, false);
      else sendView(ws, conn, room, connectedIds(room.code));
      // Mid run-out (CLB-117) a reconnecting screen gets the board so far; the result comes after the river.
      const result = handResultView(room.hand, room.runOutBoard);
      if (result) send(ws, { type: "handResult", result });
    }
    if (room.gameOver) send(ws, gameOverMessage(room.gameOver));
  };

  /**
   * Make the room's turn timer match its current turn (CLB-60): keep it if it's already set for this
   * turn, otherwise cancel it and, if someone is to act, set one for when their time runs out. The
   * timer remembers its turn, and the store ignores it if that turn has already ended. It runs whether
   * or not the player is connected (invariant 26).
   */
  function syncTurnTimer(roomCode: string): void {
    const room = store.getRoom(roomCode);
    const turn = room?.turn ?? null;
    // A paused game's turn timer is stopped (CLB-76); resuming sets it again for the time that was left.
    if (room?.pausedAt != null) return clearTurnTimer(roomCode);
    const current = turnTimers.get(roomCode);
    if (current !== undefined && turn !== null && current.turnId === turn.id) return;
    clearTurnTimer(roomCode);
    if (turn === null) return;
    const turnId = turn.id;
    const handle = clock.setTimeout(() => {
      if (turnTimers.get(roomCode)?.turnId === turnId) turnTimers.delete(roomCode);
      try {
        playTimeOut(roomCode, turnId);
      } catch (e) {
        console.error("Unexpected error when a turn timed out:", e);
      }
    }, Math.max(0, turn.endsAt - clock.now()));
    turnTimers.set(roomCode, { turnId, handle });
  }

  /**
   * Play a timed-out turn (invariant 17). A hand is never left without a running turn timer
   * (CLB-82): if the timeout action throws or is rejected, the player is folded instead; if that
   * fails too, the night ends as if the host had ended it, so everyone sees the standings.
   */
  function playTimeOut(roomCode: string, turnId: number): void {
    let outcome: PlayOutcome | null;
    try {
      outcome = store.timeOut(roomCode, turnId);
      if (outcome !== null && !outcome.ok) throw new Error(`The timeout action was rejected: ${outcome.reason}`);
    } catch (e) {
      console.error("Unexpected error when a turn timed out; folding the player instead:", e);
      try {
        outcome = store.foldTimedOut(roomCode, turnId);
        if (outcome !== null && !outcome.ok) throw new Error(`The forced fold was rejected: ${outcome.reason}`);
      } catch (foldError) {
        console.error("Folding the timed-out player failed too; ending the night:", foldError);
        return endNightAfterError(roomCode);
      }
    }
    try {
      if (outcome?.ok) broadcastHand(roomCode, outcome.live.result !== null);
    } catch (e) {
      console.error("Unexpected error sending the hand after a timeout:", e);
      // The turn moved on even if sending failed: make sure the next turn has its timer.
      syncTurnTimer(roomCode);
    }
  }

  /**
   * End the night as host-ended because a timed-out turn could not be played (CLB-82): the same
   * path as the host's endNight. If even that throws, the room is still marked over so it never
   * waits on a turn that can't end.
   */
  function endNightAfterError(roomCode: string): void {
    cancelSeatTimers(roomCode);
    clearNextHand(roomCode);
    clearRunOut(roomCode);
    clearTurnTimer(roomCode);
    let over: GameOver;
    try {
      over = store.endNight(roomCode);
    } catch (e) {
      console.error("Ending the night after a failed timeout failed too; stopping the room:", e);
      store.haltAfterError(roomCode);
      return broadcastLobby(roomCode);
    }
    broadcastGameOver(roomCode, over);
  }

  /**
   * Reveal the next street of the room's all-in run-out (CLB-117) in `delayMs`: everyone gets their view
   * with it, and after the river the hand's result (which starts the next-hand pause). While paused the
   * time left waits for the resume. The engine's result is already final; this only paces what is sent.
   */
  function scheduleRunOutStreet(roomCode: string, delayMs: number): void {
    clearRunOut(roomCode);
    if (store.getRoom(roomCode)?.pausedAt != null) {
      pausedRunOut.set(roomCode, delayMs);
      return;
    }
    const handle = clock.setTimeout(() => {
      runOutTimers.delete(roomCode);
      try {
        const step = store.advanceRunOut(roomCode);
        if (step === null) return;
        if (step.done) return broadcastHand(roomCode, true);
        broadcastHand(roomCode, false);
        scheduleRunOutStreet(roomCode, runOutStreetMs);
      } catch (e) {
        console.error("Unexpected error revealing the next street of a run-out:", e);
      }
    }, delayMs);
    runOutTimers.set(roomCode, { handle, dueAt: clock.now() + delayMs });
  }

  /**
   * The night ended during an all-in run-out (CLB-117): the store now shows the whole board, so send
   * everyone their view and the hand's result before the night's end. No next hand is scheduled.
   */
  function finishRunOutEarly(roomCode: string): void {
    const room = store.getRoom(roomCode);
    if (!room || !room.hand) return;
    const connected = connectedIds(room.code);
    for (const [ws, conn] of connections) if (conn.roomCode === room.code) sendView(ws, conn, room, connected);
    const result = handResultView(room.hand, room.runOutBoard);
    if (!result) return;
    const message: ServerMessage = { type: "handResult", result };
    for (const [ws, conn] of connections) if (conn.roomCode === room.code) send(ws, message);
  }

  /**
   * After a hand ends, wait `delayMs` (the pause for that hand, or what was left of it when the game was
   * paused), then deal the next hand or, if the game is over, end the night.
   */
  function scheduleNextHand(roomCode: string, delayMs: number): void {
    clearNextHand(roomCode);
    // A hand that ends while paused (a kick can end one, CLB-78) waits for the resume to count down.
    if (store.getRoom(roomCode)?.pausedAt != null) {
      pausedNextHand.set(roomCode, delayMs);
      return;
    }
    const handle = clock.setTimeout(() => {
      nextHandTimers.delete(roomCode);
      try {
        const outcome = store.nextHand(roomCode);
        if (outcome.gameOver) return broadcastGameOver(roomCode, outcome.gameOver);
        // One player holds every chip but someone can still rebuy: show everyone, and wait for a rebuy.
        if (outcome.waitingForRebuy) return broadcastHand(roomCode, false);
        // The new hand may already be over (everyone all-in from the blinds); then send its result too.
        broadcastHand(roomCode, store.getRoom(roomCode)?.hand?.result != null);
      } catch (e) {
        console.error("Unexpected error starting the next hand:", e);
      }
    }, delayMs);
    nextHandTimers.set(roomCode, { handle, dueAt: clock.now() + delayMs });
  }

  const handle = (ws: WebSocket, conn: Connection, message: ClientMessage): void => {
    switch (message.type) {
      case "createRoom": {
        if (conn.roomCode !== null) {
          return sendError(ws, "ALREADY_IN_ROOM", "This screen is already in a room.", message.type);
        }
        // One IP address can only have so many rooms open at once (CLB-74), so it can't fill the code space.
        if (openRoomCount(conn.ip) >= maxOpenRoomsPerIp) {
          return sendError(
            ws,
            "ROOM_LIMIT_REACHED",
            `Your network already has ${maxOpenRoomsPerIp} rooms open. Use one of those, or try again a few minutes after closing one.`,
            message.type,
          );
        }
        const roomCode = store.createRoom();
        rememberRoom(conn.ip, roomCode);
        const hostToken = store.getRoom(roomCode)!.hostToken;
        conn.role = "host";
        conn.roomCode = roomCode;
        conn.token = hostToken;
        byToken.set(hostToken, ws);
        send(ws, { type: "roomCreated", roomCode, hostToken });
        return broadcastLobby(roomCode);
      }
      case "joinRoom": {
        if (conn.roomCode !== null) {
          return sendError(ws, "ALREADY_IN_ROOM", "This device is already in a room.", message.type);
        }
        // Too many failed joins from this IP lately: refuse without looking the room up, and close.
        if (joinLimiter.isBlocked(conn.ip)) return refuseRateLimited(ws, conn, message.type);
        let joined;
        try {
          joined = store.joinRoom(message.roomCode, message.nickname);
        } catch (e) {
          if (e instanceof RoomError && COUNTED_JOIN_FAILURES.has(e.reason)) joinLimiter.recordFailure(conn.ip);
          throw e;
        }
        const room = store.getRoom(message.roomCode)!;
        cancelExpiry(room.code);
        conn.role = "player";
        conn.roomCode = room.code;
        conn.token = joined.token;
        byToken.set(joined.token, ws);
        send(ws, {
          type: "joined",
          roomCode: room.code,
          playerId: joined.playerId,
          nickname: joined.nickname,
          token: joined.token,
        });
        return broadcastLobby(room.code);
      }
      case "updateSettings": {
        if (conn.role !== "host" || conn.roomCode === null) {
          return sendError(ws, "NOT_HOST", "Only the host can change the settings.", message.type);
        }
        store.updateSettings(conn.roomCode, message.settings);
        return broadcastLobby(conn.roomCode);
      }
      case "startGame": {
        if (conn.role !== "host" || conn.roomCode === null) {
          return sendError(ws, "NOT_HOST", "Only the host can start the game.", message.type);
        }
        store.startGame(conn.roomCode);
        // From now on a disconnected player keeps their seat (invariant 26).
        cancelSeatTimers(conn.roomCode);
        broadcastLobby(conn.roomCode);
        return broadcastHand(conn.roomCode, true);
      }
      case "act": {
        // The player is whoever this connection joined as (looked up by its own token), never an id
        // from the message.
        const player = conn.role === "player" ? store.playerByToken(conn.roomCode, conn.token) : undefined;
        if (!player || conn.roomCode === null) {
          return sendError(ws, "NOT_A_PLAYER", "Only a player in this room can act.", message.type);
        }
        const outcome = store.act(conn.roomCode, player.id, message.action, message.turnId);
        if (!outcome.ok) return sendError(ws, "ACTION_REJECTED", outcome.reason, message.type);
        return broadcastHand(conn.roomCode, outcome.live.result !== null);
      }
      case "reconnect": {
        if (conn.roomCode !== null) {
          return sendError(ws, "ALREADY_IN_ROOM", "This device is already in a room.", message.type);
        }
        return reconnect(ws, conn, message.roomCode, message.token);
      }
      case "rebuy": {
        // As for act: the player is whoever this connection joined as, never an id from the message.
        const player = conn.role === "player" ? store.playerByToken(conn.roomCode, conn.token) : undefined;
        if (!player || conn.roomCode === null) {
          return sendError(ws, "NOT_A_PLAYER", "Only a player in this room can rebuy.", message.type);
        }
        const outcome = store.rebuy(conn.roomCode, player.id);
        // The last rebuy left them holding every chip (CLB-119): the night is over.
        if (outcome.gameOver) {
          clearNextHand(conn.roomCode);
          return broadcastGameOver(conn.roomCode, outcome.gameOver);
        }
        // If the night was waiting, a new hand was just dealt (and may already be over if everyone
        // was all-in from the blinds); otherwise everyone's view just shows the rebuy is in.
        return broadcastHand(conn.roomCode, outcome.dealt && store.getRoom(conn.roomCode)?.hand?.result != null);
      }
      case "kickPlayer": {
        // Only the table screen that created the room (or reconnected with its host token) can kick (invariant 28).
        if (conn.role !== "host" || conn.roomCode === null) {
          return sendError(ws, "NOT_HOST", "Only the host can kick a player.", message.type);
        }
        if (store.getRoom(conn.roomCode)?.phase !== "playing") {
          const removed = store.removePlayer(conn.roomCode, message.playerId);
          cancelSeatTimer(removed.token);
          disconnectKicked(removed.token);
          return broadcastLobby(conn.roomCode);
        }
        // During a game (CLB-78): the engine folds their hand and the hand carries on without them.
        // Their connection is closed first, so they never get another view with anyone's cards.
        const outcome = store.kickPlayer(conn.roomCode, message.playerId);
        disconnectKicked(outcome.player.token);
        broadcastLobby(conn.roomCode);
        if (outcome.gameOver) {
          clearNextHand(conn.roomCode);
          return broadcastGameOver(conn.roomCode, outcome.gameOver);
        }
        // Sends the result if folding their hand ended it, then the next hand follows as usual; if the
        // turn moved on, the turn timer is set for the next player.
        return broadcastHand(conn.roomCode, outcome.handEnded);
      }
      case "pause": {
        // Only the table screen that created the room (or reconnected with its host token) can pause (invariant 28).
        if (conn.role !== "host" || conn.roomCode === null) {
          return sendError(ws, "NOT_HOST", "Only the host can pause the game.", message.type);
        }
        store.pause(conn.roomCode);
        // Stop the clocks: the turn timer, and the next hand if it was waiting to be dealt.
        const waiting = nextHandTimers.get(conn.roomCode);
        clearNextHand(conn.roomCode);
        if (waiting !== undefined) pausedNextHand.set(conn.roomCode, Math.max(0, waiting.dueAt - clock.now()));
        // An all-in run-out (CLB-117) stops too, and carries on with the time that was left.
        const street = runOutTimers.get(conn.roomCode);
        clearRunOut(conn.roomCode);
        if (street !== undefined) pausedRunOut.set(conn.roomCode, Math.max(0, street.dueAt - clock.now()));
        clearTurnTimer(conn.roomCode);
        return broadcastHand(conn.roomCode, false);
      }
      case "resume": {
        if (conn.role !== "host" || conn.roomCode === null) {
          return sendError(ws, "NOT_HOST", "Only the host can resume the game.", message.type);
        }
        store.resume(conn.roomCode);
        const nextHandLeft = pausedNextHand.get(conn.roomCode);
        if (nextHandLeft !== undefined) scheduleNextHand(conn.roomCode, nextHandLeft);
        const runOutLeft = pausedRunOut.get(conn.roomCode);
        if (runOutLeft !== undefined) scheduleRunOutStreet(conn.roomCode, runOutLeft);
        // Sets the turn timer again for the time the player had left.
        return broadcastHand(conn.roomCode, false);
      }
      case "endNight": {
        if (conn.role !== "host" || conn.roomCode === null) {
          return sendError(ws, "NOT_HOST", "Only the host can end the night.", message.type);
        }
        const runningOut = store.getRoom(conn.roomCode)?.runOutBoard != null;
        const over = store.endNight(conn.roomCode);
        cancelSeatTimers(conn.roomCode);
        clearNextHand(conn.roomCode);
        clearRunOut(conn.roomCode);
        clearTurnTimer(conn.roomCode);
        // Ended mid run-out (CLB-117): the hand was already decided, so show its whole board and result first.
        if (runningOut) finishRunOutEarly(conn.roomCode);
        return broadcastGameOver(conn.roomCode, over);
      }
    }
  };

  const onMessage = (ws: WebSocket, conn: Connection, data: RawData, isBinary: boolean): void => {
    // A connection that a newer one took over is ignored completely.
    if (conn.replaced || conn.closing) return;
    if (isBinary) return sendError(ws, "BAD_JSON", "Messages must be JSON text.");
    const parsed = parseClientMessage(data.toString());
    if (!parsed.ok) return sendError(ws, parsed.code, parsed.message, parsed.requestType);
    try {
      handle(ws, conn, parsed.message);
    } catch (e) {
      // The room store and engine check everything before changing anything, so a throw means nothing changed.
      if (e instanceof RoomError) return sendError(ws, e.reason, e.message, parsed.message.type);
      if (e instanceof TableError) return sendError(ws, "CANNOT_START", e.message, parsed.message.type);
      console.error("Unexpected error handling a message:", e);
      sendError(ws, "INTERNAL_ERROR", "Something went wrong. Please try again.", parsed.message.type);
    }
  };

  const http = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "").split("?")[0];
    if (req.method === "GET" && (path === HEALTH_PATH || path === HEALTHZ_PATH)) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    const notFound = () => {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not found");
    };
    if (options.staticDir === undefined) return notFound();
    serveStatic(options.staticDir, req, res).then((served) => {
      if (!served) notFound();
    }, notFound);
  });

  const wss = new WebSocketServer({ server: http, path: WS_PATH, maxPayload: MAX_MESSAGE_BYTES });
  wss.on("connection", (ws, req) => {
    const conn: Connection = {
      role: null,
      roomCode: null,
      token: null,
      replaced: false,
      ip: clientIp(req, { trustProxy, proxyHops }),
      closing: false,
    };
    connections.set(ws, conn);
    ws.on("message", (data, isBinary) => onMessage(ws, conn, data, isBinary));
    // The player keeps their seat when their connection closes, and can come back with `reconnect`.
    ws.on("close", () => onClose(ws));
    ws.on("error", () => onClose(ws));
  });

  return new Promise((resolve, reject) => {
    http.once("error", reject);
    http.listen(options.port ?? DEFAULT_PORT, options.host, () => {
      http.off("error", reject);
      const { port } = http.address() as AddressInfo;
      resolve({
        port,
        close: () =>
          new Promise<void>((done, fail) => {
            for (const timer of nextHandTimers.values()) clock.clearTimeout(timer.handle);
            nextHandTimers.clear();
            pausedNextHand.clear();
            for (const timer of runOutTimers.values()) clock.clearTimeout(timer.handle);
            runOutTimers.clear();
            pausedRunOut.clear();
            for (const timer of turnTimers.values()) clock.clearTimeout(timer.handle);
            turnTimers.clear();
            for (const timer of expiryTimers.values()) clock.clearTimeout(timer);
            expiryTimers.clear();
            for (const timer of seatTimers.values()) clock.clearTimeout(timer.handle);
            seatTimers.clear();
            for (const ws of wss.clients) ws.terminate();
            connections.clear();
            byToken.clear();
            roomsByIp.clear();
            roomIp.clear();
            wss.close();
            http.close((err) => (err ? fail(err) : done()));
          }),
      });
    });
  });
}
