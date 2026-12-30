import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { safeStorage } from "./safeStorage";
import { loadMemory, saveMemory } from "../controller/joinState";

const quota = () => {
  throw new DOMException("quota exceeded", "QuotaExceededError");
};
const blocked = () => {
  throw new DOMException("blocked", "SecurityError");
};

afterEach(() => vi.unstubAllGlobals());

describe("storage that is blocked or full fails quietly (CLB-121)", () => {
  test("passes reads, writes and removals through to a working store", () => {
    const data = new Map<string, string>();
    const store = safeStorage({
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => void data.set(k, v),
      removeItem: (k) => void data.delete(k),
    });
    store.setItem("a", "1");
    expect(store.getItem("a")).toBe("1");
    store.removeItem("a");
    expect(store.getItem("a")).toBeNull();
  });

  test("a store whose every call throws reads as empty and swallows writes", () => {
    const store = safeStorage({ getItem: blocked, setItem: quota, removeItem: blocked });
    expect(store.getItem("a")).toBeNull();
    expect(() => store.setItem("a", "1")).not.toThrow();
    expect(() => store.removeItem("a")).not.toThrow();
  });

  test("reading window.localStorage itself throwing (blocked storage) does not throw", () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, get: blocked });
    onTestFinished(() => {
      if (original) Object.defineProperty(globalThis, "localStorage", original);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    });
    const store = safeStorage();
    expect(store.getItem("a")).toBeNull();
    expect(() => store.setItem("a", "1")).not.toThrow();
    expect(() => store.removeItem("a")).not.toThrow();
    // The phone's remembered form works on top of it too.
    expect(() => saveMemory(store, { code: "ABCD", nickname: "Ada" })).not.toThrow();
    expect(loadMemory(store)).toBeNull();
  });

  test("with no store at all, nothing throws", () => {
    vi.stubGlobal("localStorage", undefined);
    const store = safeStorage();
    expect(store.getItem("a")).toBeNull();
    expect(() => store.setItem("a", "1")).not.toThrow();
  });
});
