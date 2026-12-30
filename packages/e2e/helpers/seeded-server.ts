// A game server started inside the test, with the deck shuffle seeded so the deals are always the same.
// This uses the server's existing test hooks (RoomStore's shuffleRandomInt and startServer's
// nextHandDelayMs); no game rule changes. A live server never does this: it shuffles with node:crypto.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { seededRandomInt } from "@clubhouse/engine";
import { RoomStore, realClock, startServer, type Clock, type RunningServer } from "@clubhouse/server";

const builtWeb = fileURLToPath(new URL("../../web/dist", import.meta.url));

export interface SeededServer {
  readonly url: string;
  close(): Promise<void>;
}

/** Start a server on a free port that serves the built web app; every hand's deck comes from `seed`. */
export async function startSeededServer(seed: number, opts: { nextHandDelayMs?: number; clock?: Clock } = {}): Promise<SeededServer> {
  const clock = opts.clock ?? realClock;
  if (!existsSync(builtWeb)) throw new Error("The web app isn't built (run pnpm build first)");
  const running: RunningServer = await startServer({
    port: 0,
    host: "127.0.0.1",
    staticDir: builtWeb,
    trustProxy: true, // tests give each browser its own network with X-Forwarded-For, like the shared server
    clock,
    store: new RoomStore({ shuffleRandomInt: seededRandomInt(seed), now: () => clock.now() }),
    ...(opts.nextHandDelayMs === undefined ? {} : { nextHandDelayMs: opts.nextHandDelayMs }),
  });
  return { url: `http://127.0.0.1:${running.port}`, close: () => running.close() };
}

/**
 * A server clock that stands still until the test moves it (CLB-111), so turn deadlines and the
 * `serverNow` in every view are known exactly. Timers still run in real time.
 */
export function standingClock(start = 1_800_000_000_000): Clock & { advance(ms: number): void } {
  let now = start;
  return {
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
    setTimeout: realClock.setTimeout,
    clearTimeout: realClock.clearTimeout,
  };
}
