// Room climate from temperature and humidity (Magnus formula): dew point, absolute humidity, the humidity at a cold
// wall (mold risk) and whether airing out would dry the room. Pure.

import type { ClimateCondition } from "../core/config";

/** Saturation vapor pressure over water in hPa (Magnus, good from -45 to 60 °C). */
const saturation = (t: number) => 6.112 * Math.exp((17.62 * t) / (243.12 + t));

/** Dew point in °C. */
export function dewPoint(t: number, rh: number): number {
  const g = Math.log((rh / 100) * (saturation(t) / 6.112));
  return (243.12 * g) / (17.62 - g);
}

/** Water in the air in g/m³. */
export function absoluteHumidity(t: number, rh: number): number {
  return (216.7 * ((rh / 100) * saturation(t))) / (273.15 + t);
}

/** Relative humidity in % at a surface of temperature `ts`, for air of `t` and `rh`. 80 % and more feeds mold. */
export function surfaceHumidity(t: number, rh: number, ts: number): number {
  return ((rh / 100) * saturation(t) * 100) / saturation(ts);
}

const round = (n: number) => Math.round(n * 10) / 10;
const ok = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/**
 * The value of one `if.climate` entry, or undefined when something it needs is unknown. `read` gives the last value of
 * a group address, `weather` a field of the weather feed.
 */
export function climateValue(q: ClimateCondition, read: (ga: string) => unknown, weather: (field: string) => number | undefined): number | undefined {
  const t = read(q.temperature);
  const rh = read(q.humidity);
  if (!ok(t) || !ok(rh) || rh <= 0 || rh > 100) return undefined;
  switch (q.field ?? "dewPoint") {
    case "dewPoint":
      return round(dewPoint(t, rh));
    case "absoluteHumidity":
      return round(absoluteHumidity(t, rh));
    case "moldRisk": {
      const ts = q.surface === undefined ? undefined : read(q.surface);
      return ok(ts) ? round(surfaceHumidity(t, rh, ts)) : undefined;
    }
    case "airing": {
      const ot = weather("temperature");
      const orh = weather("humidity");
      if (!ok(ot) || !ok(orh) || orh <= 0 || orh > 100) return undefined;
      return round(absoluteHumidity(t, rh) - absoluteHumidity(ot, orh));
    }
  }
}
