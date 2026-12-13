import { describe, expect, test } from "bun:test";
import { AircraftFeed, distanceM, parseAircraft, parseDistance, type Aircraft } from "./aircraft";
import { RuleEngine } from "../core/engine";
import { validate, type Config, type Rule } from "../core/config";
import type { ActionContext } from "../core/actions";

const pad = { latitude: 52.52, longitude: 13.405 };
/** A point `m` meters north of the pad. */
const north = (m: number) => ({ lat: pad.latitude + m / 111_195, lon: pad.longitude });

describe("geometry and units", () => {
  test("distanceM", () => {
    expect(Math.round(distanceM(pad, { latitude: north(100).lat, longitude: pad.longitude }))).toBe(100);
    const munich = { latitude: 48.137, longitude: 11.575 };
    expect(Math.round(distanceM(pad, munich) / 1000)).toBe(504);
  });
  test("parseDistance", () => {
    expect(parseDistance("100m")).toBe(100);
    expect(parseDistance("1.5km")).toBe(1500);
    expect(parseDistance("100")).toBeNull();
    expect(parseDistance(100)).toBeNull();
  });
});

describe("parseAircraft", () => {
  test("readsb / tar1090 aircraft.json", () => {
    const list = parseAircraft(
      {
        now: 1,
        aircraft: [
          { hex: "3C6444", flight: "DLH4AB  ", ...north(1000), alt_baro: 3000, alt_geom: 3100, seen_pos: 0.4 },
          { hex: "a1b2c3", ...north(50), alt_baro: "ground", seen: 2 },
          { hex: "abcdef", flight: "NOPOS" }, // no position: skipped
        ],
      },
      pad,
    );
    expect(list).toEqual([
      { hex: "3c6444", flight: "DLH4AB", lat: north(1000).lat, lon: pad.longitude, altitude: 945, distance: 1000, seenPos: 0.4 },
      { hex: "a1b2c3", flight: undefined, lat: north(50).lat, lon: pad.longitude, altitude: 0, distance: 50, seenPos: 2 },
    ]);
  });
  test("adsb.lol (ac) and OpenSky (states)", () => {
    expect(parseAircraft({ ac: [{ hex: "3c6444", ...north(10), alt_geom: 100 }] }, pad)[0]!.altitude).toBe(30);
    const os = parseAircraft({ time: 1000, states: [["3c6444", "DLH4AB ", "Germany", 990, 999, pad.longitude, north(200).lat, 1500, false, 200, 90, 0, null, 1550, "1000", false, 0]] }, pad, 1000);
    expect(os).toEqual([{ hex: "3c6444", flight: "DLH4AB", lat: north(200).lat, lon: pad.longitude, altitude: 1550, distance: 200, seenPos: 10 }]);
  });
});

describe("AircraftFeed", () => {
  test("drops stale positions, sorts by distance; a dead receiver empties the list once after lostAfter", async () => {
    let now = 0;
    let fail = false;
    const updates: Aircraft[][] = [];
    const f = new AircraftFeed({ url: "http://rx/data/aircraft.json", lostAfter: "30s" }, pad, (l) => updates.push(l), {
      fetch: async () => {
        if (fail) throw new Error("ECONNREFUSED");
        return { aircraft: [{ hex: "aaaaaa", ...north(500), seen_pos: 1 }, { hex: "bbbbbb", ...north(100), seen_pos: 2 }, { hex: "cccccc", ...north(10), seen_pos: 45 }] };
      },
      now: () => now,
    });
    await f.refresh();
    expect(updates[0]!.map((a) => a.hex)).toEqual(["bbbbbb", "aaaaaa"]);
    fail = true;
    now = 10_000;
    await f.refresh();
    expect(updates.length).toBe(1);
    now = 31_000;
    await f.refresh();
    await f.refresh();
    expect(updates.map((u) => u.length)).toEqual([2, 0]);
    expect(f.status()).toMatchObject({ count: 0, error: "ECONNREFUSED" });
  });
});

