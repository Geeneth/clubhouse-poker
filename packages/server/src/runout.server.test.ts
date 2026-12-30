// All-in run-out pacing over real WebSockets on a fake clock (CLB-117): once nobody can bet, the table
// gets the hands still in, then the flop, turn and river RUN_OUT_STREET_MS apart, then the result.
// Every frame every client gets is checked: no undealt card before its street, no folded hand, and
// phones only ever get their own hole cards.
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { cardId, seededRandomInt, type Card } from "@clubhouse/engine";
import { RoomStore } from "./rooms";
import { RUN_OUT_STREET_MS, type ClientMessage, type ServerMessage, type TableView } from "./protocol";
import { startServer, type Clock, type RunningServer } from "./server";

type Msg<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;

const NEXT_HAND_DELAY = 4_000;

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
  /** When each waiting timer is due, earliest first. */
  get dueTimes(): number[] {
    return [...this.timers.values()].map((t) => t.at).sort((a, b) => a - b);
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
  readonly rawFrames: string[] = [];
  private waiters: Array<() => void> = [];
  private constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      this.rawFrames.push(data.toString());
      this.received.push(JSON.parse(data.toString()) as ServerMessage);
      const waiters = this.waiters;
      this.waiters = [];
      for (const w of waiters) w();
    });
  }

  static connect(port: number): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.once("open", () => resolve(new Client(ws)));
      ws.once("error", reject);
    });
  }

  send(message: ClientMessage): void {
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

  /** Send a message and wait until a message of type `reply` arrives after it. */
  async request<T extends ServerMessage["type"]>(message: ClientMessage, reply: T): Promise<Msg<T>> {
    const start = this.received.length;
    this.send(message);
    await this.until((c) => c.received.slice(start).some((m) => m.type === reply));
    return c(this.received.slice(start).find((m) => m.type === reply)) as Msg<T>;
  }

  all<T extends ServerMessage["type"]>(type: T): Msg<T>[] {
    return this.received.filter((m): m is Msg<T> => m.type === type);
  }

  last<T extends ServerMessage["type"]>(type: T): Msg<T> | undefined {
    return this.all(type).at(-1);
  }
}

const c = <T>(x: T | undefined): T => {
  if (x === undefined) throw new Error("missing");
  return x;
};

/** Let the server handle anything already sent, so a test can check that nothing more arrives. */
const settle = () => new Promise((r) => setTimeout(r, 30));

let server: RunningServer | null = null;
let clients: Client[] = [];

afterEach(async () => {
  for (const cl of clients) cl.ws.terminate();
  clients = [];
  await server?.close();
  server = null;
});

const connect = async () => {
  const cl = await Client.connect(server!.port);
  clients.push(cl);
  return cl;
};

interface Phone {
  client: Client;
  playerId: string;
  token: string;
}

/** A started game on a fake clock: the host's table screen and one phone per player. */
async function started(nicknames: string[], seed = 4) {
  const clock = new FakeClock();
  const store = new RoomStore({ shuffleRandomInt: seededRandomInt(seed), now: clock.now });
  server = await startServer({ port: 0, host: "127.0.0.1", store, clock, nextHandDelayMs: NEXT_HAND_DELAY });
  const host = await connect();
  host.send({ type: "createRoom" });
  await host.until((cl) => cl.last("roomCreated") !== undefined);
  const { roomCode, hostToken } = host.last("roomCreated")!;
  const phones: Phone[] = [];
  for (const nickname of nicknames) {
    const client = await connect();
    client.send({ type: "joinRoom", roomCode, nickname });
    await client.until((cl) => cl.last("joined") !== undefined);
    const j = client.last("joined")!;
    phones.push({ client, playerId: j.playerId, token: j.token });
  }
  host.send({ type: "startGame" });
  await host.until((cl) => cl.last("tableView") !== undefined);
  for (const p of phones) await p.client.until((cl) => cl.last("playerView") !== undefined);
  const phoneOf = (id: string) => phones.find((p) => p.playerId === id)!;
  return { clock, store, roomCode, hostToken, host, phones, phoneOf };
}
type Game = Awaited<ReturnType<typeof started>>;

