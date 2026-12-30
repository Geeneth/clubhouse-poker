// The shared connection to the game server, used by the table (host) and the phone (player).
// Opens a WebSocket to the same origin at WS_PATH, keeps the room's secret token in localStorage,
// and reconnects on its own with 1, 2, 4... up to 10 second waits. Everything outside the page
// (WebSocket, timers, storage, clock) is injectable so it can be unit tested.
import {
  JOIN_RATE_LIMITED_CLOSE_CODE,
  KICKED_CLOSE_CODE,
  REPLACED_CLOSE_CODE,
  WS_PATH,
  type ClientMessage,
  type ServerMessage,
} from "@clubhouse/server/protocol";
import { ServerClock } from "./clock";
import { safeStorage } from "./safeStorage";

export type Role = "host" | "player";

/** "connected" and "reconnecting" are the live states; "closed" means we gave up (see `stopped`). */
export type ConnectionState = "connecting" | "connected" | "reconnecting" | "closed";

/** Why we stopped reconnecting: another tab took over, too many failed joins, or the host kicked us. */
export type StopReason = "replaced" | "rateLimited" | "kicked";

export const STOP_REASONS: Readonly<Record<number, StopReason>> = {
  [REPLACED_CLOSE_CODE]: "replaced",
  [JOIN_RATE_LIMITED_CLOSE_CODE]: "rateLimited",
  [KICKED_CLOSE_CODE]: "kicked",
};

export const MIN_RECONNECT_DELAY_MS = 1000;
export const MAX_RECONNECT_DELAY_MS = 10_000;

/** Wait before reconnect try number `attempt` (0 is the first): 1, 2, 4, 8, then 10 seconds. */
export function reconnectDelay(attempt: number): number {
  return Math.min(MAX_RECONNECT_DELAY_MS, MIN_RECONNECT_DELAY_MS * 2 ** Math.min(attempt, 30));
}

/** The part of the browser WebSocket we use. */
export interface SocketLike {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ConnectionOptions {
  readonly role: Role;
  /** Defaults to ws(s)://<this page's host>/ws. */
  readonly url?: string;
  readonly createSocket?: (url: string) => SocketLike;
  readonly storage?: StorageLike;
  readonly setTimeout?: (fn: () => void, ms: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
  readonly deviceNow?: () => number;
}

export interface Session {
  readonly roomCode: string;
  readonly token: string;
}

const lastKey = (role: Role) => `clubhouse:${role}:room`;
const tokenKey = (role: Role, roomCode: string) => `clubhouse:${role}:token:${roomCode}`;

/** The saved room and secret token for this role on this device, if any. */
export function loadSession(storage: StorageLike, role: Role): Session | null {
  const roomCode = storage.getItem(lastKey(role));
  if (!roomCode) return null;
  const token = storage.getItem(tokenKey(role, roomCode));
  return token ? { roomCode, token } : null;
}

export function saveSession(storage: StorageLike, role: Role, session: Session): void {
  storage.setItem(tokenKey(role, session.roomCode), session.token);
  storage.setItem(lastKey(role), session.roomCode);
}

export function clearSession(storage: StorageLike, role: Role, roomCode: string): void {
  storage.removeItem(tokenKey(role, roomCode));
  if (storage.getItem(lastKey(role)) === roomCode) storage.removeItem(lastKey(role));
}

function defaultUrl(): string {
  const { protocol, host } = globalThis.location;
  return `${protocol === "https:" ? "wss:" : "ws:"}//${host}${WS_PATH}`;
}

export class GameConnection {
  readonly clock: ServerClock;
  private readonly role: Role;
  private readonly url: string;
  private readonly createSocket: (url: string) => SocketLike;
  private readonly storage: StorageLike;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private socket: SocketLike | null = null;
  private timer: unknown = null;
  private attempt = 0;
  private everConnected = false;
  private _state: ConnectionState = "connecting";
  private _stopped: StopReason | null = null;
  private done = false;
  private readonly messageListeners = new Set<(m: ServerMessage) => void>();
  private readonly stateListeners = new Set<() => void>();

  constructor(options: ConnectionOptions) {
    this.role = options.role;
    this.url = options.url ?? defaultUrl();
    this.createSocket = options.createSocket ?? ((url) => new WebSocket(url) as unknown as SocketLike);
    // Storage that is blocked or full must never stop joining or playing (CLB-121).
    this.storage = safeStorage(options.storage);
    this.setTimer = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.clock = new ServerClock(options.deviceNow);
  }

  get state(): ConnectionState {
    return this._state;
  }

  /** Set once we stopped for good: "replaced", "rateLimited" or "kicked". */
  get stopped(): StopReason | null {
    return this._stopped;
  }

  /** The saved room code for this role, for pages to show; the token is never exposed. */
  get roomCode(): string | null {
    return loadSession(this.storage, this.role)?.roomCode ?? null;
  }

  /** Open the socket. If a token is saved for this role, rejoin that room as soon as it's open. */
  connect(): void {
    if (this.done || this.socket) return;
    const socket = this.createSocket(this.url);
    this.socket = socket;
    socket.onopen = () => {
      this.attempt = 0;
      this.everConnected = true;
      this.setState("connected");
      const saved = loadSession(this.storage, this.role);
      if (saved) this.send({ type: "reconnect", roomCode: saved.roomCode, token: saved.token });
    };
    socket.onmessage = (ev) => this.receive(ev.data);
    socket.onclose = (ev) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.onClosed(ev.code);
    };
    socket.onerror = () => {};
  }

  /** Send a message. Returns false (and drops it) if not connected right now. */
  send(message: ClientMessage): boolean {
    if (this._state !== "connected" || !this.socket) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  onMessage(listener: (message: ServerMessage) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  /** Called whenever `state` or `stopped` changes. */
  onState(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  /** Close for good (no reconnect). The saved token stays, so a page reload can rejoin. */
  close(): void {
    this.done = true;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    this.setState("closed");
  }

  private receive(data: unknown): void {
    if (typeof data !== "string") return;
    let message: ServerMessage;
    try {
      message = JSON.parse(data) as ServerMessage;
    } catch {
      return;
    }
    switch (message.type) {
      case "roomCreated":
        saveSession(this.storage, "host", { roomCode: message.roomCode, token: message.hostToken });
        break;
      case "joined":
        saveSession(this.storage, "player", { roomCode: message.roomCode, token: message.token });
        break;
      case "tableView":
      case "playerView":
        this.clock.sync(message.serverNow);
        break;
      case "kicked":
        this.forget();
        break;
      case "error":
        // The saved token no longer works (room expired, server restarted): stop retrying it.
        if (message.code === "RECONNECT_FAILED") this.forget();
        break;
    }
    for (const listener of [...this.messageListeners]) listener(message);
  }

  private forget(): void {
    const saved = loadSession(this.storage, this.role);
    if (saved) clearSession(this.storage, this.role, saved.roomCode);
  }

  private onClosed(code: number): void {
    const reason = STOP_REASONS[code];
    if (reason || this.done) {
      this.done = true;
      this._stopped = reason ?? null;
      if (reason === "kicked") this.forget();
      this.setState("closed");
      return;
    }
    this.setState(this.everConnected ? "reconnecting" : "connecting");
    const wait = reconnectDelay(this.attempt++);
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.connect();
    }, wait);
  }

  private setState(state: ConnectionState): void {
    this._state = state;
    for (const listener of [...this.stateListeners]) listener();
  }
}
