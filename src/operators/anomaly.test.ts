import { describe, expect, test } from "bun:test";
import { History } from "../core/history";
import { parseDuration, validate, type Config } from "../core/config";
import { RuleEngine } from "../core/engine";
import type { ActionContext } from "../core/actions";
import { metrics } from "../core/metrics";
import { conditionFailure } from "./conditions";
import { historyKey } from "./history";
import { averageOver, Baselines, isAnomalous, learnModel, robust, slotOf, type AnomalyReading, type AnomalySpec } from "./anomaly";

const M = 60_000;
const gas = { "4/1/1": { name: "House power", dpt: "14.056" }, "4/1/2": { dpt: "14.056" } };
/** Local midnight of Jan 1 (tests run in any time zone). */
const day = (d: number, h = 0, m = 0) => new Date(2026, 0, d, h, m).getTime();

/** A store in memory with a settable clock, filled with `days` days of a value every 10 minutes. */
function store(days: number, value: (t: Date) => number, firstDay = 1) {
  let now = day(firstDay);
  const h = new History(":memory:", () => now);
  for (let d = firstDay; d < firstDay + days; d++) for (let t = day(d); t < day(d + 1); t += 10 * M) h.record("ga:4/1/1", value(new Date(t)), t);
  return { h, at: (t: number) => (now = t) };
}

/** Usual power: 200 W at night, 1000 W 12:00-14:00, a little noise. */
const usual = (t: Date) => (t.getHours() >= 12 && t.getHours() < 14 ? 1000 : 200) + ((t.getMinutes() / 10) % 3) * 10 - 10;

