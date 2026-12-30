// Rooms and lobby: an in-memory room store. No sockets and no timers (CLB-55); it reads a clock only to
// stamp turn deadlines (CLB-60), and the server runs the timers.
// Game rules (player counts, valid stacks) stay in the engine; starting a game calls createTable.
import { randomBytes, randomInt as cryptoRandomInt, randomUUID, timingSafeEqual } from "node:crypto";
import {
  BLIND_SPEEDS as ENGINE_BLIND_SPEEDS,
  createTable,
  legalActions,
  MAX_STACK,
  nextHand as engineNextHand,
  nightStatus,
  rebuy as engineRebuy,
  removePlayers as engineRemovePlayers,
  rebuyablePlayers,
  type Action,
  type BlindLevel,
  type BlindSpeed as EngineBlindSpeed,
  type RandomInt as EngineRandomInt,
  type Table,
} from "@clubhouse/engine";
import { checkNickname, nicknameKey } from "./nickname";
import { blindsForHand, dealHand, kickFromHand, playAction, type LiveHand, type PlayOutcome } from "./play";

/** Room codes use only these letters: no O, I or L, which are easily confused with 0, 1 and each other. */
export const ROOM_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ";
export const ROOM_CODE_LENGTH = 4;
/** How many times createRoom tries a fresh code before giving up (only if nearly every code is in use). */
export const MAX_ROOM_CODE_ATTEMPTS = 100;

export { MIN_NICKNAME_LENGTH, MAX_NICKNAME_LENGTH } from "./nickname";
/** Most players a room holds; matches the engine's MAX_PLAYERS. */
export const MAX_ROOM_PLAYERS = 8;

export const MIN_STARTING_STACK = 100;
export const MAX_STARTING_STACK = MAX_STACK;
export const DEFAULT_STARTING_STACK = 1000;

/** The blind speeds come from the engine, which owns the blind schedule. */
export const BLIND_SPEEDS = ENGINE_BLIND_SPEEDS;
export type BlindSpeed = EngineBlindSpeed;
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

/** "lobby" before the game starts, "playing" while hands are dealt, "over" once the night has ended. */
export type RoomPhase = "lobby" | "playing" | "over";

/** One line of the final standings. */
export interface Standing {
  /** 1 for the winner, then 2, 3 and so on. Every player has a different place. */
  readonly place: number;
  readonly playerId: string;
  readonly nickname: string;
  /** Chips the player finished with (0 if they busted). For a kicked player, the chips they left with. */
  readonly chips: number;
  /** True if the host kicked this player during the game (CLB-78). Kicked players are listed last. */
  readonly kicked: boolean;
}

/**
 * A player the host kicked during the game (CLB-78). Their token no longer works and they are not in
 * `players` any more; their stack left the table with them (invariant 2 as amended).
 */
export interface KickedPlayer {
  readonly id: string;
  readonly nickname: string;
  /** The stack they left with: their chips behind when kicked (chips already bet stay in the pot). */
  readonly chips: number;
}

/** What kicking a player did (CLB-78). */
export interface KickOutcome {
  /** The kicked player, with their token, so the caller can find and close their connection. */
  readonly player: RoomPlayer;
  /** True if folding their hand ended the hand (it is paid out; the next hand follows as usual). */
  readonly handEnded: boolean;
  /** Set if the kick ended the night (only when it happens between hands, while waiting for a rebuy). */
  readonly gameOver: GameOver | null;
}

/** How the night ended: one player won every chip, or the host ended it. */
export interface GameOver {
  readonly reason: "winner" | "hostEnded";
  /** The player holding every chip, when reason is "winner". Null when the host ended the night. */
  readonly winner: string | null;
  readonly standings: readonly Standing[];
}

/** What moving on to the next hand did. */
export interface NextHandOutcome {
  /** Ids of players who busted in the hand that just finished, in seat order. */
  readonly knockedOut: readonly string[];
  /** Set when that hand ended the game; then no new hand was dealt. */
  readonly gameOver: GameOver | null;
  /**
   * True when one player holds every chip but a busted player can still rebuy (CLB-62): no hand was
   * dealt, and the night waits for a rebuy or for the host to end it.
   */
  readonly waitingForRebuy: boolean;
}

/** What a rebuy did (CLB-62). */
export interface RebuyOutcome {
  /**
   * True if the rebuy was applied and a new hand dealt straight away (the night was waiting for a
   * rebuy). False if it is waiting for the current hand to finish: it applies before the next hand.
   */
  readonly dealt: boolean;
  /**
   * Set only when this rebuy ended the night (CLB-119): it was the last rebuy anyone could take and
   * the player who rebought now holds every chip on the table (the chip leader was kicked while the
   * night waited), so one player holds all the chips and nobody can rebuy (invariant 19).
   */
  readonly gameOver?: GameOver;
}

/**
 * The acting player's turn clock (CLB-60). A new turn, with a new id, starts every time the engine
 * hands the action to a player, even if it's the same player again (say, first to act on the next street).
 */
export interface TurnClock {
  /** Counts up through the room's night. Lets a timer or a late action tell whether its turn is still on. */
  readonly id: number;
  /** Whose turn it is. */
  readonly playerId: string;
  /** When their time runs out, in epoch milliseconds (from the store's clock). */
  readonly endsAt: number;
}

/** The blind level the current hand was dealt at (CLB-61). */
export interface BlindClock {
  /** 1 for the first level, then counting up. */
  readonly level: number;
  readonly small: number;
  readonly big: number;
  /**
   * When the next level starts, in epoch milliseconds (from the store's clock), or null once blinds
   * have reached the cap. A level that starts during a hand applies from the next hand.
   */
  readonly nextLevelAt: number | null;
}

