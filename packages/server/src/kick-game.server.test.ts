// Kicking a player during a game, over real WebSockets on a fake clock (CLB-78).
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { legalActions, seededRandomInt } from "@clubhouse/engine";
import { RoomStore } from "./rooms";
import { RUN_OUT_STREET_MS, type ClientMessage, type ServerMessage, type TableView } from "./protocol";
import { startServer, type Clock, type RunningServer } from "./server";

type Msg<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;

const MIN = 60_000;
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
  private waiters: Array<() => void> = [];
  private constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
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
}

/** Start a server on a fake clock and seat the players, without starting the game. */
async function lobby(nicknames: string[], seed = 5, startingStack = 1000) {
  const clock = new FakeClock();
  const store = new RoomStore({ shuffleRandomInt: seededRandomInt(seed), now: clock.now });
  server = await startServer({ port: 0, host: "127.0.0.1", store, clock, nextHandDelayMs: NEXT_HAND_DELAY });
  const host = await connect();
  host.send({ type: "createRoom" });
  await host.until((cl) => cl.last("roomCreated") !== undefined);
  const { roomCode } = host.last("roomCreated")!;
  const phones: Phone[] = [];
  for (const nickname of nicknames) {
    const client = await connect();
    client.send({ type: "joinRoom", roomCode, nickname });
    await client.until((cl) => cl.last("joined") !== undefined);
    phones.push({ client, playerId: client.last("joined")!.playerId });
  }
  await host.request({ type: "updateSettings", settings: { startingStack, blindSpeed: "normal", turnTimerSeconds: 30 } }, "lobby");
  const phoneOf = (id: string) => phones.find((p) => p.playerId === id)!;
  return { clock, store, roomCode, host, phones, phoneOf };
}

async function started(nicknames: string[], seed = 5, startingStack = 1000) {
  const g = await lobby(nicknames, seed, startingStack);
  g.host.send({ type: "startGame" });
  await g.host.until((cl) => cl.last("tableView") !== undefined);
  for (const p of g.phones) await p.client.until((cl) => cl.last("playerView") !== undefined);
  return g;
}

const tableOf = (host: Client): TableView => host.last("tableView")!.view;
const hostSees = (host: Client, ok: (t: TableView) => boolean) =>
  host.until((cl) => cl.last("tableView") !== undefined && ok(cl.last("tableView")!.view));
const errorAfter = async (client: Client, message: ClientMessage) => client.request(message, "error");
type PlayerAction = Extract<ClientMessage, { type: "act" }>["action"];

const toActPhone = (g: { host: Client; phoneOf: (id: string) => Phone }) => g.phoneOf(tableOf(g.host).toAct!);
const byNick = (g: { store: RoomStore; roomCode: string; phones: Phone[] }, nickname: string): Phone =>
  g.phones.find((p) => g.store.getRoom(g.roomCode)!.players.find((x) => x.id === p.playerId)?.nickname === nickname)
  ?? g.phones.find((p) => g.store.getRoom(g.roomCode)!.kicked.find((x) => x.id === p.playerId)?.nickname === nickname)!;

/** Chips on the table right now: stacks, bets and pot of the hand being played (or the table between hands). */
function chipsInPlay(store: RoomStore, code: string): number {
  const room = store.getRoom(code)!;
  const h = room.hand!.hand;
  if (room.hand!.result === null) return h.pot + h.players.reduce((s, p) => s + p.stack + p.bet, 0);
  return room.table!.seats.reduce((s, p) => s + (p ? p.stack : 0), 0);
}

/** Have a phone act and wait until the host sees the turn move on. */
async function play(g: { host: Client }, phone: Phone, action: PlayerAction) {
  const before = tableOf(g.host).turnId;
  phone.client.send({ type: "act", action, turnId: before ?? undefined });
  await hostSees(g.host, (t) => t.turnId !== before);
}

/** If the hand ended in an all-in run-out (CLB-117), step the fake clock through it and wait for the result. */
async function runOut(g: { clock: FakeClock; store: RoomStore; roomCode: string; host: Client }): Promise<void> {
  if (g.store.getRoom(g.roomCode)!.runOutBoard === null) return;
  const hand = tableOf(g.host).handNumber;
  g.clock.advance(3 * RUN_OUT_STREET_MS);
  await g.host.until((cl) => cl.last("handResult")?.result.handNumber === hand);
}

