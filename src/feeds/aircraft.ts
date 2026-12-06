// Aircraft positions from ADS-B: a local receiver (readsb / tar1090 / dump1090-fa aircraft.json), the adsb.lol /
// adsb.fi API (same JSON, "ac" list) or OpenSky Network (/api/states/all, "states" arrays). One feed for all rules:
// polled every `every`, each aircraft with its distance from the center. `aircraft` triggers fire when a matching
// aircraft comes within / leaves a radius (RuleEngine.onAircraft).

import { parseDuration, type AircraftConfig } from "../core/config";
import type { Location } from "../operators/sun";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

export interface Aircraft {
  hex: string; // ICAO 24-bit address, lower case ("~" prefix: non-ICAO, e.g. TIS-B)
  flight?: string; // callsign, trimmed
  lat: number;
  lon: number;
  altitude?: number; // m above sea level: geometric (GNSS) if reported, else barometric; 0 when on the ground
  distance: number; // m from the center, horizontal
  seenPos: number; // seconds since the position was received
}

const FT = 0.3048;
const R = 6_371_000;

/** Great-circle distance in meters. */
export function distanceM(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * rad;
  const dLon = (b.longitude - a.longitude) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** "100m", "2km", "1.5km" -> meters; null if malformed. */
export function parseDistance(s: unknown): number | null {
  if (typeof s !== "string") return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(m|km)\s*$/.exec(s);
  if (!m) return null;
  return Number(m[1]) * (m[2] === "km" ? 1000 : 1);
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const clean = (s: unknown) => (typeof s === "string" && s.trim() ? s.trim() : undefined);

/** Any of the supported JSON shapes -> aircraft with a position, distance from `center`. */
export function parseAircraft(j: any, center: Location, nowSec = Date.now() / 1000): Aircraft[] {
  const out: Aircraft[] = [];
  const push = (a: Omit<Aircraft, "distance">) => out.push({ ...a, distance: Math.round(distanceM(center, { latitude: a.lat, longitude: a.lon })) });

  const list: any[] | undefined = Array.isArray(j?.aircraft) ? j.aircraft : Array.isArray(j?.ac) ? j.ac : undefined;
  for (const a of list ?? []) {
    const lat = num(a?.lat);
    const lon = num(a?.lon);
    if (typeof a?.hex !== "string" || lat === undefined || lon === undefined) continue;
    const geom = num(a.alt_geom);
    const baro = a.alt_baro === "ground" ? 0 : num(a.alt_baro);
    push({
      hex: a.hex.toLowerCase(),
      flight: clean(a.flight),
      lat,
      lon,
      altitude: geom !== undefined ? Math.round(geom * FT) : baro !== undefined ? Math.round(baro * FT) : undefined,
      seenPos: num(a.seen_pos) ?? num(a.seen) ?? 0,
    });
  }

  // OpenSky: [icao24, callsign, country, time_position, last_contact, lon, lat, baro_alt (m), on_ground, ..., geo_alt (m) at 13]
  if (Array.isArray(j?.states))
    for (const s of j.states) {
      if (!Array.isArray(s) || typeof s[0] !== "string") continue;
      const lat = num(s[6]);
      const lon = num(s[5]);
      if (lat === undefined || lon === undefined) continue;
      const alt = s[8] === true ? 0 : (num(s[13]) ?? num(s[7]));
      const tPos = num(s[3]);
      push({
        hex: s[0].toLowerCase(),
        flight: clean(s[1]),
        lat,
        lon,
        altitude: alt !== undefined ? Math.round(alt) : undefined,
        seenPos: tPos !== undefined ? Math.max(0, nowSec - tPos) : 0,
      });
    }
  return out;
}

export interface AircraftIO {
  fetch(url: string): Promise<unknown>;
  now(): number;
}

const defaultIO: AircraftIO = {
  async fetch(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`${new URL(url).host} -> HTTP ${res.status}`);
    return res.json();
  },
  now: () => Date.now(),
};

/**
 * Polls the aircraft JSON and hands the list on (`onUpdate`). When fetches keep failing for `lostAfter`, an empty
 * list is handed on once, so "leave" rules don't wait forever on a dead receiver.
 */
export class AircraftFeed {
  aircraft: Aircraft[] = [];
  private at?: number; // last successful fetch (epoch ms)
  private error?: string;
  private emptied = false;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  readonly center: Location;

  constructor(
    readonly cfg: AircraftConfig,
    location: Location | undefined,
    private onUpdate: (list: Aircraft[]) => void,
    private io: AircraftIO = defaultIO,
  ) {
    this.center = cfg.center ?? location!;
  }

  /** Positions older than lostAfter don't count: the aircraft is gone (landed, out of range). */
  /** The list in a receiver's JSON, nearest first, without keeping it (simulate). */
  parse(json: unknown): Aircraft[] {
    const lost = parseDuration(this.cfg.lostAfter ?? "30s")! / 1000;
    return parseAircraft(json, this.center, this.io.now() / 1000)
      .filter((a) => a.seenPos <= lost)
      .sort((a, b) => a.distance - b.distance);
  }

  ingest(json: unknown, notify = true): Aircraft[] {
    const now = this.io.now();
    this.aircraft = this.parse(json);
    this.at = now;
    this.error = undefined;
    this.emptied = false;
    if (notify) this.onUpdate(this.aircraft);
    return this.aircraft;
  }

  async refresh() {
    try {
      const json = await this.io.fetch(this.cfg.url);
      metrics.aircraftFetches.inc({ result: "ok" });
      this.ingest(json);
    } catch (e) {
      const msg = (e as Error).message;
      if (msg !== this.error) log.warn(`aircraft: fetch failed: ${msg}`);
      this.error = msg;
      metrics.aircraftFetches.inc({ result: "error" });
      const lost = parseDuration(this.cfg.lostAfter ?? "30s")!;
      if (!this.emptied && this.at !== undefined && this.io.now() - this.at >= lost) {
        this.emptied = true;
        this.aircraft = [];
        log.warn(`aircraft: no data for ${this.cfg.lostAfter ?? "30s"}, treating all aircraft as gone`);
        this.onUpdate([]);
      }
    }
  }

  start() {
    const every = parseDuration(this.cfg.every ?? "2s")!;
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
    return {
      at: this.at && new Date(this.at).toISOString(),
      ...(this.error && { error: this.error }),
      count: this.aircraft.length,
      nearest: this.aircraft.slice(0, 5).map(({ hex, flight, distance, altitude }) => ({ hex, flight, distance, altitude })),
    };
  }
}
