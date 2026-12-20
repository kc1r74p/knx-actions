// Sun position, repeat action, thunderstorm/air fields, renewables, space (Kp, ISS), earthquakes, warnings.
import { describe, expect, test } from "bun:test";
import { sunMatches, sunPosition } from "../operators/sun";
import { runAction, type ActionContext } from "../core/actions";
import { RuleEngine } from "../core/engine";
import { conditionFailure } from "../operators/conditions";
import { parseAirQuality, parseOpenMeteo } from "./weather";
import { parseSignal } from "./prices";
import { elevationDeg, parseIss, parseKp } from "./space";
import { parseQuakes, type Quake } from "./quakes";
import { parseBrightSky, parseMeteoalarm, parseNina, parseNws, WarningFeed, type Warning } from "./warnings";
import { validate, type Config, type Rule } from "../core/config";

const berlin = { latitude: 52.52, longitude: 13.405 };

function ctx(extra: Partial<ActionContext> = {}) {
  const writes: unknown[] = [];
  const c: ActionContext = {
    defaultInterface: "house",
    write: async (_i, ga, value) => void writes.push([ga, value]),
    read: async () => {},
    waitFor: async () => null,
    publish: async () => {},
    ...extra,
  };
  return { c, writes };
}
const w = (value: unknown, ga = "1/1/1") => ({ action: "write" as const, ga, value, dpt: "1.001" });

describe("sun position", () => {
  test("noon in Berlin: south, high in summer, low in winter", () => {
    const summer = sunPosition(new Date("2026-06-21T11:10:00Z"), berlin);
    expect(summer.azimuth).toBeGreaterThan(170);
    expect(summer.azimuth).toBeLessThan(190);
    expect(summer.elevation).toBeGreaterThan(58);
    expect(sunPosition(new Date("2026-12-21T11:10:00Z"), berlin).elevation).toBeLessThan(16);
  });
  test("sunMatches: azimuth ranges (also across north) and elevation", () => {
    expect(sunMatches({ azimuth: [90, 200] }, { azimuth: 150, elevation: 20 })).toBe(true);
    expect(sunMatches({ azimuth: [90, 200] }, { azimuth: 250, elevation: 20 })).toBe(false);
    expect(sunMatches({ azimuth: [300, 30] }, { azimuth: 10, elevation: 5 })).toBe(true);
    expect(sunMatches({ azimuth: [300, 30] }, { azimuth: 200, elevation: 5 })).toBe(false);
    expect(sunMatches({ elevation: { above: 10, below: 40 } }, { azimuth: 0, elevation: 25 })).toBe(true);
    expect(sunMatches({ elevation: { above: 10 } }, { azimuth: 0, elevation: 5 })).toBe(false);
  });
  test("sun trigger: baseline, then enter and leave as the sun moves; if.sun", async () => {
    const { c, writes } = ctx();
    const rules: Rule[] = [
      { name: "shade", when: { type: "sun", azimuth: [150, 260], elevation: { above: 20 } }, then: [w(true)] },
      { name: "open", when: { type: "sun", azimuth: [150, 260], elevation: { above: 20 }, event: "leave" }, then: [w(false)] },
    ];
    const e = new RuleEngine(rules, c, berlin);
    for (const hhmm of ["06:00", "09:00", "12:00", "15:00", "19:00"]) await e.onTick(new Date(`2026-06-21T${hhmm}:00+02:00`));
    expect(writes).toEqual([["1/1/1", true], ["1/1/1", false]]);
    const why = conditionFailure({ sun: { elevation: { above: 0 } } }, new Date("2026-06-21T23:00:00+02:00"), berlin);
    expect(why).toMatch(/^sun at azimuth .*elevation -/);
  });
});

