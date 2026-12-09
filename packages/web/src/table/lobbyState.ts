// What the table page is showing, as a pure function of the server's messages (so it's unit tested
// without a browser). The page only renders what the server sends; it decides nothing about the game.
import type { ErrorMessage, GameOverMessage, HandResultView, Lobby, LobbySettings, ServerMessage, TableView } from "@clubhouse/server/protocol";

export type TableScreen = "resuming" | "create" | "lobby" | "game" | "over";
export type SettingField = keyof LobbySettings;

export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 8;

export interface TableState {
  readonly screen: TableScreen;
  readonly roomCode: string | null;
  readonly lobby: Lobby | null;
  /** The latest public game view, once a hand has started. */
  readonly game: TableView | null;
  /** The result of the hand that just ended; stays until the next hand is dealt. */
  readonly result: HandResultView | null;
  /** How the night ended, once it has; the final standings come from here. */
  readonly gameOver: GameOverMessage | null;
  /** The setting the last updateSettings message changed, so its error can be shown next to it. */
  readonly pendingSetting: SettingField | null;
  readonly createError: string | null;
  readonly settingErrors: Readonly<Partial<Record<SettingField, string>>>;
  readonly startError: string | null;
  readonly kickError: string | null;
  /** The server's complaint about the last host control (pause, resume, kick, end night) used during the game. */
  readonly hostError: string | null;
}

/** Start on "resuming" when a saved room token exists (the connection rejoins it), else "create". */
export function initialState(hasSavedRoom: boolean): TableState {
  return {
    screen: hasSavedRoom ? "resuming" : "create",
    roomCode: null,
    lobby: null,
    game: null,
    result: null,
    gameOver: null,
    pendingSetting: null,
    createError: null,
    settingErrors: {},
    startError: null,
    kickError: null,
    hostError: null,
  };
}

const screenForPhase = { lobby: "lobby", playing: "game", over: "over" } as const;

/** Plain words for the errors the lobby shows; the rest use the server's own message. */
export function errorText(error: ErrorMessage): string {
  switch (error.code) {
    case "ROOM_LIMIT_REACHED":
      return "Too many rooms are already open on this network. Use one of them, or try again in a few minutes.";
    case "ROOM_CODES_EXHAUSTED":
      return "The server has no free room codes right now. Please try again in a minute.";
    default:
      return error.message;
  }
}

export function sentSetting(state: TableState, field: SettingField): TableState {
  const { [field]: _cleared, ...rest } = state.settingErrors;
  return { ...state, pendingSetting: field, settingErrors: rest };
}

/** The host used a game control: any old complaint about the controls is stale. */
export function sentHostAction(state: TableState): TableState {
  return { ...state, hostError: null };
}

export function reduce(state: TableState, message: ServerMessage): TableState {
  switch (message.type) {
    case "roomCreated":
      return { ...state, screen: "lobby", roomCode: message.roomCode, createError: null };
    case "reconnected":
      return { ...state, screen: state.screen === "resuming" ? "lobby" : state.screen, roomCode: message.roomCode };
    case "lobby": {
      const screen = screenForPhase[message.lobby.phase];
      return {
        ...state,
        screen,
        roomCode: message.lobby.roomCode,
        lobby: message.lobby,
        startError: screen === "lobby" ? state.startError : null,
        // The server accepted (or didn't touch) these settings, so old complaints about them are stale.
        settingErrors: state.pendingSetting ? omit(state.settingErrors, state.pendingSetting) : state.settingErrors,
        kickError: null,
      };
    }
    case "tableView":
      if (state.screen === "over") return state;
      // A view of a later hand means the next hand has been dealt: its result is no longer news.
      return {
        ...state,
        screen: "game",
        game: message.view,
        result: state.result && state.result.handNumber === message.view.handNumber ? state.result : null,
      };
    case "handResult":
      return { ...state, result: message.result };
    case "gameOver":
      return { ...state, screen: "over", gameOver: message, hostError: null };
    case "error":
      return applyError(state, message);
    default:
      return state;
  }
}

function omit(errors: TableState["settingErrors"], field: SettingField): TableState["settingErrors"] {
  const { [field]: _gone, ...rest } = errors;
  return rest;
}

function applyError(state: TableState, error: ErrorMessage): TableState {
  const text = errorText(error);
  if (error.code === "RECONNECT_FAILED") {
    // The saved room is gone (expired, or the server restarted): start over.
    return { ...initialState(false), createError: null };
  }
  switch (error.requestType) {
    case "createRoom":
      return { ...state, createError: text };
    case "updateSettings":
      return state.pendingSetting
        ? { ...state, settingErrors: { ...state.settingErrors, [state.pendingSetting]: text } }
        : state;
    case "startGame":
      return { ...state, startError: text };
    case "kickPlayer":
      return state.screen === "game" ? { ...state, hostError: text } : { ...state, kickError: text };
    case "pause":
    case "resume":
    case "endNight":
      return { ...state, hostError: text };
    default:
      return state;
  }
}

/** Whether the Start button is enabled: the server's rule is 2 to 8 players. */
export function canStart(lobby: Lobby | null): boolean {
  return lobby !== null && lobby.phase === "lobby" && lobby.players.length >= MIN_PLAYERS && lobby.players.length <= MAX_PLAYERS;
}

/** Why Start is disabled, in plain words, or null when it isn't. */
export function startHint(lobby: Lobby | null): string | null {
  const count = lobby?.players.length ?? 0;
  if (count < MIN_PLAYERS) return `Waiting for players: ${MIN_PLAYERS} to ${MAX_PLAYERS} are needed to start.`;
  if (count > MAX_PLAYERS) return `Too many players: ${MAX_PLAYERS} at most.`;
  return null;
}

/** The address phones open: the join page on this site, with the room code filled in. */
export function joinUrl(origin: string, roomCode: string): string {
  return `${origin}/play/?code=${encodeURIComponent(roomCode)}`;
}