async function kick(g: { host: Client }, playerId: string): Promise<void> {
  const start = g.host.received.length;
  g.host.send({ type: "kickPlayer", playerId });
  await g.host.until((cl) => cl.received.slice(start).some((m) => m.type === "tableView" || m.type === "error" || m.type === "gameOver"));
}

describe("kicking a player during a game (CLB-78)", () => {
  test("only the host can kick: a phone gets NOT_HOST and nothing changes", async () => {
    const g = await started(["Ada", "Bob", "Cy"]);
    const before = tableOf(g.host);
    const err = await errorAfter(g.phones[0]!.client, { type: "kickPlayer", playerId: g.phones[1]!.playerId });
    expect(err).toMatchObject({ code: "NOT_HOST", requestType: "kickPlayer" });
    await settle();
    expect(tableOf(g.host)).toEqual(before);
    expect(g.store.getRoom(g.roomCode)!.players).toHaveLength(3);
    expect(g.phones[1]!.client.last("kicked")).toBeUndefined();
  });

  test("kicking the player whose turn it is folds their hand; the next player's turn starts with the full time", async () => {
    const g = await started(["Ada", "Bob", "Cy"]);
    const t0 = tableOf(g.host);
    const kicked = toActPhone(g);
    g.clock.advance(10_000);
    await kick(g, kicked.playerId);
    const t1 = tableOf(g.host);
    expect(t1.players.find((p) => p.id === kicked.playerId)!.status).toBe("folded");
    expect(t1.toAct).not.toBe(kicked.playerId);
    expect(t1.turnId).not.toBe(t0.turnId);
    expect(t1.turnEndsAt).toBe(g.clock.now() + 30_000);
    // The kicked phone was told and closed.
    await kicked.client.until((cl) => cl.last("kicked") !== undefined);
    // The new turn's timer runs: when it is up, the engine acts for that player.
    const next = t1.toAct!;
    g.clock.advance(30_000);
    await hostSees(g.host, (t) => t.turnId !== t1.turnId);
    // (The small blind, facing the big blind, can't check: the timer folds them.)
    expect(tableOf(g.host).players.find((p) => p.id === next)!.status).toBe("folded");
  });

  test("kicking someone else folds their hand and the acting player keeps their turn and time", async () => {
    const g = await started(["Ada", "Bob", "Cy"]);
    const t0 = tableOf(g.host);
    const other = g.phones.find((p) => p.playerId !== t0.toAct)!;
    g.clock.advance(10_000);
    await kick(g, other.playerId);
    const t1 = tableOf(g.host);
    expect(t1.players.find((p) => p.id === other.playerId)!.status).toBe("folded");
    expect([t1.toAct, t1.turnId, t1.turnEndsAt]).toEqual([t0.toAct, t0.turnId, t0.turnEndsAt]);
    // The acting player can still act on that turn.
    await play(g, toActPhone(g), { type: "call" });
  });

  test("the kicked player gets no more views, isn't dealt in again and their token no longer works", async () => {
    const g = await started(["Ada", "Bob", "Cy"]);
    const kicked = g.phones.find((p) => p.playerId !== tableOf(g.host).toAct)!;
    const { token } = kicked.client.last("joined")!;
    await kick(g, kicked.playerId);
    await kicked.client.until((cl) => cl.last("kicked") !== undefined);
    const afterKick = kicked.client.received.length;
    // Play the hand out; the next hand is dealt without them.
    while (tableOf(g.host).handNumber === 1) {
      if (tableOf(g.host).stage === "betting") await play(g, toActPhone(g), { type: "fold" });
      else {
        g.clock.advance(NEXT_HAND_DELAY);
        await hostSees(g.host, (t) => t.handNumber === 2);
      }
    }
    const hand2 = tableOf(g.host);
    expect(hand2.players.map((p) => p.id)).not.toContain(kicked.playerId);
    expect(g.store.getRoom(g.roomCode)!.hand!.hand.players.map((p) => p.id)).not.toContain(kicked.playerId);
    await settle();
    // Nothing reached the kicked phone after `kicked`: never a view, never anyone's hole cards (invariant 23).
    expect(kicked.client.received.slice(afterKick)).toEqual([]);
    expect(kicked.client.received.slice(kicked.client.received.findIndex((m) => m.type === "kicked") + 1)).toEqual([]);
    // Reconnecting with their token fails exactly like a bad token.
    const again = await connect();
    const err = await errorAfter(again, { type: "reconnect", roomCode: g.roomCode, token });
    expect(err).toMatchObject({ code: "RECONNECT_FAILED" });
    const bad = await connect();
    const badErr = await errorAfter(bad, { type: "reconnect", roomCode: g.roomCode, token: "nope" });
    expect(err.message).toBe(badErr.message);
    await settle();
    expect(again.all("playerView")).toEqual([]);
    // They are gone from the lobby list everyone gets.
    expect(g.host.last("lobby")!.lobby.players.map((p) => p.id)).not.toContain(kicked.playerId);
  });

  test("Geeneth's example: 4 × 1,000 + one 1,000 rebuy; Cy kicked with 800 behind and 200 bet → the table holds 4,200", async () => {
    const names = ["Cy", "Al", "Bo", "Di"];
    const g = await started(names, seedWhereAlOrDiBusts());
    const [cy, al, bo, di] = names.map((n) => byNick(g, n));
    // Hand 1: Cy is the button, Al the small blind, Bo the big blind, Di first to act.
    await play(g, di!, { type: "allIn" });
    await play(g, cy!, { type: "fold" });
    await play(g, al!, { type: "allIn" });
    g.phones.find((p) => p === bo)!.client.send({ type: "act", action: { type: "fold" } });
    await hostSees(g.host, (t) => t.runOut !== null);
    await runOut(g);
    // Whoever of Al and Di lost everything rebuys once.
    const loser = [al!, di!].find((p) => g.store.getRoom(g.roomCode)!.busted.includes(p.playerId))!;
    loser.client.send({ type: "rebuy" });
    await g.host.until(() => g.store.getRoom(g.roomCode)!.pendingRebuys.length === 1);
    g.clock.advance(NEXT_HAND_DELAY);
    await hostSees(g.host, (t) => t.handNumber === 2);
    expect(chipsInPlay(g.store, g.roomCode)).toBe(5000);
    // Hand 2: Cy is first to act and raises to 200 with 1,000 chips.
    expect(tableOf(g.host).toAct).toBe(cy!.playerId);
    await play(g, cy!, { type: "raise", amount: 200 });
    const cySeat = tableOf(g.host).players.find((p) => p.id === cy!.playerId)!;
    expect([cySeat.stack, cySeat.bet]).toEqual([800, 200]);
    await kick(g, cy!.playerId);
    // The 200 stays in the hand; the table still holds 5,000 until the hand is over.
    expect(chipsInPlay(g.store, g.roomCode)).toBe(5000);
    while (tableOf(g.host).stage === "betting") await play(g, toActPhone(g), { type: "fold" });
    g.clock.advance(NEXT_HAND_DELAY);
    await hostSees(g.host, (t) => t.handNumber === 3);
    const room = g.store.getRoom(g.roomCode)!;
    expect(room.kickedChips).toBe(800);
    expect(room.kicked).toEqual([{ id: cy!.playerId, nickname: "Cy", chips: 800 }]);
    // starting stacks + rebuys − chips that left with kicked players = chips on the table (invariant 2).
    expect(4 * 1000 + room.rebuys.length * 1000 - room.kickedChips).toBe(4200);
    expect(chipsInPlay(g.store, g.roomCode)).toBe(4200);
    expect(room.table!.seats.some((s) => s?.id === cy!.playerId)).toBe(false);
  });

  test("a kick that leaves one player with chips ends the night like any game over; standings list the kicked player", async () => {
    const g = await started(["Ada", "Bea"]);
    const [ada, bea] = g.phones;
    // Heads-up, Ada (button, small blind) acts first; the host kicks Bea, who has 10 in as the big blind.
    expect(tableOf(g.host).toAct).toBe(ada!.playerId);
    await kick(g, bea!.playerId);
    await g.host.until((cl) => cl.last("handResult") !== undefined);
    expect(g.host.last("gameOver")).toBeUndefined();
    g.clock.advance(NEXT_HAND_DELAY);
    await g.host.until((cl) => cl.last("gameOver") !== undefined);
    const over = g.host.last("gameOver")!;
    expect(over).toMatchObject({ reason: "winner", winner: ada!.playerId });
    expect(over.standings).toEqual([
      { place: 1, playerId: ada!.playerId, nickname: "Ada", chips: 1010, kicked: false },
      { place: 2, playerId: bea!.playerId, nickname: "Bea", chips: 990, kicked: true },
    ]);
    await ada!.client.until((cl) => cl.last("gameOver") !== undefined);
    expect(g.store.getRoom(g.roomCode)!.kickedChips).toBe(990);
  });

  test("kicking the only player who could still rebuy, while the night waits for a rebuy, ends it at once", async () => {
    const names = ["Ada", "Bea"];
    const seed = seedWithOneBust(names);
    const g = await started(names, seed, 100);
    while (tableOf(g.host).stage === "betting" && tableOf(g.host).toAct !== null) {
      const view = toActPhone(g).client.last("playerView")!.view;
      await play(g, toActPhone(g), view.legalActions.some((a) => a.type === "allIn") ? { type: "allIn" } : { type: "call" });
    }
    await runOut(g);
    g.clock.advance(NEXT_HAND_DELAY);
    await hostSees(g.host, (t) => t.waitingForRebuy);
    const room = g.store.getRoom(g.roomCode)!;
    const busted = room.busted[0]!;
    const winner = room.players.find((p) => p.id !== busted)!.id;
    await kick(g, busted);
    await g.host.until((cl) => cl.last("gameOver") !== undefined);
    const over = g.host.last("gameOver")!;
    expect(over).toMatchObject({ reason: "winner", winner });
    expect(over.standings).toEqual([
      { place: 1, playerId: winner, nickname: expect.any(String), chips: 200, kicked: false },
      { place: 2, playerId: busted, nickname: expect.any(String), chips: 0, kicked: true },
    ]);
  });

  test("CLB-119: the chip leader is kicked while the night waits, then the last player who can rebuy does: the night ends with them as the winner", async () => {
    const names = ["Alice", "Bob", "Carol"];
    const g = await started(names, seedForLeaderAndLastRebuy(names), 100);
    // Play all-in hands, taking each rebuy as it comes, until one player (Carol in the ticket) holds every
    // chip, one busted player (Alice) has used her rebuy and the other (Bob) still can.
    for (let guard = 0; ; guard++) {
      if (guard > 30) throw new Error("never reached the ticket's state");
      while (tableOf(g.host).stage === "betting" && tableOf(g.host).toAct !== null) {
        const phone = toActPhone(g);
        const turnId = tableOf(g.host).turnId;
        // Their phone's view of this turn, so the legal actions are up to date.
        await phone.client.until((cl) => cl.last("playerView")?.view.table.turnId === turnId);
        const view = phone.client.last("playerView")!.view;
        await play(g, phone, view.legalActions.some((a) => a.type === "allIn") ? { type: "allIn" } : { type: "call" });
      }
      await runOut(g);
      const hand = tableOf(g.host).handNumber;
      g.clock.advance(NEXT_HAND_DELAY);
      await hostSees(g.host, (t) => t.waitingForRebuy || t.handNumber > hand);
      const room = g.store.getRoom(g.roomCode)!;
      if (!room.waitingForRebuy) continue;
      if (room.rebuyable.length === 1 && room.busted.length === 2) break;
      g.phoneOf(room.rebuyable[0]!).client.send({ type: "rebuy" });
      await hostSees(g.host, (t) => t.handNumber > hand);
    }
    const before = g.store.getRoom(g.roomCode)!;
    const carol = before.table!.seats.find((s) => s !== null && s.stack > 0)!.id;
    const bob = before.rebuyable[0]!;
    const alice = before.players.find((p) => p.id !== carol && p.id !== bob)!.id;
    expect(before.rebuys).toContain(alice);

    // The host kicks the chip leader: Bob can still rebuy, so the night keeps waiting.
    await kick(g, carol);
    expect(g.host.last("gameOver")).toBeUndefined();
    expect(g.store.getRoom(g.roomCode)!).toMatchObject({ phase: "playing", waitingForRebuy: true, rebuyable: [bob] });

    // Bob rebuys: he holds every chip on the table and nobody can rebuy, so the night is over.
    g.phoneOf(bob).client.send({ type: "rebuy" });
    await g.host.until((cl) => cl.last("gameOver") !== undefined);
    const over = g.host.last("gameOver")!;
    expect(over).toMatchObject({ reason: "winner", winner: bob });
    expect(over.standings[0]).toMatchObject({ place: 1, playerId: bob, chips: 100, kicked: false });
    expect(over.standings.find((s) => s.playerId === carol)).toMatchObject({ kicked: true });
    for (const id of [alice, bob]) {
      await g.phoneOf(id).client.until((cl) => cl.last("gameOver") !== undefined);
      expect(g.phoneOf(id).client.last("gameOver")).toEqual(over);
    }
    expect(g.store.getRoom(g.roomCode)!.phase).toBe("over");

    // No timer is left to deal another hand, and nothing more arrives even ten minutes on.
    expect(g.clock.dueTimes).toEqual([]);
    const seen = g.host.received.length;
    g.clock.advance(10 * MIN);
    await settle();
    expect(g.host.received.slice(seen).filter((m) => m.type === "tableView" || m.type === "gameOver")).toEqual([]);
  });

  test("the host ending the night after a kick lists the kicked player last, marked as kicked", async () => {
    const g = await started(["Ada", "Bob", "Cy"]);
    const kicked = g.phones.find((p) => p.playerId !== tableOf(g.host).toAct)!;
    // The hand is called off, so the blind they posted comes back to them too (CLB-81).
    const behind = 1000;
    await kick(g, kicked.playerId);
    g.host.send({ type: "endNight" });
    await g.host.until((cl) => cl.last("gameOver") !== undefined);
    const s = g.host.last("gameOver")!.standings;
    expect(s).toHaveLength(3);
    expect(s[2]).toMatchObject({ place: 3, playerId: kicked.playerId, chips: behind, kicked: true });
    expect(s.slice(0, 2).every((x) => !x.kicked)).toBe(true);
  });

  test("CLB-81: kicked after raising to 200, then the host ends the night: they leave with 1,000 and the standings total 4,000", async () => {
    const g = await started(["Ada", "Bob", "Cy", "Dee"]);
    const first = toActPhone(g);
    await play(g, first, { type: "raise", amount: 200 });
    await kick(g, first.playerId);
    g.host.send({ type: "endNight" });
    await g.host.until((cl) => cl.last("gameOver") !== undefined);
    const over = g.host.last("gameOver")!;
    expect(over).toMatchObject({ reason: "hostEnded", winner: null });
    expect(over.standings.at(-1)).toMatchObject({ playerId: first.playerId, chips: 1000, kicked: true });
    expect(over.standings.reduce((t, x) => t + x.chips, 0)).toBe(4000);
    const room = g.store.getRoom(g.roomCode)!;
    expect(room.kickedChips).toBe(1000);
    // Invariant 2: the seated players hold starting stacks + rebuys − chips that left with kicked players.
    const seated = over.standings.filter((x) => !x.kicked).reduce((t, x) => t + x.chips, 0);
    expect(seated).toBe(4 * 1000 + room.rebuys.length * 1000 - room.kickedChips);
  });

  test("a kicked player can't be kicked twice: PLAYER_NOT_FOUND", async () => {
    const g = await started(["Ada", "Bob", "Cy"]);
    const id = g.phones[2]!.playerId;
    await kick(g, id);
    const err = await errorAfter(g.host, { type: "kickPlayer", playerId: id });
    expect(err).toMatchObject({ code: "PLAYER_NOT_FOUND" });
  });
});