describe("anomaly baseline", () => {
  test("robust spread ignores an outlier, falls back when most values are equal", () => {
    expect(robust([10, 11, 9, 10, 1000])).toEqual({ expected: 10, spread: 1.483 });
    const flat = robust([0, 0, 0, 0, 5]);
    expect(flat.expected).toBe(0);
    expect(flat.spread).toBeCloseTo(1.2533, 3); // mean deviation 1
    expect(robust([3, 3, 3]).spread).toBe(0);
  });

  test("time-weighted average of a step series", () => {
    const rows = [5, 15].map((v, i) => ({ t: i * 10, v, n: 1, lo: v, hi: v }));
    expect(averageOver(rows, 0, 20)).toBe(10);
    expect(averageOver(rows, 10, 20)).toBe(15);
    expect(averageOver(rows, -10, -1)).toBeUndefined();
    expect(averageOver(rows, -10, 0, { t: -20, v: 1, n: 1, lo: 1, hi: 1 })).toBe(1);
  });

  test("learns per hour of the day from previous days", () => {
    const { h } = store(14, usual);
    const today = new Date(day(15, 13));
    const model = learnModel(h.points("ga:4/1/1", day(1), day(15)), undefined, today, 14, 15 * M);
    expect(model["13"]).toMatchObject({ expected: 1000, days: 14 });
    expect(model["3"]!.expected).toBe(200);
    expect(model["3"]!.spread).toBeGreaterThan(0);
    expect(model["3"]!.spread).toBeLessThan(15);
    // only 3 days learned: the hour counts 3 days
    expect(learnModel(h.points("ga:4/1/1", day(12), day(15)), undefined, today, 3, 15 * M)["3"]!.days).toBe(3);
  });

  test("weekdays and weekends apart", () => {
    const weekend = (t: Date) => (t.getDay() === 0 || t.getDay() === 6 ? 800 : 200);
    const { h } = store(21, weekend);
    const model = learnModel(h.points("ga:4/1/1", day(1), day(22)), undefined, new Date(day(22)), 21, 60 * M, true);
    expect(model["weekday:10"]!.expected).toBe(200);
    expect(model["weekend:10"]!.expected).toBe(800);
    expect(model["weekend:10"]!.days).toBe(6);
    expect(slotOf(new Date(2026, 0, 3, 10), true)).toBe("weekend:10"); // a Saturday
  });

  test("reading: arms after enough days, above / below / factor / min", () => {
    const { h, at } = store(14, usual);
    const b = new Baselines(parseDuration);
    const now = new Date(day(15, 3, 30));
    at(now.getTime());
    h.record("ga:4/1/1", 900, day(15, 3)); // 900 W at 3 am
    const r = b.reading(h, "ga:4/1/1", {}, now)!;
    expect(r).toMatchObject({ value: 900, expected: 200, deviation: 700, days: 14, armed: true });
    expect(isAnomalous({}, r)).toBe(true); // default: 3 sigma above
    expect(isAnomalous({ direction: "below" }, r)).toBe(false);
    expect(isAnomalous({ min: 1000 }, r)).toBe(false); // deviation 700 < floor
    expect(isAnomalous({ factor: 4 }, r)).toBe(true); // 900 >= 4 x 200
    expect(isAnomalous({ factor: 5 }, r)).toBe(false);
    expect(isAnomalous({ sigma: 1000 }, r)).toBe(false);
    // not armed while learning
    expect(b.reading(h, "ga:4/1/1", { samples: 20, learn: "30d" }, now)!.armed).toBe(false);
    expect(isAnomalous({}, { ...r, armed: false })).toBe(false);
    // below
    h.record("ga:4/1/1", 0, day(15, 3, 1));
    expect(isAnomalous({ direction: "below" }, b.reading(h, "ga:4/1/1", {}, now)!)).toBe(true);
    expect(isAnomalous({ direction: "both" }, b.reading(h, "ga:4/1/1", {}, now)!)).toBe(true);
    // nothing recorded: unknown
    expect(b.reading(h, "ga:9/9/9", {}, now)).toBeUndefined();
  });

  test("a usual value of zero: any flow is unusual, min keeps tiny values out", () => {
    const { h, at } = store(10, () => 0);
    const b = new Baselines(parseDuration);
    const now = new Date(day(11, 2, 30));
    at(now.getTime());
    h.record("ga:4/1/1", 0.2, day(11, 2, 10));
    const r = b.reading(h, "ga:4/1/1", { learn: "10d" }, now)!;
    expect(r.sigmas).toBeUndefined();
    expect(isAnomalous({}, r)).toBe(true);
    expect(isAnomalous({ min: 0.5 }, r)).toBe(false);
  });

  test("the model is learned once a day", () => {
    const { h, at } = store(8, usual);
    let reads = 0;
    const counting = { ...h, points: (...a: Parameters<History["points"]>) => (reads++, h.points(...a)), stats: h.stats.bind(h), valueAt: h.valueAt.bind(h), series: h.series.bind(h) };
    const b = new Baselines(parseDuration);
    at(day(9, 10));
    b.reading(counting, "ga:4/1/1", {}, new Date(day(9, 10)));
    b.reading(counting, "ga:4/1/1", {}, new Date(day(9, 18)));
    expect(reads).toBe(1);
    b.reading(counting, "ga:4/1/1", {}, new Date(day(10, 0, 5)));
    expect(reads).toBe(2);
  });
});

