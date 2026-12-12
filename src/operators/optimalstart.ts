// Optimal start (heating): how long a room needs to heat up, learned per outdoor temperature. No IO.
//
// The model is deliberately simple: minutes per kelvin of heat-up, one number per 5 K band of outdoor temperature
// (colder outside = slower). Lead time = minutes per kelvin x (target - room). Each finished heat-up adds a sample
// to its band; bands without samples borrow from their learned neighbors (linear between two, else the nearest),
// and before anything is learned the configured default is used. Dead time (the heater warming up) ends up in the
// learned rate, which is good enough for one zone with one heat source.

import { DAY_NAMES, type Day } from "../core/config";
import { resolveTime, type Location } from "./sun";

/** Width of an outdoor temperature band, in K. */
export const BAND_K = 5;
/** The room counts as heated up within this many K below the target (thermostats hover just below it). */
export const REACHED_MARGIN = 0.2;
/** Heat-ups of less than this many K are not learned from (too noisy). */
export const MIN_LEARN_K = 0.5;
/** Weight of a new sample once a band has a few: an exponential average that follows a changing building. */
const ALPHA = 0.3;
/** Learned rates are kept within this range (minutes per K): a stuck sensor must not wreck the model. */
const RATE_MIN = 1;
const RATE_MAX = 600;

export interface HeatBand {
  rate: number; // minutes per K
  n: number; // samples
}

/** Learned parameters of a zone (persisted with History.setModel). */
export interface HeatModel {
  bands: Record<string, HeatBand>; // lower edge of the outdoor band ("-5" = -5..0 °C), or "all" without outdoor
  runs: number; // heat-ups learned from
  last?: HeatSample & { at: string }; // the latest sample, for /status
}

/** One finished heat-up. */
export interface HeatSample {
  rate: number; // minutes per K
  outdoor?: number; // average outdoor temperature while heating
  kelvin: number; // how far the room was below the target at the start
  minutes: number; // how long it took
}

export const emptyModel = (): HeatModel => ({ bands: {}, runs: 0 });

const round1 = (n: number) => Math.round(n * 10) / 10;
const clampRate = (r: number) => Math.min(RATE_MAX, Math.max(RATE_MIN, r));

/** The band key of an outdoor temperature ("all" when unknown). */
export function bandOf(outdoor: number | undefined): string {
  return outdoor === undefined ? "all" : String(Math.floor(outdoor / BAND_K) * BAND_K);
}

/**
 * Minutes per K to expect at `outdoor`: the band's learned rate, else interpolated between the nearest learned
 * bands below and above (by band center), else the nearest one, else the average of everything learned, else
 * `fallback`.
 */
export function rateAt(model: HeatModel | undefined, outdoor: number | undefined, fallback: number): { rate: number; learned: boolean } {
  const bands = Object.entries(model?.bands ?? {}).filter(([, b]) => b.n > 0 && Number.isFinite(b.rate));
  if (!bands.length) return { rate: fallback, learned: false };
  const avg = () => bands.reduce((s, [, b]) => s + b.rate * b.n, 0) / bands.reduce((s, [, b]) => s + b.n, 0);
  if (outdoor === undefined) return { rate: round1(avg()), learned: true };
  const own = model!.bands[bandOf(outdoor)];
  if (own && own.n > 0) return { rate: round1(own.rate), learned: true };
  const known = bands.filter(([k]) => k !== "all").map(([k, b]) => ({ c: Number(k) + BAND_K / 2, rate: b.rate }));
  if (!known.length) return { rate: round1(avg()), learned: true };
  const below = known.filter((b) => b.c <= outdoor).sort((a, b) => b.c - a.c)[0];
  const above = known.filter((b) => b.c > outdoor).sort((a, b) => a.c - b.c)[0];
  if (below && above) return { rate: round1(below.rate + ((above.rate - below.rate) * (outdoor - below.c)) / (above.c - below.c)), learned: true };
  return { rate: round1((below ?? above)!.rate), learned: true };
}

/** Lead time in minutes: rate x missing kelvin, within [minLead, maxLead]. Unknown room temperature: maxLead (start early). */
export function leadMinutes(rate: number, room: number | undefined, target: number, minLead: number, maxLead: number): number {
  if (room === undefined) return maxLead;
  const want = Math.max(0, target - room) * rate;
  return Math.round(Math.min(maxLead, Math.max(minLead, want)));
}

/** A finished heat-up as a sample, or undefined when it says too little (heated less than MIN_LEARN_K, or no time). */
export function heatSample(startRoom: number, target: number, minutes: number, outdoor?: number): HeatSample | undefined {
  const kelvin = target - startRoom;
  if (!(kelvin >= MIN_LEARN_K) || !(minutes > 0)) return undefined;
  return { rate: round1(clampRate(minutes / kelvin)), kelvin: round1(kelvin), minutes: Math.round(minutes), ...(outdoor !== undefined && { outdoor: round1(outdoor) }) };
}

/** The model with `s` learned: its band moves toward the sample (plain average for the first few, then exponential). */
export function learn(model: HeatModel | undefined, s: HeatSample, at: number): HeatModel {
  const m: HeatModel = { bands: { ...(model?.bands ?? {}) }, runs: (model?.runs ?? 0) + 1 };
  const key = bandOf(s.outdoor);
  const b = m.bands[key];
  const n = (b?.n ?? 0) + 1;
  const w = Math.max(1 / n, ALPHA);
  m.bands[key] = { rate: round1(b ? b.rate + (s.rate - b.rate) * w : s.rate), n };
  m.last = { ...s, at: new Date(at).toISOString() };
  return m;
}

/** When the room got within REACHED_MARGIN of `target`: the first point at or after `from`, or undefined. */
export function reachedAt(points: { t: number; v: number }[], from: number, target: number): number | undefined {
  return points.find((p) => p.t >= from && p.v >= target - REACHED_MARGIN)?.t;
}

/** A model read back from the store: anything that doesn't look like one is ignored (starts over). */
export function asModel(v: unknown): HeatModel | undefined {
  if (!v || typeof v !== "object") return undefined;
  const m = v as HeatModel;
  if (!m.bands || typeof m.bands !== "object" || typeof m.runs !== "number") return undefined;
  const bands: Record<string, HeatBand> = {};
  for (const [k, b] of Object.entries(m.bands))
    if (b && typeof b.rate === "number" && Number.isFinite(b.rate) && typeof b.n === "number" && b.n > 0) bands[k] = { rate: clampRate(b.rate), n: b.n };
  return { bands, runs: m.runs, ...(m.last && { last: m.last }) };
}

/**
 * The next time `at` (a time spec) falls after `after`, on one of `days` (all when left out); looks a week ahead.
 * Null when it can't be resolved (sun time without location, polar day/night all week).
 */
export function nextTarget(at: string, days: Day[] | undefined, after: Date, loc?: Location): Date | null {
  for (let d = 0; d <= 7; d++) {
    const noon = new Date(after.getFullYear(), after.getMonth(), after.getDate() + d, 12);
    if (days && !days.includes(DAY_NAMES[noon.getDay()]!)) continue;
    const m = resolveTime(at, noon, loc);
    if (m === null) continue;
    const when = new Date(noon.getFullYear(), noon.getMonth(), noon.getDate(), Math.floor(m / 60), m % 60);
    if (when.getTime() > after.getTime()) return when;
  }
  return null;
}