describe("kicking while paused (CLB-78 with CLB-76)", () => {
  test("works without starting any clock: the next player's turn waits, with the full time, for the resume", async () => {
    const g = await started(["Ada", "Bob", "Cy"]);
    const kicked = toActPhone(g);
    g.clock.advance(5_000);
    await g.host.request({ type: "pause" }, "tableView");
    await kick(g, kicked.playerId);
    const t = tableOf(g.host);
    expect(t.paused).toBe(true);
    expect(t.toAct).not.toBe(kicked.playerId);
    expect(t.pausedTurnMsLeft).toBe(30_000);
    expect(g.clock.dueTimes).toEqual([]);
    g.clock.advance(10 * MIN);
    await settle();
    expect(tableOf(g.host).turnId).toBe(t.turnId);
    await g.host.request({ type: "resume" }, "tableView");
    expect(tableOf(g.host).turnEndsAt).toBe(g.clock.now() + 30_000);
    g.clock.advance(29_999);
    await settle();
    expect(tableOf(g.host).turnId).toBe(t.turnId);
    g.clock.advance(1);
    await hostSees(g.host, (v) => v.turnId !== t.turnId);
  });

  test("a kick that ends the hand while paused deals the next hand only after the resume and the usual delay", async () => {
    const g = await started(["Ada", "Bob", "Cy"]);
    await play(g, toActPhone(g), { type: "fold" });
    const other = g.phones.find((p) => p.playerId !== tableOf(g.host).toAct && tableOf(g.host).players.find((x) => x.id === p.playerId)!.status !== "folded")!;
    await g.host.request({ type: "pause" }, "tableView");
    await kick(g, other.playerId);
    await g.host.until((cl) => cl.last("handResult") !== undefined);
    expect(g.clock.dueTimes).toEqual([]);
    g.clock.advance(10 * MIN);
    await settle();
    expect(tableOf(g.host).handNumber).toBe(1);
    await g.host.request({ type: "resume" }, "tableView");
    g.clock.advance(NEXT_HAND_DELAY - 1);
    await settle();
    expect(tableOf(g.host).handNumber).toBe(1);
    g.clock.advance(1);
    // Two players still have chips (the one who folded first, and the winner): hand 2 is dealt without the kicked one.
    await hostSees(g.host, (t) => t.handNumber === 2);
    expect(tableOf(g.host).players.map((p) => p.id)).not.toContain(other.playerId);
  });
});

