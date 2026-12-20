// Pure history logic: series keys, statistics over stored rows, and the value an if.history condition compares.
// The store (SQLite) lives in core/history.ts; this file does no IO.

export const HISTORY_STATS = ["avg", "mean", "min", "max", "sum", "count", "first", "last", "delta", "slope"] as const;
export type HistoryStat = (typeof HISTORY_STATS)[number];

/** Where a recorded value comes from (history.record entries, if.history): exactly one of ga ... poll. */
export interface HistorySource {
  ga?: string; // group address, or the name of a groupAddresses entry
  weather?: string; // weather field (top-level weather)
  space?: string; // space field (top-level space)
  ups?: string; // UPS name (top-level ups), with field
  water?: string; // gauge name (top-level water), field level (default) or trend
  stock?: string; // symbol name (top-level stocks), field price (default) or change
  field?: string;
  poll?: string; // name of a rule with an http/modbus trigger: every polled value
}

/** if.history: a statistic of a recorded value (or its value at a time) compared with above/below. */
export interface HistoryCondition extends HistorySource {
  window?: string; // e.g. "24h": the statistic over that span (without: the value at that time)
  stat?: HistoryStat; // default avg; needs window
  ago?: string; // shift back: the window ends (or the value is taken) that long ago
  change?: boolean; // with ago: now minus ago (e.g. warmer than this time yesterday)
  above?: number;
  below?: number;
}

/** One stored row: a raw sample (n = 1) or a downsampled bucket (v = average, lo/hi = min/max). */
export interface HistoryRow {
  t: number; // epoch ms
  v: number;
  n: number;
  lo: number;
  hi: number;
}

/**
 * Statistics over [from, to]. A value holds until the next one (step): the last value before `from` starts the
 * window, so `avg` (time-weighted), `min`, `max`, `first` see it; `count`, `sum` and `mean` only use the samples
 * inside. `delta` = last - first (e.g. a meter's consumption, or how much a room heated up).
 */
export interface HistoryStats {
  count: number;
  sum: number;
  mean?: number; // plain average of the samples inside (undefined without samples)
  avg: number; // time-weighted average
  min: number;
  max: number;
  first: number;
  last: number;
  delta: number;
}

export interface HistoryBucket {
  t: number; // bucket start, epoch ms (aligned to the epoch, so hours line up; days in UTC)
  avg: number; // average of the samples in the bucket
  min: number;
  max: number;
  count: number;
}

/** Read access to recorded values. Times are epoch ms. Undefined / empty: nothing recorded. */
export interface HistoryReader {
  /** Statistics over [from, to] (see HistoryStats); undefined when no value is known in or before the window. */
  stats(key: string, from: number, to: number): HistoryStats | undefined;
  /** The value at `at`: the last one recorded at or before it. */
  valueAt(key: string, at: number): number | undefined;
  /** Rows of [from, to], oldest first (raw samples, and downsampled buckets for older data). */
  points(key: string, from: number, to: number): HistoryRow[];
  /** Averages per `bucketMs` over [from, to], oldest first; empty buckets are left out. */
  series(key: string, from: number, to: number, bucketMs: number): HistoryBucket[];
}

const GROUP_ADDR = /^\d{1,2}\/\d{1,2}\/\d{1,3}$/;

/** Group address of a ga field: the address itself, or the address of the groupAddresses entry with that name. */
export function resolveGa(ga: string, gas: Record<string, { name?: string; dpt?: string }> = {}): string | undefined {
  if (GROUP_ADDR.test(ga)) return ga;
  return Object.entries(gas).find(([, g]) => g?.name === ga)?.[0];
}

/**
 * Series key of a source: "ga:1/2/3", "weather:temperature", "space:kp", "ups:main:battery.charge",
 * "water:rhine:level", "stock:dax:price", "poll:<rule>". GA names are resolved, so renaming one keeps its history.
 * Undefined when the source names nothing (or an unknown GA name).
 */
