// Anomalies: a learned "usual value" per hour of the day (optionally weekdays and weekends apart), and whether
// the current value is far from it. Pure: the history is read through the HistoryReader handed in.
//
// Learning: for each of the last `learn` days (not today) and each hour of the day, the time-weighted average
// over `window`-long pieces of that hour (a 15m window gives 4 pieces per hour and day; a window of an hour or
// more gives one piece ending at the end of the hour). Per hour: expected = median of the pieces, spread =
// 1.4826 x MAD (robust: a past leak or party doesn't move it much). The current value is the time-weighted
// average over the last `window`, compared with the hour it falls in. An hour with fewer than `samples` days
// of data is still learning: it never counts as an anomaly.

import { summarize, type HistoryReader, type HistoryRow, type HistorySource } from "./history";

export const ANOMALY_DIRECTIONS = ["above", "below", "both"] as const;
export type AnomalyDirection = (typeof ANOMALY_DIRECTIONS)[number];

/** What is unusual (anomaly trigger, if.anomaly): a recorded source, how far from the usual and in which direction. */
export interface AnomalySpec extends HistorySource {
  direction?: AnomalyDirection; // default above
  sigma?: number; // at least this many spreads away from the usual (default 3 when factor is not given)
  factor?: number; // above: value >= usual x factor; below: value <= usual / factor (positive values)
  min?: number; // the deviation must be at least this much (value's unit): no alarms over tiny values near zero
  window?: string; // the current value = average over this long, default "15m"
  learn?: string; // learn from this many past days, default "14d"
  samples?: number; // days with data an hour needs before it arms, default 7 (4 with weekend: true)
  weekend?: boolean; // learn weekdays and weekends apart
}

/** The usual value of one hour of the day. */
export interface Baseline {
  expected: number; // median
  spread: number; // robust standard deviation (1.4826 x MAD; mean absolute deviation when the MAD is 0)
  days: number; // days with data in this hour
}

/** Hour slot -> baseline: "13", or "weekday:13" / "weekend:13" with weekend: true. */
export type AnomalyModel = Record<string, Baseline>;

/** The current value against its baseline. */
export interface AnomalyReading {
  value: number;
  expected: number;
  spread: number;
  deviation: number; // value - expected
  sigmas?: number; // |deviation| / spread; undefined when the spread is 0
  days: number; // days learned for this hour
  armed: boolean; // days >= samples
}

const DAY = 86_400_000;
const HOUR = 3_600_000;
export const ANOMALY_DEFAULTS = { window: "15m", learn: "14d", direction: "above" as AnomalyDirection };

/** Days needed before an hour arms. */
export const anomalySamples = (s: AnomalySpec) => s.samples ?? (s.weekend ? 4 : 7);

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const isWeekend = (d: Date) => d.getDay() === 0 || d.getDay() === 6;

/** Slot of a local time: its hour, prefixed with the day type when weekends are learned apart. */
export const slotOf = (d: Date, weekend?: boolean) => (weekend ? `${isWeekend(d) ? "weekend" : "weekday"}:${d.getHours()}` : String(d.getHours()));

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Median and robust spread of samples. */
export function robust(xs: number[]): { expected: number; spread: number } {
  const expected = median(xs);
  const abs = xs.map((x) => Math.abs(x - expected));
  let spread = 1.4826 * median(abs);
  if (spread === 0) spread = 1.2533 * (abs.reduce((a, b) => a + b, 0) / abs.length); // most samples equal: fall back to the mean deviation
  return { expected: r3(expected), spread: r3(spread) };
}

/** First index with rows[i].t >= t (rows sorted by t). */
function lowerBound(rows: HistoryRow[], t: number): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid]!.t < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Time-weighted average over [from, to] of a step series (rows sorted, `before` = the value before rows[0]). */
export function averageOver(rows: HistoryRow[], from: number, to: number, before?: HistoryRow): number | undefined {
  const i = lowerBound(rows, from);
  const j = lowerBound(rows, to + 1);
  return summarize(rows.slice(i, j), from, to, i > 0 ? rows[i - 1] : before)?.avg;
}

/**
 * Learn the baselines from `rows` (all rows of the learning span, oldest first; `before` = the value before it):
 * the `days` local days before `today`, every hour, pieces of `window` ms.
 */
