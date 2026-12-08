// serverNow on every view message (CLB-86). Time is a fake clock given to both the server and
// its room store, so the tests move time forward by hand and never wait for the timer for real.
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { seededRandomInt } from "@clubhouse/engine";
import { RoomStore } from "./rooms";
import type { ClientMessage, ServerMessage, TableView } from "./protocol";
import { startServer, type Clock, type RunningServer } from "./server";

type Msg<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;

/** A fake clock: time only moves when the test calls advance(), which runs every timer that comes due. */
class FakeClock implements Clock {
  private time = 1_800_000_000_000;
  private nextId = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();
  now = (): number => this.time;
  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + ms, fn });
    return id;
  };
  clearTimeout = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };
  /** How many timers are waiting. */
  get pending(): number {
    return this.timers.size;
  }
  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      let due: [number, { at: number; fn: () => void }] | undefined;
      for (const entry of this.timers) if (entry[1].at <= end && (!due || entry[1].at < due[1].at)) due = entry;
      if (!due) break;
      this.timers.delete(due[0]);
      this.time = due[1].at;
      due[1].fn();
    }
    this.time = end;
  }
}

/** A real WebSocket client that keeps every message. */
class Client {
  readonly received: ServerMessage[] = [];
  private waiters: Array<() => void> = [];
  private constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      this.received.push(JSON.parse(data.toString()) as ServerMessage);
      this.wake();
    });
    ws.on("close", () => this.wake());
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }

  static connect(port: number): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.once("open", () => resolve(new Client(ws)));
      ws.once("error", reject);
    });
  }

  // Overloads, not one `ClientMessage | Record<...>` parameter: once ClientMessage has 10 or more members
  // TypeScript picks the member by `type` and rejects the deliberately wrong extra fields these tests send.
  send(message: ClientMessage): void;
  send(message: Record<string, unknown>): void;
  send(message: object): void {
    this.ws.send(JSON.stringify(message));
  }

  /** Wait (in real time, for the network only) until `done` holds. */
  async until(done: (c: Client) => boolean, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!done(this)) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Timed out; last messages: ${JSON.stringify(this.received.slice(-5))}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  all<T extends ServerMessage["type"]>(type: T): Msg<T>[] {
    return this.received.filter((m): m is Msg<T> => m.type === type);
  }

  last<T extends ServerMessage["type"]>(type: T): Msg<T> | undefined {
    return this.all(type).at(-1);
  }
}

let server: RunningServer | null = null;
let clients: Client[] = [];

afterEach(async () => {
  for (const c of clients) c.ws.terminate();
  clients = [];
  await server?.close();
  server = null;
});

const connect = async () => {
  const c = await Client.connect(server!.port);
  clients.push(c);
  return c;
};

interface Phone {
  client: Client;
  playerId: string;
}

async function started() {
  const clock = new FakeClock();
  const store = new RoomStore({ shuffleRandomInt: seededRandomInt(5), now: clock.now });
  server = await startServer({ port: 0, host: "127.0.0.1", store, clock, nextHandDelayMs: 600_000 });
  const host = await connect();
  host.send({ type: "createRoom" });
  await host.until((c) => c.last("roomCreated") !== undefined);
  const { roomCode } = host.last("roomCreated")!;
  const phones: Client[] = [];
  for (const nickname of ["Ada", "Bob"]) {
    const client = await connect();
    client.send({ type: "joinRoom", roomCode, nickname });
    await client.until((c) => c.last("joined") !== undefined);
    phones.push(client);
  }
  await host.until((c) => c.all("lobby").some((m) => m.lobby.players.length === 2));
  host.send({ type: "startGame" });
  await host.until((c) => c.last("tableView") !== undefined);
  for (const p of phones) await p.until((c) => c.last("playerView") !== undefined);
  return { clock, host, phones };
}

describe("serverNow", () => {
  test("every tableView and playerView carries the server's (fake) clock", async () => {
    const { clock, host, phones } = await started();
    const start = clock.now();
    expect(host.last("tableView")!.serverNow).toBe(start);
    for (const p of phones) expect(p.last("playerView")!.serverNow).toBe(start);

    clock.advance(7_000);
    const acting = phones.find((p) => p.last("playerView")!.view.legalActions.length > 0)!;
    const before = host.all("tableView").length;
    acting.send({ type: "act", action: { type: "call" } });
    await host.until((c) => c.all("tableView").length > before);
    expect(host.last("tableView")!.serverNow).toBe(start + 7_000);
    await acting.until((c) => c.last("playerView")!.serverNow === start + 7_000);
  });
});
