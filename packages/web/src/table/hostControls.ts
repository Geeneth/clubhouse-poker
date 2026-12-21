// The host's buttons on the table, as pure functions so they are unit tested without a browser.
// Pause and resume act at once. End night needs a second tap on the same button (no pop-ups); a kick is
// confirmed by opening the seat's panel first (see toggleSeat below).
export type Armed = { readonly kind: "endNight" } | { readonly kind: "kick"; readonly playerId: string } | null;

/** How long an armed button waits for its confirming tap before it goes back to normal. */
export const CONFIRM_MS = 5000;

export const END_NIGHT: Armed = { kind: "endNight" };
export const kickTarget = (playerId: string): Armed => ({ kind: "kick", playerId });

export function sameTarget(a: Armed, b: Armed): boolean {
  if (a === null || b === null) return a === b;
  return a.kind === b.kind && (a.kind !== "kick" || (b.kind === "kick" && a.playerId === b.playerId));
}

/** A tap on `target`: the first tap arms it, a second tap on the same one fires it. Another target moves the arming. */
export function tap(armed: Armed, target: Armed): { armed: Armed; fire: boolean } {
  return sameTarget(armed, target) ? { armed: null, fire: true } : { armed: target, fire: false };
}

/** Drop the arming when the thing it points at is gone (the kicked seat left the table). */
export function stillValid(armed: Armed, playerIds: readonly string[]): Armed {
  return armed?.kind === "kick" && !playerIds.includes(armed.playerId) ? null : armed;
}

export const pauseLabel = (paused: boolean): string => (paused ? "Resume" : "Pause");

// The host's seat panel (CLB-103): clicking a seat opens its panel; only one is open at a time.
export type OpenSeat = string | null;

/** Whether a seat has a panel to open: not for a player already kicked this hand (CLB-105), who can't be kicked again. */
export const seatOpens = (player: { readonly kicked: boolean }): boolean => !player.kicked;

/**
 * A click on a seat: opens its panel, or closes it if it was already open (another seat's panel closes).
 * A kicked seat opens nothing and leaves any open panel as it is.
 */
export const toggleSeat = (open: OpenSeat, player: { readonly id: string; readonly kicked: boolean }): OpenSeat =>
  !seatOpens(player) ? open : open === player.id ? null : player.id;

/** Close the panel once its player has left the table, or has been kicked (the seat stays until the hand ends). */
export const seatStillThere = (
  open: OpenSeat,
  players: readonly { readonly id: string; readonly kicked: boolean }[],
): OpenSeat => (open !== null && players.some((p) => p.id === open && seatOpens(p)) ? open : null);