export interface Room {
  readonly code: string;
  /** The host's secret, for the table screen to reconnect. Never send it to anyone but the host. */
  readonly hostToken: string;
  readonly phase: RoomPhase;
  readonly settings: RoomSettings;
  /** Players in join order. */
  readonly players: readonly RoomPlayer[];
  /**
   * The engine table the current hand was started from, set when the game starts. Once the night is
   * over it is the table the standings were taken from.
   */
  readonly table: Table | null;
  /** The current (or just finished) hand, set when the game starts. Server-only: holds the deck. */
  readonly hand: LiveHand | null;
  /** Set once the night is over (phase "over"). */
  readonly gameOver: GameOver | null;
  /** The current turn's clock, or null when nobody can act (between hands, or once the night is over). */
  readonly turn: TurnClock | null;
  /**
   * When the game started, in epoch milliseconds (from the store's clock); null in the lobby. The blind
   * clock runs from here, so resuming after a pause (CLB-76) moves it on by the time spent paused.
   */
  readonly startedAt: number | null;
  /** The blind level of the current (or last) hand; null in the lobby. */
  readonly blinds: BlindClock | null;
  /** Ids of players who have used their rebuy (CLB-62), in the order they rebought. */
  readonly rebuys: readonly string[];
  /** Ids of players whose rebuy is accepted and applies before the next hand is dealt. */
  readonly pendingRebuys: readonly string[];
  /** Ids of players who are busted (no chips, not dealt into hands) right now, in seat order. */
  readonly busted: readonly string[];
  /** Ids of busted players who can still rebuy right now, in seat order. */
  readonly rebuyable: readonly string[];
  /** True while the night waits for a rebuy because one player holds every chip (see NextHandOutcome). */
  readonly waitingForRebuy: boolean;
  /**
   * Set while the host has the game paused (CLB-76): the time it was paused, in epoch milliseconds
   * (from the store's clock). Null while the game runs. While paused, `turn.endsAt` and
   * `blinds.nextLevelAt` are frozen at their values from before the pause; see PausedClocks for the
   * time that was left on them.
   */
  readonly pausedAt: number | null;
  /** The time that was left on the turn and blind clocks when the game was paused; null while it runs. */
  readonly pausedClocks: PausedClocks | null;
  /** Players the host kicked during the game (CLB-78), in the order they were kicked. */
  readonly kicked: readonly KickedPlayer[];
  /**
   * Total chips that have left the table with kicked players, counted once their seat is removed (when
   * the hand they were kicked in is over). Chips on the table = starting stacks + rebuys − this (invariant 2).
   */
  readonly kickedChips: number;
  /**
   * Ids of players kicked during the current hand who are still seated at `table` (CLB-105). They leave
   * when the hand is settled; until then the table view marks them as kicked.
   */
  readonly pendingKicks: readonly string[];
  /**
   * While the current hand's board is being run out (CLB-117): how many board cards have been revealed
   * so far. Null otherwise. The engine has already finished and paid out the hand (`hand.result`), but
   * until the run-out is over every view shows only these board cards, the chips as they were at
   * showdown and no result. The server steps it on with advanceRunOut, one street at a time.
   */
  readonly runOutBoard: number | null;
}

/** The time left on the clocks at the moment the game was paused (CLB-76). */
export interface PausedClocks {
  /** Milliseconds the acting player had left, or null if nobody was to act. */
  readonly turnMsLeft: number | null;
  /**
   * Milliseconds until the next blind level, or null once blinds have stopped rising. 0 if the level
   * had already started during the hand (it applies from the next hand).
   */
  readonly blindMsLeft: number | null;
}

export type RoomErrorReason =
  | "ROOM_NOT_FOUND"
  | "ROOM_CODES_EXHAUSTED"
  | "INVALID_NICKNAME"
  | "NICKNAME_TAKEN"
  | "ROOM_FULL"
  | "GAME_STARTED"
  | "INVALID_SETTINGS"
  | "NO_GAME"
  | "GAME_OVER"
  | "TURN_OVER"
  | "REBUY_NOT_ALLOWED"
  | "PLAYER_NOT_FOUND"
  | "PAUSED"
  | "ALREADY_PAUSED"
  | "NOT_PAUSED";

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
  /** The current time in epoch milliseconds, for turn deadlines. Defaults to Date.now; tests pass a fake clock. */
  readonly now?: () => number;
}

/** Who a secret token belongs to in a room: the host (table screen) or one of the players. */
export type TokenOwner = { readonly role: "host" } | { readonly role: "player"; readonly player: RoomPlayer };

/** A fresh secret token: 32 random bytes, base64url. */
const newToken = (): string => randomBytes(32).toString("base64url");

/** Compare two secrets without leaking, through timing, how much of them matched. */
const sameSecret = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Room codes are typed by players, so accept any case and surrounding spaces. */
export const normalizeRoomCode = (code: string): string => code.trim().toUpperCase();

/** Character count that treats an emoji or other astral character as one character. */
const isWholeInRange = (n: unknown, min: number, max: number): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= min && n <= max;

/** A player who lost all their chips, for ranking the final standings. */
interface Bust {
  readonly id: string;
  /** Number of the hand they busted in. */
  readonly handNumber: number;
  /** Chips they started that hand with (breaks ties between players busted in the same hand). */
  readonly startingStack: number;
}

