import { describe, expect, test } from "bun:test";
import { fadeSteps, MAX_FADE_STEPS } from "./fade";

describe("fadeSteps", () => {
  test("0 to 60 over 15 minutes: one step per percent, evenly spread, the last exactly at the end", () => {
    const s = fadeSteps(0, 60, 15 * 60_000, 2000);
    expect(s).toHaveLength(61);
    expect(s[0]).toEqual({ value: 0, atMs: 0 });
    expect(s[1]).toEqual({ value: 1, atMs: 15_000 });
    expect(s.at(-1)).toEqual({ value: 60, atMs: 900_000 });
  });

  test("down works the same way", () => {
    const s = fadeSteps(80, 0, 10 * 60_000, 2000);
    expect(s[0]!.value).toBe(80);
    expect(s.at(-1)).toEqual({ value: 0, atMs: 600_000 });
    expect(s.every((x, i) => i === 0 || x.value < s[i - 1]!.value)).toBe(true);
  });

  test("a short fade writes no more often than `every`", () => {
    // 0 to 100 over 10 s with a step of at least 2 s: 5 steps, not 100
    const s = fadeSteps(0, 100, 10_000, 2000);
    expect(s).toHaveLength(6);
    expect(s.map((x) => x.value)).toEqual([0, 20, 40, 60, 80, 100]);
    expect(s.map((x) => x.atMs)).toEqual([0, 2000, 4000, 6000, 8000, 10_000]);
  });

  test("a small change is not split into more steps than it has", () => {
    expect(fadeSteps(10, 13, 60_000, 1000).map((x) => x.value)).toEqual([10, 11, 12, 13]);
    expect(fadeSteps(0, 1, 60_000, 1000)).toEqual([{ value: 0, atMs: 0 }, { value: 1, atMs: 60_000 }]);
  });

  test("nothing to fade or no time: one write of the target", () => {
    expect(fadeSteps(50, 50, 60_000, 1000)).toEqual([{ value: 50, atMs: 0 }]);
    expect(fadeSteps(0, 70, 0, 1000)).toEqual([{ value: 70, atMs: 0 }]);
  });

  test("always whole numbers, and never more than the limit (a long fade of a wide range)", () => {
    const s = fadeSteps(2000, 6500, 24 * 3_600_000, 1000);
    expect(s).toHaveLength(MAX_FADE_STEPS + 1);
    expect(s.every((x) => Number.isInteger(x.value))).toBe(true);
    expect(s.at(-1)).toEqual({ value: 6500, atMs: 24 * 3_600_000 });
    expect(fadeSteps(0.4, 99.6, 10_000, 1000).every((x) => Number.isInteger(x.value))).toBe(true);
  });
});
