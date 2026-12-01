// Rooms and lobby: an in-memory room store. No sockets and no timers (CLB-55).
// Game rules (player counts, valid stacks) stay in the engine; starting a game calls createTable.
import { randomBytes, randomInt as cryptoRandomInt, randomUUID } from "node:crypto";
import { createTable, MAX_STACK, type Action, type RandomInt as EngineRandomInt, type Table } from "@clubhouse/engine";
import { blindsForHand, dealHand, playAction, type LiveHand, type PlayOutcome } from "./play";

/** Room codes use only these letters: no O, I or L, which are easily confused with 0, 1 and each other. */
export const ROOM_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ";
export const ROOM_CODE_LENGTH = 4;
/** How many times createRoom tries a fresh code before giving up (only if nearly every code is in use). */
export const MAX_ROOM_CODE_ATTEMPTS = 100;

export const MIN_NICKNAME_LENGTH = 1;
export const MAX_NICKNAME_LENGTH = 20;
/** Most players a room holds; matches the engine's MAX_PLAYERS. */
export const MAX_ROOM_PLAYERS = 8;

export const MIN_STARTING_STACK = 100;
export const MAX_STARTING_STACK = MAX_STACK;
export const DEFAULT_STARTING_STACK = 1000;

export const BLIND_SPEEDS = ["slow", "normal", "fast"] as const;
export type BlindSpeed = (typeof BLIND_SPEEDS)[number];
export const DEFAULT_BLIND_SPEED: BlindSpeed = "normal";

export const MIN_TURN_TIMER_SECONDS = 10;
export const MAX_TURN_TIMER_SECONDS = 120;
export const DEFAULT_TURN_TIMER_SECONDS = 30;

export interface RoomSettings {
  /** Chips each player starts with: a whole number from MIN_STARTING_STACK to MAX_STARTING_STACK. */
  readonly startingStack: number;
  /** How often blinds rise (see the spec's Decisions). */
  readonly blindSpeed: BlindSpeed;
  /** Seconds the acting player has: a whole number from MIN_TURN_TIMER_SECONDS to MAX_TURN_TIMER_SECONDS. */
  readonly turnTimerSeconds: number;
}

export const DEFAULT_SETTINGS: RoomSettings = Object.freeze({
  startingStack: DEFAULT_STARTING_STACK,
  blindSpeed: DEFAULT_BLIND_SPEED,
  turnTimerSeconds: DEFAULT_TURN_TIMER_SECONDS,
});

export interface RoomPlayer {
  /** Server-made id, used as the engine seat id. Safe to show to other clients. */
  readonly id: string;
  readonly nickname: string;
  /** Secret used to reconnect. Never use it as a seat id and never send it to anyone but its owner. */
  readonly token: string;
}

export interface Room {
  readonly code: string;
  readonly phase: "lobby" | "playing";
  readonly settings: RoomSettings;
  /** Players in join order. */
  readonly players: readonly RoomPlayer[];
  /** The engine table the current hand was started from, set when the game starts. */
  readonly table: Table | null;
  /** The current (or just finished) hand, set when the game starts. Server-only: holds the deck. */
  readonly hand: LiveHand | null;
}

export type RoomErrorReason =
  | "ROOM_NOT_FOUND"
  | "ROOM_CODES_EXHAUSTED"
  | "INVALID_NICKNAME"
  | "NICKNAME_TAKEN"
  | "ROOM_FULL"
  | "GAME_STARTED"
  | "INVALID_SETTINGS"
  | "NO_GAME";

export class RoomError extends Error {
  readonly reason: RoomErrorReason;
  constructor(reason: RoomErrorReason, message: string) {
    super(message);
    this.name = "RoomError";
    this.reason = reason;
  }
}

export interface JoinResult {
  readonly playerId: string;
  readonly nickname: string;
  /** The player's secret reconnect token. Send it only to this player. */
  readonly token: string;
}

/** Returns a whole number from 0 (inclusive) to max (exclusive). */
export type RandomInt = (max: number) => number;

