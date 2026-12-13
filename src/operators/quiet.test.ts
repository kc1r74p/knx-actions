import { describe, expect, test } from "bun:test";
import { digest, inQuiet, msUntilQuietEnds, passesQuiet } from "./quiet";

const at = (h: number, m = 0, day = 1) => new Date(2026, 10, day, h, m);
const night = { from: "22:30", to: "07:00" };
const berlin = { latitude: 52.52, longitude: 13.405 };

describe("inQuiet", () => {
  test("a window that wraps midnight", () => {
    expect(inQuiet(night, at(23))).toBe(true);
    expect(inQuiet(night, at(22, 30))).toBe(true);
    expect(inQuiet(night, at(3))).toBe(true);
    expect(inQuiet(night, at(6, 59))).toBe(true);
    expect(inQuiet(night, at(7))).toBe(false);
    expect(inQuiet(night, at(12))).toBe(false);
    expect(inQuiet(night, at(22, 29))).toBe(false);
  });
  test("a window inside one day (a nap, a meeting)", () => {
    const nap = { from: "13:00", to: "14:30" };
    expect(inQuiet(nap, at(13, 30))).toBe(true);
    expect(inQuiet(nap, at(14, 30))).toBe(false);
    expect(inQuiet(nap, at(12, 59))).toBe(false);
  });
  test("sun times work with a location, and are false without one", () => {
    const sun = { from: "sunset", to: "sunrise" };
    expect(inQuiet(sun, at(2), berlin)).toBe(true);
    expect(inQuiet(sun, at(12), berlin)).toBe(false);
    expect(inQuiet(sun, at(2))).toBe(false); // no location: the spec can't be resolved
  });
});

describe("msUntilQuietEnds", () => {
  const min = 60_000;
  test("from the evening: to the morning", () => {
    expect(msUntilQuietEnds(night, at(23, 0))).toBe((8 * 60) * min); // 23:00 -> 07:00
  });
  test("from after midnight: today's end", () => {
    expect(msUntilQuietEnds(night, at(3, 0))).toBe(4 * 60 * min);
  });
  test("never less than a second, and an hour when the end can't be resolved", () => {
    expect(msUntilQuietEnds(night, new Date(2026, 10, 1, 6, 59, 59, 999))).toBe(1000);
    expect(msUntilQuietEnds({ from: "sunset", to: "sunrise" }, at(3))).toBe(3_600_000); // no location
  });
});

describe("passesQuiet", () => {
  test("high and urgent pass by default; the threshold can move", () => {
    expect([undefined, "low", "normal", "high", "urgent"].map((p) => passesQuiet(p as never))).toEqual([false, false, false, true, true]);
    expect(passesQuiet("high", "urgent")).toBe(false);
    expect(passesQuiet("urgent", "urgent")).toBe(true);
    expect(passesQuiet("normal", "normal")).toBe(true);
    expect(passesQuiet("low", "low")).toBe(true);
  });
});

describe("digest", () => {
  test("one message stays as it was", () => {
    expect(digest([{ at: 1, title: "Washer", message: "done" }])).toEqual({ title: "Washer", message: "done" });
    expect(digest([{ at: 1, message: "done" }])).toEqual({ message: "done" });
  });
  test("several become one list with the time of each, sent quietly", () => {
    const d = digest([{ at: at(23, 5).getTime(), title: "Washer", message: "done" }, { at: at(2, 40).getTime(), message: "Rain" }]);
    expect(d).toEqual({ title: "2 messages during quiet hours", message: "23:05 Washer: done\n02:40 Rain", priority: "low" });
  });
});
