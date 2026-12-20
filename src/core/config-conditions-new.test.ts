import { describe, expect, test } from "bun:test";
import { validate, type Config, type Conditions } from "./config";

const base = (cond: Conditions, extra: Partial<Config> = {}): Config =>
  ({
    knxInterfaces: [{ name: "a", host: "1.2.3.4" }],
    groupAddresses: { "1/1/1": { dpt: "9.001" }, "1/1/2": { dpt: "9.007" }, "1/1/3": { dpt: "9.001" } },
    rules: [{ name: "r", when: { type: "schedule", at: "10:00" }, if: cond, then: [{ action: "log", message: "x" }] }],
    ...extra,
  }) as Config;
const err = (c: Config) => {
  try {
    validate(c);
    return "";
  } catch (e) {
    return (e as Error).message;
  }
};
const prices = { prices: { source: "awattar" } } as Partial<Config>;

describe("if.price cheapest / expensive", () => {
  test("valid", () => {
    expect(err(base({ price: { cheapest: 30 } }, prices))).toBe("");
    expect(err(base({ price: { expensive: 20, of: "12h", below: 0.4 } }, prices))).toBe("");
  });
  test("errors", () => {
    expect(err(base({ price: {} }, prices))).toMatch(/needs below, above, cheapest or expensive/);
    expect(err(base({ price: { cheapest: 0 } }, prices))).toMatch(/cheapest must be a share in %/);
    expect(err(base({ price: { cheapest: 101 } }, prices))).toMatch(/cheapest must be a share in %/);
    expect(err(base({ price: { cheapest: 30, expensive: 30 } }, prices))).toMatch(/not both/);
    expect(err(base({ price: { cheapest: 30, of: "30m" } }, prices))).toMatch(/of must be a duration from 1h to 48h/);
    expect(err(base({ price: { below: 1, of: "24h" } }, prices))).toMatch(/"of" only works with cheapest/);
    expect(err(base({ price: { cheapest: 30 } }))).toMatch(/needs the top-level "prices"/);
  });
});

describe("tariffs and if.tariff", () => {
  const tariffs = { peak: { between: ["07:00", "20:00"], days: ["mon", "fri"] }, night: [{ between: ["22:00", "06:00"] }, { days: ["sat", "sun"], months: ["nov..mar"] }] } as never;
  test("valid", () => {
    expect(err(base({ tariff: "peak" }, { tariffs }))).toBe("");
    expect(err(base({ tariff: ["peak", "night"] }, { tariffs }))).toBe("");
  });
  test("if.tariff errors", () => {
    expect(err(base({ tariff: "peak" }))).toMatch(/needs the top-level "tariffs"/);
    expect(err(base({ tariff: "cheap" }, { tariffs }))).toMatch(/unknown tariff "cheap" \(tariffs has: peak, night\)/);
  });
  test("tariffs errors", () => {
    expect(err(base({}, { tariffs: {} as never }))).toMatch(/tariffs must be a mapping/);
    expect(err(base({}, { tariffs: { x: { between: ["7"] } } as never }))).toMatch(/tariffs\.x: between needs exactly two times/);
    expect(err(base({}, { tariffs: { x: { between: ["25:00", "26:00"] } } as never }))).toMatch(/tariffs\.x: between/);
    expect(err(base({}, { tariffs: { x: { days: ["funday"] } } as never }))).toMatch(/days must be a list of sun..sat/);
    expect(err(base({}, { tariffs: { x: [{ months: ["smarch"] }] } as never }))).toMatch(/tariffs\.x\[0\]: months: "smarch"/);
    expect(err(base({}, { tariffs: { x: { at: "10:00" } } as never }))).toMatch(/unknown field "at"/);
  });
});

describe("if.climate", () => {
  const ok = { temperature: "1/1/1", humidity: "1/1/2", above: 14 };
  test("valid", () => {
    expect(err(base({ climate: [ok] }))).toBe("");
    expect(err(base({ climate: [{ ...ok, field: "moldRisk", surface: "1/1/3", above: 80 }] }))).toBe("");
    expect(err(base({ climate: [{ ...ok, field: "airing" }] }, { weather: {}, location: { latitude: 50, longitude: 8 } } as never))).toBe("");
  });
  test("errors", () => {
    expect(err(base({ climate: [] }))).toMatch(/if\.climate must be a list/);
    expect(err(base({ climate: [{ humidity: "1/1/2", above: 1 }] as never }))).toMatch(/needs "temperature"/);
    expect(err(base({ climate: [{ ...ok, temperature: "9/9/9" }] }))).toMatch(/9\/9\/9 must be listed in groupAddresses/);
    expect(err(base({ climate: [{ ...ok, field: "mold" as never }] }))).toMatch(/field must be one of/);
    expect(err(base({ climate: [{ ...ok, field: "moldRisk" }] }))).toMatch(/moldRisk needs "surface"/);
    expect(err(base({ climate: [{ ...ok, surface: "1/1/3" }] }))).toMatch(/surface only works with field: moldRisk/);
    expect(err(base({ climate: [{ ...ok, field: "airing" }] }))).toMatch(/airing needs the top-level "weather"/);
    expect(err(base({ climate: [{ temperature: "1/1/1", humidity: "1/1/2" }] }))).toMatch(/needs value, above or below/);
  });
  test("group address names are resolved", () => {
    const c = base({ climate: [{ temperature: "Living temp", humidity: "Living rh", above: 14 }] }, {
      groupAddresses: { "1/1/1": { dpt: "9.001", name: "Living temp" }, "1/1/2": { dpt: "9.007", name: "Living rh" } },
    } as never);
    expect(err(c)).toBe("");
    expect(c.rules[0]!.if!.climate![0]!.temperature).toBe("1/1/1");
  });
});
