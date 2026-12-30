// The TV's sound output (CLB-114): short sounds made in code with the Web Audio API, so there are no
// audio files. Only the table screen creates one of these; phones never play sound.
//
// Browsers block sound until someone clicks on the page, so nothing is created until unlock() is
// called from the host's first click. Until then, and in browsers without Web Audio, play() does
// nothing. Any error from the audio system is swallowed: sound decorates, it never breaks the game.
import { SOUND_LEVEL, type SoundName } from "../table/sound";

/** The parts of the Web Audio API the sounds use (an AudioContext has all of them). */
export type AudioOut = Pick<
  AudioContext,
  "currentTime" | "sampleRate" | "destination" | "state" | "resume" | "createGain" | "createOscillator" | "createBuffer" | "createBufferSource" | "createBiquadFilter"
>;

/** Plays one sound into `out` (the master volume) starting at `t` (seconds, the context's clock), at `gain` (0 to 1). */
export type Synth = (ctx: AudioOut, out: AudioNode, t: number, gain: number, durationMs?: number) => void;

/** How loud a soft and a big sound are, before the volume slider. */
export const LEVEL_GAIN = { soft: 0.35, big: 0.8 } as const;
/** A call's chips, as a share of a bet's: the same sound, a little quieter (CLB-126). */
export const CALL_SHARE = 0.6;

// ---- The sounds. Each is a few oscillators or bursts of filtered noise with a quick fade.

const noiseBuffers = new WeakMap<object, AudioBuffer>();
function noise(ctx: AudioOut): AudioBuffer {
  let buffer = noiseBuffers.get(ctx);
  if (!buffer) {
    buffer = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 2), ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    noiseBuffers.set(ctx, buffer);
  }
  return buffer;
}

/** A burst of band-passed noise: a snap, a tap or a chip, depending on the band and length. */
function burst(ctx: AudioOut, out: AudioNode, t: number, gain: number, freq: number, q: number, length: number): void {
  const src = ctx.createBufferSource();
  src.buffer = noise(ctx);
  const filter = ctx.createBiquadFilter();
  filter.type = "bandpass";
  filter.frequency.value = freq;
  filter.Q.value = q;
  const env = ctx.createGain();
  env.gain.setValueAtTime(0.0001, t);
  env.gain.exponentialRampToValueAtTime(Math.max(0.0001, gain), t + 0.003);
  env.gain.exponentialRampToValueAtTime(0.0001, t + length);
  src.connect(filter).connect(env).connect(out);
  src.start(t, Math.random());
  src.stop(t + length + 0.02);
}

/** A short tone with a quick attack and a fade: chimes, bells and ticks. */
function tone(ctx: AudioOut, out: AudioNode, t: number, gain: number, freq: number, length: number, type: OscillatorType = "sine"): void {
  const osc = ctx.createOscillator();
  osc.type = type;
  osc.frequency.value = freq;
  const env = ctx.createGain();
  env.gain.setValueAtTime(0.0001, t);
  env.gain.exponentialRampToValueAtTime(Math.max(0.0001, gain), t + 0.005);
  env.gain.exponentialRampToValueAtTime(0.0001, t + length);
  osc.connect(env).connect(out);
  osc.start(t);
  osc.stop(t + length + 0.02);
}

/** A low drum hit: a sine that drops in pitch, with a little noise for the skin. */
function drum(ctx: AudioOut, out: AudioNode, t: number, gain: number, from: number, to: number, length: number): void {
  const osc = ctx.createOscillator();
  osc.type = "sine";
  osc.frequency.setValueAtTime(from, t);
  osc.frequency.exponentialRampToValueAtTime(to, t + length);
  const env = ctx.createGain();
  env.gain.setValueAtTime(0.0001, t);
  env.gain.exponentialRampToValueAtTime(Math.max(0.0001, gain), t + 0.004);
  env.gain.exponentialRampToValueAtTime(0.0001, t + length);
  osc.connect(env).connect(out);
  osc.start(t);
  osc.stop(t + length + 0.02);
  burst(ctx, out, t, gain * 0.4, 900, 0.8, Math.min(0.08, length));
}

