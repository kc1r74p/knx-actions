import { describe, expect, test } from "bun:test";
import { History } from "../core/history";
import { validate, type Config, type HeatingZoneConfig } from "../core/config";
import { RuleEngine } from "../core/engine";
import type { ActionContext } from "../core/actions";
import { Heating, type HeatingEvent } from "./heating";

const gas = { "1/1/1": { name: "Living temperature", dpt: "9.001" }, "1/1/2": { dpt: "9.001" } };
const day = (d: number, h: number, m = 0) => new Date(2026, 0, 5 + d, h, m); // 2026-01-05 is a Monday
const zone: HeatingZoneConfig = { room: { ga: "Living temperature" }, outdoor: { weather: "temperature" }, target: 21, at: "06:30", maxLead: "3h", perKelvin: "30m" };

/** A zone on an in-memory history store; `room`/`outdoor` record values at a given time. */
function setup(z: HeatingZoneConfig = zone, opts: { learning?: boolean; state?: unknown } = {}) {
  const h = new History(":memory:");
  const events: HeatingEvent[] = [];
  const heating = new Heating({ living: z }, gas, undefined, { history: h, state: () => opts.state, variable: () => undefined }, (ev) => void events.push(ev), opts.learning ?? true);
  return {
    h,
    heating,
    events,
    room: (v: number, at: Date) => h.record("ga:1/1/1", v, at.getTime()),
    outdoor: (v: number, at: Date) => h.record("weather:temperature", v, at.getTime()),
    tick: (at: Date) => heating.tick(at),
  };
}