export function historyKey(s: HistorySource, gas?: Record<string, { name?: string; dpt?: string }>): string | undefined {
  if (typeof s.ga === "string") {
    const ga = resolveGa(s.ga, gas);
    return ga && `ga:${ga}`;
  }
  if (typeof s.weather === "string") return `weather:${s.weather}`;
  if (typeof s.space === "string") return `space:${s.space}`;
  if (typeof s.ups === "string") return typeof s.field === "string" ? `ups:${s.ups}:${s.field}` : undefined;
  if (typeof s.water === "string") return `water:${s.water}:${s.field ?? "level"}`;
  if (typeof s.stock === "string") return `stock:${s.stock}:${s.field ?? "price"}`;
  if (typeof s.poll === "string") return `poll:${s.poll}`;
  return undefined;
}

/** A value worth recording: finite numbers; booleans as 1/0 (so avg = share of the time on). */
export function numeric(v: unknown): number | undefined {
  if (typeof v === "boolean") return v ? 1 : 0;
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;

/** Statistics of `rows` (inside [from, to], oldest first) with `before` = the last row before `from`. */
export function summarize(rows: HistoryRow[], from: number, to: number, before?: HistoryRow): HistoryStats | undefined {
  if (!rows.length && !before) return undefined;
  let count = 0;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const r of rows) {
    count += r.n;
    sum += r.v * r.n;
    min = Math.min(min, r.lo);
    max = Math.max(max, r.hi);
  }
  // time-weighted: each value holds until the next one; the window starts with `before`'s value
  let area = 0;
  let start = before ? from : rows[0]!.t;
  let cur = before?.v ?? rows[0]!.v;
  if (before) (min = Math.min(min, before.v)), (max = Math.max(max, before.v));
  for (const r of rows) {
    area += cur * (r.t - start);
    start = r.t;
    cur = r.v;
  }
  area += cur * (to - start);
  const span = to - (before ? from : rows[0]!.t);
  const first = before?.v ?? rows[0]!.v;
  const last = rows.length ? rows[rows.length - 1]!.v : before!.v;
  return {
    count,
    sum: round(sum),
    ...(count && { mean: round(sum / count) }),
    avg: round(span > 0 ? area / span : last),
    min,
    max,
    first,
    last,
    delta: round(last - first),
  };
}

/**
 * The trend of a value: the slope of a straight line fitted through the samples (least squares), in units per hour. The
 * value that held at the start of the window is the first point. Undefined with fewer than two points or no time between them.
 */
export function slopePerHour(rows: HistoryRow[], start?: { t: number; v: number }): number | undefined {
  const pts = [...(start ? [{ t: start.t, v: start.v }] : []), ...rows.map((r) => ({ t: r.t, v: r.v }))];
  if (pts.length < 2) return undefined;
  const t0 = pts[0]!.t;
  const x = pts.map((p) => (p.t - t0) / 3_600_000);
  const n = pts.length;
  const mx = x.reduce((a, b) => a + b, 0) / n;
  const my = pts.reduce((a, p) => a + p.v, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    sxx += (x[i]! - mx) ** 2;
    sxy += (x[i]! - mx) * (pts[i]!.v - my);
  }
  return sxx > 0 ? round(sxy / sxx) : undefined;
}

/** A condition's value at `end`: the statistic of the window ending then, or the value at that time. */
function valueEnding(h: HistoryReader, key: string, c: HistoryCondition, end: number, parse: (d: string) => number | null): number | undefined {
  if (!c.window) return h.valueAt(key, end);
  const from = end - parse(c.window)!;
  if (c.stat === "slope") {
    const v = h.valueAt(key, from);
    return slopePerHour(h.points(key, from, end), v === undefined ? undefined : { t: from, v });
  }
  const s = h.stats(key, from, end);
  return s?.[(c.stat ?? "avg") as Exclude<typeof c.stat, "slope" | undefined>];
}

/**
 * The number an if.history condition compares with above/below; undefined when unknown (nothing recorded).
 * `ago` shifts the window back; with `change: true` the result is (now) - (ago earlier).
 */
export function historyValue(h: HistoryReader, key: string, c: HistoryCondition, now: number, parse: (d: string) => number | null): number | undefined {
  const ago = c.ago ? parse(c.ago)! : 0;
  if (!c.change) return valueEnding(h, key, c, now - ago, parse);
  const a = valueEnding(h, key, c, now, parse);
  const b = valueEnding(h, key, c, now - ago, parse);
  return a === undefined || b === undefined ? undefined : round(a - b);
}
