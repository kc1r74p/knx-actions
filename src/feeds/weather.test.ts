import { describe, expect, test } from "bun:test";
import { parseOpenMeteo, WeatherFeed, weatherUrl } from "./weather";
import { RuleEngine } from "../core/engine";
import { validate, type Config, type Rule } from "../core/config";
import type { ActionContext } from "../core/actions";

const sample = {
  current: { time: "2026-12-07T14:15", temperature_2m: 6.4, relative_humidity_2m: 81, precipitation: 0.2, cloud_cover: 90, wind_speed_10m: 22.1, wind_gusts_10m: 48.6, weather_code: 61, is_day: 1 },
  hourly: { time: ["2026-12-07T14:00", "2026-12-07T15:00", "2026-12-07T16:00"], precipitation: [0.2, 1.4, 0], precipitation_probability: [60, 85, 20] },
  daily: {
    time: ["2026-12-07", "2026-12-08"],
    temperature_2m_max: [7.1, 9],
    temperature_2m_min: [2, 3.5],
    precipitation_sum: [4.2, 0],
    precipitation_probability_max: [90, 10],
    sunshine_duration: [3600, 21600],
    shortwave_radiation_sum: [1.8, 7.2],
    wind_gusts_10m_max: [61, 30],
  },
};

describe("parseOpenMeteo", () => {
  test("current, next hour and both days", () => {
    const v = parseOpenMeteo(sample);
    expect(v).toMatchObject({ temperature: 6.4, humidity: 81, wind: 22.1, gusts: 48.6, rain: 0.2, cloud: 90, code: 61, isDay: 1 });
    expect(v["nextHour.rain"]).toBe(1.4); // the hour ending 15:00
    expect(v["nextHour.rainChance"]).toBe(85);
    expect(v["today.sunHours"]).toBe(1);
    expect(v["tomorrow.sunHours"]).toBe(6);
    expect(v["today.radiation"]).toBe(0.5); // 1.8 MJ/m² = 0.5 kWh/m²
    expect(v["today.pv"]).toBeUndefined(); // no pv config
  });
  test("pv estimate = kWh/m² x kWp x factor", () => {
    const v = parseOpenMeteo(sample, { kwp: 10 });
    expect(v["tomorrow.pv"]).toBe(16); // 2 kWh/m² x 10 x 0.8
    expect(parseOpenMeteo(sample, { kwp: 10, factor: 1 })["today.pv"]).toBe(5);
  });
  test("missing parts are left out", () => {
    expect(parseOpenMeteo({})).toEqual({});
    expect(parseOpenMeteo({ current: { temperature_2m: null } })).toEqual({});
  });
  test("url", () => {
    const u = new URL(weatherUrl({}, { latitude: 48.1, longitude: 11.6 }));
    expect(u.origin + u.pathname).toBe("https://api.open-meteo.com/v1/forecast");
    expect(u.searchParams.get("latitude")).toBe("48.1");
    expect(u.searchParams.get("forecast_days")).toBe("2");
  });
});

describe("WeatherFeed", () => {
  test("hands fresh values on, keeps the last ones on error", async () => {
    const got: Record<string, number>[] = [];
    let fail = false;
    const f = new WeatherFeed({}, { latitude: 1, longitude: 2 }, (v) => got.push(v), {
      fetch: async () => {
        if (fail) throw new Error("timeout");
        return sample;
      },
    });
    await f.refresh();
    fail = true;
    await f.refresh();
    expect(got.length).toBe(1);
    expect(f.values.gusts).toBe(48.6);
    expect(f.status().error).toBe("timeout");
  });
});

function engine(rules: Rule[], values: Record<string, number> = {}) {
  const writes: unknown[] = [];
  const ctx: ActionContext = {
    defaultInterface: "house",
    write: async (_i, ga, value) => void writes.push([ga, value]),
    read: async () => {},
    waitFor: async () => null,
    publish: async () => {},
    weather: (f) => values[f],
  };
  return { e: new RuleEngine(rules, ctx), writes };
}

describe("weather rules", () => {
  test("trigger: first value is the baseline, fires on entering the range", async () => {
    const { e, writes } = engine([{ name: "storm", when: { type: "weather", field: "gusts", above: 60 }, then: [{ action: "write", ga: "1/1/1", value: true, dpt: "1.001" }] }]);
    await e.onWeather({ gusts: 70 }); // already stormy at start: baseline
    await e.onWeather({ gusts: 30 });
    await e.onWeather({ gusts: 65 });
    await e.onWeather({ gusts: 80 });
    expect(writes).toEqual([["1/1/1", true]]);
    expect(e.trace.list("storm").storm!.map((x) => x.result)).toEqual(["baseline 70", "no fire: 30", "fired", "no fire: 80 (in range)"]);
  });
  test("if.weather", async () => {
    const rules: Rule[] = [{ name: "s", when: { type: "schedule", at: "10:00" }, if: { weather: [{ field: "today.rain", below: 1 }] }, then: [{ action: "write", ga: "1/1/1", value: true, dpt: "1.001" }] }];
    const wet = engine(rules, { "today.rain": 4.2 });
    await wet.e.onTick(new Date(2026, 11, 7, 10, 0));
    expect(wet.writes).toEqual([]);
    expect(wet.e.trace.list("s").s![0]!.result).toBe("skipped: weather today.rain is 4.2 (want < 1)");
    const dry = engine(rules, { "today.rain": 0 });
    await dry.e.onTick(new Date(2026, 11, 7, 10, 0));
    expect(dry.writes.length).toBe(1);
  });
});

describe("validation", () => {
  const base = (extra: Partial<Config>, rules: unknown[] = []) =>
    ({ knxInterfaces: [{ name: "house", host: "10.0.0.1" }], location: { latitude: 48, longitude: 11 }, rules, ...extra }) as Config;
  const rule = (when: object, iff?: object) => ({ name: "r", when, ...(iff && { if: iff }), then: [{ action: "log", message: "x" }] });
  test("weather config", () => {
    expect(() => validate(base({ weather: { pv: { kwp: 9.8 } } }))).not.toThrow();
    expect(() => validate({ ...base({ weather: {} }), location: undefined })).toThrow(/weather needs location/);
    expect(() => validate(base({ weather: { every: "1m" } }))).toThrow(/at least 5m/);
    expect(() => validate(base({ weather: { pv: { kwp: 0 } } }))).toThrow(/kwp/);
  });
  test("weather trigger and if.weather", () => {
    const wc = { weather: {} };
    expect(() => validate(base(wc, [rule({ type: "weather", field: "gusts", above: 60, for: "30m" })]))).not.toThrow();
    expect(() => validate(base(wc, [rule({ type: "weather", field: "gust", above: 60 })]))).toThrow(/unknown weather field "gust"/);
    expect(() => validate(base(wc, [rule({ type: "weather", field: "today.pv", above: 20 })]))).toThrow(/needs weather.pv/);
    expect(() => validate(base(wc, [rule({ type: "weather", field: "rain", increase: 5 })]))).toThrow(/don't support increase/);
    expect(() => validate(base({}, [rule({ type: "weather", field: "rain", above: 0 })]))).toThrow(/needs the top-level "weather"/);
    expect(() => validate(base(wc, [rule({ type: "schedule", at: "10:00" }, { weather: [{ field: "rain" }] })]))).toThrow(/needs value, above or below/);
    expect(() => validate(base(wc, [rule({ type: "schedule", at: "10:00" }, { weather: { field: "rain", above: 1 } })]))).toThrow(/must be a list/);
  });
});