describe("optimal start", () => {
  test("starts at the predicted time, learns from the heat-up, uses it the next day", () => {
    const s = setup();
    s.room(18, day(0, 2));
    s.outdoor(0, day(0, 2));
    expect(s.tick(day(0, 4))).toEqual([]); // 3 K x 30 min = 90 min: start 05:00
    expect(s.heating.status().living).toMatchObject({ phase: "waiting", lead: 90, perKelvin: 30, start: day(0, 5).toISOString(), learned: { runs: 0 } });
    expect(s.tick(day(0, 4, 59))).toEqual([]);
    const [start] = s.tick(day(0, 5));
    expect(start).toMatchObject({ kind: "heating", zone: "living", event: "start", lead: 90, room: 18, outdoor: 0, target: 21, at: day(0, 6, 30).toISOString() });
    expect(s.tick(day(0, 5, 1))).toEqual([]); // once
    s.room(19.5, day(0, 5, 30));
    s.room(20.85, day(0, 6, 15)); // within 0.2 K
    expect(s.tick(day(0, 6, 20))).toEqual([expect.objectContaining({ event: "reached", late: 0, heatedFor: 75 })]);
    // 75 min for 3 K = 25 min/K in the 0..5 °C band, saved in the store
    expect(s.h.getModel("heating:living")).toMatchObject({ runs: 1, bands: { "0": { rate: 25, n: 1 } } });
    expect(s.tick(day(0, 6, 25))).toEqual([]); // done until 06:30
    // next day: same temperatures, 3 K x 25 = 75 min
    s.room(18, day(0, 23));
    s.tick(day(1, 3));
    expect(s.heating.status().living).toMatchObject({ at: day(1, 6, 30).toISOString(), lead: 75, perKelvin: 25 });
    expect(s.tick(day(1, 5, 15))).toEqual([expect.objectContaining({ event: "start", lead: 75 })]);
  });

  test("late: at passed without reaching the target; reached later counts the minutes late", () => {
    const s = setup();
    s.room(18, day(0, 2));
    s.outdoor(-3, day(0, 2));
    s.tick(day(0, 5));
    s.room(20, day(0, 6));
    expect(s.tick(day(0, 6, 29))).toEqual([]);
    expect(s.tick(day(0, 6, 30))).toEqual([expect.objectContaining({ event: "late", room: 20 })]);
    s.room(21, day(0, 7));
    expect(s.tick(day(0, 7, 5))).toEqual([expect.objectContaining({ event: "reached", late: 30, heatedFor: 120 })]);
    expect(s.h.getModel("heating:living")).toMatchObject({ bands: { "-5": { rate: 40, n: 1 } } }); // 120 min / 3 K
  });

  test("never warm: gives up after maxLead past at, nothing learned", () => {
    const s = setup();
    s.room(18, day(0, 2));
    s.tick(day(0, 5));
    s.tick(day(0, 6, 30));
    s.tick(day(0, 9, 30));
    expect(s.heating.status().living).toMatchObject({ phase: "done" });
    expect(s.h.getModel("heating:living")).toBeUndefined();
    s.tick(day(0, 9, 31));
    expect(s.heating.status().living).toMatchObject({ at: day(1, 6, 30).toISOString(), phase: "waiting" });
  });

  test("unknown room temperature: start maxLead early; started after a restart inside the window: start now", () => {
    const s = setup();
    expect(s.tick(day(0, 3, 30))).toEqual([expect.objectContaining({ event: "start", lead: 180 })]);
    const t = setup();
    t.room(18, day(0, 2));
    expect(t.tick(day(0, 6))).toEqual([expect.objectContaining({ event: "start" })]); // should have been 05:00
  });

  test("dry run: events fire, nothing is learned", () => {
    const s = setup(zone, { learning: false });
    s.room(18, day(0, 2));
    s.tick(day(0, 5));
    s.room(21, day(0, 6));
    expect(s.tick(day(0, 6, 1))).toEqual([expect.objectContaining({ event: "reached" })]);
    expect(s.h.getModel("heating:living")).toBeUndefined();
  });

  test("target from a GA; unknown target waits", () => {
    const s = setup({ ...zone, target: { ga: "1/1/2" } });
    s.room(18, day(0, 2));
    expect(s.tick(day(0, 5))).toEqual([]);
    const t = setup({ ...zone, target: { ga: "1/1/2" } }, { state: 22 });
    t.room(18, day(0, 2));
    expect(t.tick(day(0, 4, 30))).toEqual([expect.objectContaining({ event: "start", target: 22, lead: 120 })]);
  });

  test("weekday filter and carry-over after a reload", () => {
    const s = setup({ ...zone, days: ["mon"] });
    s.room(18, day(0, 2));
    s.tick(day(0, 5));
    const again = new Heating({ living: { ...zone, days: ["mon"] } }, gas, undefined, { history: s.h, state: () => undefined, variable: () => undefined }, () => {});
    again.carryOver(s.heating);
    expect(again.tick(day(0, 5, 1))).toEqual([]); // already started
    s.room(21, day(0, 6));
    s.tick(day(0, 6, 1));
    s.tick(day(0, 6, 31));
    expect(s.heating.status().living).toMatchObject({ at: day(7, 6, 30).toISOString() }); // next Monday
  });

  test("engine: heating rules fire for their zone and event, with placeholders", async () => {
    const out: unknown[] = [];
    const ctx: ActionContext = { defaultInterface: "h", write: async (_i, _g, v) => void out.push(v), read: async () => {}, waitFor: async () => null, publish: async () => {} };
    const engine = new RuleEngine(
      [
        { name: "start", when: { type: "heating", zone: "living" }, then: [{ action: "write", ga: "1/1/2", value: "{{target}}" }] },
        { name: "late", when: { type: "heating", zone: "living", event: "late" }, then: [{ action: "write", ga: "1/1/3", value: "{{room}}" }] },
        { name: "other", when: { type: "heating", zone: "bath" }, then: [{ action: "write", ga: "1/1/4", value: 1 }] },
      ],
      ctx,
    );
    const ev: HeatingEvent = { kind: "heating", zone: "living", event: "start", at: "", start: "", lead: 60, perKelvin: 30, target: 21, room: 19 };
    await engine.onHeating(ev);
    await engine.onHeating({ ...ev, event: "late" });
    expect(out).toEqual([21, 19]);
  });

  test("validation", () => {
    const cfg = (heating: unknown, extra: object = {}, trigger: object = { type: "heating", zone: "living" }) =>
      ({
        interfaces: [{ name: "h", host: "10.0.0.1" }],
        groupAddresses: gas,
        location: { latitude: 52.5, longitude: 13.4 },
        weather: {},
        history: { record: [{ ga: "1/1/1" }, { weather: "temperature" }] },
        heating,
        rules: [{ name: "r", when: trigger, then: [] }],
        ...extra,
      }) as unknown as Config;
    expect(() => validate(cfg({ living: zone }))).not.toThrow();
    expect(() => validate(cfg({ living: { ...zone, target: { ga: "1/1/2" }, days: ["mon", "fri"], minLead: "15m", at: "sunrise-1h" } }))).not.toThrow();
    expect(() => validate(cfg({ living: zone }, { history: undefined }))).toThrow(/needs the top-level "history"/);
    expect(() => validate(cfg({ living: { ...zone, room: { ga: "1/1/2" } } }))).toThrow(/ga:1\/1\/2 is not recorded/);
    expect(() => validate(cfg({ living: { ...zone, room: undefined } }))).toThrow(/room is required/);
    expect(() => validate(cfg({ living: { ...zone, target: 50 } }))).toThrow(/between 5 and 35/);
    expect(() => validate(cfg({ living: { ...zone, target: { variable: "comfort" } } }))).toThrow(/needs the top-level "variables"/);
    expect(() => validate(cfg({ living: { ...zone, target: { ga: "1/1/9" } } }))).toThrow(/must be listed in groupAddresses/);
    expect(() => validate(cfg({ living: { ...zone, at: "soon" } }))).toThrow(/is not a time/);
    expect(() => validate(cfg({ living: { ...zone, days: ["monday"] } }))).toThrow(/days must be a list/);
    expect(() => validate(cfg({ living: { ...zone, maxLead: "1m" } }))).toThrow(/maxLead must be a duration/);
    expect(() => validate(cfg({ living: { ...zone, minLead: "4h" } }))).toThrow(/minLead must not be longer than maxLead/);
    expect(() => validate(cfg({ living: { ...zone, perKelvin: "x" } }))).toThrow(/perKelvin must be a duration/);
    expect(() => validate(cfg({ living: { ...zone, speed: 1 } }))).toThrow(/speed/);
    expect(() => validate(cfg({ living: zone }, {}, { type: "heating", zone: "bath" }))).toThrow(/unknown heating zone "bath"/);
    expect(() => validate(cfg({ living: zone }, {}, { type: "heating", zone: "living", event: "warm" }))).toThrow(/start, reached or late/);
    expect(() => validate(cfg(undefined))).toThrow(/needs the top-level "heating"/);
  });
});
