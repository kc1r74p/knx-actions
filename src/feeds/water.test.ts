import { describe, expect, test } from "bun:test";
import { gaugeUrl, parseEa, parsePegelonline, parseUsgs, WaterFeed } from "./water";
import { RuleEngine } from "../core/engine";
import { conditionFailure } from "../operators/conditions";
import { validate, type Config } from "../core/config";
import type { ActionContext } from "../core/actions";

describe("water gauges", () => {
  test("parsers: cm, m and ft all end up in cm", () => {
    expect(parsePegelonline({ timestamp: "2026-01-02T10:00:00+01:00", value: 612, trend: 1 })).toEqual({ level: 612, trend: 1, at: "2026-01-02T09:00:00.000Z" });
    expect(parseEa({ items: [{ measure: "http://x/id/measures/1491TH-flow--Mean-15_min-m3_s", value: 50 }, { measure: "http://x/id/measures/1491TH-level-stage-i-15_min-mASD", value: 1.234, dateTime: "2026-01-02T10:00:00Z" }] }))
      .toEqual({ level: 123.4, at: "2026-01-02T10:00:00.000Z" });
    expect(parseUsgs({ value: { timeSeries: [{ values: [{ value: [{ value: "3.10", dateTime: "2026-01-02T05:00:00.000-05:00" }, { value: "3.20", dateTime: "2026-01-02T05:15:00.000-05:00" }] }] }] } }))
      .toEqual({ level: 97.5, at: "2026-01-02T10:15:00.000Z" });
    expect(() => parseUsgs({ value: { timeSeries: [] } })).toThrow(/no gage height/);
    expect(gaugeUrl({ source: "pegelonline", station: "KÖLN" })).toBe("https://www.pegelonline.wsv.de/webservices/rest-api/v2/stations/K%C3%96LN/W/currentmeasurement.json");
  });

  test("feed -> engine: fires when the level enters the range; if.water", async () => {
    const out: unknown[] = [];
    let feed: WaterFeed | undefined;
    const ctx: ActionContext = {
      defaultInterface: "h", write: async (_i, _g, v) => void out.push(v), read: async () => {}, waitFor: async () => null, publish: async () => {},
      source: (_k, n, f) => feed?.readings.get(n)?.[f as "level"],
    };
    const e = new RuleEngine([{ name: "flood", when: { type: "water", gauge: "rhine", above: 700 }, then: [{ action: "write", ga: "0/0/1", value: "{{name}} {{value}} cm", dpt: "16.001" }] }], ctx);
    const levels = [650, 690, 720, 730, 680, 710];
    feed = new WaterFeed({ gauges: { rhine: { source: "pegelonline", station: "KÖLN" } } }, (g, v) => void e.onSource("water", g, v), { fetch: async () => ({ value: levels.shift() }) });
    for (let i = 0; i < 6; i++) await feed.refresh();
    await Bun.sleep(1);
    expect(out).toEqual(["rhine 720 cm", "rhine 710 cm"]);
    expect(conditionFailure({ water: [{ gauge: "rhine", above: 800 }] }, new Date(), undefined, undefined, undefined, undefined, { source: ctx.source })).toBe("water rhine level is 710 (want > 800)");
  });

  test("validation", () => {
    const water = { gauges: { rhine: { source: "pegelonline", station: "KÖLN" } } };
    const cfg = (rule: object, w: object = water) => ({ knxInterfaces: [], water: w, rules: [{ name: "r", then: [], ...rule }] }) as unknown as Config;
    expect(() => validate(cfg({ when: { type: "water", gauge: "rhine", above: 700, for: "1h" }, if: { water: [{ gauge: "rhine", field: "trend", value: 1 }] } }))).not.toThrow();
    expect(() => validate(cfg({ when: { type: "water", gauge: "elbe", above: 700 } }))).toThrow(/unknown gauge "elbe"/);
    expect(() => validate(cfg({ when: { type: "schedule", at: "07:00" } }, { gauges: { x: { source: "noaa", station: "1" } } }))).toThrow(/pegelonline, ea or usgs/);
  });
});
