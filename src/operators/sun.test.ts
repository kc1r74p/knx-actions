import { describe, expect, test } from "bun:test";
import { checkTimeSpec, resolveTime, sunToday } from "./sun";
import { conditionsMet } from "./conditions";
import { RuleEngine } from "../core/engine";
import { validate, type Rule } from "../core/config";
import type { ActionContext } from "../core/actions";

process.env.TZ = "Europe/Berlin";
const berlin = { latitude: 52.52, longitude: 13.405 };
const svalbard = { latitude: 78.22, longitude: 15.65 };
const midsummer = (h = 12, m = 0) => new Date(2026, 5, 21, h, m); // sunrise 04:43, sunset 21:33 CEST
const hm = (h: number, m: number) => h * 60 + m;

describe("resolveTime", () => {
  test("fixed and sun times, with offsets", () => {
    expect(resolveTime("07:30", midsummer())).toBe(hm(7, 30));
    expect(resolveTime("sunrise", midsummer(), berlin)).toBe(hm(4, 43));
    expect(resolveTime("sunset", midsummer(), berlin)).toBe(hm(21, 33));
    expect(resolveTime("sunset-30m", midsummer(), berlin)).toBe(hm(21, 3));
    expect(resolveTime("sunrise+1h15m", midsummer(), berlin)).toBe(hm(5, 58));
    expect(resolveTime("dawn", midsummer(), berlin)).toBe(hm(3, 52));
  });
  test("offset past midnight wraps", () => {
    expect(resolveTime("sunset+3h", midsummer(), berlin)).toBe(hm(0, 33));
  });
  test("polar night: no sunrise -> null", () => {
    expect(resolveTime("sunrise", new Date(2026, 11, 21, 12), svalbard)).toBeNull();
  });
  test("winter in Berlin follows the season", () => {
    // almanacs say 08:15 / 15:54 (rounded); we use the minute the event falls in (08:14:xx)
    expect(sunToday(berlin, new Date(2026, 11, 21, 12))).toMatchObject({ sunrise: "08:14", sunset: "15:53" });
  });
});

describe("sun in rules", () => {
  test("between sunset and sunrise", () => {
    const night = { between: ["sunset", "sunrise"] as [string, string] };
    expect(conditionsMet(night, midsummer(23), berlin)).toBe(true);
    expect(conditionsMet(night, midsummer(3), berlin)).toBe(true);
    expect(conditionsMet(night, midsummer(12), berlin)).toBe(false);
    expect(conditionsMet(night, new Date(2026, 11, 21, 12), svalbard)).toBe(false); // no sunrise at all
  });

  test("schedule at sunset-30m fires once, at the right minute", async () => {
    let n = 0;
    const ctx: ActionContext = {
      defaultInterface: "house",
      write: async () => void n++,
      read: async () => {},
      waitFor: async () => null,
      publish: async () => {},
    };
    const rule: Rule = { name: "blinds", when: { type: "schedule", at: "sunset-30m" }, then: [{ action: "write", ga: "3/1/1", value: true, dpt: "1.008" }] };
    const e = new RuleEngine([rule], ctx, berlin);
    await e.onTick(midsummer(21, 2));
    await e.onTick(midsummer(21, 3));
    await e.onTick(midsummer(21, 4));
    expect(n).toBe(1);
  });
});

describe("validation", () => {
  test("checkTimeSpec", () => {
    expect(checkTimeSpec("23:59", false)).toBeNull();
    expect(checkTimeSpec("sunset-30m", true)).toBeNull();
    expect(checkTimeSpec("24:00", true)).toMatch(/not a time/);
    expect(checkTimeSpec("sunset-soon", true)).toMatch(/bad offset/);
    expect(checkTimeSpec("noon", true)).toMatch(/not a time/);
    expect(checkTimeSpec("sunrise", false)).toMatch(/needs "location"/);
  });
  test("validate: sun times need location; location range", () => {
    const cfg = { knxInterfaces: [{ name: "h", host: "h" }], rules: [{ name: "r", when: { type: "schedule" as const, at: "sunset" }, then: [] }] };
    expect(() => validate(cfg)).toThrow(/needs "location"/);
    expect(() => validate({ ...cfg, location: berlin })).not.toThrow();
    expect(() => validate({ ...cfg, location: { latitude: 99, longitude: 0 } })).toThrow(/latitude/);
  });
});
