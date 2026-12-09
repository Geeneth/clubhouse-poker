import { describe, expect, test } from "vitest";
import { END_NIGHT, kickTarget, pauseLabel, stillValid, tap } from "./hostControls";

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