const tableOf = (host: Client): TableView => host.last("tableView")!.view;
const hostSees = (host: Client, ok: (t: TableView) => boolean) =>
  host.until((cl) => cl.last("tableView") !== undefined && ok(cl.last("tableView")!.view));
type PlayerAction = Extract<ClientMessage, { type: "act" }>["action"];

/** Whoever's turn it is acts; waits until the host sees the turn move on. */
async function play(g: Game, action: PlayerAction) {
  const t = tableOf(g.host);
  g.phoneOf(t.toAct!).client.send({ type: "act", action, turnId: t.turnId ?? undefined });
  await hostSees(g.host, (v) => v.turnId !== t.turnId);
}

/** Wait until every client in `cls` has a table view with this many board cards. */
async function allSeeBoard(cls: Client[], cards: number) {
  for (const cl of cls) {
    await cl.until((x) => {
      const m = [...x.received].reverse().find((r) => r.type === "tableView" || r.type === "playerView");
      if (!m) return false;
      const t = m.type === "tableView" ? m.view : (m as Msg<"playerView">).view.table;
      return t.board.length === cards;
    });
  }
}

const everyone = (g: Game) => [g.host, ...g.phones.map((p) => p.client)];

/** Every card anywhere in a JSON value, as card ids. */
function cardsIn(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v) => cardsIn(v, out));
  else if (typeof value === "object" && value !== null) {
    const o = value as Record<string, unknown>;
    if (typeof o.rank === "number" && typeof o.suit === "string") out.push(cardId(o as unknown as Card));
    Object.values(o).forEach((v) => cardsIn(v, out));
  }
  return out;
}

/**
 * Check every frame every client got, against the server's real (finished) hand: board cards only as
 * dealt, in order; hole cards of the players still in only on the table screen, and only in a run-out view
 * or the showdown result; a phone only ever its own; a folded hand and the undealt deck never.
 */
function assertNothingHiddenWasSent(g: Game, clientsToCheck: { client: Client; me: string | null }[]) {
  const room = g.store.getRoom(g.roomCode)!;
  const hand = room.hand!.hand;
  const board = hand.board.map(cardId);
  const holes = new Map(hand.players.map((p) => [p.id, p.hole.map(cardId)]));
  const stillIn = new Set(hand.players.filter((p) => p.status !== "folded").map((p) => p.id));
  const undealt = hand.deck.map(cardId);
  for (const { client, me } of clientsToCheck) {
    client.rawFrames.forEach((raw, i) => {
      const msg = client.received[i]!;
      const allowed = new Set(me ? (holes.get(me) ?? []) : []);
      let shown: string[] = [];
      if (msg.type === "tableView" || msg.type === "playerView") {
        const t = msg.type === "tableView" ? msg.view : msg.view.table;
        shown = t.board.map((c) => cardId(c as Card));
        if (t.runOut) {
          if (msg.type === "playerView") expect(t.runOut.hands).toEqual([]);
          for (const h of t.runOut.hands) {
            expect(stillIn.has(h.playerId)).toBe(true);
            holes.get(h.playerId)!.forEach((c) => allowed.add(c));
          }
        }
      } else if (msg.type === "handResult") {
        shown = msg.result.board.map((c) => cardId(c as Card));
        for (const r of msg.result.revealed) {
          expect(stillIn.has(r.playerId)).toBe(true);
          holes.get(r.playerId)!.forEach((c) => allowed.add(c));
        }
      }
      expect(shown).toEqual(board.slice(0, shown.length));
      shown.forEach((c) => allowed.add(c));
      for (const c of cardsIn(JSON.parse(raw))) expect(allowed.has(c), `frame ${i} to ${me ?? "host"} leaks ${c}: ${raw}`).toBe(true);
      for (const c of undealt) expect(raw).not.toContain(`"${c}"`);
      expect(raw).not.toMatch(/"deck"/);
    });
  }
}

const viewers = (g: Game) => [{ client: g.host, me: null }, ...g.phones.map((p) => ({ client: p.client, me: p.playerId }))];

