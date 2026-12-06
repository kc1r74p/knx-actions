// River and lake levels from official gauges: PEGELONLINE (Germany, federal waterways), the Environment Agency
// flood monitoring API (England) and USGS water services (US). All levels in cm.

import { parseDuration, type WaterConfig, type WaterGauge } from "../core/config";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

export interface GaugeReading {
  level: number; // cm
  trend?: number; // -1 falling, 0 steady, 1 rising (PEGELONLINE only)
  at?: string; // ISO time of the measurement
}

const cm = (n: number) => Math.round(n * 10) / 10;

export function gaugeUrl(g: WaterGauge): string {
  const s = encodeURIComponent(g.station);
  switch (g.source) {
    case "pegelonline":
      return `https://www.pegelonline.wsv.de/webservices/rest-api/v2/stations/${s}/W/currentmeasurement.json`;
    case "ea":
      return `https://environment.data.gov.uk/flood-monitoring/id/stations/${s}/readings?latest`;
    case "usgs":
      return `https://waterservices.usgs.gov/nwis/iv/?format=json&sites=${s}&parameterCd=00065&siteStatus=all`;
  }
}

/** PEGELONLINE currentmeasurement: { timestamp, value (cm), trend }. */
export function parsePegelonline(j: any): GaugeReading {
  if (typeof j?.value !== "number") throw new Error("no current measurement");
  return { level: cm(j.value), ...(typeof j.trend === "number" && { trend: j.trend }), ...(typeof j.timestamp === "string" && { at: new Date(j.timestamp).toISOString() }) };
}

/** Environment Agency readings?latest: the level measure (in m). */
export function parseEa(j: any): GaugeReading {
  const items: any[] = Array.isArray(j?.items) ? j.items : [];
  const r = items.find((i) => typeof i?.value === "number" && /-level-/.test(String(i?.measure ?? ""))) ?? items.find((i) => typeof i?.value === "number");
  if (!r) throw new Error("no level reading");
  return { level: cm(r.value * 100), ...(typeof r.dateTime === "string" && { at: new Date(r.dateTime).toISOString() }) };
}

/** USGS instantaneous values, gage height (00065) in ft. */
export function parseUsgs(j: any): GaugeReading {
  const values: any[] = j?.value?.timeSeries?.[0]?.values?.[0]?.value ?? [];
  const last = values.at(-1);
  const ft = Number(last?.value);
  if (!last || !Number.isFinite(ft) || ft <= -999) throw new Error("no gage height");
  return { level: cm(ft * 30.48), ...(typeof last.dateTime === "string" && { at: new Date(last.dateTime).toISOString() }) };
}

const PARSERS = { pegelonline: parsePegelonline, ea: parseEa, usgs: parseUsgs };

export interface WaterIO {
  fetch(url: string): Promise<unknown>;
}

const defaultIO: WaterIO = {
  async fetch(url) {
    const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },
};

/** Polls all gauges every `every`; hands each fresh reading to `onUpdate` (RuleEngine.onSource). */
export class WaterFeed {
  readonly readings = new Map<string, GaugeReading>();
  private errors = new Map<string, string>();
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(
    readonly cfg: WaterConfig,
    private onUpdate: (gauge: string, values: Record<string, unknown>) => void,
    private io: WaterIO = defaultIO,
  ) {}

  async refresh() {
    for (const [name, g] of Object.entries(this.cfg.gauges)) {
      try {
        const r = PARSERS[g.source](await this.io.fetch(gaugeUrl(g)));
        this.readings.set(name, r);
        this.errors.delete(name);
        metrics.waterFetches.inc({ gauge: name, result: "ok" });
        this.onUpdate(name, { ...r });
      } catch (e) {
        const msg = (e as Error).message;
        if (this.errors.get(name) !== msg) log.warn(`water gauge ${name}: ${msg}`);
        this.errors.set(name, msg);
        metrics.waterFetches.inc({ gauge: name, result: "error" });
      }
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
    return Object.fromEntries(Object.keys(this.cfg.gauges).map((n) => [n, { ...this.readings.get(n), ...(this.errors.has(n) && { error: this.errors.get(n) }) }]));
  }
}