function engine(rules: Rule[]) {
  const writes: unknown[] = [];
  const ctx: ActionContext = {
    defaultInterface: "house",
    write: async (_i, ga, value) => void writes.push([ga, value]),
    read: async () => {},
    waitFor: async () => null,
    publish: async () => {},
  };
  return { e: new RuleEngine(rules, ctx), writes };
}
const ac = (hex: string, m: number, altitude?: number, flight?: string): Aircraft => ({ hex, flight, ...north(m), altitude, distance: m, seenPos: 0 });
const light = (value: boolean) => [{ action: "write" as const, ga: "9/1/1", value, dpt: "1.001" }];

describe("aircraft rules", () => {
  test("drone landing: enter at 100 m, leave beyond 150 m (hysteresis), other aircraft ignored", async () => {
    const { e, writes } = engine([
      { name: "on", when: { type: "aircraft", hex: "A1B2C3", within: "100m" }, then: light(true) },
      { name: "off", when: { type: "aircraft", hex: "a1b2c3", within: "150m", event: "leave" }, then: light(false) },
    ]);
    await e.onAircraft([ac("a1b2c3", 400)]); // baseline
    await e.onAircraft([ac("ffffff", 20), ac("a1b2c3", 300)]);
    await e.onAircraft([ac("a1b2c3", 90)]);
    await e.onAircraft([ac("a1b2c3", 120)]); // between the radii: nothing
    await e.onAircraft([ac("a1b2c3", 95)]); // back within 100 m: "on" fires again ("off" never saw it leave 150 m)
    await e.onAircraft([]); // lost
    expect(writes).toEqual([["9/1/1", true], ["9/1/1", true], ["9/1/1", false]]);
    const t = e.trace.list("off").off!.at(-1)!;
    expect(t.trigger).toBe("aircraft a1b2c3 leave 95 m");
  });

  test("already inside at start is the baseline; below and callsign filter", async () => {
    const { e, writes } = engine([
      { name: "low", when: { type: "aircraft", within: "2km", below: "300m" }, then: light(true) },
      { name: "dlh", when: { type: "aircraft", callsign: "dlh4ab", within: "5km" }, then: light(false) },
    ]);
    await e.onAircraft([ac("111111", 1000, 250)]);
    expect(writes).toEqual([]);
    expect(e.trace.list("low").low![0]!.result).toMatch(/^baseline: 111111 already within 2km/);
    await e.onAircraft([ac("111111", 3000, 250)]);
    await e.onAircraft([ac("222222", 1500, 900), ac("333333", 4000, 900, "DLH4AB")]); // too high for "low"
    await e.onAircraft([ac("444444", 1800)]); // no altitude: doesn't count for below
    expect(writes).toEqual([["9/1/1", false]]);
  });
});

describe("validation", () => {
  const base = (extra: Partial<Config>, rules: unknown[] = []) => ({ knxInterfaces: [{ name: "house", host: "10.0.0.1" }], rules, ...extra }) as Config;
  const air = { aircraft: { url: "http://192.168.1.30/tar1090/data/aircraft.json", center: pad } };
  const rule = (when: object) => ({ name: "r", when, then: [{ action: "log", message: "x" }] });
  test("aircraft config", () => {
    expect(() => validate(base(air))).not.toThrow();
    expect(() => validate(base({ aircraft: { url: "http://x/a.json" } }))).toThrow(/needs a center/);
    expect(() => validate(base({ location: pad, aircraft: { url: "http://x/a.json", every: "500ms" } }))).toThrow(/at least 1s/);
    expect(() => validate(base({ location: pad, aircraft: { url: "rx/a.json" } }))).toThrow(/aircraft.url/);
  });
  test("aircraft trigger", () => {
    expect(() => validate(base(air, [rule({ type: "aircraft", hex: "a1b2c3", within: "100m", below: "120m", event: "leave" })]))).not.toThrow();
    expect(() => validate(base(air, [rule({ type: "aircraft", within: "100" })]))).toThrow(/within must be a distance/);
    expect(() => validate(base(air, [rule({ type: "aircraft", within: "1km", hex: "xyz" })]))).toThrow(/6 hex digits/);
    expect(() => validate(base(air, [rule({ type: "aircraft", within: "1km", event: "near" })]))).toThrow(/enter or leave/);
    expect(() => validate(base({}, [rule({ type: "aircraft", within: "1km" })]))).toThrow(/needs the top-level "aircraft"/);
  });
});
