// Time specs used by schedule.at and if.between:
//   "HH:MM"                      fixed local time
//   "sunrise" | "sunset"         sun events (need config.location)
//   "dawn" | "dusk"              civil twilight (sun 6° below horizon)
//   "sunset-30m", "sunrise+1h"   with an offset (duration, see parseDuration)

import { getMoonIllumination, getPosition, getTimes } from "suncalc";
import { parseDuration } from "../core/config";

export interface Location {
  latitude: number;
  longitude: number;
}

export const SUN_EVENTS = ["sunrise", "sunset", "dawn", "dusk"] as const;
const SPEC = /^(?:([01]\d|2[0-3]):([0-5]\d)|(sunrise|sunset|dawn|dusk)(?:([+-])(\w+))?)$/;

export const isSunSpec = (spec: string) => SPEC.exec(spec)?.[3] !== undefined;

/** Returns an error message, or null if the spec is valid. */
export function checkTimeSpec(spec: string, hasLocation: boolean): string | null {
  const m = SPEC.exec(spec ?? "");
  if (!m) return `"${spec}" is not a time: use "HH:MM", "sunrise", "sunset", "dawn", "dusk", optionally with an offset like "sunset-30m"`;
  if (m[5] !== undefined && !parseDuration(m[5])) return `"${spec}": bad offset "${m[5]}"`;
  if (m[3] && !hasLocation) return `"${spec}" needs "location": { "latitude", "longitude" } in the config`;
  return null;
}

const minutesOf = (d: Date) => d.getHours() * 60 + d.getMinutes();

/** Minute of the day an `every` schedule fires at: every N minutes counted from midnight. */
export const everyMatches = (minutes: number, minuteOfDay: number) => minuteOfDay % minutes === 0;

/**
 * When a schedule fires next (local time), after the current minute: `at` today or tomorrow, `every` the next
 * multiple of its minutes (or midnight). null when it can't be known (sun time without location, polar day/night).
 */
export function nextRun(w: { at?: string; every?: string }, now: Date, loc?: Location): Date | null {
  const midnight = (offsetDays: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays);
  const at = (base: Date, minute: number) => new Date(base.getFullYear(), base.getMonth(), base.getDate(), Math.floor(minute / 60), minute % 60);
  const cur = minutesOf(now);
  if (w.every !== undefined) {
    const n = Math.round((parseDuration(w.every) ?? 0) / 60_000);
    if (n < 1) return null;
    const next = (Math.floor(cur / n) + 1) * n;
    return next < 1440 ? at(midnight(0), next) : midnight(1);
  }
  if (w.at === undefined) return null;
  const today = resolveTime(w.at, now, loc);
  if (today !== null && today > cur) return at(midnight(0), today);
  for (let d = 1; d <= 2; d++) {
    const day = midnight(d);
    const m = resolveTime(w.at, new Date(day.getTime() + 12 * 3_600_000), loc); // noon: the sun times of that day
    if (m !== null) return at(day, m);
  }
  return null;
}

/**
 * Minutes after local midnight that `spec` means on the local day of `day`.
 * Null if the sun event doesn't happen that day (polar day/night). Offsets wrap around midnight.
 */
export function resolveTime(spec: string, day: Date, loc?: Location): number | null {
  const m = SPEC.exec(spec);
  if (!m) return null;
  if (m[1] !== undefined) return Number(m[1]) * 60 + Number(m[2]);
  if (!loc) return null;
  const event = sunTimes(day, loc)[m[3] as (typeof SUN_EVENTS)[number]];
  if (!event) return null;
  const offset = m[5] ? Math.trunc(parseDuration(m[5])! / 60_000) * (m[4] === "-" ? -1 : 1) : 0;
  return (((minutesOf(event) + offset) % 1440) + 1440) % 1440;
}

/** Today's sun events as Dates (null when they don't occur), for the local civil day of `day`. */
export function sunTimes(day: Date, loc: Location) {
  const noon = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 12);
  const t = getTimes(noon, loc.latitude, loc.longitude, 0, -noon.getTimezoneOffset());
  return { sunrise: t.sunrise, sunset: t.sunset, dawn: t.dawn, dusk: t.dusk };
}

const hhmmOf = (d: Date | null) =>
  d ? `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}` : null;

/** For /status. */
export function sunToday(loc: Location, now = new Date()) {
  const t = sunTimes(now, loc);
  return Object.fromEntries(SUN_EVENTS.map((k) => [k, hhmmOf(t[k])]));
}

/** Where the sun is: azimuth in compass degrees (0 = N, 90 = E, 180 = S, 270 = W), elevation above the horizon. */
export function sunPosition(at: Date, loc: Location): { azimuth: number; elevation: number } {
  const p = getPosition(at, loc.latitude, loc.longitude);
  const r1 = (n: number) => Math.round(n * 10) / 10;
  return { azimuth: r1(((p.azimuth % 360) + 360) % 360), elevation: r1(p.altitude) };
}

/** Does the position match? azimuth [from, to] runs clockwise and may wrap north ([300, 30]). */
export function sunMatches(
  spec: { azimuth?: [number, number]; elevation?: { above?: number; below?: number } },
  pos: { azimuth: number; elevation: number },
): boolean {
  if (spec.azimuth) {
    const [from, to] = spec.azimuth;
    const inside = from <= to ? pos.azimuth >= from && pos.azimuth <= to : pos.azimuth >= from || pos.azimuth <= to;
    if (!inside) return false;
  }
  const e = spec.elevation;
  if (e?.above !== undefined && !(pos.elevation > e.above)) return false;
  if (e?.below !== undefined && !(pos.elevation < e.below)) return false;
  return true;
}

export const MOON_PHASES = ["new", "first-quarter", "full", "last-quarter"] as const;
export type MoonPhase = (typeof MOON_PHASES)[number];

/** The moon now: phase 0..1 (0 new, 0.25 first quarter, 0.5 full, 0.75 last quarter), lit part in %, waxing. */
export function moonNow(at: Date): { phase: number; illumination: number; waxing: boolean } {
  const m = getMoonIllumination(at);
  return { phase: m.phase, illumination: Math.round(m.fraction * 1000) / 10, waxing: m.waxing };
}

/** Did the phase pass `name` between two readings (phase wraps from 1 to 0 at new moon)? */
export function moonPassed(name: MoonPhase, before: number, now: number): boolean {
  const target = MOON_PHASES.indexOf(name) / 4;
  return now >= before ? before < target && target <= now : target > before || target <= now;
}
