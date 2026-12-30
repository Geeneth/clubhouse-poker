import { describe, expect, test } from "vitest";
import { GameConnection, reconnectDelay, type SocketLike, type StorageLike } from "./connection";
import { ServerClock } from "./clock";

class FakeSocket implements SocketLike {
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  sent: unknown[] = [];
  closed = false;
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
  }
  open() {
    this.onopen?.({});
  }
  receive(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  drop(code = 1006) {
    this.onclose?.({ code });
  }
}

function setup(role: "host" | "player" = "player", initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const storage: StorageLike = {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
  const sockets: FakeSocket[] = [];
  const timers: { fn: () => void; ms: number; live: boolean }[] = [];
  const conn = new GameConnection({
    role,
    url: "ws://test/ws",
    storage,
    createSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    setTimeout: (fn, ms) => {
      const t = { fn, ms, live: true };
      timers.push(t);
      return t;
    },
    clearTimeout: (h) => void ((h as { live: boolean }).live = false),
  });
  const fire = () => timers.filter((t) => t.live).at(-1)!;
  return { conn, data, sockets, timers, fire };
}

test("reconnect waits 1, 2, 4, 8, then 10 seconds", () => {
  expect([0, 1, 2, 3, 4, 5, 50].map(reconnectDelay)).toEqual([1000, 2000, 4000, 8000, 10000, 10000, 10000]);
});

describe("reconnecting", () => {
  test("retries with growing waits, reports the state, and resets after a successful open", () => {
    const { conn, sockets, timers, fire } = setup();
    const states: string[] = [];
    conn.onState(() => states.push(conn.state));
    conn.connect();
    sockets[0]!.open();
    expect(conn.state).toBe("connected");
    sockets[0]!.drop();
    expect(conn.state).toBe("reconnecting");
    expect(timers.map((t) => t.ms)).toEqual([1000]);
    fire().fn();
    sockets[1]!.drop(); // never opened
    fire().fn();
    sockets[2]!.drop();
    expect(timers.map((t) => t.ms)).toEqual([1000, 2000, 4000]);
    fire().fn();
    sockets[3]!.open();
    expect(conn.state).toBe("connected");
    sockets[3]!.drop();
    expect(timers.at(-1)!.ms).toBe(1000);
    expect(states).toEqual(["connected", "reconnecting", "reconnecting", "reconnecting", "connected", "reconnecting"]);
  });

  test("caps the wait at 10 seconds", () => {
    const { conn, sockets, timers, fire } = setup();
    conn.connect();
    for (let i = 0; i < 7; i++) {
      sockets[i]!.drop();
      fire().fn();
    }
    expect(timers.map((t) => t.ms)).toEqual([1000, 2000, 4000, 8000, 10000, 10000, 10000]);
  });

  test("rejoins the saved room with the saved token when the socket opens", () => {
    const { conn, sockets, fire } = setup("player");
    conn.connect();
    sockets[0]!.open();
    sockets[0]!.receive({ type: "joined", roomCode: "ABCD", playerId: "p1", nickname: "Ada", token: "secret" });
    sockets[0]!.drop();
    fire().fn();
    sockets[1]!.open();
    expect(sockets[1]!.sent).toEqual([{ type: "reconnect", roomCode: "ABCD", token: "secret" }]);
  });

  test("close() stops the retry timer", () => {
    const { conn, sockets, timers } = setup();
    conn.connect();
    sockets[0]!.drop();
    conn.close();
    expect(timers[0]!.live).toBe(false);
    expect(conn.state).toBe("closed");
  });
});

describe("close codes that must not reconnect", () => {
  test.each([
    [4001, "replaced"],
    [4002, "rateLimited"],
    [4003, "kicked"],
  ])("code %i stops for good as %s", (code, reason) => {
    const { conn, sockets, timers } = setup();
    conn.connect();
    sockets[0]!.open();
    sockets[0]!.drop(code);
    expect(timers).toHaveLength(0);
    expect(sockets).toHaveLength(1);
    expect(conn.state).toBe("closed");
    expect(conn.stopped).toBe(reason);
  });

  test("other codes (1000, 1006, 4000) do reconnect", () => {
    for (const code of [1000, 1006, 4000]) {
      const { conn, sockets, timers } = setup();
      conn.connect();
      sockets[0]!.drop(code);
      expect(timers).toHaveLength(1);
      expect(conn.stopped).toBeNull();
    }
  });

  test("being kicked forgets the token; being replaced keeps it", () => {
    const kicked = setup("player", { "clubhouse:player:room": "ABCD", "clubhouse:player:token:ABCD": "t" });
    kicked.conn.connect();
    kicked.sockets[0]!.drop(4003);
    expect(kicked.data.size).toBe(0);
    const replaced = setup("player", { "clubhouse:player:room": "ABCD", "clubhouse:player:token:ABCD": "t" });
    replaced.conn.connect();
    replaced.sockets[0]!.drop(4001);
    expect(replaced.data.get("clubhouse:player:token:ABCD")).toBe("t");
  });
});

describe("saved tokens", () => {
  test("host token is saved on roomCreated and the player token on joined, per role", () => {
    const host = setup("host");
    host.conn.connect();
    host.sockets[0]!.receive({ type: "roomCreated", roomCode: "WXYZ", hostToken: "h-secret" });
    expect(host.data.get("clubhouse:host:token:WXYZ")).toBe("h-secret");
    expect(host.conn.roomCode).toBe("WXYZ");
    const phone = setup("player");
    phone.conn.connect();
    phone.sockets[0]!.receive({ type: "joined", roomCode: "ABCD", playerId: "p", nickname: "A", token: "p-secret" });
    expect(phone.data.get("clubhouse:player:token:ABCD")).toBe("p-secret");
  });

  test("a failed reconnect forgets the saved token", () => {
    const { conn, sockets, data } = setup("player", { "clubhouse:player:room": "ABCD", "clubhouse:player:token:ABCD": "t" });
    conn.connect();
    sockets[0]!.open();
    sockets[0]!.receive({ type: "error", code: "RECONNECT_FAILED", message: "x" });
    expect(data.size).toBe(0);
  });

  test("a saved token is sent on the first open (page reload)", () => {
    const { conn, sockets } = setup("host", { "clubhouse:host:room": "WXYZ", "clubhouse:host:token:WXYZ": "h" });
    conn.connect();
    sockets[0]!.open();
    expect(sockets[0]!.sent).toEqual([{ type: "reconnect", roomCode: "WXYZ", token: "h" }]);
  });
});

describe("messages", () => {
  test("send only works while connected; listeners get parsed messages; bad frames are ignored", () => {
    const { conn, sockets } = setup();
    const got: unknown[] = [];
    conn.onMessage((m) => got.push(m));
    conn.connect();
    expect(conn.send({ type: "startGame" })).toBe(false);
    sockets[0]!.open();
    expect(conn.send({ type: "startGame" })).toBe(true);
    expect(sockets[0]!.sent).toEqual([{ type: "startGame" }]);
    sockets[0]!.onmessage?.({ data: "not json" });
    sockets[0]!.onmessage?.({ data: 5 });
    sockets[0]!.receive({ type: "kicked" });
    expect(got).toEqual([{ type: "kicked" }]);
  });
});

describe("server clock", () => {
  test("offset and time left follow serverNow, and are recomputed with every message", () => {
    let device = 10_000;
    const clock = new ServerClock(() => device);
    expect(clock.timeLeft(15_000)).toBe(5000); // no sync yet: offset 0
    clock.sync(13_000); // device is 3s behind the server
    expect(clock.offsetMs).toBe(3000);
    expect(clock.now()).toBe(13_000);
    expect(clock.timeLeft(43_000)).toBe(30_000);
    device += 5000;
    expect(clock.timeLeft(43_000)).toBe(25_000);
    expect(clock.timeLeft(10_000)).toBe(0);
    clock.sync(14_000); // drift: re-sync replaces the offset
    expect(clock.offsetMs).toBe(-1000);
  });

  test("the connection syncs its clock from tableView and playerView", () => {
    const { conn, sockets } = setup();
    conn.connect();
    const before = Date.now();
    sockets[0]!.receive({ type: "tableView", view: {}, serverNow: before + 7000 });
    expect(conn.clock.offsetMs).toBeGreaterThanOrEqual(6990);
    sockets[0]!.receive({ type: "playerView", view: {}, serverNow: Date.now() - 2000 });
    expect(conn.clock.offsetMs).toBeLessThan(-1900);
  });
});

describe("blocked or full storage never stops joining (CLB-121)", () => {
  function throwingConnection(storage: StorageLike | undefined) {
    const sockets: FakeSocket[] = [];
    const conn = new GameConnection({
      role: "player",
      url: "ws://test/ws",
      storage,
      createSocket: () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
      },
      setTimeout: () => 0,
      clearTimeout: () => {},
    });
    return { conn, sockets };
  }

  test("a full store (setItem throws QuotaExceededError) still delivers joined to listeners", () => {
    const data = new Map<string, string>();
    const { conn, sockets } = throwingConnection({
      getItem: (k) => data.get(k) ?? null,
      setItem: () => {
        throw new DOMException("quota exceeded", "QuotaExceededError");
      },
      removeItem: (k) => void data.delete(k),
    });
    const seen: string[] = [];
    conn.onMessage((m) => seen.push(m.type));
    conn.connect();
    sockets[0]!.open();
    expect(() =>
      sockets[0]!.receive({ type: "joined", roomCode: "ABCD", playerId: "p1", nickname: "Ada", token: "secret" }),
    ).not.toThrow();
    expect(seen).toEqual(["joined"]);
  });

  test("a blocked store (every call throws SecurityError) still builds, connects, joins and forgets", () => {
    const blocked = () => {
      throw new DOMException("blocked", "SecurityError");
    };
    const { conn, sockets } = throwingConnection({ getItem: blocked, setItem: blocked, removeItem: blocked });
    expect(conn.roomCode).toBeNull();
    const seen: string[] = [];
    conn.onMessage((m) => seen.push(m.type));
    conn.connect();
    expect(() => sockets[0]!.open()).not.toThrow();
    expect(sockets[0]!.sent).toEqual([]);
    sockets[0]!.receive({ type: "joined", roomCode: "ABCD", playerId: "p1", nickname: "Ada", token: "secret" });
    sockets[0]!.receive({ type: "kicked" });
    expect(seen).toEqual(["joined", "kicked"]);
  });

  test("with no storage option and window.localStorage blocked, the connection still constructs", () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get: () => {
        throw new DOMException("blocked", "SecurityError");
      },
    });
    try {
      const { conn } = throwingConnection(undefined);
      expect(conn.roomCode).toBeNull();
    } finally {
      if (original) Object.defineProperty(globalThis, "localStorage", original);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });
});
