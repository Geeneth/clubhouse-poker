// Scripted players for end-to-end tests. They talk to the real game server over WebSocket, so a
// table test can fill the room with phones, and a phone test can run a table, without either
// needing the other's screen.
import WebSocket from "ws";
import {
  WS_PATH,
  type ClientMessage,
  type ErrorMessage,
  type GameOverMessage,
  type HandResultMessage,
  type Lobby,
  type LobbySettings,
  type PlayerAction,
  type PlayerViewMessage,
  type ServerMessage,
  type TableViewMessage,
} from "@clubhouse/server/protocol";

export const baseUrl = (): string => `http://127.0.0.1:${process.env.E2E_PORT ?? 4173}`;

let nextNetwork = 1;

/**
 * Headers that make the server see a test as its own network (the e2e server trusts X-Forwarded-For),
 * so tests never share the open-rooms and failed-joins limits.
 */
export function ownNetwork(): Record<string, string> {
  const n = nextNetwork++ + (process.pid % 200) * 100 + 50_000;
  return { "x-forwarded-for": `10.88.${Math.floor(n / 250) % 250}.${(n % 250) + 1}` };
}

/** One WebSocket to the server that remembers the latest of each kind of message. */
class ScriptedClient {
  protected socket!: WebSocket;
  readonly log: ServerMessage[] = [];
  lobby: Lobby | null = null;
  tableView: TableViewMessage | null = null;
  playerView: PlayerViewMessage | null = null;
  handResult: HandResultMessage | null = null;
  gameOver: GameOverMessage | null = null;
  lastError: ErrorMessage | null = null;
  closeCode: number | null = null;
  private waiters: { test: () => boolean; resolve: () => void }[] = [];

  async open(url = baseUrl(), headers?: Record<string, string>): Promise<void> {
    const wsUrl = url.replace(/^http/, "ws") + WS_PATH;
    this.socket = new WebSocket(wsUrl, { headers });
    this.socket.on("message", (data) => this.receive(JSON.parse(String(data)) as ServerMessage));
    this.socket.on("close", (code) => {
      this.closeCode = code;
      this.wake();
    });
    await new Promise<void>((resolve, reject) => {
      this.socket.once("open", () => resolve());
      this.socket.once("error", reject);
    });
  }

  send(message: ClientMessage): void {
    this.socket.send(JSON.stringify(message));
  }

  close(): void {
    this.socket.close();
  }

  /** Resolve when `test()` is true (checked after every message); reject after `timeoutMs`. */
  waitFor(test: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
    if (test()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = { test, resolve: () => (clearTimeout(timer), resolve()) };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Error(`Timed out waiting for ${what}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  /** Send `message` and wait for the server's reply: the next error, or `until` becoming true. */
  protected async request(message: ClientMessage, until: () => boolean, what: string): Promise<void> {
    this.lastError = null;
    this.send(message);
    await this.waitFor(() => until() || this.lastError !== null, what);
    const error = this.lastError as ErrorMessage | null;
    if (error) throw new Error(`${message.type} failed: ${error.code}: ${error.message}`);
  }

  private receive(message: ServerMessage): void {
    this.log.push(message);
    switch (message.type) {
      case "lobby":
        this.lobby = message.lobby;
        break;
      case "tableView":
        this.tableView = message;
        break;
      case "playerView":
        this.playerView = message;
        break;
      case "handResult":
        this.handResult = message;
        break;
      case "gameOver":
        this.gameOver = message;
        break;
      case "error":
        this.lastError = message;
        break;
    }
    this.onMessage(message);
    this.wake();
  }

  protected onMessage(_message: ServerMessage): void {}

  private wake(): void {
    for (const waiter of [...this.waiters]) {
      if (waiter.test()) {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        waiter.resolve();
      }
    }
  }
}

/** The table screen (the host), without a browser. */
export class ScriptedTable extends ScriptedClient {
  roomCode = "";
  hostToken = "";

  protected override onMessage(message: ServerMessage): void {
    if (message.type === "roomCreated") {
      this.roomCode = message.roomCode;
      this.hostToken = message.hostToken;
    }
  }

  /** Connect and create a room. */
  static async create(url = baseUrl(), headers?: Record<string, string>): Promise<ScriptedTable> {
    const table = new ScriptedTable();
    await table.open(url, headers);
    await table.request({ type: "createRoom" }, () => table.roomCode !== "" && table.lobby !== null, "the room to be created");
    return table;
  }

  settings(settings: Partial<LobbySettings>): Promise<void> {
    const wanted = Object.entries(settings);
    return this.request(
      { type: "updateSettings", settings },
      () => wanted.every(([k, v]) => (this.lobby?.settings as unknown as Record<string, unknown>)[k] === v),
      "the settings to change",
    );
  }

  start(): Promise<void> {
    return this.request({ type: "startGame" }, () => this.tableView !== null, "the game to start");
  }

  pause(): Promise<void> {
    return this.request({ type: "pause" }, () => this.tableView?.view.paused === true, "the game to pause");
  }

  resume(): Promise<void> {
    return this.request({ type: "resume" }, () => this.tableView?.view.paused === false, "the game to resume");
  }

  kick(playerId: string): Promise<void> {
    return this.request(
      { type: "kickPlayer", playerId },
      () => !this.lobby?.players.some((p) => p.id === playerId) || this.tableView !== null,
      "the player to be kicked",
    );
  }

  endNight(): Promise<void> {
    return this.request({ type: "endNight" }, () => this.gameOver !== null, "the night to end");
  }
}

/** A player's phone, without a browser. */
export class ScriptedPhone extends ScriptedClient {
  playerId = "";
  token = "";
  nickname = "";

  protected override onMessage(message: ServerMessage): void {
    if (message.type === "joined") {
      this.playerId = message.playerId;
      this.token = message.token;
      this.nickname = message.nickname;
    }
  }

  /** Connect and join the room with this code. */
  static async join(roomCode: string, nickname: string, url = baseUrl(), headers?: Record<string, string>): Promise<ScriptedPhone> {
    const phone = new ScriptedPhone();
    await phone.open(url, headers);
    await phone.request({ type: "joinRoom", roomCode, nickname }, () => phone.playerId !== "", `${nickname} to join`);
    return phone;
  }

  /** Act (fold, check, call, bet, raise, allIn) with the turn id from the latest view, if there is one. */
  async act(action: PlayerAction): Promise<void> {
    const before = this.playerView;
    const turnId = before?.view.table.turnId ?? undefined;
    await this.request(
      turnId === undefined ? { type: "act", action } : { type: "act", action, turnId },
      () => this.playerView !== before,
      `${this.nickname}'s ${action.type} to be accepted`,
    );
  }

  rebuy(): Promise<void> {
    const before = this.playerView;
    return this.request({ type: "rebuy" }, () => this.playerView !== before, `${this.nickname}'s rebuy`);
  }
}
