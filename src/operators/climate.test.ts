import { describe, expect, test } from "bun:test";
import { absoluteHumidity, climateValue, dewPoint, surfaceHumidity } from "./climate";
import { conditionFailure } from "./conditions";

describe("climate formulas", () => {
  test("known values", () => {
    expect(dewPoint(20, 50)).toBeCloseTo(9.3, 1);
    expect(dewPoint(20, 100)).toBeCloseTo(20, 1);
    expect(absoluteHumidity(20, 50)).toBeCloseTo(8.6, 1);
    expect(absoluteHumidity(0, 100)).toBeCloseTo(4.85, 1);
    // 21 °C / 50 % air at a 12 °C wall: 89 %
    expect(surfaceHumidity(21, 50, 12)).toBeCloseTo(88.6, 0);
    expect(surfaceHumidity(20, 50, 20)).toBeCloseTo(50, 5);
  });
});

describe("climateValue", () => {
  const vals: Record<string, unknown> = { "1/1/1": 20, "1/1/2": 50, "1/1/3": 12, "1/1/4": "n/a" };
  const read = (ga: string) => vals[ga];
  const wx = (f: string) => ({ temperature: 5, humidity: 70 })[f];
  test("fields", () => {
    expect(climateValue({ temperature: "1/1/1", humidity: "1/1/2" }, read, wx)).toBe(9.3);
    expect(climateValue({ temperature: "1/1/1", humidity: "1/1/2", field: "absoluteHumidity" }, read, wx)).toBe(8.6);
    expect(climateValue({ temperature: "1/1/1", humidity: "1/1/2", field: "moldRisk", surface: "1/1/3" }, read, wx)).toBeGreaterThan(80);
    // 8.6 inside, 4.7 outside: airing dries by about 3.9 g/m³
    expect(climateValue({ temperature: "1/1/1", humidity: "1/1/2", field: "airing" }, read, wx)).toBeCloseTo(3.9, 1);
  });
  test("unknown inputs give undefined", () => {
    expect(climateValue({ temperature: "9/9/9", humidity: "1/1/2" }, read, wx)).toBeUndefined();
    expect(climateValue({ temperature: "1/1/4", humidity: "1/1/2" }, read, wx)).toBeUndefined();
    expect(climateValue({ temperature: "1/1/1", humidity: "1/1/2", field: "moldRisk" }, read, wx)).toBeUndefined();
    expect(climateValue({ temperature: "1/1/1", humidity: "1/1/2", field: "airing" }, read, () => undefined)).toBeUndefined();
    expect(climateValue({ temperature: "1/1/1", humidity: "1/1/2" }, (ga) => (ga === "1/1/2" ? 0 : 20), wx)).toBeUndefined();
  });
  test("as a condition", () => {
    const state = (c: { ga: string }) => vals[c.ga];
    const q = { temperature: "1/1/1", humidity: "1/1/2", field: "moldRisk" as const, surface: "1/1/3", above: 80 };
    expect(conditionFailure({ climate: [q] }, new Date(), undefined, state)).toBeNull();
    expect(conditionFailure({ climate: [{ ...q, above: 95 }] }, new Date(), undefined, state)).toMatch(/moldRisk .* is 83\.\d \(want > 95\)/);
    expect(conditionFailure({ climate: [q] }, new Date(), undefined, () => undefined)).toMatch(/unknown/);
  });
});
