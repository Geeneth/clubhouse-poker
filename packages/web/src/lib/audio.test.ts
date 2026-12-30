import { describe, expect, test, vi } from "vitest";
import { CALL_SHARE, LEVEL_GAIN, masterGain, SoundBoard, SYNTHS, type AudioOut, type Synth } from "./audio";
import type { SoundName } from "../table/sound";

/** A faked audio output: enough of an AudioContext for the sounds, recording every node made. */
function fakeContext() {
  const made: string[] = [];
  const param = () => ({ value: 0, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() });
  const node = (kind: string, extra: object = {}) => {
    made.push(kind);
    const n: Record<string, unknown> = { connect: vi.fn((next: unknown) => next), ...extra };
    return n;
  };
  const ctx = {
    currentTime: 10,
    sampleRate: 8000,
    destination: { kind: "destination" },
    state: "suspended",
    resume: vi.fn(() => Promise.resolve()),
    createGain: () => node("gain", { gain: param() }),
    createOscillator: () => node("osc", { type: "sine", frequency: param(), start: vi.fn(), stop: vi.fn() }),
    createBiquadFilter: () => node("filter", { type: "lowpass", frequency: param(), Q: param() }),
    createBufferSource: () => node("source", { buffer: null, start: vi.fn(), stop: vi.fn() }),
    createBuffer: (_c: number, length: number) => ({ getChannelData: () => new Float32Array(length) }),
  };
  return { ctx, made };
}

/** A fake synth table that records which sound was asked for, when and how loud. */
function recordingSynths() {
  const calls: { sound: SoundName; t: number; gain: number; durationMs?: number }[] = [];
  const synths = Object.fromEntries(
    (Object.keys(SYNTHS) as SoundName[]).map((sound) => [sound, ((_ctx, _out, t, gain, durationMs) => calls.push({ sound, t, gain, durationMs })) as Synth]),
  ) as Record<SoundName, Synth>;
  return { calls, synths };
}

function setup(settings = { volume: 0.5, muted: false }) {
  const { ctx, made } = fakeContext();
  const { calls, synths } = recordingSynths();
  const Ctor = vi.fn(function () {
    return ctx;
  }) as unknown as new () => AudioOut;
  const board = new SoundBoard({ settings, context: () => Ctor, synths });
  return { board, ctx, made, calls, Ctor };
}

describe("the TV's sound output", () => {
  test("silent before the first click: no audio is even created", () => {
    const { board, calls, Ctor } = setup();
    board.play("deal");
    expect(calls).toEqual([]);
    expect(Ctor).not.toHaveBeenCalled();
    expect(board.unlocked).toBe(false);
  });

  test("after the first click each sound plays at its level, delayed on the audio clock", () => {
    const { board, ctx, calls } = setup();
    board.unlock();
    expect(ctx.resume).toHaveBeenCalled();
    board.play("deal", 400);
    board.play("win");
    board.play("drumroll", 0, 1500);
    expect(calls).toEqual([
      { sound: "deal", t: 10.4, gain: LEVEL_GAIN.soft, durationMs: undefined },
      { sound: "win", t: 10, gain: LEVEL_GAIN.big, durationMs: undefined },
      { sound: "drumroll", t: 10, gain: LEVEL_GAIN.big, durationMs: 1500 },
    ]);
    expect(LEVEL_GAIN.big).toBeGreaterThan(LEVEL_GAIN.soft);
  });

  test("unlocking twice makes one audio context", () => {
    const { board, Ctor } = setup();
    board.unlock();
    board.unlock();
    expect(Ctor).toHaveBeenCalledTimes(1);
  });

  test("volume and mute change the master gain at once; muted plays nothing", () => {
    const { board, calls } = setup({ volume: 0.5, muted: false });
    board.unlock();
    const master = (board as unknown as { master: { gain: { value: number } } }).master;
    expect(master.gain.value).toBe(0.5);
    board.setSettings({ volume: 0.2, muted: false });
    expect(master.gain.value).toBe(0.2);
    board.setSettings({ volume: 0.2, muted: true });
    expect(master.gain.value).toBe(0);
    board.play("check");
    expect(calls).toEqual([]);
    board.setSettings({ volume: 0.2, muted: false });
    board.play("check");
    expect(calls.map((c) => c.sound)).toEqual(["check"]);
  });

  test("a browser without Web Audio stays silent, with no errors", () => {
    const { calls, synths } = recordingSynths();
    const board = new SoundBoard({ settings: { volume: 1, muted: false }, context: () => undefined, synths });
    expect(() => board.unlock()).not.toThrow();
    expect(() => board.play("win")).not.toThrow();
    expect(calls).toEqual([]);
    expect(board.unlocked).toBe(false);
  });

  test("an audio system that throws is swallowed", () => {
    const Broken = function () {
      throw new Error("not allowed");
    } as unknown as new () => AudioOut;
    const board = new SoundBoard({ settings: { volume: 1, muted: false }, context: () => Broken });
    expect(() => board.unlock()).not.toThrow();
    expect(() => board.play("deal")).not.toThrow();
  });

  test("a synth that throws is just silence", () => {
    const { ctx } = fakeContext();
    const synths = { ...SYNTHS, flip: () => { throw new Error("boom"); } };
    const board = new SoundBoard({ settings: { volume: 1, muted: false }, context: () => function () { return ctx; } as unknown as new () => AudioOut, synths });
    board.unlock();
    expect(() => board.play("flip")).not.toThrow();
  });

  test("every real sound builds on a faked audio context without errors", () => {
    for (const name of Object.keys(SYNTHS) as SoundName[]) {
      const { ctx, made } = fakeContext();
      expect(() => SYNTHS[name](ctx as unknown as AudioOut, ctx.destination as unknown as AudioNode, 0, 0.5, 800), name).not.toThrow();
      expect(made.length, name).toBeGreaterThan(0);
    }
  });

  test("a call is a bet's chips set down, a little quieter (CLB-126)", () => {
    /** The loudest point of every envelope a synth builds, at gain 1. */
    const peaks = (name: SoundName) => {
      const ctx = fakeContext().ctx;
      const gains: { gain: { exponentialRampToValueAtTime: ReturnType<typeof vi.fn> } }[] = [];
      const createGain = ctx.createGain;
      ctx.createGain = () => {
        const g = createGain();
        gains.push(g as never);
        return g;
      };
      SYNTHS[name](ctx as unknown as AudioOut, ctx.destination as unknown as AudioNode, 0, 1);
      return gains.map((g) => Math.max(...g.gain.exponentialRampToValueAtTime.mock.calls.map((c) => c[0] as number)));
    };
    const chips = peaks("chips");
    const call = peaks("call");
    expect(call).toHaveLength(chips.length);
    expect(CALL_SHARE).toBeGreaterThan(0.4);
    expect(CALL_SHARE).toBeLessThan(1);
    call.forEach((p, i) => expect(p).toBeCloseTo(chips[i]! * CALL_SHARE));
  });

  test("master gain is the volume, clamped, and 0 when muted", () => {
    expect(masterGain({ volume: 0.6, muted: false })).toBe(0.6);
    expect(masterGain({ volume: 2, muted: false })).toBe(1);
    expect(masterGain({ volume: -1, muted: false })).toBe(0);
    expect(masterGain({ volume: 0.6, muted: true })).toBe(0);
  });
});
