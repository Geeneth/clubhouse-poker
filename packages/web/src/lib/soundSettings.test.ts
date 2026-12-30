import { describe, expect, test } from "vitest";
import { DEFAULT_SOUND, loadSoundSettings, saveSoundSettings, SOUND_SETTINGS_KEY } from "./soundSettings";

function memoryStore() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
}

describe("the TV's mute and volume are remembered", () => {
  test("defaults when nothing is saved", () => {
    expect(loadSoundSettings(memoryStore())).toEqual(DEFAULT_SOUND);
    expect(loadSoundSettings(undefined)).toEqual(DEFAULT_SOUND);
  });

  test("what is saved comes back after a reload", () => {
    const store = memoryStore();
    saveSoundSettings({ volume: 0.3, muted: true }, store);
    expect(store.data.get(SOUND_SETTINGS_KEY)).toBeDefined();
    expect(loadSoundSettings(store)).toEqual({ volume: 0.3, muted: true });
  });

  test("junk in storage falls back to the defaults, field by field", () => {
    const store = memoryStore();
    store.setItem(SOUND_SETTINGS_KEY, "{not json");
    expect(loadSoundSettings(store)).toEqual(DEFAULT_SOUND);
    store.setItem(SOUND_SETTINGS_KEY, JSON.stringify({ volume: "loud", muted: true }));
    expect(loadSoundSettings(store)).toEqual({ volume: DEFAULT_SOUND.volume, muted: true });
    store.setItem(SOUND_SETTINGS_KEY, JSON.stringify({ volume: 7 }));
    expect(loadSoundSettings(store)).toEqual({ volume: 1, muted: false });
  });

  test("storage that refuses fails quietly", () => {
    const broken = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(loadSoundSettings(broken)).toEqual(DEFAULT_SOUND);
    expect(() => saveSoundSettings({ volume: 0.5, muted: false }, broken)).not.toThrow();
  });
});
