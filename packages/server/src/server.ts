// The game server's network layer (CLB-56): an HTTP server with GET /health and a WebSocket
// endpoint that puts the room store on the network. The table screen connects as host (by
// creating a room); phones connect as players (by joining one).
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { TableError } from "@clubhouse/engine";
import { RoomError, RoomStore, type GameOver, type Room, type RoomErrorReason, type RoomSettings } from "./rooms";
import {
  HEALTH_PATH,
  WS_PATH,
  type ClientMessage,
  type ClientMessageType,
  type ErrorCode,
  type Lobby,
  type LobbySettings,
  type ServerMessage,
} from "./protocol";
import { parseClientMessage } from "./validate";
import { handResultView, playerView, tableView } from "./views";

export const DEFAULT_PORT = 3000;
/** Largest incoming WebSocket frame, in bytes. Lobby messages are tiny; bigger frames close the socket. */
export const MAX_MESSAGE_BYTES = 16 * 1024;
/** How long after a hand ends the next one starts (or the game-over message is sent), in ms. */
export const NEXT_HAND_DELAY_MS = 4000;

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

export interface StartServerOptions {
  /** Port to listen on. 0 picks a free port (tests). Defaults to DEFAULT_PORT. */
  readonly port?: number;
  /** Interface to listen on. Defaults to all interfaces. */
  readonly host?: string;
  /** The room store to use. Defaults to a fresh one. */
  readonly store?: RoomStore;
  /** Milliseconds between a hand ending and the next one starting. Defaults to NEXT_HAND_DELAY_MS; tests pass a short one. */
  readonly nextHandDelayMs?: number;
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
  /** The secret token this connection got when it joined (players only). Identifies who acts. */
  token: string | null;
}

/** Build the lobby every client sees from an allow-list of fields. Never includes tokens. */
export function lobbyView(room: Room): Lobby {
  return {
    roomCode: room.code,
    phase: room.phase,
    players: room.players.map((p) => ({ id: p.id, nickname: p.nickname })),
    settings: {
      startingStack: room.settings.startingStack,
      blindSpeed: room.settings.blindSpeed,
      turnTimerSeconds: room.settings.turnTimerSeconds,
    },
  };
}

export function startServer(options: StartServerOptions = {}): Promise<RunningServer> {
  const store = options.store ?? new RoomStore();
  const nextHandDelayMs = options.nextHandDelayMs ?? NEXT_HAND_DELAY_MS;
  const connections = new Map<WebSocket, Connection>();
  /** The pending next-hand timer of each room, by room code. At most one per room. */
  const nextHandTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const clearNextHand = (roomCode: string): void => {
    const timer = nextHandTimers.get(roomCode);
    if (timer !== undefined) clearTimeout(timer);
    nextHandTimers.delete(roomCode);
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
    const message: ServerMessage = { type: "lobby", lobby: lobbyView(room) };
    for (const [ws, conn] of connections) {
      if (conn.roomCode === room.code) send(ws, message);
    }
  };

  /** Send every connection in the room its own view of the hand, then the result if the hand just ended. */
  const broadcastHand = (roomCode: string, withResult: boolean): void => {
    const room = store.getRoom(roomCode);
    if (!room || !room.hand) return;
    const table = tableView(room);
    const result = withResult ? handResultView(room.hand) : null;
    for (const [ws, conn] of connections) {
      if (conn.roomCode !== room.code) continue;
      if (conn.role === "host") {
        if (table) send(ws, { type: "tableView", view: table });
      } else if (conn.role === "player") {
        const player = store.playerByToken(room.code, conn.token);
        const view = player ? playerView(room, player.id) : null;
        if (view) send(ws, { type: "playerView", view });
      }
    }
    if (result) {
      const message: ServerMessage = { type: "handResult", result };
      for (const [ws, conn] of connections) if (conn.roomCode === room.code) send(ws, message);
      scheduleNextHand(room.code);
    }
  };

  /** Tell everyone in the room the night is over, with the final standings. */
  const broadcastGameOver = (roomCode: string, over: GameOver): void => {
    broadcastLobby(roomCode);
    const message: ServerMessage = {
      type: "gameOver",
      reason: over.reason,
      winner: over.winner,
      standings: over.standings.map((s) => ({ place: s.place, playerId: s.playerId, nickname: s.nickname, chips: s.chips })),
    };
    for (const [ws, conn] of connections) if (conn.roomCode === roomCode) send(ws, message);
  };

  /** After a hand ends, wait nextHandDelayMs, then deal the next hand or, if the game is over, end the night. */
  function scheduleNextHand(roomCode: string): void {
    clearNextHand(roomCode);
    const timer = setTimeout(() => {
      nextHandTimers.delete(roomCode);
      try {
        const outcome = store.nextHand(roomCode);
        if (outcome.gameOver) return broadcastGameOver(roomCode, outcome.gameOver);
        // The new hand may already be over (everyone all-in from the blinds); then send its result too.
        broadcastHand(roomCode, store.getRoom(roomCode)?.hand?.result != null);
      } catch (e) {
        console.error("Unexpected error starting the next hand:", e);
      }
    }, nextHandDelayMs);
    nextHandTimers.set(roomCode, timer);
  }

  const handle = (ws: WebSocket, conn: Connection, message: ClientMessage): void => {
    switch (message.type) {
      case "createRoom": {
        if (conn.roomCode !== null) {
          return sendError(ws, "ALREADY_IN_ROOM", "This screen is already in a room.", message.type);
        }
        const roomCode = store.createRoom();
        conn.role = "host";
        conn.roomCode = roomCode;
        send(ws, { type: "roomCreated", roomCode });
        return broadcastLobby(roomCode);
      }
      case "joinRoom": {
        if (conn.roomCode !== null) {
          return sendError(ws, "ALREADY_IN_ROOM", "This device is already in a room.", message.type);
        }
        const joined = store.joinRoom(message.roomCode, message.nickname);
        const room = store.getRoom(message.roomCode)!;
        conn.role = "player";
        conn.roomCode = room.code;
        conn.token = joined.token;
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
        const outcome = store.act(conn.roomCode, player.id, message.action);
        if (!outcome.ok) return sendError(ws, "ACTION_REJECTED", outcome.reason, message.type);
        return broadcastHand(conn.roomCode, outcome.live.result !== null);
      }
      case "endNight": {
        if (conn.role !== "host" || conn.roomCode === null) {
          return sendError(ws, "NOT_HOST", "Only the host can end the night.", message.type);
        }
        const over = store.endNight(conn.roomCode);
        clearNextHand(conn.roomCode);
        return broadcastGameOver(conn.roomCode, over);
      }
    }
  };

  const onMessage = (ws: WebSocket, conn: Connection, data: RawData, isBinary: boolean): void => {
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
    if (req.method === "GET" && path === HEALTH_PATH) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not found");
  });

  const wss = new WebSocketServer({ server: http, path: WS_PATH, maxPayload: MAX_MESSAGE_BYTES });
  wss.on("connection", (ws) => {
    const conn: Connection = { role: null, roomCode: null, token: null };
    connections.set(ws, conn);
    ws.on("message", (data, isBinary) => onMessage(ws, conn, data, isBinary));
    // The player stays in the room when their connection closes (reconnecting is CLB-59).
    ws.on("close", () => connections.delete(ws));
    ws.on("error", () => connections.delete(ws));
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
            for (const timer of nextHandTimers.values()) clearTimeout(timer);
            nextHandTimers.clear();
            for (const ws of wss.clients) ws.terminate();
            connections.clear();
            wss.close();
            http.close((err) => (err ? fail(err) : done()));
          }),
      });
    });
  });
}