export const SYNTHS: Readonly<Record<SoundName, Synth>> = {
  // Card dealt: a quick, bright snap.
  deal: (ctx, out, t, g) => burst(ctx, out, t, g, 3200, 1.2, 0.05),
  // Board card flips: a slightly heavier snap.
  flip: (ctx, out, t, g) => {
    burst(ctx, out, t, g, 1800, 1, 0.09);
    burst(ctx, out, t + 0.012, g * 0.5, 600, 1, 0.06);
  },
  // Bet or raise: a few chips set down.
  chips: (ctx, out, t, g) => {
    [0, 0.045, 0.085].forEach((d, i) => burst(ctx, out, t + d, g * (1 - i * 0.2), 4200 + i * 500, 6, 0.04));
  },
  // Call (CLB-126): the same chips set down, a little quieter.
  call: (ctx, out, t, g, durationMs) => SYNTHS.chips(ctx, out, t, g * CALL_SHARE, durationMs),
  // Check: two knuckle taps on the felt.
  check: (ctx, out, t, g) => {
    for (const d of [0, 0.13]) {
      burst(ctx, out, t + d, g, 260, 2, 0.07);
      tone(ctx, out, t + d, g * 0.5, 140, 0.06);
    }
  },
  // Bets to the pot: a short chip clatter.
  clatter: (ctx, out, t, g) => {
    for (let i = 0; i < 7; i++) burst(ctx, out, t + i * 0.03 + Math.random() * 0.012, g * (1 - i * 0.08), 3800 + Math.random() * 1600, 6, 0.035);
  },
  // Last 5 seconds of a turn: a quiet tick.
  tick: (ctx, out, t, g) => tone(ctx, out, t, g * 0.6, 1500, 0.04, "square"),
  // Winner: a bright chime (a rising major arpeggio), then chips pouring.
  win: (ctx, out, t, g) => {
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
      tone(ctx, out, t + i * 0.08, g * 0.5, f, 0.9);
      tone(ctx, out, t + i * 0.08, g * 0.15, f * 2, 0.5);
    });
    for (let i = 0; i < 16; i++) burst(ctx, out, t + 0.45 + i * 0.045 + Math.random() * 0.02, g * 0.5 * (1 - i / 20), 3600 + Math.random() * 2000, 6, 0.04);
  },
  // Blinds go up: a single bell.
  bell: (ctx, out, t, g) => {
    tone(ctx, out, t, g * 0.6, 880, 1.2);
    tone(ctx, out, t, g * 0.2, 880 * 2.76, 0.6);
  },
  // All-in run-out: a low drum roll under each pause (`durationMs` long, about 1.5s by default)...
  drumroll: (ctx, out, t, g, durationMs = 1500) => {
    const length = Math.max(0.1, durationMs / 1000);
    const hits = Math.floor(length / 0.05);
    for (let i = 0; i < hits; i++) {
      const swell = 0.35 + 0.65 * (i / Math.max(1, hits - 1));
      drum(ctx, out, t + i * 0.05, g * 0.45 * swell, 110, 70, 0.08);
    }
  },
  // ...and a hit on each flip.
  hit: (ctx, out, t, g) => {
    drum(ctx, out, t, g, 150, 45, 0.45);
    burst(ctx, out, t, g * 0.6, 2500, 0.6, 0.25);
  },
};

// ---- The player.

export interface SoundSettings {
  /** 0 to 1. */
  readonly volume: number;
  readonly muted: boolean;
}

/** The gain of the master volume: 0 when muted. */
export const masterGain = (s: SoundSettings): number => (s.muted ? 0 : Math.min(1, Math.max(0, s.volume)));

/** The AudioContext constructor, if this browser has one. */
function browserContext(): (new () => AudioOut) | undefined {
  const g = globalThis as { AudioContext?: new () => AudioOut; webkitAudioContext?: new () => AudioOut };
  return g.AudioContext ?? g.webkitAudioContext;
}

export interface SoundBoardOptions {
  readonly settings: SoundSettings;
  /** Where the AudioContext comes from (the browser's by default); undefined: no Web Audio. */
  readonly context?: () => (new () => AudioOut) | undefined;
  readonly synths?: Readonly<Record<SoundName, Synth>>;
}

export class SoundBoard {
  private ctx: AudioOut | null = null;
  private master: GainNode | null = null;
  private settings: SoundSettings;
  private readonly context: () => (new () => AudioOut) | undefined;
  private readonly synths: Readonly<Record<SoundName, Synth>>;

  constructor(options: SoundBoardOptions) {
    this.settings = options.settings;
    this.context = options.context ?? browserContext;
    this.synths = options.synths ?? SYNTHS;
  }

  /** True once the host has clicked and the audio has started. */
  get unlocked(): boolean {
    return this.ctx !== null;
  }

  /** Start the audio. Call it from the host's click (any click counts); later calls just resume it. */
  unlock(): void {
    try {
      if (this.ctx === null) {
        const Ctor = this.context();
        if (!Ctor) return;
        const ctx = new Ctor();
        const master = ctx.createGain();
        master.gain.value = masterGain(this.settings);
        master.connect(ctx.destination);
        this.ctx = ctx;
        this.master = master;
      }
      if (this.ctx.state === "suspended") void this.ctx.resume().catch(() => {});
    } catch {
      // No sound, then. The game is unaffected.
    }
  }

  /** Change the volume or mute; takes effect at once, for sounds already playing too. */
  setSettings(settings: SoundSettings): void {
    this.settings = settings;
    try {
      if (this.master) this.master.gain.value = masterGain(settings);
    } catch {
      // Ignore: the next sound will be at the old level at worst.
    }
  }

  /** Play a sound `delayMs` from now. Silent before unlock(), while muted, or without Web Audio. */
  play(sound: SoundName, delayMs = 0, durationMs?: number): void {
    const { ctx, master } = this;
    if (ctx === null || master === null || masterGain(this.settings) === 0) return;
    try {
      const t = ctx.currentTime + Math.max(0, delayMs) / 1000;
      this.synths[sound](ctx, master, t, LEVEL_GAIN[SOUND_LEVEL[sound]], durationMs);
    } catch {
      // A sound that fails to play is just silence.
    }
  }
}