export interface RoomStoreOptions {
  /** Picks room code letters. Defaults to node:crypto randomInt; tests can pass their own. */
  readonly randomInt?: RandomInt;
  /**
   * Shuffles each hand's deck. Defaults to node:crypto randomInt, a secure source. Tests may pass the
   * engine's seededRandomInt to get known decks; a live server must never do that.
   */
  readonly shuffleRandomInt?: EngineRandomInt;
}

/** Room codes are typed by players, so accept any case and surrounding spaces. */
export const normalizeRoomCode = (code: string): string => code.trim().toUpperCase();

/** Character count that treats an emoji or other astral character as one character. */
const charLength = (s: string): number => [...s].length;

const isWholeInRange = (n: unknown, min: number, max: number): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= min && n <= max;

interface MutableRoom {
  code: string;
  phase: "lobby" | "playing";
  settings: RoomSettings;
  players: RoomPlayer[];
  table: Table | null;
  hand: LiveHand | null;
}

export class RoomStore {
  private readonly rooms = new Map<string, MutableRoom>();
  private readonly randomInt: RandomInt;
  private readonly shuffleRandomInt: EngineRandomInt;

  constructor(options: RoomStoreOptions = {}) {
    this.randomInt = options.randomInt ?? ((max) => cryptoRandomInt(max));
    this.shuffleRandomInt = options.shuffleRandomInt ?? ((max) => cryptoRandomInt(max));
  }