export function learnModel(rows: HistoryRow[], before: HistoryRow | undefined, today: Date, days: number, window: number, weekend?: boolean): AnomalyModel {
  const step = Math.min(window, HOUR);
  const pieces = new Map<string, { values: number[]; days: Set<number> }>();
  for (let k = 1; k <= days; k++) {
    for (let h = 0; h < 24; h++) {
      const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - k, h);
      if (start.getHours() !== h) continue; // the hour skipped by daylight saving time
      const slot = slotOf(start, weekend);
      for (let end = start.getTime() + step; end <= start.getTime() + HOUR; end += step) {
        const avg = averageOver(rows, end - window, end, before);
        if (avg === undefined) continue;
        let p = pieces.get(slot);
        if (!p) pieces.set(slot, (p = { values: [], days: new Set() }));
        p.values.push(avg);
        p.days.add(k);
      }
    }
  }
  const model: AnomalyModel = {};
  for (const [slot, p] of pieces) model[slot] = { ...robust(p.values), days: p.days.size };
  return model;
}

/** Is the reading an anomaly for this spec (armed, in the direction, far enough)? */
export function isAnomalous(s: AnomalySpec, r: AnomalyReading): boolean {
  if (!r.armed) return false;
  const dir = s.direction ?? ANOMALY_DEFAULTS.direction;
  const dev = r.deviation;
  if (!(dir === "above" ? dev > 0 : dir === "below" ? dev < 0 : dev !== 0)) return false;
  if (Math.abs(dev) < (s.min ?? 0)) return false;
  const up = dev > 0;
  if (s.factor !== undefined && !(up ? r.value >= r.expected * s.factor : r.value <= r.expected / s.factor)) return false;
  const sigma = s.sigma ?? (s.factor === undefined ? 3 : undefined);
  if (sigma !== undefined && r.sigmas !== undefined && r.sigmas < sigma) return false;
  return true;
}

/** "above usual (sigma 3, min 500)" for messages. */
export function anomalyText(s: AnomalySpec): string {
  const how = [s.sigma !== undefined && `sigma ${s.sigma}`, s.factor !== undefined && `factor ${s.factor}`, s.min !== undefined && `min ${s.min}`].filter(Boolean).join(", ");
  return `${s.direction ?? ANOMALY_DEFAULTS.direction} usual${how ? ` (${how})` : ""}`;
}

/**
 * Learned models per source and settings, relearned once a day (only finished days are learned from, so
 * nothing changes in between). Kept in memory; a restart relearns from the history store.
 */
export class Baselines {
  private cache = new Map<string, { day: string; model: AnomalyModel }>();

  constructor(private parse: (d: string) => number | null) {}

  /** The model of `key` with these settings, learned now if the day changed. */
  model(h: HistoryReader, key: string, s: AnomalySpec, now: Date): AnomalyModel {
    const window = this.parse(s.window ?? ANOMALY_DEFAULTS.window)!;
    const days = Math.max(1, Math.round(this.parse(s.learn ?? ANOMALY_DEFAULTS.learn)! / DAY));
    const id = JSON.stringify([key, window, days, !!s.weekend]);
    const day = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
    const hit = this.cache.get(id);
    if (hit?.day === day) return hit.model;
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days).getTime() - window;
    const v = h.valueAt(key, from - 1);
    const before = v === undefined ? undefined : { t: from - 1, v, n: 1, lo: v, hi: v };
    const model = learnModel(h.points(key, from, end), before, now, days, window, s.weekend);
    this.cache.set(id, { day, model });
    return model;
  }

  /** The current value against the usual value of this hour; undefined when nothing was recorded lately or nothing learned. */
  reading(h: HistoryReader, key: string, s: AnomalySpec, now: Date): AnomalyReading | undefined {
    const window = this.parse(s.window ?? ANOMALY_DEFAULTS.window)!;
    const value = h.stats(key, now.getTime() - window, now.getTime())?.avg;
    if (value === undefined) return undefined;
    const b = this.model(h, key, s, now)[slotOf(now, s.weekend)];
    if (!b) return { value, expected: value, spread: 0, deviation: 0, days: 0, armed: false };
    const deviation = r3(value - b.expected);
    return {
      value,
      expected: b.expected,
      spread: b.spread,
      deviation,
      ...(b.spread > 0 && { sigmas: r3(Math.abs(deviation) / b.spread) }),
      days: b.days,
      armed: b.days >= anomalySamples(s),
    };
  }
}