describe("repeat action", () => {
  test("runs then n times, every apart; a dry run reports the first round", async () => {
    const { c, writes } = ctx();
    const t0 = Date.now();
    await runAction({ action: "repeat", times: 3, every: "20ms", then: [w(true), w(false)] }, c);
    expect(writes).toEqual([["1/1/1", true], ["1/1/1", false], ["1/1/1", true], ["1/1/1", false], ["1/1/1", true], ["1/1/1", false]]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(35);
    const dry = ctx({ dryRun: true });
    expect(await runAction({ action: "repeat", times: 3, then: [w(true), { action: "delay", for: "1ms" }, w(false)] }, dry.c)).toBe(
      "dry run: repeat 3x: write house 1/1/1 = true; write house 1/1/1 = false",
    );
    expect(dry.writes).toEqual([]);
  });
  test("a canceled run stops between rounds", async () => {
    const { c, writes } = ctx();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    await expect(runAction({ action: "repeat", times: 10, every: "20ms", then: [w(true)] }, c, undefined, ac.signal)).rejects.toThrow("canceled");
    expect(writes.length).toBeLessThan(5);
  });
});

describe("weather extras", () => {
  test("thunderstorm fields from weather codes", () => {
    const v = parseOpenMeteo({
      current: { time: "2026-07-01T14:10", weather_code: 95 },
      hourly: { time: ["2026-07-01T14:00", "2026-07-01T15:00"], weather_code: [95, 3] },
      daily: { weather_code: [99, 61] },
    });
    expect(v).toMatchObject({ thunderstorm: 1, "nextHour.thunderstorm": 0, "today.thunderstorm": 1, "tomorrow.thunderstorm": 0 });
  });
  test("air quality and pollen", () => {
    expect(parseAirQuality({ current: { pm2_5: 21.3, european_aqi: 49, birch_pollen: 120.5, grass_pollen: null, uv_index: 3.4 } })).toEqual({ "air.pm25": 21.3, "air.aqi": 49, "air.uv": 3.4, "pollen.birch": 120.5 });
  });
});

describe("renewables", () => {
  const t0 = new Date(2026, 11, 7).getTime() / 1000;
  const signal = { unix_seconds: Array.from({ length: 8 }, (_, i) => t0 + i * 3600), share: [20, 30, 70, 80, 75, 40, 30, 20], signal: [0, 0, 2, 2, 2, 1, 0, 0] };
  test("parseSignal: share per slot", () => {
    expect(parseSignal(signal).map((s) => s.price)).toEqual([20, 30, 70, 80, 75, 40, 30, 20]);
  });
  test("greenest block and above/below, if.renewable", async () => {
    const slots = parseSignal(signal);
    const { c, writes } = ctx({ renewables: () => slots });
    const e = new RuleEngine(
      [
        { name: "green", when: { type: "renewable", greenest: "2h", within: ["00:00", "08:00"] }, then: [w(true)] },
        { name: "high", when: { type: "renewable", above: 60 }, then: [w(true, "1/1/2")] },
        { name: "check", when: { type: "schedule", at: "03:30" }, if: { renewable: { above: 75 } }, then: [w(true, "1/1/3")] },
      ],
      c,
    );
    for (let m = 0; m < 8 * 60; m++) await e.onTick(new Date(t0 * 1000 + m * 60_000));
    expect(writes).toEqual([["1/1/2", true], ["1/1/1", true], ["1/1/3", true]]); // 02:00 above 60, 03:00 greenest (80+75), 03:30 80 %
  });
});

describe("space", () => {
  test("Kp and ISS geometry", () => {
    expect(parseKp([{ estimated_kp: 2 }, { estimated_kp: 6.33 }])).toBe(6.33);
    expect(parseKp([])).toBeUndefined();
    expect(Math.round(elevationDeg(0, 420))).toBe(90); // straight overhead
    expect(elevationDeg(3000, 420)).toBeLessThan(0); // below the horizon
    const night = new Date("2026-12-07T19:00:00+01:00");
    const over = parseIss({ latitude: 52.6, longitude: 13.5, altitude: 420, visibility: "daylight" }, berlin, night);
    expect(over).toMatchObject({ "iss.sunlit": 1, "iss.visible": 1 });
    expect(over["iss.elevation"]).toBeGreaterThan(80);
    expect(parseIss({ latitude: 52.6, longitude: 13.5, altitude: 420, visibility: "eclipsed" }, berlin, night)["iss.visible"]).toBe(0);
    expect(parseIss({ latitude: 52.6, longitude: 13.5, altitude: 420, visibility: "daylight" }, berlin, new Date("2026-06-21T12:00:00+02:00"))["iss.visible"]).toBe(0); // our sky is bright
  });
  test("space trigger and if.space", async () => {
    const { c, writes } = ctx({ space: (f) => ({ kp: 6 })[f] });
    const e = new RuleEngine(
      [
        { name: "aurora", when: { type: "space", field: "kp", above: 5 }, then: [w(true)] },
        { name: "s", when: { type: "schedule", at: "22:00" }, if: { space: [{ field: "kp", above: 5 }] }, then: [w(true, "1/1/2")] },
      ],
      c,
    );
    await e.onSpace({ kp: 2 });
    await e.onSpace({ kp: 6.3 });
    await e.onTick(new Date(2026, 11, 7, 22, 0));
    expect(writes).toEqual([["1/1/1", true], ["1/1/2", true]]);
  });
});

describe("earthquakes", () => {
  const feed = {
    features: [
      { id: "us1", properties: { mag: 5.84, place: "40 km S of Somewhere", time: 1796517125028, url: "https://earthquake.usgs.gov/x" }, geometry: { coordinates: [13.4, 51.6, 10.2] } },
      { id: "ak2", properties: { mag: 1.9, place: "Alaska", time: 1796517000000 }, geometry: { coordinates: [-155.5, 57.2, 16.7] } },
    ],
  };
  test("parseQuakes: magnitude, distance, newest first", () => {
    const q = parseQuakes(feed, berlin);
    expect(q[0]).toMatchObject({ id: "us1", magnitude: 5.8, depth: 10, distance: 102 });
    expect(q[1]!.distance).toBeGreaterThan(7000);
  });
  test("first list is the baseline; new quakes fire rules by magnitude and distance", async () => {
    const { c, writes } = ctx();
    const e = new RuleEngine([{ name: "near", when: { type: "earthquake", magnitude: 4, within: "300km" }, then: [w(true)] }], c);
    const q = (id: string, magnitude: number, distance: number): Quake => ({ id, magnitude, distance, time: "" });
    await e.onQuakes([q("a", 6, 50)]); // baseline
    await e.onQuakes([q("a", 6, 50), q("b", 3, 50), q("c", 5, 900), q("d", 4.5, 120)]);
    await e.onQuakes([q("d", 4.5, 120)]);
    expect(writes).toEqual([["1/1/1", true]]);
    expect(e.trace.list("near").near![0]!.trigger).toBe("earthquake M4.5 120 km away (?)");
  });
});

describe("warnings", () => {
  test("parsers: NWS, Bright Sky (DWD), NINA, Meteoalarm", () => {
    expect(parseNws({ features: [{ properties: { id: "urn:1", status: "Actual", messageType: "Alert", severity: "Extreme", event: "Tornado Warning", headline: "Tornado Warning issued", onset: "a", ends: "2026-12-06T01:15:00Z" } }, { properties: { id: "urn:2", status: "Test" } }] })).toEqual([
      { id: "urn:1", source: "nws", event: "Tornado Warning", severity: "extreme", headline: "Tornado Warning issued", onset: "a", expires: "2026-12-06T01:15:00Z" },
    ]);
    expect(parseBrightSky({ alerts: [{ id: 3, alert_id: "x", severity: "minor", event_en: "frost", headline_en: "Official WARNING of FROST", onset: "o", expires: "e" }] })[0]).toEqual({
      id: "dwd-x", source: "dwd", event: "frost", severity: "minor", headline: "Official WARNING of FROST", onset: "o", expires: "e",
    });
    expect(parseNina([{ id: "kat.1", payload: { data: { headline: "Warnung Großbrand", provider: "KATWARN", severity: "Severe", msgType: "Alert", valid: true } }, i18nTitle: { de: "Warnung Großbrand" }, sent: "s" }])[0]).toMatchObject({
      id: "kat.1", source: "nina", severity: "severe", headline: "Warnung Großbrand", event: "KATWARN",
    });
    const ma = { warnings: [{ uuid: "u", alert: { identifier: "m1", info: [{ language: "de-DE", event: "GLÄTTE", severity: "Moderate", headline: "Glätte", area: [{ areaDesc: "Stadt Jena", geocode: [{ value: "DE417" }] }] }, { language: "en-GB", event: "ICE", severity: "Moderate", headline: "Ice" }] } }] };
    expect(parseMeteoalarm(ma, "jena")[0]).toMatchObject({ id: "m1", event: "ICE", severity: "moderate" });
    expect(parseMeteoalarm(ma, "DE417")).toHaveLength(1);
    expect(parseMeteoalarm(ma, "Weimar")).toEqual([]);
  });

  const warn = (id: string, severity: Warning["severity"], event = "Thunderstorm"): Warning => ({ id, source: "dwd", event, severity, headline: `${event} warning` });
  test("start per new matching warning, end when the last one is over; if.warning", async () => {
    const list: Warning[] = [];
    const { c, writes } = ctx({ warnings: () => list });
    const e = new RuleEngine(
      [
        { name: "storm", when: { type: "warning", severity: "severe", match: "thunder" }, then: [w(true)] },
        { name: "over", when: { type: "warning", severity: "severe", match: "thunder", event: "end" }, then: [w(false)] },
        { name: "s", when: { type: "schedule", at: "10:00" }, if: { warning: { severity: "moderate" } }, then: [w(true, "1/1/2")] },
      ],
      c,
    );
    await e.onWarnings([]); // baseline
    await e.onWarnings([warn("a", "moderate"), warn("b", "minor", "Frost")]); // not severe
    await e.onWarnings([warn("a", "moderate"), warn("c", "severe")]);
    await e.onWarnings([warn("c", "severe"), warn("d", "extreme")]);
    await e.onWarnings([warn("a", "moderate")]);
    list.push(warn("a", "moderate"));
    await e.onTick(new Date(2026, 11, 7, 10, 0));
    expect(writes).toEqual([["1/1/1", true], ["1/1/1", true], ["1/1/1", false], ["1/1/2", true]]);
  });

  test("feed: expired warnings dropped, a failing source keeps its last list", async () => {
    let now = Date.parse("2026-12-07T12:00:00Z");
    let fail = false;
    const lists: Warning[][] = [];
    const f = new WarningFeed({ sources: [{ source: "dwd" }] }, berlin, (l) => lists.push(l), {
      fetch: async () => {
        if (fail) throw new Error("timeout");
        return { alerts: [{ id: 1, severity: "severe", event_en: "storm", headline_en: "Storm", expires: "2026-12-07T13:00:00Z" }] };
      },
      now: () => now,
    });
    await f.refresh();
    fail = true;
    await f.refresh();
    expect(lists.map((l) => l.length)).toEqual([1, 1]);
    now = Date.parse("2026-12-07T14:00:00Z");
    expect(f.warnings).toEqual([]);
    expect(f.status().errors).toEqual(["dwd: timeout"]);
  });
});

describe("validation", () => {
  const base = (extra: Partial<Config>, rules: unknown[] = []) => ({ knxInterfaces: [{ name: "house", host: "10.0.0.1" }], location: berlin, rules, ...extra }) as Config;
  const rule = (when: object, then: unknown[] = [{ action: "log", message: "x" }], iff?: object) => ({ name: "r", when, ...(iff && { if: iff }), then });
  test("new feeds", () => {
    expect(() => validate(base({ renewables: { country: "de" }, space: {}, earthquakes: {}, warnings: { sources: [{ source: "dwd" }, { source: "nina", region: "091620000000" }, { source: "meteoalarm", country: "austria", area: "Wien" }, { source: "nws" }] } }))).not.toThrow();
    expect(() => validate(base({ renewables: { country: "deu" } }))).toThrow(/two-letter/);
    expect(() => validate(base({ warnings: { sources: [{ source: "nina", region: "09162" }] } }))).toThrow(/12-digit ARS/);
    expect(() => validate(base({ warnings: { sources: [{ source: "meteoalarm", country: "germany" }] } }))).toThrow(/meteoalarm needs area/);
    expect(() => validate(base({ warnings: { sources: [] } }))).toThrow(/at least one source/);
    expect(() => validate({ ...base({ space: {} }), location: undefined })).toThrow(/space needs location/);
    expect(() => validate(base({ space: { every: "1s" } }))).toThrow(/at least 10s/);
  });
  test("new triggers, conditions and the repeat action", () => {
    const all = { renewables: { country: "de" }, space: {}, earthquakes: {}, warnings: { sources: [{ source: "dwd" as const }] }, weather: { air: true } };
    expect(() =>
      validate(base(all, [
        rule({ type: "sun", azimuth: [300, 30], elevation: { above: 5 }, event: "leave" }, undefined, { sun: { elevation: { below: 0 } } }),
        rule({ type: "renewable", greenest: "3h", within: ["09:00", "17:00"] }, undefined, { renewable: { above: 50 } }),
        rule({ type: "space", field: "iss.visible", value: 1 }, undefined, { space: [{ field: "kp", below: 3 }] }),
        rule({ type: "earthquake", magnitude: 4.5, within: "500km" }),
        rule({ type: "warning", severity: "severe", match: "storm", source: "dwd", event: "end" }, undefined, { warning: { severity: "extreme" } }),
        rule({ type: "weather", field: "pollen.birch", above: 50 }, [{ action: "repeat", times: 3, every: "400ms", then: [{ action: "log", message: "x" }] }]),
      ])),
    ).not.toThrow();
    expect(() => validate(base(all, [rule({ type: "sun" })]))).toThrow(/sun needs azimuth and\/or elevation/);
    expect(() => validate(base(all, [rule({ type: "sun", azimuth: [0, 400] })]))).toThrow(/compass degrees/);
    expect(() => validate(base(all, [rule({ type: "renewable", greenest: "2h", above: 50 })]))).toThrow(/greenest .* or below\/above/);
    expect(() => validate(base(all, [rule({ type: "space", field: "iss.speed", above: 1 })]))).toThrow(/unknown space field/);
    expect(() => validate(base({ weather: {} }, [rule({ type: "weather", field: "air.pm25", above: 1 })]))).toThrow(/needs weather.air: true/);
    expect(() => validate(base(all, [rule({ type: "earthquake", magnitude: 12 })]))).toThrow(/magnitude must be a number 0-10/);
    expect(() => validate(base(all, [rule({ type: "warning", severity: "huge" })]))).toThrow(/severity must be one of/);
    expect(() => validate(base(all, [rule({ type: "warning", source: "nws" })]))).toThrow(/not in warnings.sources/);
    expect(() => validate(base(all, [rule({ type: "schedule", at: "10:00" }, [{ action: "repeat", times: 0, then: [] }])]))).toThrow(/times must be an integer 1-100/);
    expect(() => validate(base({}, [rule({ type: "schedule", at: "10:00" }, [{ action: "repeat", times: 2, then: [{ action: "write", ga: "9/9/9", value: 1 }] }])]))).toThrow(/write to 9\/9\/9 needs a dpt/);
  });
});