interface MutableRoom {
  code: string;
  hostToken: string;
  phase: RoomPhase;
  settings: RoomSettings;
  players: RoomPlayer[];
  table: Table | null;
  hand: LiveHand | null;
  gameOver: GameOver | null;
  /** Players who busted, in the order they busted. */
  busts: Bust[];
  turn: TurnClock | null;
  /** Id of the last turn started in this room. */
  lastTurnId: number;
  startedAt: number | null;
  /** The engine's blind level the current hand was dealt at. */
  blindLevel: BlindLevel | null;
  /** Every rebuy applied tonight, by player id (the engine's rebuysTaken). */
  rebuys: string[];
  /** Rebuys accepted while a hand was on; applied when it is settled, before the next hand is dealt. */
  pendingRebuys: string[];
  /** True once the finished hand has been applied to `table` and the night waits for a rebuy. */
  waitingForRebuy: boolean;
  /** When the host paused the game (CLB-76), or null while it runs. */
  pausedAt: number | null;
  /** Players kicked during the game (CLB-78), in kick order. */
  kicked: KickedPlayer[];
  /** Ids of kicked players still seated at `table`: their seat is removed when the current hand is settled. */
  pendingKicks: string[];
  /** Board cards revealed so far in the current hand's all-in run-out (CLB-117), or null if none is on. */
  runOutBoard: number | null;
  /** Chips that have left the table with kicked players whose seat has been removed. */
  kickedChips: number;
}

/**
 * The final standings: most chips first. Players with the same chips (busted players, with 0) are
 * ranked by when they busted, the most recent bust first; players who busted in the same hand by the
 * chips they started it with, more first; anyone still level by seat order. Players kicked during the
 * game (CLB-78) come after everyone else, marked as kicked, most chips first, then the most recently
 * kicked first; they are left out of `table` even if their seat is still in it.
 */
export function finalStandings(
  room: Pick<Room, "players">,
  table: Table,
  busts: readonly Bust[],
  kicked: readonly KickedPlayer[] = [],
): Standing[] {
  const kickedIds = new Set(kicked.map((k) => k.id));
  const bustRank = (id: string): number => {
    const i = busts.findIndex((b) => b.id === id);
    return i === -1 ? Number.POSITIVE_INFINITY : i;
  };
  const bustOf = (id: string): Bust | undefined => busts.find((b) => b.id === id);
  const seated = table.seats.flatMap((s, seat) => (s && !kickedIds.has(s.id) ? [{ id: s.id, chips: s.stack, seat }] : []));
  seated.sort((a, b) => {
    if (a.chips !== b.chips) return b.chips - a.chips;
    const ba = bustOf(a.id);
    const bb = bustOf(b.id);
    if (ba && bb) {
      if (ba.handNumber !== bb.handNumber) return bb.handNumber - ba.handNumber;
      if (ba.startingStack !== bb.startingStack) return bb.startingStack - ba.startingStack;
      return bustRank(a.id) - bustRank(b.id);
    }
    return a.seat - b.seat;
  });
  const standing: Standing[] = seated.map((p, i) => ({
    place: i + 1,
    playerId: p.id,
    nickname: room.players.find((x) => x.id === p.id)?.nickname ?? "",
    chips: p.chips,
    kicked: false,
  }));
  const gone = kicked.map((k, order) => ({ k, order })).sort((a, b) => b.k.chips - a.k.chips || b.order - a.order);
  for (const { k } of gone) {
    standing.push({ place: standing.length + 1, playerId: k.id, nickname: k.nickname, chips: k.chips, kicked: true });
  }
  return standing;
}

export class RoomStore {
  private readonly rooms = new Map<string, MutableRoom>();
  private readonly randomInt: RandomInt;
  private readonly shuffleRandomInt: EngineRandomInt;
  private readonly now: () => number;

  constructor(options: RoomStoreOptions = {}) {
    this.randomInt = options.randomInt ?? ((max) => cryptoRandomInt(max));
    this.shuffleRandomInt = options.shuffleRandomInt ?? ((max) => cryptoRandomInt(max));
    this.now = options.now ?? (() => Date.now());
  }

