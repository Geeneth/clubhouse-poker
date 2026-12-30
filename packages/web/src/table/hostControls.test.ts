import { describe, expect, test } from "vitest";
import { END_NIGHT, kickTarget, pauseLabel, seatOpens, seatStillThere, stillValid, tap, toggleSeat } from "./hostControls";

const seat = (id: string, kicked = false) => ({ id, kicked });

describe("host controls confirmation", () => {
  test("the first tap arms, the second tap on the same button fires", () => {
    const first = tap(null, END_NIGHT);
    expect(first).toEqual({ armed: END_NIGHT, fire: false });
    expect(tap(first.armed, END_NIGHT)).toEqual({ armed: null, fire: true });
  });

  test("kicking is confirmed per seat: tapping another seat re-arms instead of firing", () => {
    const a = tap(null, kickTarget("p1"));
    const b = tap(a.armed, kickTarget("p2"));
    expect(b).toEqual({ armed: kickTarget("p2"), fire: false });
    expect(tap(b.armed, kickTarget("p2")).fire).toBe(true);
  });

  test("arming End night does not confirm a kick, or the other way round", () => {
    expect(tap(kickTarget("p1"), END_NIGHT).fire).toBe(false);
    expect(tap(END_NIGHT, kickTarget("p1")).fire).toBe(false);
  });

  test("a kick arming is dropped once that player has left the table", () => {
    expect(stillValid(kickTarget("p1"), ["p2"])).toBeNull();
    expect(stillValid(kickTarget("p1"), ["p1"])).toEqual(kickTarget("p1"));
    expect(stillValid(END_NIGHT, [])).toEqual(END_NIGHT);
  });

  test("the pause button says Resume while paused", () => {
    expect(pauseLabel(false)).toBe("Pause");
    expect(pauseLabel(true)).toBe("Resume");
  });
});

describe("seat panel", () => {
  test("clicking a seat opens its panel; clicking it again closes it", () => {
    const open = toggleSeat(null, seat("p1"));
    expect(open).toBe("p1");
    expect(toggleSeat(open, seat("p1"))).toBeNull();
  });

  test("only one panel is open at a time: clicking another seat moves it", () => {
    expect(toggleSeat("p1", seat("p2"))).toBe("p2");
  });

  test("the panel closes once its player has left the table", () => {
    expect(seatStillThere("p1", [seat("p2")])).toBeNull();
    expect(seatStillThere("p1", [seat("p1"), seat("p2")])).toBe("p1");
    expect(seatStillThere(null, [seat("p1")])).toBeNull();
  });
});

describe("kicked seat (CLB-105)", () => {
  test("a kicked seat has no panel to open", () => {
    expect(seatOpens(seat("p1"))).toBe(true);
    expect(seatOpens(seat("p1", true))).toBe(false);
  });

  test("clicking a kicked seat opens nothing and leaves another seat's panel as it is", () => {
    expect(toggleSeat(null, seat("p1", true))).toBeNull();
    expect(toggleSeat("p2", seat("p1", true))).toBe("p2");
  });

  test("an open panel closes once its player is kicked, though the seat is still at the table", () => {
    expect(seatStillThere("p1", [seat("p1", true), seat("p2")])).toBeNull();
    expect(seatStillThere("p2", [seat("p1", true), seat("p2")])).toBe("p2");
  });
});