describe("anomaly trigger and if.anomaly", () => {
  const base = (): AnomalyReading => ({ value: 200, expected: 200, spread: 10, deviation: 0, sigmas: 0, days: 14, armed: true });

  function engine(when: object, read: () => AnomalyReading | undefined) {
    const out: unknown[] = [];
    const ctx: ActionContext = {
      defaultInterface: "h",
      write: async () => {},
      read: async () => {},
      waitFor: async () => null,
      publish: async () => {},
      anomaly: () => read(),
    };
    const rules = [{ name: "power", when: { type: "anomaly", ga: "4/1/1", ...when } as never, then: [{ action: "log" as const, message: "{{value}} vs {{expected}} ({{deviation}})" }] }];
    const e = new RuleEngine(rules, ctx);
    (e as unknown as { fire: (r: unknown, ev: unknown) => Promise<void> }).fire = async (_r, ev) => void out.push(ev);
    return { e, out };
  }

  test("first check is the baseline, start after for, once per stretch, end when normal", async () => {
    let r = base();
    const { e, out } = engine({ for: "10m" }, () => r);
    const before = metrics.anomalies.get({ rule: "power" });
    await e.onTick(new Date(day(15, 3, 0)));
    r = { ...base(), value: 900, deviation: 700, sigmas: 70 };
    await e.onTick(new Date(day(15, 3, 1)));
    await e.onTick(new Date(day(15, 3, 10)));
    expect(out).toHaveLength(0);
    await e.onTick(new Date(day(15, 3, 11)));
    await e.onTick(new Date(day(15, 3, 12)));
    expect(out).toEqual([{ kind: "anomaly", event: "start", source: "ga 4/1/1", value: 900, expected: 200, deviation: 700, sigmas: 70, days: 14 }]);
    expect(metrics.anomalies.get({ rule: "power" })).toBe(before + 1);
    r = base();
    await e.onTick(new Date(day(15, 3, 13)));
    expect(out).toHaveLength(1); // event start: the end doesn't fire
    // unknown value: nothing changes
    r = undefined as never;
    await e.onTick(new Date(day(15, 3, 14)));
    expect(out).toHaveLength(1);
  });

  test("unusual at the first check: fires only after it was normal again; event end", async () => {
    let r: AnomalyReading = { ...base(), value: 900, deviation: 700, sigmas: 70 };
    const { e, out } = engine({ event: "end" }, () => r);
    await e.onTick(new Date(day(15, 3, 0)));
    r = base();
    await e.onTick(new Date(day(15, 3, 1)));
    expect(out).toHaveLength(0); // the baseline stretch never started
    r = { ...base(), value: 900, deviation: 700, sigmas: 70 };
    await e.onTick(new Date(day(15, 3, 2)));
    expect(out).toHaveLength(0);
    r = base();
    await e.onTick(new Date(day(15, 3, 3)));
    expect(out).toMatchObject([{ event: "end", value: 200 }]);
  });

  test("immediate: unusual at the first check fires right away (after for), once", async () => {
    const odd: AnomalyReading = { ...base(), value: 900, deviation: 700, sigmas: 70 };
    const { e, out } = engine({ immediate: true }, () => odd);
    await e.onTick(new Date(day(15, 3, 0)));
    expect(out).toMatchObject([{ event: "start", value: 900 }]);
    await e.onTick(new Date(day(15, 3, 1)));
    expect(out).toHaveLength(1);
    const late = engine({ immediate: true, for: "10m" }, () => odd);
    await late.e.onTick(new Date(day(15, 3, 0)));
    expect(late.out).toHaveLength(0);
    await late.e.onTick(new Date(day(15, 3, 10)));
    expect(late.out).toHaveLength(1);
    const normal = engine({ immediate: true }, () => base());
    await normal.e.onTick(new Date(day(15, 3, 0)));
    expect(normal.out).toHaveLength(0);
  });

  test("learning: never fires", async () => {
    const { e, out } = engine({}, () => ({ ...base(), value: 900, deviation: 700, sigmas: 70, days: 2, armed: false }));
    await e.onTick(new Date(day(15, 3, 0)));
    await e.onTick(new Date(day(15, 3, 1)));
    expect(out).toHaveLength(0);
    expect(e.trace.list("power").power?.[0]?.result).toMatch(/learning: 2 day/);
  });

  test("with a real history: a leak-like jump fires", async () => {
    const { h, at } = store(14, usual);
    const b = new Baselines(parseDuration);
    const ctx: ActionContext = {
      defaultInterface: "h",
      write: async () => {},
      read: async () => {},
      waitFor: async () => null,
      publish: async () => {},
      anomaly: (s, now) => b.reading(h, historyKey(s, gas)!, s, now),
    };
    const logs: unknown[] = [];
    const e = new RuleEngine([{ name: "p", when: { type: "anomaly", ga: "House power", min: 300, for: "15m" }, then: [] }], ctx);
    (e as unknown as { fire: (r: unknown, ev: unknown) => Promise<void> }).fire = async (_r, ev) => void logs.push(ev);
    for (let t = day(15, 2); t <= day(15, 3, 30); t += M) {
      at(t);
      if (t % (10 * M) === 0) h.record("ga:4/1/1", t >= day(15, 3) ? 2500 : 200, t);
      await e.onTick(new Date(t));
    }
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ event: "start", expected: 200, days: 14 });
    const feeds = { anomaly: (a: AnomalySpec) => ctx.anomaly!(a, new Date(day(15, 3, 30))) };
    const now = new Date(day(15, 3, 30));
    expect(conditionFailure({ anomaly: [{ ga: "House power" }] }, now, undefined, undefined, undefined, undefined, feeds)).toBeNull();
    expect(conditionFailure({ anomaly: [{ ga: "House power", direction: "below" }] }, now, undefined, undefined, undefined, undefined, feeds)).toBe(
      "ga House power is 2500, usual 200: not below usual",
    );
    expect(conditionFailure({ anomaly: [{ ga: "House power", samples: 30, learn: "30d" }] }, now, undefined, undefined, undefined, undefined, feeds)).toMatch(/still learning/);
    expect(conditionFailure({ anomaly: [{ ga: "4/1/2" }] }, now, undefined, undefined, undefined, undefined, feeds)).toBe("anomaly of ga 4/1/2 unknown");
  });

  test("validation", () => {
    const cfg = (when: object, cond?: object, history: unknown = { record: [{ ga: "House power" }] }) =>
      ({
        knxInterfaces: [{ name: "h", host: "10.0.0.1" }],
        groupAddresses: gas,
        history,
        rules: [{ name: "r", when: { type: "anomaly", ...when }, ...(cond && { if: { anomaly: [cond] } }), then: [] }],
      }) as unknown as Config;
    expect(() => validate(cfg({ ga: "4/1/1", sigma: 3, min: 500, for: "15m", window: "30m", learn: "21d", direction: "both" }, { ga: "House power", factor: 2 }))).not.toThrow();
    expect(() => validate(cfg({ ga: "4/1/1", weekend: true, learn: "14d" }))).not.toThrow(); // samples default 4
    expect(() => validate({ ...cfg({ ga: "4/1/1" }), history: undefined })).toThrow(/needs the top-level "history"/);
    expect(() => validate(cfg({ ga: "4/1/2" }))).toThrow(/ga:4\/1\/2 is not recorded/);
    expect(() => validate(cfg({ ga: "4/1/1", direction: "up" }))).toThrow(/direction must be one of/);
    expect(() => validate(cfg({ ga: "4/1/1", sigma: 0 }))).toThrow(/sigma must be a number above 0/);
    expect(() => validate(cfg({ ga: "4/1/1", factor: 0.5 }))).toThrow(/factor must be a number above 1/);
    expect(() => validate(cfg({ ga: "4/1/1", min: -1 }))).toThrow(/min must be/);
    expect(() => validate(cfg({ ga: "4/1/1", window: "10s" }))).toThrow(/window must be a duration from 1m to 24h/);
    expect(() => validate(cfg({ ga: "4/1/1", learn: "12h" }))).toThrow(/learn must be a duration of at least 1d/);
    expect(() => validate(cfg({ ga: "4/1/1", learn: "60d" }))).toThrow(/longer than history.retention/);
    expect(() => validate(cfg({ ga: "4/1/1", learn: "5d" }))).toThrow(/samples 7 can't be reached/);
    expect(() => validate(cfg({ ga: "4/1/1", learn: "14d", weekend: true, samples: 5 }))).toThrow(/has 4 weekend days/);
    expect(() => validate(cfg({ ga: "4/1/1", samples: 1.5 }))).toThrow(/samples must be a whole number/);
    expect(() => validate(cfg({ ga: "4/1/1", for: "10s" }))).toThrow(/for must be a duration of at least 1m/);
    expect(() => validate(cfg({ ga: "4/1/1", immediate: "yes" }))).toThrow(/anomaly immediate must be true or false/);
    expect(() => validate(cfg({ ga: "4/1/1", event: "change" }))).toThrow(/anomaly event must be start or end/);
    expect(() => validate(cfg({ ga: "4/1/1", above: 3 }))).toThrow(/above/); // unknown field
    expect(() => validate(cfg({ ga: "4/1/1" }, { ga: "4/1/1", for: "10m" }))).toThrow(/for/); // no for on the condition
  });
});
