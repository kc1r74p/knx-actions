import { describe, expect, test } from "bun:test";
import { DepartureFeed, departuresUrl, departureValues, nextDeparture, parseHafas, parseMotis, type Departure } from "./departures";
import { RuleEngine } from "../core/engine";
import { validate, type Config, type Rule } from "../core/config";
import type { ActionContext } from "../core/actions";

// trimmed real answers: Transitous (MOTIS) /api/v5/stoptimes and v6.vbb.transport.rest /stops/:id/departures
const motis = (stopTimes: object[]) => ({ stopTimes, previousPageCursor: "x", nextPageCursor: "y" });
const st = (o: { line: string; to: string; planned: string; real?: string; rt?: boolean; cancelled?: boolean; track?: string; pickup?: string }) => ({
  place: {
    name: "S+U Berlin Hauptbahnhof",
    scheduledDeparture: o.planned,
    departure: o.real ?? o.planned,
    ...(o.track && { track: o.track, scheduledTrack: o.track }),
    pickupType: o.pickup ?? "NORMAL",
    cancelled: false,
  },
  mode: "BUS",
  realTime: o.rt ?? false,
  headsign: o.to,
  tripTo: { name: o.to },
  routeShortName: o.line,
  displayName: o.line,
  cancelled: o.cancelled ?? false,
  tripCancelled: false,
});
const hafas = {
  departures: [
    {
      tripId: "1|26306|0|86|11122026",
      stop: { type: "stop", id: "300258007", name: "S+U Berlin Hauptbahnhof" },
      when: "2026-12-12T00:01:00+01:00",
      plannedWhen: "2026-12-11T23:51:00+01:00",
      delay: 600,
      platform: "7",
      plannedPlatform: "7",
      prognosisType: "prognosed",
      direction: "Köln, Hauptbahnhof",
      line: { type: "line", id: "ice-1540", fahrtNr: "1540", name: "ICE 1540", product: "express" },
    },
    { tripId: "2", when: null, plannedWhen: "2026-12-11T23:55:00+01:00", delay: null, platform: null, plannedPlatform: "3", direction: "Spandau", line: { name: "S5" }, cancelled: true },
  ],
  realtimeDataUpdatedAt: 1796680000,
};

describe("departure parsers", () => {
  test("MOTIS: real-time delay, line, headsign, track; arrivals at the end of the line skipped", () => {
    const list = parseMotis(
      motis([
        st({ line: "M41", to: "Sonnenallee", planned: "2026-12-11T23:00:00Z", real: "2026-12-11T23:04:00Z", rt: true, track: "Pos. 1" }),
        st({ line: "M85", to: "Hauptbahnhof", planned: "2026-12-11T23:02:00Z", pickup: "NOT_ALLOWED" }),
        st({ line: "S5", to: "Spandau", planned: "2026-12-11T23:05:00Z", real: "2026-12-11T23:09:00Z", rt: false }),
      ]),
    );
    expect(list).toEqual([
      { line: "M41", direction: "Sonnenallee", planned: Date.parse("2026-12-11T23:00:00Z"), when: Date.parse("2026-12-11T23:04:00Z"), delay: 4, realtime: true, cancelled: false, platform: "Pos. 1" },
      // no real-time data: the planned time counts, even if "departure" differs
      { line: "S5", direction: "Spandau", planned: Date.parse("2026-12-11T23:05:00Z"), when: Date.parse("2026-12-11T23:05:00Z"), delay: 0, realtime: false, cancelled: false },
    ]);
    expect(() => parseMotis({ error: "unknown stop" })).toThrow(/unknown stop/);
  });

  test("HAFAS: delay in seconds, canceled without a time, planned platform", () => {
    const [ice, s5] = parseHafas(hafas);
    expect(ice).toEqual({ line: "ICE 1540", direction: "Köln, Hauptbahnhof", planned: Date.parse("2026-12-11T22:51:00Z"), when: Date.parse("2026-12-11T23:01:00Z"), delay: 10, realtime: true, cancelled: false, platform: "7" });
    expect(s5).toMatchObject({ line: "S5", cancelled: true, delay: 0, platform: "3", when: Date.parse("2026-12-11T22:55:00Z") });
    expect(parseHafas(hafas.departures).length).toBe(2); // older versions answer with the bare list
  });

  test("URLs per provider", () => {
    expect(departuresUrl({ stops: {} }, "de:11000:900003201")).toBe("https://api.transitous.org/api/v5/stoptimes?stopId=de%3A11000%3A900003201&n=50");
    expect(departuresUrl({ provider: "hafas", url: "https://v6.vbb.transport.rest/", stops: {} }, "900003201")).toBe(
      "https://v6.vbb.transport.rest/stops/900003201/departures?duration=120&results=50&remarks=false",
    );
  });
});