/** Three players: the first to act folds, the next shoves and the last calls, so two run it out preflop. */
async function foldShoveCall(g: Game) {
  const folder = tableOf(g.host).toAct!;
  await play(g, { type: "fold" });
  await play(g, { type: "allIn" });
  await play(g, { type: "call" });
  await hostSees(g.host, (t) => t.runOut !== null);
  return folder;
}

describe("an all-in run-out is paced by the server (CLB-117)", () => {
  test("the hands still in first, then flop, turn and river 1.5s apart, then the result and the next-hand pause", async () => {
    expect(RUN_OUT_STREET_MS).toBe(1500);
    const g = await started(["Ada", "Bob", "Cy"]);
    const folder = await foldShoveCall(g);
    const start = g.clock.now();
    const live = g.store.getRoom(g.roomCode)!.hand!;
    const engineStacks = new Map(live.hand.players.map((p) => [p.id, p.stack]));

    // Straight away: the table gets the two hands still in and no board; nobody gets a result yet.
    for (const p of g.phones) await p.client.until((cl) => cl.last("playerView")!.view.table.runOut !== null);
    const first = tableOf(g.host);
    expect(first).toMatchObject({ stage: "betting", street: "preflop", toAct: null, turnEndsAt: null, board: [] });
    expect(first.runOut!.hands.map((h) => h.playerId).sort()).toEqual(
      live.hand.players.filter((p) => p.id !== folder).map((p) => p.id).sort(),
    );
    expect(first.pot + first.players.reduce((s, p) => s + p.stack + p.bet, 0)).toBe(3000);
    for (const p of g.phones) expect(p.client.last("playerView")!.view.table.runOut).toEqual({ hands: [] });
    expect(g.clock.dueTimes).toEqual([start + RUN_OUT_STREET_MS]);

    // Nothing before its time.
    g.clock.advance(RUN_OUT_STREET_MS - 1);
    await settle();
    expect(tableOf(g.host).board).toHaveLength(0);
    g.clock.advance(1);
    await allSeeBoard(everyone(g), 3);
    expect(tableOf(g.host).street).toBe("flop");
    expect(everyone(g).some((cl) => cl.last("handResult"))).toBe(false);

    g.clock.advance(RUN_OUT_STREET_MS);
    await allSeeBoard(everyone(g), 4);
    expect(tableOf(g.host).street).toBe("turn");
    expect(everyone(g).some((cl) => cl.last("handResult"))).toBe(false);

    g.clock.advance(RUN_OUT_STREET_MS);
    for (const cl of everyone(g)) await cl.until((x) => x.last("handResult") !== undefined);
    const final = tableOf(g.host);
    expect(final).toMatchObject({ stage: "complete", street: "river", runOut: null });
    expect(final.board).toHaveLength(5);
    // The chips are exactly the engine's unpaced result.
    for (const p of final.players) expect(p.stack).toBe(engineStacks.get(p.id));
    expect(final.players.reduce((s, p) => s + p.stack, 0)).toBe(3000);
    expect(g.host.last("handResult")!.result.revealed.map((r) => r.playerId)).not.toContain(folder);
    // The next-hand pause starts after the river.
    expect(g.clock.dueTimes).toEqual([start + 3 * RUN_OUT_STREET_MS + NEXT_HAND_DELAY]);
    assertNothingHiddenWasSent(g, viewers(g));
    g.clock.advance(NEXT_HAND_DELAY);
    await hostSees(g.host, (t) => t.handNumber === 2);
  });

  test("an all-in on the flop runs out the turn and river only", async () => {
    const g = await started(["Ada", "Bob"]);
    await play(g, { type: "call" });
    await play(g, { type: "check" });
    await play(g, { type: "allIn" });
    await play(g, { type: "call" });
    await hostSees(g.host, (t) => t.runOut !== null);
    expect(tableOf(g.host).board).toHaveLength(3);
    g.clock.advance(RUN_OUT_STREET_MS);
    await allSeeBoard(everyone(g), 4);
    expect(g.host.last("handResult")).toBeUndefined();
    g.clock.advance(RUN_OUT_STREET_MS);
    await g.host.until((cl) => cl.last("handResult") !== undefined);
    assertNothingHiddenWasSent(g, viewers(g));
  });

  test("pausing mid run-out stops it; resuming carries on with the time that was left", async () => {
    const g = await started(["Ada", "Bob", "Cy"]);
    await foldShoveCall(g);
    g.clock.advance(RUN_OUT_STREET_MS);
    await allSeeBoard([g.host], 3);
    g.clock.advance(500);
    await g.host.request({ type: "pause" }, "tableView");
    expect(g.clock.dueTimes).toEqual([]);
    g.clock.advance(60_000);
    await settle();
    expect(tableOf(g.host)).toMatchObject({ paused: true });
    expect(tableOf(g.host).board).toHaveLength(3);
    await g.host.request({ type: "resume" }, "tableView");
    expect(g.clock.dueTimes).toEqual([g.clock.now() + RUN_OUT_STREET_MS - 500]);
    g.clock.advance(RUN_OUT_STREET_MS - 501);
    await settle();
    expect(tableOf(g.host).board).toHaveLength(3);
    g.clock.advance(1);
    await allSeeBoard(everyone(g), 4);
    g.clock.advance(RUN_OUT_STREET_MS);
    for (const cl of everyone(g)) await cl.until((x) => x.last("handResult") !== undefined);
    assertNothingHiddenWasSent(g, viewers(g));
  });

  test("pausing in the moment the run-out starts holds every street until the resume", async () => {
    const g = await started(["Ada", "Bob"]);
    await play(g, { type: "allIn" });
    await g.host.request({ type: "pause" }, "tableView");
    // The call is rejected while paused, so resume, call, and pause straight away.
    await g.host.request({ type: "resume" }, "tableView");
    await play(g, { type: "call" });
    await g.host.request({ type: "pause" }, "tableView");
    g.clock.advance(10 * RUN_OUT_STREET_MS);
    await settle();
    expect(tableOf(g.host).board).toHaveLength(0);
    expect(g.host.last("handResult")).toBeUndefined();
    await g.host.request({ type: "resume" }, "tableView");
    g.clock.advance(3 * RUN_OUT_STREET_MS);
    await g.host.until((cl) => cl.last("handResult") !== undefined);
  });

  test("a TV reconnecting mid run-out gets only the cards dealt so far, then the rest as they come", async () => {
    const g = await started(["Ada", "Bob", "Cy"]);
    await foldShoveCall(g);
    g.clock.advance(RUN_OUT_STREET_MS);
    await allSeeBoard([g.host], 3);
    g.host.ws.terminate();
    await settle();
    const tv = await connect();
    tv.send({ type: "reconnect", roomCode: g.roomCode, token: g.hostToken });
    await tv.until((cl) => cl.last("tableView") !== undefined);
    const back = tv.last("tableView")!.view;
    expect(back.board).toHaveLength(3);
    expect(back.runOut!.hands).toHaveLength(2);
    expect(tv.last("handResult")).toBeUndefined();
    g.clock.advance(RUN_OUT_STREET_MS);
    await tv.until((cl) => cl.last("tableView")!.view.board.length === 4);
    g.clock.advance(RUN_OUT_STREET_MS);
    await tv.until((cl) => cl.last("handResult") !== undefined);
    expect(tv.last("tableView")!.view.board).toHaveLength(5);
    assertNothingHiddenWasSent(g, [{ client: tv, me: null }, ...g.phones.map((p) => ({ client: p.client, me: p.playerId }))]);
  });

  test("a phone reconnecting mid run-out gets its own cards, nobody else's, and no result yet", async () => {
    const g = await started(["Ada", "Bob", "Cy"]);
    await foldShoveCall(g);
    const p = g.phones[0]!;
    p.client.ws.terminate();
    await settle();
    const again = await connect();
    again.send({ type: "reconnect", roomCode: g.roomCode, token: p.token });
    await again.until((cl) => cl.last("playerView") !== undefined);
    expect(again.last("playerView")!.view.table.runOut).toEqual({ hands: [] });
    expect(again.last("handResult")).toBeUndefined();
    g.clock.advance(3 * RUN_OUT_STREET_MS);
    await again.until((cl) => cl.last("handResult") !== undefined);
    assertNothingHiddenWasSent(g, [{ client: again, me: p.playerId }]);
  });

  test("kicking a player mid run-out closes their phone; the run-out and chip totals carry on", async () => {
    const g = await started(["Ada", "Bob", "Cy"]);
    const folder = await foldShoveCall(g);
    const inHand = g.phones.find((p) => p.playerId !== folder)!;
    const paid = g.store.getRoom(g.roomCode)!.hand!.hand.players.find((p) => p.id === inHand.playerId)!.stack;
    g.clock.advance(RUN_OUT_STREET_MS);
    await allSeeBoard([g.host], 3);
    g.host.send({ type: "kickPlayer", playerId: inHand.playerId });
    await inHand.client.until((cl) => cl.last("kicked") !== undefined);
    const framesAtKick = inHand.client.received.length;
    await hostSees(g.host, (t) => t.players.find((p) => p.id === inHand.playerId)?.kicked === true);
    expect(tableOf(g.host).board).toHaveLength(3);
    g.clock.advance(2 * RUN_OUT_STREET_MS);
    await g.host.until((cl) => cl.last("handResult") !== undefined);
    await settle();
    // The kicked phone gets nothing more.
    expect(inHand.client.received.length).toBe(framesAtKick);
    assertNothingHiddenWasSent(g, viewers(g));
    g.clock.advance(NEXT_HAND_DELAY);
    await settle();
    const room = g.store.getRoom(g.roomCode)!;
    expect(room.kicked).toEqual([expect.objectContaining({ id: inHand.playerId, chips: paid })]);
    expect(3000 - room.kickedChips).toBe(room.table!.seats.reduce((s, x) => s + (x ? x.stack : 0), 0));
  });

  test("the host ending the night mid run-out shows the whole board and result, then the standings", async () => {
    const g = await started(["Ada", "Bob"]);
    await play(g, { type: "allIn" });
    await play(g, { type: "call" });
    await hostSees(g.host, (t) => t.runOut !== null);
    g.host.send({ type: "endNight" });
    await g.host.until((cl) => cl.last("gameOver") !== undefined);
    const i = (type: ServerMessage["type"]) => g.host.received.findIndex((m) => m.type === type);
    expect(i("handResult")).toBeGreaterThan(-1);
    expect(i("handResult")).toBeLessThan(i("gameOver"));
    expect(tableOf(g.host).board).toHaveLength(5);
    expect(g.clock.dueTimes).toEqual([]);
    const over = g.host.last("gameOver")!;
    expect(over.standings.reduce((s, x) => s + x.chips, 0)).toBe(2000);
    assertNothingHiddenWasSent(g, viewers(g));
  });

  test("ending the night mid run-out with the loser's rebuy unused never tells the TV it waits for a rebuy (CLB-123)", async () => {
    const g = await started(["Ada", "Bob"]);
    await play(g, { type: "allIn" });
    await play(g, { type: "call" });
    await hostSees(g.host, (t) => t.runOut !== null);
    const stacks = g.store.getRoom(g.roomCode)!.hand!.hand.players.map((p) => p.stack);
    expect([...stacks].sort((a, b) => a - b)).toEqual([0, 2000]);
    const from = g.host.received.length;
    g.host.send({ type: "endNight" });
    await g.host.until((cl) => cl.last("gameOver") !== undefined);
    const sent = g.host.received.slice(from).filter((m): m is Msg<"tableView"> => m.type === "tableView");
    expect(sent.length).toBeGreaterThan(0);
    for (const m of sent) expect(m.view.waitingForRebuy).toBe(false);
    expect(g.store.getRoom(g.roomCode)).toMatchObject({ phase: "over", waitingForRebuy: false });

    g.host.ws.terminate();
    await settle();
    const tv = await connect();
    tv.send({ type: "reconnect", roomCode: g.roomCode, token: g.hostToken });
    await tv.until((cl) => cl.last("gameOver") !== undefined);
    expect(tv.last("tableView")!.view.waitingForRebuy).toBe(false);
  });
});
