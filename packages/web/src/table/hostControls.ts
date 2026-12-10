// The host's buttons on the table, as pure functions so they are unit tested without a browser.
// Pause and resume act at once. Kick and End night need a second tap on the same button (no pop-ups).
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
