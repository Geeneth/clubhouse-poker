// Authoritative game server. Talks to clients over WebSockets and uses the engine for all rules.
import { ENGINE_NAME } from "@clubhouse/engine";

export const SERVER_NAME = `clubhouse-server (${ENGINE_NAME})`;
export * from "./rooms";
