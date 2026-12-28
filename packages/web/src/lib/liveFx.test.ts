import { describe, expect, test } from "vitest";
import { initialFx, liveIndex, trackFx, type FxKeys, type FxState } from "./liveFx";

const shown = (hand: number, keys: string[], over: Partial<FxKeys> = {}): FxKeys => ({ hand, fromView: true, stageComplete: false, keys, ...over });
const view = { type: "tableView" };
const result = (handNumber: number) => ({ type: "handResult", result: { handNumber } });
const live = (s: FxState, hand: number, keys: string[]) => keys.map((k) => liveIndex(s, hand, k));

describe("live effects tracker (CLB-109)", () => {
  test("things that arrive live get their effect, each numbered within its kind's batch", () => {
    let s = trackFx(initialFx, view, shown(1, ["deal:a:0", "deal:a:1", "deal:b:0", "deal:b:1"]));
    expect(live(s, 1, ["deal:a:0", "deal:a:1", "deal:b:0", "deal:b:1"])).toEqual([0, 1, 2, 3]);
    // The flop: three new board cards, numbered 0 to 2; the deal keeps its numbers.
    s = trackFx(s, view, shown(1, ["deal:a:0", "deal:a:1", "deal:b:0", "deal:b:1", "board:0", "board:1", "board:2"]));
    expect(live(s, 1, ["board:0", "board:1", "board:2", "deal:b:1"])).toEqual([0, 1, 2, 3]);
    // The turn arrives on its own: it is first in its batch.
    s = trackFx(s, view, shown(1, ["board:0", "board:1", "board:2", "board:3"]));
    expect(liveIndex(s, 1, "board:3")).toBe(0);
    expect(liveIndex(s, 1, "board:0")).toBe(0);
  });

  test("an unchanged view returns the same state (nothing re-renders, nothing replays)", () => {
    const s = trackFx(initialFx, view, shown(1, ["board:0"]));
    expect(trackFx(s, view, shown(1, ["board:0"]))).toBe(s);
    expect(trackFx(s, { type: "error" }, null)).toBe(s);
  });

  test("a new hand starts afresh: its deal is live, the old hand's keys are gone", () => {
    let s = trackFx(initialFx, view, shown(1, ["deal:a:0", "board:0"]));
    s = trackFx(s, view, shown(2, ["deal:a:0"]));
    expect(liveIndex(s, 2, "deal:a:0")).toBe(0);
    expect(liveIndex(s, 2, "board:0")).toBeNull();
    expect(liveIndex(s, 1, "deal:a:0")).toBeNull();
  });

  test("reloading mid-hand: the snapshot after `reconnected` just appears, later changes are live", () => {
    let s = trackFx(initialFx, { type: "reconnected" }, null);
    s = trackFx(s, { type: "lobby", lobby: { phase: "playing" } }, null);
    s = trackFx(s, view, shown(4, ["deal:a:0", "deal:a:1", "board:0", "board:1", "board:2"]));
    expect(live(s, 4, ["deal:a:0", "deal:a:1", "board:0", "board:1", "board:2"])).toEqual([null, null, null, null, null]);
    s = trackFx(s, view, shown(4, ["deal:a:0", "deal:a:1", "board:0", "board:1", "board:2", "board:3"]));
    expect(liveIndex(s, 4, "board:3")).toBe(0);
    // That hand's showdown, seen live, flips.
    s = trackFx(s, result(4), shown(4, ["board:3", "show:a"], { fromView: false, stageComplete: true }));
    expect(liveIndex(s, 4, "show:a")).toBe(0);
  });

  test("reloading after a hand ended: its shown hands (the snapshot's result) just appear", () => {
    let s = trackFx(initialFx, { type: "reconnected" }, null);
    s = trackFx(s, view, shown(4, ["board:0"], { stageComplete: true }));
    s = trackFx(s, result(4), shown(4, ["board:0", "show:a", "show:b"], { fromView: false, stageComplete: true }));
    expect(live(s, 4, ["show:a", "show:b"])).toEqual([null, null]);
    // The next hand is live again.
    s = trackFx(s, view, shown(5, ["deal:a:0"]));
    expect(liveIndex(s, 5, "deal:a:0")).toBe(0);
  });

  test("a reconnect in a room that hasn't started: the first deal is still live", () => {
    let s = trackFx(initialFx, { type: "reconnected" }, null);
    s = trackFx(s, { type: "lobby", lobby: { phase: "lobby" } }, null);
    s = trackFx(s, view, shown(1, ["hole:cards"]));
    expect(liveIndex(s, 1, "hole:cards")).toBe(0);
  });

  test("a dropped connection mid-hand: what changed while away just appears", () => {
    let s = trackFx(initialFx, view, shown(2, ["deal:a:0"]));
    s = trackFx(s, { type: "reconnected" }, null);
    s = trackFx(s, view, shown(2, ["deal:a:0", "board:0", "board:1", "board:2"]));
    expect(liveIndex(s, 2, "deal:a:0")).toBe(0);
    expect(live(s, 2, ["board:0", "board:1", "board:2"])).toEqual([null, null, null]);
  });
});
