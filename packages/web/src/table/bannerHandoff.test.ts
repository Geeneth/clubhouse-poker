// CLB-126: the pink ALL IN banner hands over to the gold winner banner. It fades out (about 0.3s) as the
// gold one starts to pop in, so it is gone before the gold one is fully in; the browser test
// (packages/e2e/tests/run-out.e2e.ts) checks the animations' real start and end times.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const brand = readFileSync(join(__dirname, "..", "brand.css"), "utf8");
const game = readFileSync(join(__dirname, "Game.svelte"), "utf8");

/** A length in ms from the first `name: <n>s;` in `css`. */
function seconds(css: string, name: string): number {
  const m = css.match(new RegExp(`${name}:\\s*([\\d.]+)s;`));
  if (!m) throw new Error(`${name} not found`);
  return Number(m[1]) * 1000;
}

/** The rule block for exactly this selector. */
function rule(css: string, selector: string): string {
  const at = css.indexOf(`\n${selector} {`);
  if (at === -1) throw new Error(`${selector} not found`);
  return css.slice(at, css.indexOf("}", at));
}

const reduced = brand.slice(brand.indexOf("@media (prefers-reduced-motion: reduce)"));

describe("the ALL IN banner hands over to the gold winner banner (CLB-126)", () => {
  test("it fades out in about 0.3s, ending before the gold banner's pop-in does", () => {
    const out = seconds(brand, "--fx-allin-out");
    expect(out).toBe(300);
    expect(out).toBeLessThan(seconds(brand, "--fx-win-banner"));
  });

  test("the fade starts as the gold banner starts to pop in, and ends at the plain style: gone", () => {
    const handoff = rule(brand, ".fx-handoff");
    expect(handoff).toMatch(/opacity:\s*0;/);
    expect(handoff).toMatch(/animation:\s*fx-handoff var\(--fx-allin-out\)[^;]*backwards;/);
    expect(handoff).toMatch(/animation-delay:\s*var\(--fx-win-banner-at, 0s\);/);
    // The gold banner pops in from the same moment.
    expect(rule(brand, ".win-banner.win-fx")).toMatch(/animation-delay:\s*var\(--fx-win-banner-at, 0s\);/);
    // Seen from the run-out's start, the slam stays the first animation and the fade comes with the gold banner.
    const both = rule(brand, ".fx-slam.fx-handoff");
    expect(both).toMatch(/fx-slam var\(--fx-allin-banner\)[^;]*backwards,\s*fx-handoff var\(--fx-allin-out\)/);
    expect(both).toMatch(/animation-delay:\s*0s, var\(--fx-win-banner-at, 0s\);/);
    expect(brand).toMatch(/@keyframes fx-handoff \{\s*from \{\s*opacity: 1;\s*\}\s*to \{\s*opacity: 0;\s*\}\s*\}/);
  });

  test("under reduced motion there is no fade: the ALL IN banner is just gone when the gold one shows", () => {
    expect(seconds(reduced, "--fx-allin-out")).toBe(0);
    expect(reduced).toMatch(/animation: none !important;/);
  });

  test("the table page hands over once the result is on screen, and a reload's snapshot shows only the gold banner", () => {
    expect(game).toMatch(/\{#if runOutNow && \(moment === null \|\| winLive\)\}/);
    expect(game).toMatch(/class:fx-handoff=\{moment !== null\}/);
  });
});