describe("kicking both blinds out of turn (CLB-80)", () => {
  /** The phone of whoever sits in `seat` in the hand being played. */
  const atSeat = (g: { store: RoomStore; roomCode: string; phoneOf: (id: string) => Phone }, seat: number): Phone =>
    g.phoneOf(g.store.getRoom(g.roomCode)!.hand!.hand.players.find((p) => p.seat === seat)!.id);
  const seats = (g: { store: RoomStore; roomCode: string }) => g.store.getRoom(g.roomCode)!.hand!.hand;

  test("4 players, SB and BB kicked: UTG's fold is accepted and the button wins the 15 the blinds left in", async () => {
    const g = await started(["Ada", "Bob", "Cy", "Dee"]);
    const h = seats(g);
    const [button, sb, bb, utg] = [h.button, h.smallBlindSeat, h.bigBlindSeat, h.toAct!].map((s) => atSeat(g, s));
    await kick(g, sb!.playerId);
    await kick(g, bb!.playerId);
    expect(g.host.all("error")).toEqual([]);
    expect(tableOf(g.host).toAct).toBe(utg!.playerId);
    const start = utg!.client.received.length;
    await play(g, utg!, { type: "fold" });
    await g.host.until((cl) => cl.last("handResult") !== undefined);
    expect(utg!.client.received.slice(start).filter((m) => m.type === "error")).toEqual([]);
    const result = g.host.last("handResult")!.result;
    expect(result.endedBy).toBe("fold");
    expect(result.winners).toEqual([{ playerId: button!.playerId, amount: 15 }]);
    expect(chipsInPlay(g.store, g.roomCode)).toBe(4000);
    // The kicked blinds' bets stayed in the pot; only their stacks left (invariant 2).
    g.clock.advance(NEXT_HAND_DELAY);
    await hostSees(g.host, (t) => t.handNumber === 2);
    const room = g.store.getRoom(g.roomCode)!;
    expect(room.kickedChips).toBe(995 + 990);
    expect(4000 - room.kickedChips).toBe(chipsInPlay(g.store, g.roomCode));
  });

  test("4 players, SB and BB kicked: when UTG's time runs out the timer folds them and the next hand is dealt", async () => {
    const g = await started(["Ada", "Bob", "Cy", "Dee"]);
    const h = seats(g);
    const [button, sb, bb, utg] = [h.button, h.smallBlindSeat, h.bigBlindSeat, h.toAct!].map((s) => atSeat(g, s));
    await kick(g, sb!.playerId);
    await kick(g, bb!.playerId);
    const turn = tableOf(g.host).turnId;
    g.clock.advance(30_000);
    await g.host.until((cl) => cl.last("handResult") !== undefined);
    expect(tableOf(g.host).turnId).not.toBe(turn);
    expect(tableOf(g.host).players.find((p) => p.id === utg!.playerId)!.status).toBe("folded");
    expect(g.host.last("handResult")!.result.winners).toEqual([{ playerId: button!.playerId, amount: 15 }]);
    g.clock.advance(NEXT_HAND_DELAY);
    await hostSees(g.host, (t) => t.handNumber === 2 && t.stage === "betting");
    const t2 = tableOf(g.host);
    expect(t2.players.map((p) => p.id).sort()).toEqual([button!.playerId, utg!.playerId].sort());
    expect(t2.turnEndsAt).toBe(g.clock.now() + 30_000);
  });

  test("3 players, BB then SB kicked: the second kick succeeds and the button wins the 15", async () => {
    const g = await started(["Ada", "Bob", "Cy"]);
    const h = seats(g);
    const [button, sb, bb] = [h.button, h.smallBlindSeat, h.bigBlindSeat].map((s) => atSeat(g, s));
    expect(h.toAct).toBe(h.button);
    await kick(g, bb!.playerId);
    await kick(g, sb!.playerId);
    expect(g.host.all("error")).toEqual([]);
    await sb!.client.until((cl) => cl.last("kicked") !== undefined);
    expect(g.store.getRoom(g.roomCode)!.players.map((p) => p.id)).toEqual([button!.playerId]);
    await g.host.until((cl) => cl.last("handResult") !== undefined);
    expect(g.host.last("handResult")!.result.winners).toEqual([{ playerId: button!.playerId, amount: 15 }]);
    expect(chipsInPlay(g.store, g.roomCode)).toBe(3000);
  });
});

