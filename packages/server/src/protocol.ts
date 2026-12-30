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
/** The health check Render polls (CLB-93): same tiny answer as HEALTH_PATH, no game data. */
export const HEALTHZ_PATH = "/healthz";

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
  /**
   * Whether the player's phone is connected right now (CLB-79). In the lobby, a player who stays
   * disconnected for LOBBY_SEAT_TIMEOUT_MS loses their seat. Kept up to date in every lobby message
   * sent while the room is in the lobby; once the game starts, the table view's flag is the live one.
   */
  readonly connected: boolean;
}

export interface Lobby {
  readonly roomCode: string;
  /** "lobby" while waiting for the host to start, "playing" once the game has started, "over" once the night has ended. */
  readonly phase: "lobby" | "playing" | "over";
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

/**
 * An action as a phone sends it. Bet and raise amounts are the player's total bet on this street
 * ("raise to"), as in the engine. Other actions carry no amount.
 */
export type PlayerAction =
  | { readonly type: "fold" | "check" | "call" | "allIn" }
  | { readonly type: "bet" | "raise"; readonly amount: number };

/**
 * Phone: act in the current hand. The server acts for the player this connection joined as; any
 * player id, seat or token in the message is ignored.
 * `turnId` is optional but recommended: send the view's `turnId` from when the player tapped. If that
 * turn is already over (for example the turn timer already checked or folded for them) the action is
 * rejected with `TURN_OVER`, even if it's this player's turn again.
 */
export interface ActMessage {
  readonly type: "act";
  readonly action: PlayerAction;
  readonly turnId?: number;
}

/**
 * Table screen or phone: come back after the connection dropped (CLB-59). Send the room code and
 * the secret token from `roomCreated` (host) or `joined` (player). On success the server replies
 * `reconnected`, then `lobby`, then the current view (`tableView` or `playerView`) if a hand has
 * been dealt, the `handResult` if that hand is over and `gameOver` if the night is over. A wrong
 * token or room code gets a `RECONNECT_FAILED` error that says nothing about the room, and counts
 * as a failed join for this IP address (CLB-83); after too many, `JOIN_RATE_LIMITED` (as for joins).
 * If the token is already connected elsewhere, the newer connection takes over and the older one
 * gets `replaced` and is closed.
 */
export interface ReconnectMessage {
  readonly type: "reconnect";
  readonly roomCode: string;
  readonly token: string;
}

/** Host only: end the night now. Everyone gets a `gameOver` message with the final standings. */
export interface EndNightMessage {
  readonly type: "endNight";
}

/**
 * Phone: rebuy for the starting stack (CLB-62). Only a busted player who hasn't rebought yet can
 * (see PlayerView.canRebuy); anyone else gets `REBUY_NOT_ALLOWED`. They are dealt in from the next
 * hand. On success everyone gets fresh views; there is no separate reply.
 */
export interface RebuyMessage {
  readonly type: "rebuy";
}

/**
 * Host only: kick a player. `playerId` is the id from the lobby list or the table view. The kicked
 * player's phone gets `kicked` and is closed with KICKED_CLOSE_CODE; their token stops working
 * (reconnecting with it fails like any bad token). Everyone else gets the new `lobby`.
 * In the lobby (CLB-77) they may join again with the room code, as a new player with a new token.
 * During a game (CLB-78) their hand, if they are in one, is folded (chips they already bet stay in the
 * pot) and the hand carries on; everyone gets fresh views. Their stack leaves the table with them when
 * that hand is over, they are never dealt in again, and they are in the final standings marked `kicked`
 * with the chips they left with. If that leaves one player with chips and nobody can rebuy, the night
 * ends with the usual `gameOver`. Kicking works while paused too (no clock restarts).
 * A phone sending this gets `NOT_HOST`; an id that isn't a player in the room gets `PLAYER_NOT_FOUND`;
 * after the night it gets `GAME_OVER`.
 */
export interface KickPlayerMessage {
  readonly type: "kickPlayer";
  readonly playerId: string;
}

/**
 * Host only (CLB-76): pause the game. The turn timer and the blind clock stop; while paused, `act` and
 * `rebuy` get `PAUSED` and no new hand is dealt. Everyone gets fresh views with `paused: true`.
 * A phone gets `NOT_HOST`; in the lobby `NO_GAME`; after the night `GAME_OVER`; if already paused
 * `ALREADY_PAUSED`. Nothing changes on an error.
 */
export interface PauseMessage {
  readonly type: "pause";
}

/**
 * Host only (CLB-76): resume a paused game. The current turn ends the time it had left from now (same
 * `turnId`) and the next blind level comes after the blind time that was left. Everyone gets fresh
 * views. A phone gets `NOT_HOST`; a game that isn't paused gets `NOT_PAUSED` and nothing changes.
 */
export interface ResumeMessage {
  readonly type: "resume";
}

export type ClientMessage =
  | CreateRoomMessage
  | JoinRoomMessage
  | UpdateSettingsMessage
  | StartGameMessage
  | ActMessage
  | ReconnectMessage
  | EndNightMessage
  | RebuyMessage
  | KickPlayerMessage
  | PauseMessage
  | ResumeMessage;
export type ClientMessageType = ClientMessage["type"];

// ---------------------------------------------------------------------------------------------
// Server to client
// ---------------------------------------------------------------------------------------------

/**
 * Sent only to the connection that created the room (followed by a `lobby` message).
 * `hostToken` is the host's secret for reconnecting the table screen: keep it on this device and
 * never show it.
 */
export interface RoomCreatedMessage {
  readonly type: "roomCreated";
  readonly roomCode: string;
  readonly hostToken: string;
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

/** Sent only to the connection that reconnected, before its lobby and view. */
export type ReconnectedMessage =
  | { readonly type: "reconnected"; readonly roomCode: string; readonly role: "host" }
  | {
      readonly type: "reconnected";
      readonly roomCode: string;
      readonly role: "player";
      readonly playerId: string;
      readonly nickname: string;
    };

/** WebSocket close code sent to a connection that another connection with the same token took over. */
export const REPLACED_CLOSE_CODE = 4001;

/**
 * WebSocket close code sent after a `JOIN_RATE_LIMITED` error (CLB-73): this IP address has had too
 * many failed joins in the last minute. Clients should wait a minute before trying again.
 */
export const JOIN_RATE_LIMITED_CLOSE_CODE = 4002;

/**
 * WebSocket close code sent to a phone the host kicked (CLB-77, CLB-78), right after `kicked`.
 * Clients should not reconnect on this: their token no longer works. They can join again as a new player.
 */
export const KICKED_CLOSE_CODE = 4003;

/**
 * Sent to a phone the host kicked (from the lobby, CLB-77, or a game, CLB-78). The server then closes the connection with
 * KICKED_CLOSE_CODE and ignores anything else it sends.
 */
export interface KickedMessage {
  readonly type: "kicked";
}

/**
 * Sent to the older connection when the same token connects again; the server then closes it with
 * REPLACED_CLOSE_CODE and ignores anything else it sends. Clients should not reconnect on this.
 */
export interface ReplacedMessage {
  readonly type: "replaced";
}

/** Sent to every connection in the room after any lobby change (create, join, kick, settings, start). */
export interface LobbyMessage {
  readonly type: "lobby";
  readonly lobby: Lobby;
}

// ---------------------------------------------------------------------------------------------
// Game views (CLB-57). Built on the server from an allow-list of fields: the deck and other
// players' hole cards are never in them.
// ---------------------------------------------------------------------------------------------

export type CardSuit = "clubs" | "diamonds" | "hearts" | "spades";

/** A card. Rank is 2 to 14, where 11 = J, 12 = Q, 13 = K and 14 = A. */
export interface CardView {
  readonly rank: number;
  readonly suit: CardSuit;
}

export type Street = "preflop" | "flop" | "turn" | "river";

/** A player at the table as everyone sees them. "out" means not dealt into this hand (no chips). */
export interface TablePlayerView {
  readonly id: string;
  readonly nickname: string;
  readonly seat: number;
  /** Chips behind (not yet bet). */
  readonly stack: number;
  /** Chips bet on the current street. */
  readonly bet: number;
  readonly status: "active" | "allIn" | "folded" | "out";
  /** False while the player's phone is disconnected. The game goes on without waiting for them. */
  readonly connected: boolean;
  /**
   * True for a player the host kicked during this hand (CLB-105). They stay in their seat, folded, until
   * the hand is settled and they leave the table; until then they can't be kicked again.
   */
  readonly kicked: boolean;
}

/** One pot (the main pot or a side pot) and who may win it. */
export interface PotView {
  readonly amount: number;
  readonly eligible: readonly string[];
}

/** What the table screen sees, and the public part of every player's view. */
export interface TableView {
  readonly handNumber: number;
  readonly street: Street;
  /** "betting" while the hand is being played, "complete" once it is over and paid out. */
  readonly stage: "betting" | "complete";
  readonly board: readonly CardView[];
  /** Chips in the pot from earlier streets (this street's bets are in each player's `bet`). */
  readonly pot: number;
  /**
   * The chips in `pot` split into the main pot and any side pots, main pot first, built with the
   * engine's pot logic. The amounts always add up to `pot`. `eligible` lists the ids of the players
   * who can still win that pot: folded and kicked players are never in it. With nobody all-in this is
   * a single pot; it is empty while `pot` is 0 (and once the hand is complete).
   */
  readonly pots: readonly PotView[];
  /** The highest bet on this street. */
  readonly currentBet: number;
  /** This hand's blinds. They stay the same for the whole hand. */
  readonly blinds: { readonly small: number; readonly big: number };
  /** This hand's blind level: 1 for the first level, then counting up (CLB-61). */
  readonly blindLevel: number;
  /**
   * When the next blind level starts, in epoch milliseconds (server clock), or null once blinds have
   * stopped rising. A level that starts during a hand applies from the next hand, so during that hand
   * this time can already be in the past.
   */
  readonly nextBlindLevelAt: number | null;
  /** Player id of the dealer button, the small blind and the big blind. */
  readonly button: string;
  readonly smallBlind: string;
  readonly bigBlind: string;
  /** Player id of whose turn it is, or null when nobody can act. */
  readonly toAct: string | null;
  /**
   * When the acting player's time runs out, in epoch milliseconds (server clock), or null when nobody
   * can act. Then the server checks for them if checking is legal, otherwise folds.
   */
  readonly turnEndsAt: number | null;
  /** Identifies the current turn (a new one starts after every action), or null when nobody can act. */
  readonly turnId: number | null;
  /** How long a whole turn lasts, in milliseconds (the room's turn timer setting), for drawing the time left as a share of it. */
  readonly turnMs: number;
  /** Every seated player, in seat order. */
  readonly players: readonly TablePlayerView[];
  /**
   * True when one player holds every chip but a busted player can still rebuy (CLB-62): no new hand
   * starts until someone rebuys or the host ends the night.
   */
  readonly waitingForRebuy: boolean;
  /**
   * True while the host has the game paused (CLB-76). Then nobody can act or rebuy, the turn timer
   * and blind clock are stopped, and `turnEndsAt` and `nextBlindLevelAt` are stale: show
   * `pausedTurnMsLeft` and `pausedBlindMsLeft` instead.
   */
  readonly paused: boolean;
  /** While paused, the milliseconds the acting player has left (null if nobody is to act). Null while running. */
  readonly pausedTurnMsLeft: number | null;
  /**
   * While paused, the milliseconds until the next blind level (0 if it has started and applies from the
   * next hand; null once blinds have stopped rising). Null while running.
   */
  readonly pausedBlindMsLeft: number | null;
  /**
   * Set during an all-in run-out (CLB-117): the betting is over with board cards still to come and
   * nobody left who can bet. The server then reveals the rest of the board one street at a time, about
   * RUN_OUT_STREET_MS apart, and sends the hand's result after the river. Null otherwise.
   * Meanwhile `stage` stays "betting" with nobody to act, and the stacks and pots are the ones at showdown.
   */
  readonly runOut: RunOutView | null;
  /**
   * The nicknames of the players the host kicked during the night (CLB-126), in kick order. A kicked
   * player can leave the table before their hand's result is on screen (between hands their seat goes at
   * once), so the TV names them from here instead of from `players`. Nicknames only: nothing else.
   */
  readonly kickedNicknames: readonly { readonly playerId: string; readonly nickname: string }[];
}

/** An all-in run-out in progress (CLB-117). */
export interface RunOutView {
  /**
   * The hole cards of every player still in the hand (folded hands never), in seat order. Only the table
   * screen gets them (invariant 21): a phone's table view always has an empty list here, and the phone
   * finds its own cards in `PlayerView.hole`.
   */
  readonly hands: readonly { readonly playerId: string; readonly hole: readonly CardView[] }[];
}

/** About how long the server waits between the streets of an all-in run-out, in ms (CLB-117). */
export const RUN_OUT_STREET_MS = 1500;

/** A legal action for the player whose turn it is. Bet/raise min and max are "raise to" totals. */
export type LegalActionView =
  | { readonly type: "fold" }
  | { readonly type: "check" }
  | { readonly type: "call"; readonly amount: number }
  | { readonly type: "bet"; readonly min: number; readonly max: number }
  | { readonly type: "raise"; readonly min: number; readonly max: number }
  | { readonly type: "allIn"; readonly amount: number };

/** What one phone sees: the table view plus its own hole cards and, on its turn, its legal actions. */
export interface PlayerView {
  readonly table: TableView;
  readonly playerId: string;
  /** This player's two hole cards, or null if they were not dealt into this hand. */
  readonly hole: readonly CardView[] | null;
  /**
   * Empty unless it is this player's turn. Still sent while the game is paused (CLB-92) so the phone
   * can show the buttons disabled; acting then gets `PAUSED` (CLB-76).
   */
  readonly legalActions: readonly LegalActionView[];
  /**
   * True if this player has no chips and is not dealt into hands: they watch as a spectator (CLB-62).
   * True as soon as the hand they lost everything in is over.
   */
  readonly busted: boolean;
  /** True if this player is busted and can still rebuy (send `rebuy`). Each player can rebuy once. */
  readonly canRebuy: boolean;
  /** True if this player's rebuy is in and they will be dealt in from the next hand. */
  readonly rebuyPending: boolean;
}

export type HandCategory =
  | "high-card"
  | "pair"
  | "two-pair"
  | "three-of-a-kind"
  | "straight"
  | "flush"
  | "full-house"
  | "four-of-a-kind"
  | "straight-flush";

/** A hand shown at showdown. */
export interface RevealedHandView {
  readonly playerId: string;
  readonly hole: readonly CardView[];
  readonly category: HandCategory;
  /** The five cards that make the hand. */
  readonly cards: readonly CardView[];
  /**
   * The ranks that name the hand, most important first, straight from the engine's ranking (CLB-112),
   * so screens can say "Two pair, aces and sixes" without working anything out. Rank is 2 to 14 as in
   * CardView. Pairs, trips and quads: the grouped ranks, then kickers. Straights: just the top card
   * (5 for A-2-3-4-5). Flushes and high card: all five, highest first.
   */
  readonly ranks: readonly number[];
}

export interface PlayerAmount {
  readonly playerId: string;
  readonly amount: number;
}

/** How a finished hand was paid out. Sent to everyone. */
export interface HandResultView {
  readonly handNumber: number;
  /** "showdown" if hands were shown, "fold" if everyone else folded (then nothing is revealed). */
  readonly endedBy: "showdown" | "fold";
  readonly board: readonly CardView[];
  /** Main pot first, then side pots, each with what its winners were paid. */
  readonly pots: readonly { readonly amount: number; readonly winners: readonly PlayerAmount[] }[];
  /** Total won per player, in seat order (winners only). */
  readonly winners: readonly PlayerAmount[];
  /** Uncalled chips given back (not won), in seat order. */
  readonly returned: readonly PlayerAmount[];
  /** Hands shown at showdown, in seat order. Empty when the hand ended in folds. */
  readonly revealed: readonly RevealedHandView[];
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
  /** There is no hand being played in this room. */
  | "NO_GAME"
  /** Only a player who joined the room can act (not the table screen, not a stranger). */
  | "NOT_A_PLAYER"
  /** The engine rejected the action (not your turn, not legal, wrong amount). The message is the engine's reason. */
  | "ACTION_REJECTED"
  /** Reconnecting failed: the room code or token is wrong. Says nothing about whether the room exists. */
  | "RECONNECT_FAILED"
  /** The night is over: no more hands, actions or lobby changes. */
  | "GAME_OVER"
  /** The action was for a turn that is already over (the turn timer acted, or someone else's turn began). */
  | "TURN_OVER"
  /** The rebuy was rejected: the player isn't busted, has already rebought or already has a rebuy in. */
  | "REBUY_NOT_ALLOWED"
  /** The kick was rejected: that id isn't a player in this room (the host's table screen is not a player). */
  | "PLAYER_NOT_FOUND"
  /**
   * Too many failed joins (wrong room code, or a room that has started or ended) or failed reconnects
   * (wrong or expired token, or unknown room; CLB-83) from this IP address in the last minute (CLB-73).
   * The join or reconnect wasn't tried, and the server closes the connection with
   * JOIN_RATE_LIMITED_CLOSE_CODE right after this error. Try again in a minute.
   */
  | "JOIN_RATE_LIMITED"
  /**
   * This IP address already has MAX_OPEN_ROOMS_PER_IP rooms open (CLB-74), so no new room was made.
   * The connection stays open. A slot frees up as soon as one of those rooms' night is over (CLB-83),
   * or when one of them is deleted: an empty lobby 5 minutes after its last connection closes, any
   * other room an hour after.
   */
  | "ROOM_LIMIT_REACHED"
  /** The host has paused the game (CLB-76): actions and rebuys wait until they resume it. */
  | "PAUSED"
  /** Pause was sent while the game is already paused. Nothing changed. */
  | "ALREADY_PAUSED"
  /** Resume was sent while the game isn't paused. Nothing changed. */
  | "NOT_PAUSED"
  /** Something went wrong on the server. Nothing changed. */
  | "INTERNAL_ERROR";

/**
 * Sent only to the connection whose message was rejected. Nothing changed; the connection stays open,
 * except after JOIN_RATE_LIMITED.
 */
export interface ErrorMessage {
  readonly type: "error";
  readonly code: ErrorCode;
  /** A short message that can be shown to the player as is. */
  readonly message: string;
  /** The `type` of the rejected message, when it had a known one. */
  readonly requestType?: ClientMessageType;
}

/** Sent to the table screen (host) after every change in the hand. */
export interface TableViewMessage {
  readonly type: "tableView";
  readonly view: TableView;
  /**
   * The server's clock in epoch milliseconds when this message was sent. A phone's clock can be
   * seconds off, so clients correct countdowns with it: on receipt compute
   * `offset = serverNow - Date.now()`, then the time left is `turnEndsAt - (Date.now() + offset)`
   * (likewise for `nextBlindLevelAt`). Recompute the offset with every message.
   */
  readonly serverNow: number;
}

/** Sent to each player's phone after every change in the hand: only that player's own view. */
export interface PlayerViewMessage {
  readonly type: "playerView";
  readonly view: PlayerView;
  /**
   * The server's clock in epoch milliseconds when this message was sent. A phone's clock can be
   * seconds off, so clients correct countdowns with it: on receipt compute
   * `offset = serverNow - Date.now()`, then the time left is `turnEndsAt - (Date.now() + offset)`
   * (likewise for `nextBlindLevelAt`). Recompute the offset with every message.
   */
  readonly serverNow: number;
}

/** Sent to everyone in the room when a hand ends, after the views. */
export interface HandResultMessage {
  readonly type: "handResult";
  readonly result: HandResultView;
}

/** One line of the final standings. */
export interface StandingView {
  /** 1 for the winner, then 2, 3 and so on. Every player has a different place. */
  readonly place: number;
  readonly playerId: string;
  readonly nickname: string;
  /** Chips the player finished with (0 if they busted). For a kicked player, the chips they left with. */
  readonly chips: number;
  /** True if the host kicked this player during the game (CLB-78). Kicked players come last. */
  readonly kicked: boolean;
}

/**
 * Sent to everyone in the room when the night ends: when one player holds every chip (after that
 * hand's `handResult`), or when the host ends it. No more hands start after this.
 */
export interface GameOverMessage {
  readonly type: "gameOver";
  readonly reason: "winner" | "hostEnded";
  /** The player holding every chip when reason is "winner"; null when the host ended the night. */
  readonly winner: string | null;
  /**
   * Every player, winner first. Busted players are ranked by when they busted, the most recent first.
   * Players the host kicked during the game (CLB-78) come after everyone else, marked `kicked`.
   */
  readonly standings: readonly StandingView[];
}

export type ServerMessage =
  | RoomCreatedMessage
  | JoinedMessage
  | ReconnectedMessage
  | ReplacedMessage
  | KickedMessage
  | LobbyMessage
  | TableViewMessage
  | PlayerViewMessage
  | HandResultMessage
  | GameOverMessage
  | ErrorMessage;
export type ServerMessageType = ServerMessage["type"];
