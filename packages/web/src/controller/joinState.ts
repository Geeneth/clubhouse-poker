// What the phone is showing before the game starts, as a pure function of the server's messages
// (so it's unit tested without a browser). The page only renders what the server sends.
import type { ErrorMessage, Lobby, ServerMessage } from "@clubhouse/server/protocol";
import type { StorageLike } from "../lib/connection";

export type PhoneScreen = "resuming" | "join" | "waiting" | "kicked" | "replaced";

/** How long Join stays disabled after the server refused us for too many failed attempts. */
export const RATE_LIMIT_COOLDOWN_MS = 60_000;

export interface PhoneState {
  readonly screen: PhoneScreen;
  /** What's typed in the join form (the code is kept upper case). */
  readonly code: string;
  readonly nickname: string;
  readonly codeError: string | null;
  readonly nicknameError: string | null;
  /** A complaint that belongs to neither field (rate limit, unexpected errors). */
  readonly formError: string | null;
  /** A join request is on its way to the server. */
  readonly joining: boolean;
  /** Join is disabled until `cooldownOver`. */
  readonly rateLimited: boolean;
  readonly me: { readonly playerId: string; readonly nickname: string } | null;
  readonly lobby: Lobby | null;
}

export interface FormMemory {
  readonly code: string;
  readonly nickname: string;
}

/**
 * Start on "resuming" when a saved seat exists (the connection rejoins it), else on the join form.
 * `code` is the ?code= from the page link and wins over the remembered code.
 */
export function initialState(hasSavedSeat: boolean, linkCode: string | null, memory: FormMemory | null): PhoneState {
  return {
    screen: hasSavedSeat ? "resuming" : "join",
    code: normalizeCode(linkCode ?? memory?.code ?? ""),
    nickname: memory?.nickname ?? "",
    codeError: null,
    nicknameError: null,
    formError: null,
    joining: false,
    rateLimited: false,
    me: null,
    lobby: null,
  };
}

export function normalizeCode(code: string): string {
  return code.trim().toUpperCase();
}

/** The room code in a page address like `?code=ABCD`, or null. */
export function codeFromSearch(search: string): string | null {
  const code = new URLSearchParams(search).get("code");
  return code && code.trim() ? normalizeCode(code) : null;
}

export function typed(state: PhoneState, field: "code" | "nickname", value: string): PhoneState {
  return field === "code"
    ? { ...state, code: value.toUpperCase(), codeError: null, formError: null }
    : { ...state, nickname: value, nicknameError: null, formError: null };
}

/** Whether the Join button can be tapped. */
export function canSubmit(state: PhoneState): boolean {
  return state.screen === "join" && !state.joining && !state.rateLimited;
}

/** The Join button was tapped: check the form, and mark the request as sent if it's fine. */
export function submitted(state: PhoneState): { state: PhoneState; send: { roomCode: string; nickname: string } | null } {
  if (!canSubmit(state)) return { state, send: null };
  const roomCode = normalizeCode(state.code);
  const nickname = state.nickname.trim();
  const codeError = roomCode ? null : "Enter the room code.";
  const nicknameError = nickname ? null : "Enter a nickname.";
  if (codeError || nicknameError) {
    return { state: { ...state, codeError, nicknameError, formError: null }, send: null };
  }
  return {
    state: { ...state, codeError: null, nicknameError: null, formError: null, joining: true },
    send: { roomCode, nickname },
  };
}

/** The Join again button after being removed by the host. */
export function joinAgain(state: PhoneState): PhoneState {
  return { ...state, screen: "join", joining: false, me: null, lobby: null, codeError: null, nicknameError: null, formError: null };
}

export function cooldownOver(state: PhoneState): PhoneState {
  return { ...state, rateLimited: false, formError: state.rateLimited ? null : state.formError };
}

export function reduce(state: PhoneState, message: ServerMessage): PhoneState {
  switch (message.type) {
    case "joined":
      return {
        ...state,
        screen: "waiting",
        code: message.roomCode,
        nickname: message.nickname,
        codeError: null,
        nicknameError: null,
        formError: null,
        joining: false,
        me: { playerId: message.playerId, nickname: message.nickname },
      };
    case "reconnected":
      if (message.role !== "player") return state;
      return {
        ...state,
        screen: "waiting",
        code: message.roomCode,
        nickname: message.nickname,
        me: { playerId: message.playerId, nickname: message.nickname },
      };
    case "lobby":
      return { ...state, lobby: message.lobby };
    case "kicked":
      return { ...state, screen: "kicked", joining: false };
    case "replaced":
      return { ...state, screen: "replaced", joining: false };
    case "error":
      return applyError(state, message);
    default:
      return state;
  }
}

function applyError(state: PhoneState, error: ErrorMessage): PhoneState {
  if (error.code === "JOIN_RATE_LIMITED") {
    return { ...state, screen: "join", joining: false, rateLimited: true, formError: error.message, me: null, lobby: null };
  }
  if (error.code === "RECONNECT_FAILED") {
    // The saved seat is gone (60 seconds away in the lobby, expired room, server restart): back to the form.
    return { ...state, screen: "join", joining: false, me: null, lobby: null, codeError: null, nicknameError: null, formError: null };
  }
  if (error.requestType !== "joinRoom") return state;
  const base = { ...state, joining: false };
  switch (error.code) {
    case "ROOM_NOT_FOUND":
    case "ROOM_FULL":
    case "GAME_STARTED":
    case "GAME_OVER":
      return { ...base, codeError: error.message, nicknameError: null, formError: null };
    case "INVALID_NICKNAME":
    case "NICKNAME_TAKEN":
      return { ...base, nicknameError: error.message, codeError: null, formError: null };
    case "BAD_MESSAGE":
      return /code/i.test(error.message)
        ? { ...base, codeError: error.message, nicknameError: null, formError: null }
        : { ...base, nicknameError: error.message, codeError: null, formError: null };
    default:
      return { ...base, formError: error.message };
  }
}

// ---------------------------------------------------------------------------------------------
// The code and nickname last joined with, so a lost seat lands on a filled-in form.
// ---------------------------------------------------------------------------------------------

const MEMORY_KEY = "clubhouse:player:form";

export function loadMemory(storage: StorageLike): FormMemory | null {
  try {
    const raw = storage.getItem(MEMORY_KEY);
    if (!raw) return null;
    const data: unknown = JSON.parse(raw);
    if (typeof data !== "object" || data === null) return null;
    const { code, nickname } = data as Record<string, unknown>;
    return typeof code === "string" && typeof nickname === "string" ? { code, nickname } : null;
  } catch {
    return null;
  }
}

export function saveMemory(storage: StorageLike, memory: FormMemory): void {
  storage.setItem(MEMORY_KEY, JSON.stringify(memory));
}
