import { describe, expect, test } from "bun:test";
import { inDateRange, parseMonthDay, parseMonths, seasonOf } from "./dates";
import { conditionFailure } from "./conditions";
import { validate, type Config } from "../core/config";

const day = (mo: number, d: number) => new Date(2026, mo - 1, d, 12);

describe("dates", () => {
  test("months and wrapping ranges", () => {
    expect(parseMonths("nov..mar")).toEqual([11, 12, 1, 2, 3]);
    expect(parseMonths("Jun")).toEqual([6]);
    expect(parseMonths("apr..apr")).toEqual([4]);
    expect([parseMonths("nov..xyz"), parseMonths("13"), parseMonths("a..b..c")]).toEqual([null, null, null]);
  });

  test("date range, inclusive, across New Year", () => {
    const xmas: [string, string] = ["12-01", "01-06"];
    expect([day(11, 30), day(12, 1), day(12, 31), day(1, 6), day(1, 7)].map((d) => inDateRange(xmas, d))).toEqual([false, true, true, true, false]);
    expect(inDateRange(["06-01", "08-31"], day(7, 15))).toBe(true);
    expect([parseMonthDay("02-29"), parseMonthDay("02-30"), parseMonthDay("13-01"), parseMonthDay("1-5")]).toEqual([229, null, null, 105]);
  });

  test("seasons, southern hemisphere flipped", () => {
    expect([1, 4, 7, 10, 12].map((m) => seasonOf(day(m, 15)))).toEqual(["winter", "spring", "summer", "autumn", "winter"]);
    expect(seasonOf(day(1, 15), -33.9)).toBe("summer"); // Sydney
  });

  test("conditions and validation", () => {
    expect(conditionFailure({ months: ["nov..mar"], date: ["12-01", "01-06"] }, day(12, 24))).toBeNull();
    expect(conditionFailure({ months: ["nov..mar"] }, day(7, 1))).toBe("it's jul (want nov..mar)");
    expect(conditionFailure({ date: ["12-01", "01-06"] }, day(2, 1))).toBe("outside 12-01 to 01-06");
    expect(conditionFailure({ seasons: ["summer"] }, day(1, 10), { latitude: -33.9, longitude: 151.2 })).toBeNull();
    const cfg = (cond: unknown) => ({ knxInterfaces: [], rules: [{ name: "r", when: { type: "schedule", at: "17:00" }, if: cond, then: [] }] }) as unknown as Config;
    expect(() => validate(cfg({ months: ["dec", "jan..feb"], date: ["12-01", "01-06"], seasons: ["winter"] }))).not.toThrow();
    expect(() => validate(cfg({ months: ["december"] }))).toThrow(/"december" is not a month/);
    expect(() => validate(cfg({ date: ["12-01"] }))).toThrow(/two month-days/);
    expect(() => validate(cfg({ seasons: ["fall"] }))).toThrow(/winter, spring, summer, autumn/);
  });
});
