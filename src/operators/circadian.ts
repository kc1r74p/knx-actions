// Circadian light: color temperature and brightness that follow the sun, for {{circadian.*}} placeholders.
//   kelvin     rises from minKelvin (sun at or below the horizon) to maxKelvin (solar noon), in step with the
//              sun's elevation; on days the sun doesn't set (polar day) the lowest point is the midnight sun
//   brightness maxBrightness while the sun is up, fades to minBrightness until it is 6° below (civil dusk)
//   sleep      a fixed window (time specs, may wrap midnight) where both stay at their minimum
// Pure: no IO, the caller passes the time and location.

import { getPosition, getTimes } from "suncalc";
import { resolveTime, type Location } from "./sun";

export interface CircadianSettings {
  minKelvin?: number; // default 2200
  maxKelvin?: number; // default 5500
  minBrightness?: number; // % at night, default 20
  maxBrightness?: number; // % by day, default 100
  sleep?: [string, string]; // ["22:30", "06:30"]: values stay at the minimum
}

export interface CircadianValues {
  kelvin: number;
  mired: number; // 1,000,000 / kelvin (Hue "mirek", Zigbee color_temp)
  brightness: number; // %
  color: string; // "#rrggbb" of the color temperature (for RGB lights like WLED)
  percent: number; // 0 (night) .. 100 (solar noon): where in the curve we are
  sleep: boolean;
}

export const CIRCADIAN_DEFAULTS = { minKelvin: 2200, maxKelvin: 5500, minBrightness: 20, maxBrightness: 100 } as const;

/** Elevation in degrees below which brightness is at its minimum (civil twilight ends). */
const DARK = -6;

const elevation = (at: Date, loc: Location) => getPosition(at, loc.latitude, loc.longitude).altitude; // degrees

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** Is `now` inside the [from, to) window of time specs (wraps midnight)? false when a sun time doesn't occur. */
export function inWindow(window: [string, string], now: Date, loc?: Location): boolean {
  const from = resolveTime(window[0], now, loc);
  const to = resolveTime(window[1], now, loc);
  if (from === null || to === null || from === to) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  return from < to ? cur >= from && cur < to : cur >= from || cur < to;
}

/** Approximate sRGB of a black body at `kelvin` (Tanner Helland's fit), as "#rrggbb". */
export function kelvinToHex(kelvin: number): string {
  const t = kelvin / 100;
  const r = t <= 66 ? 255 : 329.698727446 * (t - 60) ** -0.1332047592;
  const g = t <= 66 ? 99.4708025861 * Math.log(t) - 161.1195681661 : 288.1221695283 * (t - 60) ** -0.0755148492;
  const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  const hex = (c: number) => Math.round(Math.min(255, Math.max(0, c))).toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

/** Circadian values at `now` for `loc`. */
export function circadian(now: Date, loc: Location, s: CircadianSettings = {}): CircadianValues {
  const minK = s.minKelvin ?? CIRCADIAN_DEFAULTS.minKelvin;
  const maxK = s.maxKelvin ?? CIRCADIAN_DEFAULTS.maxKelvin;
  const minB = s.minBrightness ?? CIRCADIAN_DEFAULTS.minBrightness;
  const maxB = s.maxBrightness ?? CIRCADIAN_DEFAULTS.maxBrightness;
  const sleep = s.sleep !== undefined && inWindow(s.sleep, now, loc);

  let p = 0;
  let b = 0;
  if (!sleep) {
    // the local day's highest and lowest sun (solarNoon / nadir always exist, also in polar day and night)
    const noonDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
    const t = getTimes(noonDate, loc.latitude, loc.longitude);
    const high = elevation(t.solarNoon, loc);
    const low = Math.max(0, elevation(t.nadir, loc)); // > 0 only when the sun doesn't set
    const e = elevation(now, loc);
    p = high > low ? clamp01((e - low) / (high - low)) : 0; // polar night: high <= 0
    b = clamp01((e - DARK) / -DARK);
  }
  const kelvin = Math.round(minK + (maxK - minK) * p);
  return {
    kelvin,
    mired: Math.round(1_000_000 / kelvin),
    brightness: Math.round(minB + (maxB - minB) * b),
    color: kelvinToHex(kelvin),
    percent: Math.round(p * 100),
    sleep,
  };
}

/** Does an action (or any nested value) use a {{circadian...}} placeholder? */
export const usesCircadian = (v: unknown) => /\{\{\s*circadian\b/.test(JSON.stringify(v) ?? "");