  /** Create a room in the lobby with default settings. Returns its unique room code. */
  createRoom(): string {
    for (let attempt = 0; attempt < MAX_ROOM_CODE_ATTEMPTS; attempt++) {
      let code = "";
      for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
        code += ROOM_CODE_ALPHABET[this.randomInt(ROOM_CODE_ALPHABET.length)];
      }
      if (!this.rooms.has(code)) {
        this.rooms.set(code, { code, phase: "lobby", settings: DEFAULT_SETTINGS, players: [], table: null, hand: null });
        return code;
      }
    }
    throw new RoomError("ROOM_CODES_EXHAUSTED", "Could not find a free room code. Try again.");
  }

  /** A read-only copy of a room, or undefined if there is no room with that code. Includes tokens: server use only. */
  getRoom(code: string): Room | undefined {
    const room = this.rooms.get(normalizeRoomCode(code));
    if (!room) return undefined;
    return {
      code: room.code,
      phase: room.phase,
      settings: { ...room.settings },
      players: room.players.map((p) => ({ ...p })),
      table: room.table,
      hand: room.hand,
    };
  }

  /**
   * Join a room's lobby with a nickname. The nickname is trimmed and must then be 1 to 20 characters
   * and not already used in the room (ignoring case). Returns the new player's id and secret token.
   */
  joinRoom(code: unknown, nickname: unknown): JoinResult {
    const room = this.requireRoom(code);
    if (room.phase !== "lobby") throw new RoomError("GAME_STARTED", "This game has already started.");
    if (room.players.length >= MAX_ROOM_PLAYERS) {
      throw new RoomError("ROOM_FULL", `This room is full (${MAX_ROOM_PLAYERS} players).`);
    }
    if (typeof nickname !== "string") throw new RoomError("INVALID_NICKNAME", "Enter a nickname.");
    const name = nickname.trim();
    const length = charLength(name);
    if (length < MIN_NICKNAME_LENGTH || length > MAX_NICKNAME_LENGTH) {
      throw new RoomError(
        "INVALID_NICKNAME",
        `Nicknames must be ${MIN_NICKNAME_LENGTH} to ${MAX_NICKNAME_LENGTH} characters.`,
      );
    }
    const lower = name.toLowerCase();
    if (room.players.some((p) => p.nickname.toLowerCase() === lower)) {
      throw new RoomError("NICKNAME_TAKEN", `"${name}" is already taken in this room. Pick another nickname.`);
    }
    const player: RoomPlayer = { id: randomUUID(), nickname: name, token: randomBytes(32).toString("base64url") };
    room.players.push(player);
    return { playerId: player.id, nickname: player.nickname, token: player.token };
  }

  /**
   * Change some of a room's settings while it is in the lobby. Every given value is checked first;
   * if any is invalid nothing changes. Returns the new settings.
   * Checking that the caller is the host is the connection layer's job (CLB-56).
   */
  updateSettings(code: unknown, changes: unknown): RoomSettings {
    const room = this.requireRoom(code);
    if (room.phase !== "lobby") throw new RoomError("GAME_STARTED", "Settings can't change after the game starts.");
    if (typeof changes !== "object" || changes === null || Array.isArray(changes)) {
      throw new RoomError("INVALID_SETTINGS", "Settings must be an object.");
    }
    const next: { -readonly [K in keyof RoomSettings]: RoomSettings[K] } = { ...room.settings };
    for (const key of Object.keys(changes)) {
      const value: unknown = (changes as Record<string, unknown>)[key];
      switch (key) {
        case "startingStack":
          if (!isWholeInRange(value, MIN_STARTING_STACK, MAX_STARTING_STACK)) {
            throw new RoomError(
              "INVALID_SETTINGS",
              `Starting stack must be a whole number from ${MIN_STARTING_STACK} to ${MAX_STARTING_STACK}.`,
            );
          }
          next.startingStack = value;
          break;
        case "blindSpeed":
          if (!BLIND_SPEEDS.includes(value as BlindSpeed)) {
            throw new RoomError("INVALID_SETTINGS", `Blind speed must be one of: ${BLIND_SPEEDS.join(", ")}.`);
          }
          next.blindSpeed = value as BlindSpeed;
          break;
        case "turnTimerSeconds":
          if (!isWholeInRange(value, MIN_TURN_TIMER_SECONDS, MAX_TURN_TIMER_SECONDS)) {
            throw new RoomError(
              "INVALID_SETTINGS",
              `Turn timer must be a whole number of seconds from ${MIN_TURN_TIMER_SECONDS} to ${MAX_TURN_TIMER_SECONDS}.`,
            );
          }
          next.turnTimerSeconds = value;
          break;
        default:
          throw new RoomError("INVALID_SETTINGS", `Unknown setting: ${JSON.stringify(key)}.`);
      }
    }
    room.settings = Object.freeze(next);
    return { ...room.settings };
  }

  /**
   * Start the game: create the engine table with every player at the starting stack, in join order,
   * and deal the first hand from a freshly shuffled deck.
   * The engine enforces 2 to 8 players; its TableError is passed on unchanged and the room stays in the lobby.
   */
  startGame(code: unknown): Table {
    const room = this.requireRoom(code);
    if (room.phase !== "lobby") throw new RoomError("GAME_STARTED", "This game has already started.");
    const table = createTable(room.players.map((p) => ({ id: p.id, stack: room.settings.startingStack })));
    const hand = dealHand(table, blindsForHand(room.settings.startingStack), this.shuffleRandomInt, 1);
    room.table = table;
    room.hand = hand;
    room.phase = "playing";
    return table;
  }

  /** The player holding this secret token in the room, or undefined. Server use only. */
  playerByToken(code: unknown, token: unknown): RoomPlayer | undefined {
    if (typeof token !== "string") return undefined;
    const room = typeof code === "string" ? this.rooms.get(normalizeRoomCode(code)) : undefined;
    const player = room?.players.find((p) => p.token === token);
    return player ? { ...player } : undefined;
  }

  /**
   * Apply an action by player `playerId` to the room's current hand. The engine decides everything:
   * if it rejects the action, its reason is returned and nothing changes. The caller must have
   * identified the player from their own connection, never from an id the client sent.
   */
  act(code: unknown, playerId: string, action: Action): PlayOutcome {
    const room = this.requireRoom(code);
    if (room.phase !== "playing" || room.hand === null) throw new RoomError("NO_GAME", "The game hasn't started yet.");
    const outcome = playAction(room.hand, playerId, action);
    if (outcome.ok) room.hand = outcome.live;
    return outcome;
  }

  private requireRoom(code: unknown): MutableRoom {
    const room = typeof code === "string" ? this.rooms.get(normalizeRoomCode(code)) : undefined;
    if (!room) throw new RoomError("ROOM_NOT_FOUND", "No room with that code.");
    return room;
  }
}
