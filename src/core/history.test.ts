import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { History } from "./history";
import { parseDuration, validate, type Config } from "./config";
import { RuleEngine } from "./engine";
import type { ActionContext } from "./actions";
import { conditionFailure } from "../operators/conditions";
import { historyKey, historyValue, slopePerHour, summarize, type HistoryCondition } from "../operators/history";
import { metrics } from "./metrics";

const dir = mkdtempSync(join(tmpdir(), "knx-history-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 1); // midnight UTC
const gas = { "1/2/3": { name: "Living room temperature", dpt: "9.001" }, "1/2/4": { dpt: "1.001" } };

/** A store in memory with a settable clock. */
function store(cfg: object = { record: [{ ga: "Living room temperature" }, { ga: "1/2/4" }, { weather: "temperature" }, { poll: "pv" }] }) {
  let now = T0;
  const h = new History(":memory:", () => now);
  h.configure(cfg as never, gas);
  return { h, at: (t: number) => (now = t) };
}

describe("history store", () => {
  test("records configured sources only, queries see queued values", () => {
    const { h } = store();
    h.onGa("1/2/3", 20.5, T0);
    h.onGa("9/9/9", 1, T0); // not recorded
    h.onGa("1/2/4", true, T0 + 1000); // booleans as 1/0
    h.onGa("1/2/3", "hello", T0 + 1000); // not a number: skipped
    h.onValues("weather", { temperature: 3, gusts: 50 }, T0);
    h.onPoll("pv", 4200, T0);
    h.onPoll("other", 1, T0);
    expect(h.keys().sort()).toEqual(["ga:1/2/3", "ga:1/2/4", "poll:pv", "weather:temperature"]);
    expect(h.valueAt("ga:1/2/3", T0)).toBe(20.5);
    expect(h.valueAt("ga:1/2/3", T0 - 1)).toBeUndefined();
    expect(h.valueAt("ga:1/2/4", T0 + 5000)).toBe(1);
    expect(h.valueAt("weather:temperature", T0)).toBe(3);
    expect(h.valueAt("weather:gusts", T0)).toBeUndefined();
    expect(h.valueAt("poll:pv", T0)).toBe(4200);
    expect(h.valueAt("poll:other", T0)).toBeUndefined();
    expect(h.rowCount()).toBe(4);
  });

  test("stats: time-weighted avg, step values, the value before the window counts", () => {
    const { h } = store();
    h.record("k", 10, T0);
    h.record("k", 20, T0 + H); // 10 for 1 h, then 20
    h.record("k", 30, T0 + 3 * H); // 20 for 2 h, then 30
    const s = h.stats("k", T0, T0 + 4 * H)!; // 10*1 + 20*2 + 30*1 = 80 / 4
    expect(s).toEqual({ count: 3, sum: 60, mean: 20, avg: 20, min: 10, max: 30, first: 10, last: 30, delta: 20 });
    // window starting inside the 20 stretch: 20 held from the start
    expect(h.stats("k", T0 + 2 * H, T0 + 4 * H)).toEqual({ count: 1, sum: 30, mean: 30, avg: 25, min: 20, max: 30, first: 20, last: 30, delta: 10 });
    // nothing inside, but known before: the held value
    expect(h.stats("k", T0 + 5 * H, T0 + 6 * H)).toMatchObject({ count: 0, avg: 30, min: 30, max: 30, delta: 0 });
    expect(h.stats("k", T0 + 5 * H, T0 + 6 * H)?.mean).toBeUndefined();
    expect(h.stats("k", T0 - 2 * H, T0 - H)).toBeUndefined();
    expect(h.stats("missing", T0, T0 + H)).toBeUndefined();
  });

  test("series per bucket, points", () => {
    const { h } = store();
    for (let i = 0; i < 6; i++) h.record("k", i, T0 + i * 20 * 60_000); // every 20 min for 2 h
    expect(h.series("k", T0, T0 + 2 * H, H)).toEqual([
      { t: T0, avg: 1, min: 0, max: 2, count: 3 },
      { t: T0 + H, avg: 4, min: 3, max: 5, count: 3 },
    ]);
    expect(h.points("k", T0 + H, T0 + 2 * H).map((p) => p.v)).toEqual([3, 4, 5]);
  });

  test("prune: raw rows become bucket averages after `raw`, deleted after `retention`", () => {
    const { h, at } = store({ record: [{ poll: "pv" }], retention: "2d", raw: "1h", bucket: "5m" });
    for (let i = 0; i < 60; i++) h.record("k", i % 2 ? 10 : 20, T0 + i * 10_000); // 10 min of values
    h.record("k", 99, T0 + 2 * H);
    const before = h.stats("k", T0, T0 + 10 * 60_000)!;
    at(T0 + 3 * H);
    h.prune();
    expect(h.rowCount()).toBe(3); // two 5-minute buckets + the raw row at 2 h (older than raw too: its own bucket)
    expect(h.points("k", T0, T0 + H).map((p) => [p.t, p.v, p.n, p.lo, p.hi])).toEqual([
      [T0, 15, 30, 10, 20],
      [T0 + 5 * 60_000, 15, 30, 10, 20],
    ]);
    const after = h.stats("k", T0, T0 + 10 * 60_000)!;
    expect([after.count, after.sum, after.min, after.max]).toEqual([before.count, before.sum, before.min, before.max]);
    at(T0 + 51 * H); // retention 2d: even the last one (at 2 h) is gone
    h.prune();
    expect(h.rowCount()).toBe(0);
  });

  test("models: JSON per name, kept in the file across restarts", () => {
    const path = join(dir, "models", "history.db");
    const a = new History(path);
    expect(a.getModel("heat:living")).toBeUndefined();
    expect(a.setModel("heat:living", { rate: 0.8, samples: 12 })).toBe(true);
    a.record("k", 1, T0);
    a.stop();
    const b = new History(path);
    expect(b.getModel<{ rate: number }>("heat:living")?.rate).toBe(0.8);
    expect(b.valueAt("k", T0)).toBe(1);
    expect(b.rowCount()).toBe(1);
    b.stop();
  });

  test("a damaged file is moved aside, an unusable path falls back to memory", () => {
    const bad = join(dir, "bad", "history.db");
    mkdirSync(join(dir, "bad"), { recursive: true });
    writeFileSync(bad, "this is not a database, just some text that is long enough to look like a header....");
    const errors = metrics.historyErrors.get({ op: "open" });
    const h = new History(bad);
    expect(h.path).toBe(bad);
    expect(readdirSync(join(dir, "bad")).some((f) => f.startsWith("history.db.corrupt-"))).toBe(true);
    h.record("k", 5, T0);
    expect(h.valueAt("k", T0)).toBe(5);
    h.stop();
    expect(metrics.historyErrors.get({ op: "open" })).toBe(errors + 1);

    const isDir = join(dir, "adir");
    mkdirSync(isDir, { recursive: true }); // a directory can't be opened as a database
    const m = new History(isDir);
    expect(m.path).toBe(":memory:");
    m.record("k", 1, T0);
    expect(m.valueAt("k", T0)).toBe(1);
    m.stop();
    expect(existsSync(isDir)).toBe(true);
  });

  test("closed database: reads and writes fail quietly (logged, counted)", () => {
    const { h } = store();
    h.stop();
    const errs = metrics.historyWrites.get({ result: "error" });
    h.record("k", 1, T0);
    h.flush();
    expect(metrics.historyWrites.get({ result: "error" })).toBe(errs + 1);
    expect(h.valueAt("ga:1/2/3", T0)).toBeUndefined();
    expect(h.setModel("x", 1)).toBe(false);
    expect(h.getModel("x")).toBeUndefined();
  });
});

describe("if.history", () => {
  const d = (s: string) => parseDuration(s);

  test("keys: GA names resolve to addresses", () => {
    expect(historyKey({ ga: "Living room temperature" }, gas)).toBe("ga:1/2/3");
    expect(historyKey({ ga: "1/2/3" })).toBe("ga:1/2/3");
    expect(historyKey({ ga: "unknown name" }, gas)).toBeUndefined();
    expect(historyKey({ ups: "main", field: "battery.charge" })).toBe("ups:main:battery.charge");
    expect(historyKey({ water: "rhine" })).toBe("water:rhine:level");
    expect(historyKey({ stock: "dax", field: "change" })).toBe("stock:dax:change");
    expect(summarize([], 0, 1)).toBeUndefined();
  });

  test("window/stat, ago, change", () => {
    const { h } = store();
    const now = T0 + 48 * H;
    h.record("k", 18, T0 + 24 * H - 30 * 60_000); // yesterday: 18 from 23:30 ...
    h.record("k", 20, T0 + 36 * H); // ... then 20 from noon, 22 for the last hour
    h.record("k", 22, now - H);
    expect(historyValue(h, "k", {}, now, d)).toBe(22);
    expect(historyValue(h, "k", { window: "24h", stat: "avg" }, now, d)).toBeCloseTo((18 * 12 + 20 * 11 + 22) / 24, 5);
    expect(historyValue(h, "k", { window: "24h", stat: "max" }, now, d)).toBe(22);
    expect(historyValue(h, "k", { window: "24h", stat: "count" }, now, d)).toBe(2);
    expect(historyValue(h, "k", { ago: "24h" }, now, d)).toBe(18);
    expect(historyValue(h, "k", { ago: "24h", change: true }, now, d)).toBe(4); // 4 warmer than this time yesterday
    expect(historyValue(h, "k", { ago: "72h" }, now, d)).toBeUndefined();
    expect(historyValue(h, "k", { ago: "72h", change: true }, now, d)).toBeUndefined();
  });

  test("slope: the trend per hour, from the samples in the window", () => {
    const { h } = store();
    const now = T0 + 6 * H;
    // pressure: 1013 an hour before the window, then falling 1 hPa an hour
    h.record("p", 1013, T0 + 2 * H);
    for (let i = 4; i <= 6; i++) h.record("p", 1013 - (i - 3), T0 + i * H); // 1012 at 4h, 1011 at 5h, 1010 at 6h
    expect(historyValue(h, "p", { window: "3h", stat: "slope" }, now, d)).toBeCloseTo(-1 / 1.0, 1); // about -1 per hour
    expect(historyValue(h, "p", { window: "3h", stat: "slope" }, now, d)!).toBeLessThan(-0.5);
    // a steady value has no trend; one point or none is unknown
    h.record("flat", 5, T0);
    expect(historyValue(h, "flat", { window: "3h", stat: "slope" }, now, d)).toBeUndefined(); // one point: nothing to fit
    h.record("flat", 5, T0 + 5 * H);
    expect(historyValue(h, "flat", { window: "3h", stat: "slope" }, now, d)).toBe(0);
    expect(historyValue(h, "nothing", { window: "3h", stat: "slope" }, now, d)).toBeUndefined();
  });

  test("slopePerHour: a line, noise, nothing to fit", () => {
    const row = (hours: number, v: number) => ({ t: hours * H, v, n: 1, lo: v, hi: v });
    expect(slopePerHour([row(1, 10), row(2, 12), row(3, 14)])).toBe(2);
    expect(slopePerHour([row(1, 10), row(2, 9), row(3, 8)], { t: 0, v: 11 })).toBe(-1);
    expect(slopePerHour([row(0, 1), row(1, 3), row(2, 2), row(3, 4)])).toBeCloseTo(0.8, 5);
    expect(slopePerHour([row(1, 10)])).toBeUndefined();
    expect(slopePerHour([row(1, 10), row(1, 12)])).toBeUndefined(); // no time between them
    expect(slopePerHour([])).toBeUndefined();
  });

  test("condition through the engine (ctx.history), trace reason", async () => {
    const { h } = store();
    const now = new Date(T0 + 2 * H);
    h.onGa("1/2/3", 19, T0);
    h.onGa("1/2/3", 23, T0 + H);
    const out: unknown[] = [];
    const ctx: ActionContext = {
      defaultInterface: "h", write: async (_i, _g, v) => void out.push(v), read: async () => {}, waitFor: async () => null, publish: async () => {},
      history: (c, at) => historyValue(h, historyKey(c, gas)!, c, at.getTime(), parseDuration),
    };
    const rule = (above: number) => ({
      name: `warm ${above}`,
      when: { type: "schedule" as const, at: `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}` },
      if: { history: [{ ga: "Living room temperature", window: "2h", stat: "avg" as const, above }] },
      then: [{ action: "write" as const, ga: "0/0/1", value: above, dpt: "9.001" }],
    });
    const engine = new RuleEngine([rule(20), rule(22)], ctx);
    await engine.onTick(now);
    await Bun.sleep(1);
    expect(out).toEqual([20]); // avg 21: only the "above 20" rule ran
    const feeds = { history: (c: HistoryCondition) => ctx.history!(c, now) };
    expect(conditionFailure(rule(20).if, now, undefined, undefined, undefined, undefined, feeds)).toBeNull(); // avg 21
    expect(conditionFailure(rule(22).if, now, undefined, undefined, undefined, undefined, feeds)).toBe("avg of ga Living room temperature over 2h is 21 (want > 22)");
    expect(conditionFailure({ history: [{ ga: "1/2/4", above: 0 }] }, now, undefined, undefined, undefined, undefined, feeds)).toBe("ga 1/2/4 unknown");
    expect(conditionFailure({ history: [{ ga: "1/2/3", ago: "1h", change: true, above: 3 }] }, now, undefined, undefined, undefined, undefined, feeds)).toBe("change of ga 1/2/3 vs 1h ago is 0 (want > 3)");
  });

  test("validation", () => {
    const cfg = (history: unknown, cond?: unknown, extra: object = {}) =>
      ({
        knxInterfaces: [{ name: "h", host: "10.0.0.1" }],
        groupAddresses: gas,
        history,
        rules: [
          { name: "pv", when: { type: "http", url: "http://pv.local/api", every: "30s" }, then: [] },
          { name: "r", when: { type: "schedule", at: "07:00" }, ...(cond !== undefined && { if: { history: cond } }), then: [] },
        ],
        ...extra,
      }) as unknown as Config;
    const ok = { record: [{ ga: "Living room temperature" }, { poll: "pv" }], retention: "90d", raw: "7d", bucket: "5m" };
    expect(() => validate(cfg(ok, [{ ga: "1/2/3", window: "24h", stat: "avg", above: 21 }, { poll: "pv", ago: "24h", change: true, below: -100 }]))).not.toThrow();
    expect(() => validate(cfg({ record: [] }))).toThrow(/history.record must be a list/);
    expect(() => validate(cfg({ record: [{ ga: "1/2/3", weather: "temperature" }] }))).toThrow(/exactly one of/);
    expect(() => validate(cfg({ record: [{ ga: "nope" }] }))).toThrow(/neither a group address nor a name/);
    expect(() => validate(cfg({ record: [{ ga: "1/1/1" }] }))).toThrow(/must be listed in groupAddresses/);
    expect(() => validate(cfg({ record: [{ ga: "1/2/3" }, { ga: "Living room temperature" }] }))).toThrow(/ga:1\/2\/3 is recorded twice/);
    expect(() => validate(cfg({ record: [{ weather: "temperature" }] }))).toThrow(/needs the top-level "weather"/);
    expect(() => validate(cfg({ record: [{ poll: "r" }] }))).toThrow(/http, modbus, snmp or p1 trigger/);
    expect(() => validate(cfg({ ...ok, raw: "100d" }))).toThrow(/raw must be shorter than history.retention/);
    expect(() => validate(cfg({ ...ok, bucket: "8d" }))).toThrow(/bucket must not be longer than history.raw/);
    expect(() => validate(cfg({ record: ok.record, bucket: "5m" }))).toThrow(/bucket needs history.raw/);
    expect(() => validate(cfg({ ...ok, retention: "soon" }))).toThrow(/retention must be a duration/);
    expect(() => validate(cfg({ ...ok, token: "short" }))).toThrow(/history.token must be a string of at least 16/);
    expect(() => validate(cfg({ ...ok, token: "0123456789abcdef0123" }))).not.toThrow();
    expect(() => validate(cfg(ok, [{ ga: "1/2/4", above: 0 }]))).toThrow(/ga:1\/2\/4 is not recorded/);
    expect(() => validate(cfg(ok, [{ ga: "1/2/3", stat: "avg", above: 0 }]))).toThrow(/stat needs a window/);
    expect(() => validate(cfg(ok, [{ ga: "1/2/3", window: "1h", stat: "median", above: 0 }]))).toThrow(/stat must be one of/);
    expect(() => validate(cfg(ok, [{ ga: "1/2/3", change: true, above: 0 }]))).toThrow(/change needs ago/);
    expect(() => validate(cfg(ok, [{ ga: "1/2/3" }]))).toThrow(/needs above or below/);
    expect(() => validate(cfg(undefined, [{ ga: "1/2/3", above: 1 }]))).toThrow(/needs the top-level "history"/);
    expect(() => validate(cfg({ ...ok, extra: 1 }))).toThrow(/extra/);
  });
});
