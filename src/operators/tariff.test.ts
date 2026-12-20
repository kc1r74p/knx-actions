import { describe, expect, test } from "bun:test";
import { priceRank } from "./pricerank";
import { tariffActive } from "./tariff";
import { conditionFailure } from "./conditions";

const H = 3_600_000;
// 2026-03-02 is a Monday
const at = (day: number, h: number, m = 0) => new Date(2026, 2, day, h, m);

describe("tariffActive", () => {
  const peak = { between: ["07:00", "20:00"] as [string, string], days: ["mon", "tue", "wed", "thu", "fri"] as const };
  test("window and days", () => {
    expect(tariffActive({ ...peak, days: [...peak.days] }, at(2, 12))).toBe(true);
    expect(tariffActive({ ...peak, days: [...peak.days] }, at(2, 20))).toBe(false);
    expect(tariffActive({ ...peak, days: [...peak.days] }, at(7, 12))).toBe(false); // sat
  });
  test("a night window runs past midnight and belongs to the day it started on", () => {
    const night = { between: ["22:00", "06:00"] as [string, string], days: ["fri" as const] };
    expect(tariffActive(night, at(6, 23))).toBe(true); // fri evening
    expect(tariffActive(night, at(7, 5))).toBe(true); // sat morning, started fri
    expect(tariffActive(night, at(6, 5))).toBe(false); // fri morning started thu
    expect(tariffActive(night, at(7, 23))).toBe(false); // sat evening
  });
  test("a list is any window; no between is all day; months", () => {
    expect(tariffActive([{ between: ["01:00", "02:00"] }, { between: ["12:00", "13:00"] }], at(2, 12, 30))).toBe(true);
    expect(tariffActive({ days: ["mon"] }, at(2, 3))).toBe(true);
    expect(tariffActive({ months: ["nov..feb"] }, at(2, 3))).toBe(false); // march
    expect(tariffActive({ months: ["nov..mar"] }, at(2, 3))).toBe(true);
  });
});

describe("priceRank", () => {
  const slots = [3, 1, 2, 4].map((price, i) => ({ start: i * H, end: (i + 1) * H, price }));
  test("share of the window that is cheaper / dearer, time weighted", () => {
    expect(priceRank(slots, 0, 4 * H)).toMatchObject({ price: 3, cheaper: 50, dearer: 25 });
    expect(priceRank(slots, H, 3 * H)).toMatchObject({ price: 1, cheaper: 0, dearer: 66.7 });
  });
  test("unknown without a current slot or with less than half the window known", () => {
    expect(priceRank(slots, 5 * H, 4 * H)).toBeUndefined();
    expect(priceRank(slots, 3 * H, 24 * H)).toBeUndefined();
  });
});

describe("if.price cheapest / if.tariff", () => {
  const slots = [3, 1, 2, 4].map((price, i) => ({ start: i * H, end: (i + 1) * H, price }));
  const now = new Date(1 * H); // slot 1 (price 1) is current, epoch based
  const feeds = { price: () => 1, priceSlots: () => slots };
  test("cheapest and expensive", () => {
    expect(conditionFailure({ price: { cheapest: 30, of: "3h" } }, now, undefined, undefined, undefined, undefined, feeds)).toBeNull();
    const dear = { price: () => 4, priceSlots: () => slots };
    expect(conditionFailure({ price: { cheapest: 30, of: "24h" } }, new Date(3 * H), undefined, undefined, undefined, undefined, dear)).toMatch(/unknown/);
    expect(conditionFailure({ price: { cheapest: 30, of: "1h" } }, new Date(2 * H), undefined, undefined, undefined, undefined, { price: () => 2, priceSlots: () => slots })).toBeNull();
    expect(conditionFailure({ price: { expensive: 30, of: "2h" } }, new Date(2 * H), undefined, undefined, undefined, undefined, { price: () => 2, priceSlots: () => slots })).toMatch(/not in the expensive 30 %/);
  });
  test("tariff: any of the names on; unknown names", () => {
    const f = { tariff: (n: string) => (n === "peak" ? false : n === "cheap" ? true : undefined) };
    expect(conditionFailure({ tariff: "cheap" }, now, undefined, undefined, undefined, undefined, f)).toBeNull();
    expect(conditionFailure({ tariff: ["peak", "cheap"] }, now, undefined, undefined, undefined, undefined, f)).toBeNull();
    expect(conditionFailure({ tariff: "peak" }, now, undefined, undefined, undefined, undefined, f)).toBe("tariff peak is off");
    expect(conditionFailure({ not: { tariff: "peak" } }, now, undefined, undefined, undefined, undefined, f)).toBeNull();
  });
});
