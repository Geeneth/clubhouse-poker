// The words for the connection state, shared by the big brand header and the phone's small in-hand header.
import type { ConnectionState, StopReason } from "./connection";

const STOPPED_TEXT: Record<StopReason, string> = {
  replaced: "This page was opened somewhere else.",
  rateLimited: "Too many failed attempts. Wait a minute and try again.",
  kicked: "The host removed you from the game.",
};

/** The status line: an override if the page explains a stop in its own words, else the stop reason, else the state. */
export function connectionStatusText(state: ConnectionState, stopped: StopReason | null = null, override?: string): string {
  if (override !== undefined) return override;
  if (stopped) return STOPPED_TEXT[stopped];
  switch (state) {
    case "connected":
      return "Connected";
    case "reconnecting":
      return "Reconnecting…";
    case "closed":
      return "Disconnected";
    default:
      return "Connecting…";
  }
}
