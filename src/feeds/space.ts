// Space weather and the ISS, for `space` triggers and if.space:
//   kp            NOAA SWPC planetary K index (estimated, 1-minute), 0-9: geomagnetic activity -> aurora chances
//   iss.*         ISS position from wheretheiss.at: elevation above your horizon, ground distance, sunlit, visible
// A visible ISS pass: above 10° elevation, the ISS in sunlight and your sky dark (sun below -6°).

import { parseDuration, type SpaceConfig } from "../core/config";
import { sunPosition, type Location } from "../operators/sun";
import { distanceM } from "./aircraft";
import { metrics } from "../core/metrics";
import { Failures, getJson, PeriodicFeed } from "./feed-base";

export const SPACE_FIELDS = [
  "kp", // planetary K index, 0-9 (estimated, updated every minute)
  "iss.elevation", // degrees above your horizon (negative: below it)
  "iss.distance", // km over ground to the point below the ISS
  "iss.sunlit", // 1 when the ISS is in sunlight
  "iss.visible", // 1 when it can be seen: elevation > 10°, sunlit, your sky dark
];

const R = 6371; // km

/** Elevation angle (degrees) of a point `altKm` above ground, `groundKm` away over the earth's surface. */
export function elevationDeg(groundKm: number, altKm: number): number {
  const g = groundKm / R; // central angle
  return (Math.atan2(Math.cos(g) - R / (R + altKm), Math.sin(g)) * 180) / Math.PI;
}

/** NOAA planetary_k_index_1m.json -> the latest estimated Kp. */
export function parseKp(j: any): number | undefined {
  const last = Array.isArray(j) ? j[j.length - 1] : undefined;
  const kp = last?.estimated_kp ?? last?.kp_index;
  return typeof kp === "number" && Number.isFinite(kp) ? Math.round(kp * 100) / 100 : undefined;
}

/** wheretheiss.at satellite JSON -> iss.* values as seen from `loc` at `now`. */
export function parseIss(j: any, loc: Location, now = new Date()): Record<string, number> {
  const lat = j?.latitude;
  const lon = j?.longitude;
  const alt = j?.altitude;
  if (typeof lat !== "number" || typeof lon !== "number" || typeof alt !== "number") return {};
  const ground = distanceM(loc, { latitude: lat, longitude: lon }) / 1000;
  const elevation = Math.round(elevationDeg(ground, alt) * 10) / 10;
  const sunlit = j.visibility === "daylight" ? 1 : 0;
  const dark = sunPosition(now, loc).elevation < -6;
  return { "iss.elevation": elevation, "iss.distance": Math.round(ground), "iss.sunlit": sunlit, "iss.visible": elevation > 10 && sunlit && dark ? 1 : 0 };
}

export interface SpaceIO {
  fetch(url: string): Promise<unknown>;
}

const defaultIO: SpaceIO = {
  fetch: (url) => getJson(url, { timeoutMs: 10_000, name: "host" }),
};

const KP_URL = "https://services.swpc.noaa.gov/json/planetary_k_index_1m.json";
const ISS_URL = "https://api.wheretheiss.at/v1/satellites/25544";

/** Polls Kp and the ISS every `every`; hands each fresh set of values to `onUpdate` (space triggers). */
export class SpaceFeed extends PeriodicFeed {
  values: Record<string, number> = {};
  private at?: string;
  private failures = new Failures();

  constructor(
    readonly cfg: SpaceConfig,
    private loc: Location,
    private onUpdate: (values: Record<string, number>) => void,
    private io: SpaceIO = defaultIO,
  ) {
    super();
  }

  async refresh() {
    const [kp, iss] = await Promise.allSettled([this.io.fetch(KP_URL), this.io.fetch(ISS_URL)]);
    const values = { ...this.values }; // a failed source keeps its last values
    const errors: string[] = [];
    if (kp.status === "fulfilled") {
      const v = parseKp(kp.value);
      if (v !== undefined) values.kp = v;
    } else errors.push(`kp: ${(kp.reason as Error).message}`);
    if (iss.status === "fulfilled") Object.assign(values, parseIss(iss.value, this.loc));
    else errors.push(`iss: ${(iss.reason as Error).message}`);
    const error = errors.join("; ") || undefined;
    if (error) this.failures.fail("", new Error(error), (m) => `space: ${m}`);
    else this.failures.ok();
    metrics.spaceFetches.inc({ result: error ? "error" : "ok" });
    if (errors.length === 2) return;
    this.values = values;
    this.at = new Date().toISOString();
    this.onUpdate(values);
  }

  protected delay() {
    return parseDuration(this.cfg.every ?? "1m")!;
  }

  status() {
    const error = this.failures.get();
    return { at: this.at, ...(error && { error }), values: this.values };
  }
}
