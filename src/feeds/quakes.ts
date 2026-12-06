// Earthquakes from the USGS real-time feed (GeoJSON, last hour, worldwide). Small quakes are listed mostly for the
// US; worldwide the feed is complete from about magnitude 4.5, minutes to ~20 minutes after the quake.

import { parseDuration, type EarthquakesConfig } from "../core/config";
import { distanceM } from "./aircraft";
import type { Location } from "../operators/sun";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

export interface Quake {
  id: string;
  magnitude: number;
  place?: string;
  time: string; // ISO
  url?: string;
  depth?: number; // km
  distance: number; // km from location
}

export const USGS_URL = "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_hour.geojson";

/** USGS GeoJSON -> quakes with their distance from `loc`, newest first. */
export function parseQuakes(j: any, loc: Location): Quake[] {
  const out: Quake[] = [];
  for (const f of Array.isArray(j?.features) ? j.features : []) {
    const p = f?.properties ?? {};
    const [lon, lat, depth] = Array.isArray(f?.geometry?.coordinates) ? f.geometry.coordinates : [];
    if (typeof f?.id !== "string" || typeof p.mag !== "number" || typeof lat !== "number" || typeof lon !== "number") continue;
    out.push({
      id: f.id,
      magnitude: Math.round(p.mag * 10) / 10,
      ...(typeof p.place === "string" && { place: p.place }),
      time: new Date(typeof p.time === "number" ? p.time : Date.now()).toISOString(),
      ...(typeof p.url === "string" && { url: p.url }),
      ...(typeof depth === "number" && { depth: Math.round(depth) }),
      distance: Math.round(distanceM(loc, { latitude: lat, longitude: lon }) / 1000),
    });
  }
  return out.sort((a, b) => b.time.localeCompare(a.time));
}

export interface QuakeIO {
  fetch(url: string): Promise<unknown>;
}

const defaultIO: QuakeIO = {
  async fetch(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`USGS -> HTTP ${res.status}`);
    return res.json();
  },
};

/** Polls the feed; hands each list to `onUpdate` (RuleEngine.onQuakes, which remembers what it has seen). */
export class QuakeFeed {
  quakes: Quake[] = [];
  private at?: string;
  private error?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(
    readonly cfg: EarthquakesConfig,
    private loc: Location,
    private onUpdate: (list: Quake[]) => void,
    private io: QuakeIO = defaultIO,
  ) {}

  async refresh() {
    try {
      this.quakes = parseQuakes(await this.io.fetch(USGS_URL), this.loc);
      this.at = new Date().toISOString();
      this.error = undefined;
      metrics.quakeFetches.inc({ result: "ok" });
      this.onUpdate(this.quakes);
    } catch (e) {
      const msg = (e as Error).message;
      if (msg !== this.error) log.warn(`earthquakes: fetch failed: ${msg}`);
      this.error = msg;
      metrics.quakeFetches.inc({ result: "error" });
    }
  }

  start() {
    const every = parseDuration(this.cfg.every ?? "1m")!;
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
    return { at: this.at, ...(this.error && { error: this.error }), lastHour: this.quakes.slice(0, 5) };
  }
}