/** As in pause.server.test.ts: a seed for which everyone all-in in hand 1 at 100 chips busts exactly one player. */
function seedWithOneBust(names: readonly string[]): number {
  for (let seed = 1; seed < 500; seed++) {
    const store = new RoomStore({ shuffleRandomInt: seededRandomInt(seed) });
    const code = store.createRoom();
    store.updateSettings(code, { startingStack: 100 });
    for (const n of names) store.joinRoom(code, n);
    store.startGame(code);
    for (let guard = 0; guard < 20 && store.getRoom(code)!.hand!.result === null; guard++) {
      const h = store.getRoom(code)!.hand!.hand;
      const actor = h.players.find((p) => p.seat === h.toAct)!;
      const all = legalActions(h).some((a) => a.type === "allIn");
      store.act(code, actor.id, all ? { type: "allIn" } : { type: "call" });
    }
    while (store.advanceRunOut(code)?.done === false);
    if (store.getRoom(code)!.busted.length === 1) return seed;
  }
  throw new Error("no seed found");
}

/** A seed for Geeneth's example: in hand 1 Di and Al go all-in, Cy and Bo fold, and one of Al and Di busts. */
function seedWhereAlOrDiBusts(): number {
  for (let seed = 1; seed < 500; seed++) {
    const store = new RoomStore({ shuffleRandomInt: seededRandomInt(seed) });
    const code = store.createRoom();
    const ids = ["Cy", "Al", "Bo", "Di"].map((n) => store.joinRoom(code, n).playerId);
    store.startGame(code);
    store.act(code, ids[3]!, { type: "allIn" });
    store.act(code, ids[0]!, { type: "fold" });
    store.act(code, ids[1]!, { type: "allIn" });
    store.act(code, ids[2]!, { type: "fold" });
    while (store.advanceRunOut(code)?.done === false);
    if (store.getRoom(code)!.busted.length === 1) return seed;
  }
  throw new Error("no seed found");
}

