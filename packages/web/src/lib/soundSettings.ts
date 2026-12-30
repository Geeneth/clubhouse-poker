// The TV's mute and volume (CLB-114), remembered on that TV between visits. Storage can be missing or
// refuse (private mode, a full disk): then the settings just aren't remembered, and nothing breaks.
import type { SoundSettings } from "./audio";

export const SOUND_SETTINGS_KEY = "clubhouse.sound";
export const DEFAULT_SOUND: SoundSettings = { volume: 0.7, muted: false };

type Store = Pick<Storage, "getItem" | "setItem">;

function defaultStore(): Store | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function loadSoundSettings(store: Store | undefined = defaultStore()): SoundSettings {
  try {
    const raw = store?.getItem(SOUND_SETTINGS_KEY);
    if (!raw) return DEFAULT_SOUND;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return DEFAULT_SOUND;
    const { volume, muted } = parsed as { volume?: unknown; muted?: unknown };
    return {
      volume: typeof volume === "number" && Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : DEFAULT_SOUND.volume,
      muted: typeof muted === "boolean" ? muted : DEFAULT_SOUND.muted,
    };
  } catch {
    return DEFAULT_SOUND;
  }
}

export function saveSoundSettings(settings: SoundSettings, store: Store | undefined = defaultStore()): void {
  try {
    store?.setItem(SOUND_SETTINGS_KEY, JSON.stringify({ volume: settings.volume, muted: settings.muted }));
  } catch {
    // Not remembered this time.
  }
}
