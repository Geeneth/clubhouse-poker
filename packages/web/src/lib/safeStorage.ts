// Browser storage that never throws (CLB-121). localStorage can be blocked (reading
// window.localStorage throws SecurityError) or full (setItem throws QuotaExceededError). Then the
// device just doesn't remember the room, token or form, and joining and playing carry on.
import type { StorageLike } from "./connection";

/** Reads globalThis.localStorage, or undefined if it is missing or blocked. */
function browserStore(): StorageLike | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Wraps a store so reads fail as "nothing saved" and writes and removals fail quietly.
 * With no store given it uses this browser's localStorage, looked up lazily on each call.
 */
export function safeStorage(store?: StorageLike): StorageLike {
  const get = () => store ?? browserStore();
  return {
    getItem(key) {
      try {
        return get()?.getItem(key) ?? null;
      } catch {
        return null;
      }
    },
    setItem(key, value) {
      try {
        get()?.setItem(key, value);
      } catch {
        // Not remembered this time.
      }
    },
    removeItem(key) {
      try {
        get()?.removeItem(key);
      } catch {
        // Nothing more to do.
      }
    },
  };
}
