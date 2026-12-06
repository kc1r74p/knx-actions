// Weather + forecast from Open-Meteo (free, no key) for config.location. One feed for all rules: fetched every
// `every`, flattened to named values ("gusts", "nextHour.rain", "today.pv", ...) for weather triggers and if.weather.

import { parseDuration, type WeatherConfig } from "../core/config";
import type { Location } from "../operators/sun";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

const DAY_FIELDS = ["tempMax", "tempMin", "rain", "rainChance", "sunHours", "gustsMax", "radiation", "pv", "thunderstorm"] as const;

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
  "thunderstorm", // 1 while the weather code is a thunderstorm (95, 96, 99), else 0
  "nextHour.rain", // mm expected in the next hour
  "nextHour.rainChance", // %
  "nextHour.thunderstorm", // 1 if a thunderstorm is forecast for the next hour
  ...DAY_FIELDS.map((f) => `today.${f}`),
  ...DAY_FIELDS.map((f) => `tomorrow.${f}`),
];

/** Air quality and pollen (weather.air: true), from Open-Meteo's air-quality API. Pollen: Europe, in season. */
export const AIR_FIELDS = [
  "air.pm25", // µg/m³
  "air.pm10", // µg/m³
  "air.aqi", // European AQI (0-20 good ... >100 extremely poor)
  "air.usAqi", // US AQI
  "air.ozone", // µg/m³
  "air.no2", // µg/m³
  "pollen.alder", // grains/m³
  "pollen.birch",
  "pollen.grass",
  "pollen.mugwort",
  "pollen.olive",
  "pollen.ragweed",
];
WEATHER_FIELDS.push(...AIR_FIELDS);

const AIR_PARAMS: Record<string, string> = {
  pm2_5: "air.pm25",
  pm10: "air.pm10",
  european_aqi: "air.aqi",
  us_aqi: "air.usAqi",
  ozone: "air.ozone",
  nitrogen_dioxide: "air.no2",
  alder_pollen: "pollen.alder",
  birch_pollen: "pollen.birch",
  grass_pollen: "pollen.grass",
  mugwort_pollen: "pollen.mugwort",
  olive_pollen: "pollen.olive",
  ragweed_pollen: "pollen.ragweed",
};

export function airUrl(loc: Location): string {
  const q = new URLSearchParams({ latitude: String(loc.latitude), longitude: String(loc.longitude), current: Object.keys(AIR_PARAMS).join(","), timezone: "auto" });
  return `https://air-quality-api.open-meteo.com/v1/air-quality?${q}`;
}

/** Air-quality response -> air.* / pollen.* values (missing ones left out). */
export function parseAirQuality(j: any): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [param, field] of Object.entries(AIR_PARAMS)) {
    const n = num(j?.current?.[param]);
    if (n !== undefined) out[field] = r2(n);
  }
  return out;
}

const isStorm = (code: unknown) => (typeof code === "number" ? (code >= 95 ? 1 : 0) : undefined);

const CURRENT = "temperature_2m,relative_humidity_2m,precipitation,cloud_cover,wind_speed_10m,wind_gusts_10m,weather_code,is_day";
const HOURLY = "precipitation,precipitation_probability,weather_code";
const DAILY =
  "temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,sunshine_duration,shortwave_radiation_sum,wind_gusts_10m_max,weather_code";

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
  set("thunderstorm", isStorm(c.weather_code));

  // hourly values are the sum/chance of the hour ending at `time`: the next hour is the first time after now
  const h: Series = j?.hourly ?? {};
  const times = (h.time ?? []) as string[];
  const i = typeof c.time === "string" ? times.findIndex((t) => t > c.time) : -1;
  if (i >= 0) {
    set("nextHour.rain", h.precipitation?.[i]);
    set("nextHour.rainChance", h.precipitation_probability?.[i]);
    set("nextHour.thunderstorm", isStorm(h.weather_code?.[i]));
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
    set(`${day}.thunderstorm`, isStorm(d.weather_code?.[k])); // the day's most severe code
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
      const values = parseOpenMeteo(await this.io.fetch(weatherUrl(this.cfg, this.loc)), this.cfg.pv);
      if (this.cfg.air) {
        try {
          Object.assign(values, parseAirQuality(await this.io.fetch(airUrl(this.loc))));
        } catch (e) {
          log.warn(`weather: air quality fetch failed: ${(e as Error).message}`); // the weather values still count
        }
      }
      this.values = values;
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
