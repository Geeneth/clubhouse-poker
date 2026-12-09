import { describe, expect, test } from "vitest";
import { fitFontSize } from "./fitText";

describe("fitFontSize", () => {
  test("text that already fits keeps its size", () => {
    expect(fitFontSize(18, 100, 120, 14)).toBe(18);
    expect(fitFontSize(18, 120, 120, 14)).toBe(18);
  });
  test("text that is too wide shrinks in proportion", () => {
    expect(fitFontSize(20, 200, 150, 10)).toBe(15);
  });
  test("never shrinks below the readable minimum (the rest is cut off by the ellipsis)", () => {
    expect(fitFontSize(18, 400, 100, 14)).toBe(14);
  });
  test("never grows, even if the minimum is above the base size", () => {
    expect(fitFontSize(12, 400, 100, 14)).toBe(12);
  });
  test("ignores boxes it can't measure", () => {
    expect(fitFontSize(18, 100, 0, 14)).toBe(18);
    expect(fitFontSize(0, 100, 50, 14)).toBe(0);
    expect(fitFontSize(18, 0, 50, 14)).toBe(18);
  });
});