describe("next departure", () => {
  const at = (hhmm: string) => Date.parse(`2026-12-11T${hhmm}:00Z`);
  const d = (line: string, direction: string, planned: string, delay = 0, cancelled = false): Departure => ({
    line, direction, planned: at(planned), when: at(planned) + delay * 60_000, delay, realtime: true, cancelled,
  });
  const list = [d("S5", "Spandau", "07:02"), d("S 5", "Strausberg Nord", "07:04"), d("S5", "Spandau", "07:12", 6), d("RE1", "Magdeburg", "07:15", 0, true)];

  test("line (spaces ignored, case-insensitive), direction text, walking time", () => {
    expect(nextDeparture(list, { stop: "x", line: "s5" }, at("07:00"))!.direction).toBe("Spandau");
    expect(nextDeparture(list, { stop: "x", line: "S5", direction: "strausberg" }, at("07:00"))!.planned).toBe(at("07:04"));
    expect(nextDeparture(list, { stop: "x", line: "S5", direction: "Spandau", walk: "5m" }, at("07:00"))!.planned).toBe(at("07:12"));
    expect(nextDeparture(list, { stop: "x", line: "RE1" }, at("07:00"))!.cancelled).toBe(true); // canceled ones count
    expect(nextDeparture(list, { stop: "x", line: "U2" }, at("07:00"))).toBeUndefined();
  });

  test("values: delay, minutes until it leaves, local times", () => {
    const v = departureValues(d("S5", "Spandau", "07:12", 6), at("07:00"));
    expect(v).toMatchObject({ delay: 6, cancelled: false, in: 18, line: "S5", direction: "Spandau", realtime: true });
    expect(typeof v.departs).toBe("string");
  });
});

describe("departure feed and trigger", () => {
  test("one request per stop id; delay above fires once per late train; placeholders", async () => {
    const out: unknown[] = [];
    const urls: string[] = [];
    const ctx: ActionContext = { defaultInterface: "h", write: async (_i, _g, v) => void out.push(v), read: async () => {}, waitFor: async () => null, publish: async () => {} };
    const rules: Rule[] = [
      { name: "late", when: { type: "departure", stop: "work", above: 5 }, then: [{ action: "write", ga: "0/0/1", value: "{{line}} to {{direction}} +{{value}} min", dpt: "16.001" }] },
    ];
    const e = new RuleEngine(rules, ctx);
    const delays = [0, 7, 8, 2];
    let now = Date.parse("2026-12-11T06:50:00Z");
    const feed = new DepartureFeed(
      { stops: { work: { stop: "S1", line: "S5", direction: "Spandau" }, home: { stop: "S1", line: "RE1" } } },
      (w, v) => void e.onSource("departure", w, v),
      {
        fetch: async (url) => {
          urls.push(url);
          const delay = delays.shift()!;
          return motis([
            st({ line: "S5", to: "Spandau", planned: "2026-12-11T07:12:00Z", real: new Date(Date.parse("2026-12-11T07:12:00Z") + delay * 60_000).toISOString(), rt: true }),
            st({ line: "RE1", to: "Magdeburg", planned: "2026-12-11T07:20:00Z" }),
          ]);
        },
        now: () => (now += 60_000),
      },
    );
    for (let i = 0; i < 4; i++) await feed.refresh();
    await Bun.sleep(1);
    expect(urls.length).toBe(4); // two watches, one stop: one request per refresh
    expect(out).toEqual(["S5 to Spandau +7 min"]);
    expect(feed.status().home).toMatchObject({ line: "RE1", delay: 0 });
  });

  test("validation", () => {
    const departures = { stops: { work: { stop: "de:11000:900003201", line: "S5", walk: "5m" } } };
    const cfg = (rule: object, d: object = departures) => ({ knxInterfaces: [], departures: d, rules: [{ name: "r", then: [], ...rule }] }) as unknown as Config;
    expect(() => validate(cfg({ when: { type: "departure", stop: "work", above: 5, for: "4m" } }))).not.toThrow();
    expect(() => validate(cfg({ when: { type: "departure", stop: "work", field: "cancelled", value: true } }))).not.toThrow();
    expect(() => validate(cfg({ when: { type: "departure", stop: "home", above: 5 } }))).toThrow(/unknown stop "home"/);
    expect(() => validate(cfg({ when: { type: "departure", stop: "work", field: "late" } }))).toThrow(/field must be delay, cancelled, in/);
    expect(() => validate(cfg({ when: { type: "schedule", at: "07:00" } }, { ...departures, provider: "hafas" }))).toThrow(/url is required for provider hafas/);
    expect(() => validate(cfg({ when: { type: "schedule", at: "07:00" } }, { ...departures, every: "30s" }))).toThrow(/at least 1m/);
    expect(() => validate(cfg({ when: { type: "schedule", at: "07:00" } }, { stops: { work: { line: "S5" } } }))).toThrow(/stop must be the provider's stop id/);
  });
});