  /** Create a room in the lobby with default settings. Returns its unique room code. */
  createRoom(): string {
    for (let attempt = 0; attempt < MAX_ROOM_CODE_ATTEMPTS; attempt++) {
      let code = "";
      for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
        code += ROOM_CODE_ALPHABET[this.randomInt(ROOM_CODE_ALPHABET.length)];
      }
      if (!this.rooms.has(code)) {
        this.rooms.set(code, {
          code,
          hostToken: newToken(),
          phase: "lobby",
          settings: DEFAULT_SETTINGS,
          players: [],
          table: null,
          hand: null,
          gameOver: null,
          busts: [],
          turn: null,
          lastTurnId: 0,
          startedAt: null,
          blindLevel: null,
          rebuys: [],
          pendingRebuys: [],
          waitingForRebuy: false,
          pausedAt: null,
          kicked: [],
          pendingKicks: [],
          runOutBoard: null,
          kickedChips: 0,
        });
        return code;
      }
    }
    throw new RoomError("ROOM_CODES_EXHAUSTED", "Could not find a free room code. Try again.");
  }

  /**
   * Delete a room and everything in it (CLB-64). Afterwards its code and every token in it no longer
   * work: joining gets ROOM_NOT_FOUND and reconnecting is refused. Returns false if there was no such room.
   */
  deleteRoom(code: string): boolean {
    return this.rooms.delete(normalizeRoomCode(code));
  }

  /** A read-only copy of a room, or undefined if there is no room with that code. Includes tokens: server use only. */
  getRoom(code: string): Room | undefined {
    const room = this.rooms.get(normalizeRoomCode(code));
    if (!room) return undefined;
    return {
      code: room.code,
      hostToken: room.hostToken,
      phase: room.phase,
      settings: { ...room.settings },
      players: room.players.map((p) => ({ ...p })),
      table: room.table,
      hand: room.hand,
      gameOver: room.gameOver,
      turn: room.turn,
      startedAt: room.startedAt,
      blinds: this.blindClock(room),
      rebuys: [...room.rebuys],
      pendingRebuys: [...room.pendingRebuys],
      ...this.bustedNow(room),
      waitingForRebuy: room.waitingForRebuy,
      pausedAt: room.pausedAt,
      pausedClocks: room.pausedAt === null ? null : this.clocksLeft(room, room.pausedAt),
      kicked: room.kicked.map((k) => ({ ...k })),
      kickedChips: room.kickedChips,
      pendingKicks: [...room.pendingKicks],
      runOutBoard: room.runOutBoard,
    };
  }

  /**
   * Join a room's lobby with a nickname. The nickname must pass `checkNickname` (trimmed, runs of
   * spaces collapsed, 1 to 20 user-visible characters) and not match a name in the room by
   * `nicknameKey` (NFKC, lowercased, emoji joiner and selector ignored). Returns the new player's id and secret token.
   */
  joinRoom(code: unknown, nickname: unknown): JoinResult {
    const room = this.requireRoom(code);
    if (room.phase === "over") throw new RoomError("GAME_OVER", "This night is over.");
    if (room.phase !== "lobby") throw new RoomError("GAME_STARTED", "This game has already started.");
    if (room.players.length >= MAX_ROOM_PLAYERS) {
      throw new RoomError("ROOM_FULL", `This room is full (${MAX_ROOM_PLAYERS} players).`);
    }
    const checked = checkNickname(nickname);
    if (!checked.ok) throw new RoomError("INVALID_NICKNAME", checked.message);
    const name = checked.name;
    const key = nicknameKey(name);
    if (room.players.some((p) => nicknameKey(p.nickname) === key)) {
      throw new RoomError("NICKNAME_TAKEN", `"${name}" is already taken in this room. Pick another nickname.`);
    }
    const player: RoomPlayer = { id: randomUUID(), nickname: name, token: newToken() };
    room.players.push(player);
    return { playerId: player.id, nickname: player.nickname, token: player.token };
  }

  /**
   * Remove a player from a room's lobby (CLB-77; CLB-79's lobby seat timeout removes players the same
   * way). Afterwards their token no longer works and their nickname is free; they can join again as a
   * new player. Lobby only: throws GAME_STARTED or GAME_OVER otherwise, and PLAYER_NOT_FOUND if the id
   * isn't one of the room's players. Nothing changes when it throws. Returns the removed player
   * (with their token, so the caller can find and close their connection). Checking that the caller is
   * allowed to remove players is the connection layer's job.
   */
  removePlayer(code: unknown, playerId: unknown): RoomPlayer {
    const room = this.requireRoom(code);
    if (room.phase === "over") throw new RoomError("GAME_OVER", "This night is over.");
    if (room.phase !== "lobby") {
      throw new RoomError("GAME_STARTED", "Players can only be removed from the lobby, before the game starts.");
    }
    const i = typeof playerId === "string" ? room.players.findIndex((p) => p.id === playerId) : -1;
    if (i === -1) throw new RoomError("PLAYER_NOT_FOUND", "That player isn't in this room.");
    const [removed] = room.players.splice(i, 1);
    return { ...removed! };
  }

  /**
   * The host kicks a player during the game (CLB-78). They leave `players` at once, so their token stops
   * working and they get no more views. If they are in the hand being played, the engine folds it
   * (out of turn if need be): their chips already bet stay in the pot and the hand carries on; if it
   * was their turn, the next player's turn starts. Their seat and stack leave the table when the hand
   * is settled, so they are never dealt in again, and the night then ends through the usual game-over
   * decision if that leaves one player with chips and nobody can rebuy. Between hands, while the night
   * waits for a rebuy, their seat is removed straight away and that decision is made now.
   * Works while paused too: no clock starts, and a new turn gets the full time once resumed.
   * Throws PLAYER_NOT_FOUND for an id that isn't a player in the room, NO_GAME in the lobby (use
   * removePlayer) and GAME_OVER once the night is over; nothing changes when it throws. Checking that
   * the caller is the host is the connection layer's job.
   */
  kickPlayer(code: unknown, playerId: unknown): KickOutcome {
    const room = this.requireRoom(code);
    if (room.phase === "over") throw new RoomError("GAME_OVER", "This night is over.");
    if (room.phase !== "playing" || room.hand === null || room.table === null) {
      throw new RoomError("NO_GAME", "The game hasn't started yet.");
    }
    const i = typeof playerId === "string" ? room.players.findIndex((p) => p.id === playerId) : -1;
    if (i === -1) throw new RoomError("PLAYER_NOT_FOUND", "That player isn't in this room.");
    const player = room.players[i]!;
    const live = room.hand;
    const inHand = live.hand.players.find((p) => p.id === player.id);
    let handEnded = false;
    let turnMoved = false;
    if (live.result === null && inHand && inHand.status !== "folded") {
      // The engine folds their hand, and it is paid out if that ended it.
      const next = kickFromHand(live, player.id);
      const before = live.hand;
      const after = next.hand;
      this.setHand(room, next);
      handEnded = next.result !== null;
      // Someone else keeps their turn (and the time left on it) unless the action moved on.
      turnMoved = after.toAct !== before.toAct || after.street !== before.street || after.stage !== before.stage;
    }
    // The stack they leave with: their chips behind now. Once the hand is over, that includes what it
    // paid them; if the night is waiting for a rebuy, the finished hand is already on the table.
    const seatStack = room.table.seats.find((s) => s !== null && s.id === player.id)?.stack ?? 0;
    const chips = room.waitingForRebuy
      ? seatStack
      : (room.hand.hand.players.find((p) => p.id === player.id)?.stack ?? seatStack);
    room.players.splice(i, 1);
    room.kicked.push({ id: player.id, nickname: player.nickname, chips });
    room.pendingRebuys = room.pendingRebuys.filter((id) => id !== player.id);
    room.busts = room.busts.filter((b) => b.id !== player.id);
    let gameOver: GameOver | null = null;
    if (room.waitingForRebuy) {
      // The finished hand is already applied to the table: they leave it now.
      const status = this.removeKicked(room, [player.id]);
      if (status === "over") gameOver = room.gameOver;
      else if (status === "playing") {
        room.waitingForRebuy = false;
        this.dealNext(room);
      }
    } else {
      room.pendingKicks.push(player.id);
      if (turnMoved) this.startTurn(room);
    }
    return { player: { ...player }, handEnded, gameOver };
  }

  /**
   * Change some of a room's settings while it is in the lobby. Every given value is checked first;
   * if any is invalid nothing changes. Returns the new settings.
   * Checking that the caller is the host is the connection layer's job (CLB-56).
   */
  updateSettings(code: unknown, changes: unknown): RoomSettings {
    const room = this.requireRoom(code);
    if (room.phase === "over") throw new RoomError("GAME_OVER", "This night is over.");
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
    if (room.phase === "over") throw new RoomError("GAME_OVER", "This night is over.");
    if (room.phase !== "lobby") throw new RoomError("GAME_STARTED", "This game has already started.");
    const table = createTable(room.players.map((p) => ({ id: p.id, stack: room.settings.startingStack })));
    const startedAt = this.now();
    const level = blindsForHand(room.settings.startingStack, room.settings.blindSpeed, 0, null);
    const hand = dealHand(table, { small: level.small, big: level.big }, this.shuffleRandomInt, 1);
    room.table = table;
    this.setHand(room, hand);
    room.startedAt = startedAt;
    room.blindLevel = level;
    room.phase = "playing";
    this.startTurn(room);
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
   * Who holds this secret token in the room: the host, a player, or undefined if the room doesn't
   * exist or the token isn't one of its tokens. Callers must treat both undefined cases the same,
   * so a bad token never reveals whether a room exists. Server use only.
   */
  tokenOwner(code: unknown, token: unknown): TokenOwner | undefined {
    if (typeof token !== "string" || token === "") return undefined;
    const room = typeof code === "string" ? this.rooms.get(normalizeRoomCode(code)) : undefined;
    if (!room) return undefined;
    if (sameSecret(room.hostToken, token)) return { role: "host" };
    const player = room.players.find((p) => sameSecret(p.token, token));
    return player ? { role: "player", player: { ...player } } : undefined;
  }

  /**
   * Apply an action by player `playerId` to the room's current hand. The engine decides everything:
   * if it rejects the action, its reason is returned and nothing changes. The caller must have
   * identified the player from their own connection, never from an id the client sent.
   */
  act(code: unknown, playerId: string, action: Action, turnId?: number): PlayOutcome {
    const room = this.requireRoom(code);
    if (room.phase === "over") throw new RoomError("GAME_OVER", "This night is over.");
    if (room.phase !== "playing" || room.hand === null) throw new RoomError("NO_GAME", "The game hasn't started yet.");
    this.requireRunning(room);
    // An action sent for a turn that has already ended (for example, one the timer already played)
    // is rejected, even when the same player happens to be acting again.
    if (turnId !== undefined && room.turn?.id !== turnId) {
      throw new RoomError("TURN_OVER", "Too late: that turn is over.");
    }
    const outcome = playAction(room.hand, playerId, action);
    if (outcome.ok) {
      this.setHand(room, outcome.live);
      this.startTurn(room);
    }
    return outcome;
  }

  /**
   * The turn timer ran out (CLB-60): the acting player checks if the engine allows it, otherwise
   * folds, applied through the engine like any other action. `turnId` is the turn the timer was set
   * for; if that turn has already ended (the player acted, or the hand or night is over) nothing
   * happens and null is returned. The caller decides when time is up; this does not read the clock.
   */
  timeOut(code: unknown, turnId: number): PlayOutcome | null {
    const room = this.timedOutRoom(code, turnId);
    if (!room) return null;
    const action: Action = legalActions(room.hand!.hand).some((a) => a.type === "check")
      ? { type: "check" }
      : { type: "fold" };
    return this.act(room.code, room.turn!.playerId, action, turnId);
  }

  /**
   * The fallback when playing a timed-out turn failed (CLB-82): fold the player whose turn `turnId`
   * is, through the engine like any other action. Returns null, changing nothing, in the same cases
   * as timeOut (the turn already ended, the night is over, or the game is paused).
   */
  foldTimedOut(code: unknown, turnId: number): PlayOutcome | null {
    const room = this.timedOutRoom(code, turnId);
    if (!room) return null;
    return this.act(room.code, room.turn!.playerId, { type: "fold" }, turnId);
  }

  /**
   * The last resort when a timed-out turn could not be played and the night could not be ended
   * either (CLB-82): mark the night over so nothing waits on a turn that can never end. Changes no
   * chips; there are no final standings.
   */
  haltAfterError(code: unknown): void {
    const room = typeof code === "string" ? this.rooms.get(normalizeRoomCode(code)) : undefined;
    if (!room) return;
    room.phase = "over";
    room.turn = null;
    room.pausedAt = null;
    room.runOutBoard = null;
    // A halted night waits for nothing, a rebuy included (as finish() does since CLB-123).
    room.waitingForRebuy = false;
    // Nor does it hold a rebuy sent mid-hand (as finish() does since CLB-125; CLB-127).
    room.pendingRebuys = [];
  }

  /**
   * Reveal the next street of the current hand's all-in run-out (CLB-117): the flop if no board card is
   * shown yet, otherwise one more card. Returns `done: true` once the river is revealed: the run-out is
   * over and the hand's result can be shown. Returns null, changing nothing, if no run-out is going on
   * or the game is paused. Reads no clock: the server decides when each street is due.
   */
  advanceRunOut(code: unknown): { readonly done: boolean } | null {
    const room = typeof code === "string" ? this.rooms.get(normalizeRoomCode(code)) : undefined;
    if (!room || room.phase !== "playing" || room.hand === null || room.runOutBoard === null) return null;
    if (room.pausedAt !== null) return null;
    const shown = room.runOutBoard;
    const next = shown < 3 ? 3 : shown + 1;
    if (next >= room.hand.hand.board.length) {
      room.runOutBoard = null;
      return { done: true };
    }
    room.runOutBoard = next;
    return { done: false };
  }

  /**
   * Move on from a finished hand: the engine's nextHand turns it into the next table (it decides who
   * busted and whether the game is over). If the game is over, the night ends with final standings and
   * no hand is dealt; otherwise the next hand is dealt from a fresh deck (startHand moves the button on
   * and skips busted players). Throws if the current hand is still being played.
   */
  nextHand(code: unknown): NextHandOutcome {
    const room = this.requireRoom(code);
    if (room.phase === "over") throw new RoomError("GAME_OVER", "This night is over.");
    if (room.phase !== "playing" || room.hand === null || room.table === null) {
      throw new RoomError("NO_GAME", "The game hasn't started yet.");
    }
    if (room.hand.result === null) throw new Error("The current hand is still being played.");
    if (room.runOutBoard !== null) throw new Error("The current hand's board is still being run out.");
    this.requireRunning(room);
    // Already settled and waiting for a rebuy: nothing to do until someone rebuys (see rebuy).
    if (room.waitingForRebuy) return { knockedOut: [], gameOver: null, waitingForRebuy: true };
    const outcome = this.settle(room, true);
    if (outcome.gameOver || outcome.waitingForRebuy) return outcome;
    this.dealNext(room);
    return outcome;
  }

  /**
   * A busted player rebuys once, for the starting stack (CLB-62, invariant 18). The engine decides
   * whether they may. If a hand is on (or just finished and not yet settled), the rebuy is accepted
   * and applied when that hand is settled, so they are dealt in from the next hand. If the night is
   * waiting for a rebuy, it is applied now and the next hand is dealt, or, if the rebuyer now holds
   * every chip and nobody else can rebuy, the night ends with them as the winner. Throws REBUY_NOT_ALLOWED if the
   * player isn't busted, has already rebought or already has a rebuy waiting. The caller must have
   * identified the player from their own connection.
   */
  rebuy(code: unknown, playerId: string): RebuyOutcome {
    const room = this.requireRoom(code);
    if (room.phase === "over") throw new RoomError("GAME_OVER", "This night is over.");
    if (room.phase !== "playing" || room.hand === null || room.table === null) {
      throw new RoomError("NO_GAME", "The game hasn't started yet.");
    }
    this.requireRunning(room);
    if (room.pendingRebuys.includes(playerId)) {
      throw new RoomError("REBUY_NOT_ALLOWED", "Your rebuy is already in: you're dealt in from the next hand.");
    }
    const { busted, rebuyable } = this.bustedNow(room);
    if (!rebuyable.includes(playerId)) {
      const reason = !room.players.some((p) => p.id === playerId)
        ? "Only a player in this room can rebuy."
        : busted.includes(playerId)
          ? "You've already used your rebuy."
          : "Only a busted player can rebuy.";
      throw new RoomError("REBUY_NOT_ALLOWED", reason);
    }
    if (!room.waitingForRebuy) {
      room.pendingRebuys.push(playerId);
      return { dealt: false };
    }
    this.applyRebuy(room, playerId);
    const status = nightStatus(room.table, room.rebuys);
    if (status.kind === "over") {
      // The rebuyer holds every chip on the table and nobody can rebuy (CLB-119): the night ends with
      // them as the winner, as settle ends any game over.
      room.waitingForRebuy = false;
      this.finish(room, { reason: "winner", winner: status.winner });
      return { dealt: false, gameOver: room.gameOver! };
    }
    // Still one player with chips, but someone else can rebuy too: keep waiting.
    if (status.kind !== "playing") return { dealt: false };
    room.waitingForRebuy = false;
    this.dealNext(room);
    return { dealt: true };
  }

  /**
   * The host pauses the game (CLB-76). The turn clock and the blind clock stop: while paused, no turn
   * times out, no hand is dealt and actions and rebuys are rejected with PAUSED. Only while a game is
   * being played: throws NO_GAME in the lobby, GAME_OVER once the night is over and ALREADY_PAUSED if it
   * is already paused; nothing changes when it throws. Returns the time that was left on the clocks.
   * Checking that the caller is the host is the connection layer's job.
   */
  pause(code: unknown): PausedClocks {
    const room = this.requireRoom(code);
    if (room.phase === "over") throw new RoomError("GAME_OVER", "This night is over.");
    if (room.phase !== "playing") throw new RoomError("NO_GAME", "The game hasn't started yet.");
    if (room.pausedAt !== null) throw new RoomError("ALREADY_PAUSED", "The game is already paused.");
    room.pausedAt = this.now();
    return this.clocksLeft(room, room.pausedAt);
  }

  /**
   * The host resumes a paused game (CLB-76). Both clocks carry on with the time they had left: the
   * current turn (same turn id, so the player's action still counts) now ends `turnMsLeft` from now, and
   * the blind clock's start moves on by the time spent paused, so the next level comes exactly as much
   * later. Throws NOT_PAUSED if the game isn't paused (nothing changes), GAME_OVER once the night is over.
   */
  resume(code: unknown): void {
    const room = this.requireRoom(code);
    if (room.phase === "over") throw new RoomError("GAME_OVER", "This night is over.");
    if (room.phase !== "playing" || room.pausedAt === null) throw new RoomError("NOT_PAUSED", "The game isn't paused.");
    const pausedFor = Math.max(0, this.now() - room.pausedAt);
    room.pausedAt = null;
    if (room.startedAt !== null) room.startedAt += pausedFor;
    if (room.turn !== null) room.turn = { ...room.turn, endsAt: room.turn.endsAt + pausedFor };
  }

  /**
   * The host ends the night: the room is over and no more hands start. Standings use the chips
   * everyone has: after a finished hand, its payouts count; a hand still being played is called off
   * and everyone keeps the chips they started it with, players kicked during it included (they leave
   * with that stack, and it counts as chips that left with them). In the lobby, everyone is ranked at the
   * starting stack in join order. Checking that the caller is the host is the connection layer's job.
   */
  endNight(code: unknown): GameOver {
    const room = this.requireRoom(code);
    if (room.phase === "over") throw new RoomError("GAME_OVER", "This night is over.");
    if (room.phase === "lobby" || room.table === null || room.hand === null) {
      const table: Table = {
        seats: room.players.map((p) => ({ id: p.id, stack: room.settings.startingStack })),
        button: null,
      };
      this.finish(room, { reason: "hostEnded", winner: null }, table);
      return room.gameOver!;
    }
    if (room.hand.result !== null && !room.waitingForRebuy) {
      // Rebuys still waiting are dropped: the night ends before they would be dealt in.
      const outcome = this.settle(room, false);
      if (outcome.gameOver) return outcome.gameOver;
    } else if (room.hand.result === null && room.pendingKicks.length > 0) {
      // The hand is called off, so every bet goes back, kicked players' included (CLB-81): players
      // kicked during it leave the table from the start of the hand, with the stack they started it with.
      this.takeOffTable(room, room.pendingKicks);
    }
    this.finish(room, { reason: "hostEnded", winner: null });
    return room.gameOver!;
  }

  /**
   * Apply the room's finished hand to its table with the engine's nextHand, record who busted, apply
   * the rebuys that were waiting for this hand to end (if `withRebuys`), then ask the engine's
   * nightStatus where the night stands: over (one player holds every chip and nobody can rebuy),
   * waiting for a rebuy, or playing on. Does not deal. The one place the game-over decision is made.
   */
  private settle(room: MutableRoom, withRebuys: boolean): NextHandOutcome {
    const live = room.hand!;
    const next = engineNextHand(room.table!, live.hand);
    for (const id of next.knockedOut) {
      const p = live.hand.players.find((x) => x.id === id)!;
      room.busts.push({ id, handNumber: live.number, startingStack: p.startingStack });
    }
    room.table = next.table;
    const pending = room.pendingRebuys;
    room.pendingRebuys = [];
    // Players kicked during this hand leave the table now, with their stacks (CLB-78).
    if (room.pendingKicks.length > 0) {
      const kickStatus = this.removeKicked(room, room.pendingKicks);
      if (kickStatus === "over") return { knockedOut: next.knockedOut, gameOver: room.gameOver, waitingForRebuy: false };
    }
    if (withRebuys) for (const id of pending) this.applyRebuy(room, id);
    const status = nightStatus(room.table, room.rebuys);
    if (status.kind === "over") {
      this.finish(room, { reason: "winner", winner: status.winner });
      return { knockedOut: next.knockedOut, gameOver: room.gameOver, waitingForRebuy: false };
    }
    room.waitingForRebuy = status.kind === "waitingForRebuy";
    return { knockedOut: next.knockedOut, gameOver: null, waitingForRebuy: room.waitingForRebuy };
  }

  /**
   * Kicked players leave the settled table with their stacks (the engine's removePlayers), and the
   * chips they took are counted. If that leaves nobody to play on, the night ends here: with a winner if
   * one player holds every chip and nobody can rebuy (as any game over), with no winner ("hostEnded") if
   * nobody left has chips. Returns "over" if the night ended, otherwise the engine's status kind.
   */
  private removeKicked(room: MutableRoom, ids: readonly string[]): "over" | "playing" | "waitingForRebuy" {
    const r = this.takeOffTable(room, ids);
    if (r.status.kind === "over") {
      this.finish(room, { reason: "winner", winner: r.status.winner });
      return "over";
    }
    if (r.status.kind === "ended") {
      this.finish(room, { reason: "hostEnded", winner: null });
      return "over";
    }
    room.waitingForRebuy = r.status.kind === "waitingForRebuy";
    return r.status.kind;
  }

  /**
   * Kicked players leave `room.table` with their stacks there (the engine's removePlayers): the chips
   * they took are counted and their recorded chips set to the engine's count. Does not end the night;
   * returns the engine's result so the caller can.
   */
  private takeOffTable(room: MutableRoom, ids: readonly string[]): ReturnType<typeof engineRemovePlayers> {
    const r = engineRemovePlayers(room.table!, ids, room.rebuys);
    room.pendingKicks = room.pendingKicks.filter((id) => !ids.includes(id));
    room.table = r.table;
    room.kickedChips += r.chipsLeft;
    // The engine's count is the one that left the table. After a settled hand it matches what was
    // recorded at the kick; for a called-off hand it is their stack from the start of the hand.
    room.kicked = room.kicked.map((k) => {
      const l = r.left.find((x) => x.id === k.id);
      return l ? { ...k, chips: l.chips } : k;
    });
    return r;
  }

  /** Apply one rebuy to the settled table with the engine: the player's stack becomes the starting stack. */
  private applyRebuy(room: MutableRoom, playerId: string): void {
    const r = engineRebuy(room.table!, playerId, room.settings.startingStack, room.rebuys);
    room.table = r.table;
    room.rebuys = [...r.rebuysTaken];
    // They are back in: they no longer count as busted for the final standings.
    room.busts = room.busts.filter((b) => b.id !== playerId);
  }

  /** Deal the next hand from the settled table, at the blind level for the time since the game started. */
  private dealNext(room: MutableRoom): void {
    // The blind level is read only here, as each hand is dealt: a level that starts mid-hand waits for the next hand.
    const level = blindsForHand(
      room.settings.startingStack,
      room.settings.blindSpeed,
      this.now() - room.startedAt!,
      room.blindLevel,
    );
    const number = room.hand!.number + 1;
    this.setHand(room, dealHand(room.table!, { small: level.small, big: level.big }, this.shuffleRandomInt, number));
    room.blindLevel = level;
    this.startTurn(room);
  }

  /**
   * Who is busted right now and who of them may still rebuy (the engine decides). A hand that is over
   * but not yet settled counts as settled, so a player who just lost everything is busted straight away;
   * a player all-in in a hand still being played is not. Rebuys waiting to be applied count as taken.
   */
  private bustedNow(room: MutableRoom): { busted: string[]; rebuyable: string[] } {
    if (room.phase !== "playing" || room.table === null || room.hand === null) return { busted: [], rebuyable: [] };
    // During an all-in run-out (CLB-117) the result is not public yet, so nobody is busted by it yet.
    const settled = room.hand.result !== null && room.runOutBoard === null;
    const table = settled && !room.waitingForRebuy ? engineNextHand(room.table, room.hand.hand).table : room.table;
    // Kicked players still seated until the hand is settled are gone: never busted, never rebuyable.
    const gone = new Set(room.pendingKicks);
    const busted = table.seats.flatMap((s) => (s && s.stack === 0 && !gone.has(s.id) ? [s.id] : []));
    const rebuyable = rebuyablePlayers(table, [...room.rebuys, ...room.pendingRebuys]).filter((id) => !gone.has(id));
    return { busted, rebuyable };
  }

  private finish(room: MutableRoom, how: Pick<GameOver, "reason" | "winner">, table: Table = room.table!): void {
    room.phase = "over";
    // The night is over: a run-out still going shows the whole board and the result (CLB-117).
    room.runOutBoard = null;
    room.turn = null;
    room.pausedAt = null;
    // Rebuys end with the night: a finished room never waits for one (CLB-123) or holds one pending (CLB-125).
    room.waitingForRebuy = false;
    room.pendingRebuys = [];
    room.gameOver = { ...how, standings: finalStandings(room, table, room.busts, room.kicked) };
  }

  /** Make `live` the room's hand. If it ended in an all-in run-out, the run-out starts from the cards already shown. */
  private setHand(room: MutableRoom, live: LiveHand): void {
    room.hand = live;
    room.runOutBoard = live.runOut ? live.runOut.fromBoard : null;
  }

  /**
   * Start a fresh turn clock for whoever the engine says acts next, or clear it if nobody can act.
   * Called every time the hand changes, so every action gets a new turn with the full time.
   * Pausing (CLB-76) keeps the turn; resuming moves its `endsAt` on by the time spent paused.
   */
  private startTurn(room: MutableRoom): void {
    const h = room.hand?.hand;
    const seat = h && h.stage === "betting" ? h.toAct : null;
    const player = seat === null || !h ? undefined : h.players.find((p) => p.seat === seat);
    if (room.phase !== "playing" || !player) {
      room.turn = null;
      return;
    }
    room.lastTurnId += 1;
    room.turn = {
      id: room.lastTurnId,
      playerId: player.id,
      // A turn that starts while paused (a kick can move the action on, CLB-78) gets its full time
      // from the moment of the pause, so after resuming it has exactly the full time.
      endsAt: (room.pausedAt ?? this.now()) + room.settings.turnTimerSeconds * 1000,
    };
  }

  /** The room whose turn `turnId` is still running and may time out, or undefined. */
  private timedOutRoom(code: unknown, turnId: number): MutableRoom | undefined {
    const room = typeof code === "string" ? this.rooms.get(normalizeRoomCode(code)) : undefined;
    if (!room || room.phase !== "playing" || room.hand === null || room.turn?.id !== turnId) return undefined;
    // A paused game's turn never times out (CLB-76); resuming gives the player the time they had left.
    if (room.pausedAt !== null) return undefined;
    return room;
  }

  /** Rejects with PAUSED while the host has the game paused (CLB-76). */
  private requireRunning(room: MutableRoom): void {
    if (room.pausedAt !== null) throw new RoomError("PAUSED", "The game is paused. Wait for the host to resume it.");
  }

  /** The time left on the turn and blind clocks at `at` (epoch ms). */
  private clocksLeft(room: MutableRoom, at: number): PausedClocks {
    const next = this.blindClock(room)?.nextLevelAt ?? null;
    return {
      turnMsLeft: room.turn === null ? null : Math.max(0, room.turn.endsAt - at),
      blindMsLeft: next === null ? null : Math.max(0, next - at),
    };
  }

  private blindClock(room: MutableRoom): BlindClock | null {
    const l = room.blindLevel;
    if (l === null || room.startedAt === null) return null;
    return {
      level: l.level,
      small: l.small,
      big: l.big,
      nextLevelAt: l.nextLevelAtMs === null ? null : room.startedAt + l.nextLevelAtMs,
    };
  }

  private requireRoom(code: unknown): MutableRoom {
    const room = typeof code === "string" ? this.rooms.get(normalizeRoomCode(code)) : undefined;
    if (!room) throw new RoomError("ROOM_NOT_FOUND", "Room not found. Check the code and try again.");
    return room;
  }
}