/**
 * A seed for CLB-119: three players at 100 chips play all-in hands, each busted player rebuying as soon as
 * the night waits for them, until the night waits with one player holding every chip, one busted player
 * who has already rebought and one who still can. Same deals and order of rebuys as the test plays.
 */
function seedForLeaderAndLastRebuy(names: readonly string[]): number {
  for (let seed = 1; seed < 500; seed++) {
    const store = new RoomStore({ shuffleRandomInt: seededRandomInt(seed) });
    const code = store.createRoom();
    store.updateSettings(code, { startingStack: 100 });
    for (const n of names) store.joinRoom(code, n);
    store.startGame(code);
    for (let hand = 0; hand < 30 && store.getRoom(code)!.phase === "playing"; hand++) {
      for (let guard = 0; guard < 20 && store.getRoom(code)!.hand!.result === null; guard++) {
        const h = store.getRoom(code)!.hand!.hand;
        const actor = h.players.find((p) => p.seat === h.toAct)!;
        const all = legalActions(h).some((a) => a.type === "allIn");
        store.act(code, actor.id, all ? { type: "allIn" } : { type: "call" });
      }
      while (store.advanceRunOut(code)?.done === false);
      store.nextHand(code);
      const room = store.getRoom(code)!;
      if (room.phase !== "playing" || !room.waitingForRebuy) continue;
      if (room.rebuyable.length === 1 && room.busted.length === 2) return seed;
      store.rebuy(code, room.rebuyable[0]!);
    }
  }
  throw new Error("no seed found");
}
