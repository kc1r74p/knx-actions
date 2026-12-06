// Weather + forecast from Open-Meteo (free, no key) for config.location. One feed for all rules: fetched every
// `every`, flattened to named values ("gusts", "nextHour.rain", "today.pv", ...) for weather triggers and if.weather.

import { parseDuration, type WeatherConfig } from "./config";
import type { Location } from "./sun";
import { metrics } from "./metrics";
import { log } from "./log";

const DAY_FIELDS = ["tempMax", "tempMin", "rain", "rainChance", "sunHours", "gustsMax", "radiation", "pv"] as const;

/** Every field a weather trigger or condition can use. */
export const WEATHER_FIELDS = [
  "temperature", // °C
  "humidity", // %
  "wind", // km/h
  "gusts", // km/h
  "rain", // mm in the last hour (rain + showers + snow as water)
  "cloud", // %
  "code", // WMO weather code
  "isDay", // 1 day, 0 night
  "nextHour.rain", // mm expected in the next hour
  "nextHour.rainChance", // %
  ...DAY_FIELDS.map((f) => `today.${f}`),
  ...DAY_FIELDS.map((f) => `tomorrow.${f}`),
];

const CURRENT = "temperature_2m,relative_humidity_2m,precipitation,cloud_cover,wind_speed_10m,wind_gusts_10m,weather_code,is_day";
const HOURLY = "precipitation,precipitation_probability";
const DAILY =
  "temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,sunshine_duration,shortwave_radiation_sum,wind_gusts_10m_max";

export function weatherUrl(cfg: WeatherConfig, loc: Location): string {
  const q = new URLSearchParams({
    latitude: String(loc.latitude),
    longitude: String(loc.longitude),
    current: CURRENT,
    hourly: HOURLY,
    daily: DAILY,
    timezone: "auto",
    forecast_days: "2",
    wind_speed_unit: "kmh",
  });
  return `${cfg.url ?? "https://api.open-meteo.com/v1/forecast"}?${q}`;
}

type Series = Record<string, (number | null)[] | string[] | undefined>;
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Open-Meteo response -> flat values. Missing values are left out (never match). */
export function parseOpenMeteo(j: any, pv?: WeatherConfig["pv"]): Record<string, number> {
  const out: Record<string, number> = {};
  const set = (k: string, v: unknown) => {
    const n = num(v);
    if (n !== undefined) out[k] = r2(n);
  };
  const c = j?.current ?? {};
  set("temperature", c.temperature_2m);
  set("humidity", c.relative_humidity_2m);
  set("wind", c.wind_speed_10m);
  set("gusts", c.wind_gusts_10m);
  set("rain", c.precipitation);
  set("cloud", c.cloud_cover);
  set("code", c.weather_code);
  set("isDay", c.is_day);

  // hourly values are the sum/chance of the hour ending at `time`: the next hour is the first time after now
  const h: Series = j?.hourly ?? {};
  const times = (h.time ?? []) as string[];
  const i = typeof c.time === "string" ? times.findIndex((t) => t > c.time) : -1;
  if (i >= 0) {
    set("nextHour.rain", h.precipitation?.[i]);
    set("nextHour.rainChance", h.precipitation_probability?.[i]);
  }

  const d: Series = j?.daily ?? {};
  (["today", "tomorrow"] as const).forEach((day, k) => {
    set(`${day}.tempMax`, d.temperature_2m_max?.[k]);
    set(`${day}.tempMin`, d.temperature_2m_min?.[k]);
    set(`${day}.rain`, d.precipitation_sum?.[k]);
    set(`${day}.rainChance`, d.precipitation_probability_max?.[k]);
    const sun = num(d.sunshine_duration?.[k]); // seconds
    if (sun !== undefined) set(`${day}.sunHours`, sun / 3600);
    set(`${day}.gustsMax`, d.wind_gusts_10m_max?.[k]);
    const mj = num(d.shortwave_radiation_sum?.[k]); // MJ/m² on a horizontal surface
    if (mj !== undefined) {
      const kwh = mj / 3.6;
      set(`${day}.radiation`, kwh);
      if (pv) set(`${day}.pv`, kwh * pv.kwp * (pv.factor ?? 0.8));
    }
  });
  return out;
}

export interface WeatherIO {
  fetch(url: string): Promise<unknown>;
}

const defaultIO: WeatherIO = {
  async fetch(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`open-meteo -> HTTP ${res.status}`);
    return res.json();
  },
};

/** Polls Open-Meteo; hands every fresh set of values to `onUpdate` (the engine's weather triggers). */
export class WeatherFeed {
  values: Record<string, number> = {};
  private at?: string;
  private error?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(
    readonly cfg: WeatherConfig,
    private loc: Location,
    private onUpdate: (values: Record<string, number>) => void,
    private io: WeatherIO = defaultIO,
  ) {}

  async refresh() {
    try {
      this.values = parseOpenMeteo(await this.io.fetch(weatherUrl(this.cfg, this.loc)), this.cfg.pv);
      this.at = new Date().toISOString();
      this.error = undefined;
      metrics.weatherFetches.inc({ result: "ok" });
      this.onUpdate(this.values);
    } catch (e) {
      this.error = (e as Error).message;
      metrics.weatherFetches.inc({ result: "error" });
      log.warn(`weather: fetch failed: ${this.error}`);
    }
  }

  start() {
    const every = parseDuration(this.cfg.every ?? "15m")!;
    const tick = async () => {
      await this.refresh();
      if (!this.stopped) this.timer = setTimeout(tick, every);
    };
    void tick();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  status() {
    return { at: this.at, ...(this.error && { error: this.error }), values: this.values };
  }
}
