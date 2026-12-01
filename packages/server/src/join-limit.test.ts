import { describe, expect, test } from "vitest";
import { JOIN_FAILURE_WINDOW_MS, JoinLimiter, MAX_FAILED_JOINS } from "./join-limit";

function setup() {
  let time = 1_000_000;
  const limiter = new JoinLimiter({ now: () => time });
  return { limiter, advance: (ms: number) => (time += ms) };
}

describe("JoinLimiter", () => {
  test("the limit is 10 failures per minute", () => {
    expect(MAX_FAILED_JOINS).toBe(10);
    expect(JOIN_FAILURE_WINDOW_MS).toBe(60_000);
  });

  test("blocks an IP after 10 failures, but not before", () => {
    const { limiter } = setup();
    for (let i = 0; i < MAX_FAILED_JOINS - 1; i++) limiter.recordFailure("1.1.1.1");
    expect(limiter.isBlocked("1.1.1.1")).toBe(false);
    limiter.recordFailure("1.1.1.1");
    expect(limiter.isBlocked("1.1.1.1")).toBe(true);
  });

  test("another IP is unaffected", () => {
    const { limiter } = setup();
    for (let i = 0; i < MAX_FAILED_JOINS; i++) limiter.recordFailure("1.1.1.1");
    expect(limiter.isBlocked("2.2.2.2")).toBe(false);
  });

  test("the window slides: a failure stops counting a minute after it happened", () => {
    const { limiter, advance } = setup();
    limiter.recordFailure("1.1.1.1");
    advance(30_000);
    for (let i = 0; i < MAX_FAILED_JOINS - 1; i++) limiter.recordFailure("1.1.1.1");
    expect(limiter.isBlocked("1.1.1.1")).toBe(true);
    advance(29_999);
    expect(limiter.isBlocked("1.1.1.1")).toBe(true);
    advance(1); // the first failure is now a minute old
    expect(limiter.isBlocked("1.1.1.1")).toBe(false);
    advance(30_000);
    expect(limiter.isBlocked("1.1.1.1")).toBe(false);
    expect(limiter.trackedIps).toBe(0); // looking it up pruned the expired entry
  });

  test("old entries are pruned so the map can't grow forever", () => {
    const { limiter, advance } = setup();
    for (let i = 0; i < 1000; i++) limiter.recordFailure(`10.0.${i >> 8}.${i & 255}`);
    expect(limiter.trackedIps).toBe(1000);
    advance(JOIN_FAILURE_WINDOW_MS);
    limiter.recordFailure("9.9.9.9");
    expect(limiter.trackedIps).toBe(1);
  });

  test("keeps at most 10 times per IP", () => {
    const { limiter, advance } = setup();
    for (let i = 0; i < 50; i++) limiter.recordFailure("1.1.1.1");
    advance(JOIN_FAILURE_WINDOW_MS);
    expect(limiter.isBlocked("1.1.1.1")).toBe(false);
  });
});
