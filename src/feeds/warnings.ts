// Official warnings, normalized to one shape:
//   nws         US National Weather Service, active alerts for location (api.weather.gov)
//   dwd         German weather service warnings for location, via Bright Sky (api.brightsky.dev)
//   nina        German federal warning app (BBK: civil protection, MoWaS, KATWARN, police, floods) for a district
//   meteoalarm  European weather warnings, one country feed filtered by area name or geocode
// Expired warnings are dropped. A source that fails keeps its last list, so a hiccup never "ends" a warning.

import { parseDuration, type WarningSource, type WarningsConfig } from "../core/config";
import type { Location } from "../operators/sun";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

export const SEVERITIES = ["minor", "moderate", "severe", "extreme"] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface Warning {
  id: string;
  source: WarningSource["source"];
  event: string; // e.g. "Thunderstorm Warning", "FROST", "Warnung Großbrand"
  severity: Severity | "unknown";
  headline: string;
  onset?: string; // ISO
  expires?: string;
}

/** Rank for "at least": unknown counts below minor. */
export const severityRank = (s: string) => SEVERITIES.indexOf(s as Severity);

const sev = (s: unknown): Warning["severity"] => {
  const v = typeof s === "string" ? s.toLowerCase() : "";
  return (SEVERITIES as readonly string[]).includes(v) ? (v as Severity) : "unknown";
};
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export function parseNws(j: any): Warning[] {
  return (Array.isArray(j?.features) ? j.features : []).flatMap((f: any) => {
    const p = f?.properties;
    if (!p || str(p.id) === undefined || p.status !== "Actual" || p.messageType === "Cancel") return [];
    return [{ id: p.id, source: "nws", event: str(p.event) ?? "alert", severity: sev(p.severity), headline: str(p.headline) ?? str(p.event) ?? "", onset: str(p.onset), expires: str(p.ends) ?? str(p.expires) }];
  });
}

/** Bright Sky /alerts?lat&lon (DWD). */
export function parseBrightSky(j: any): Warning[] {
  return (Array.isArray(j?.alerts) ? j.alerts : []).flatMap((a: any) =>
    a && (typeof a.id === "number" || typeof a.id === "string")
      ? [{ id: `dwd-${a.alert_id ?? a.id}`, source: "dwd" as const, event: str(a.event_en) ?? str(a.event_de) ?? "warning", severity: sev(a.severity), headline: str(a.headline_en) ?? str(a.headline_de) ?? "", onset: str(a.onset), expires: str(a.expires) }]
      : [],
  );
}

/** NINA /api31/dashboard/<ARS>.json. */
export function parseNina(j: any): Warning[] {
  return (Array.isArray(j) ? j : []).flatMap((w: any) => {
    const d = w?.payload?.data;
    if (str(w?.id) === undefined || !d || d.msgType === "Cancel" || d.valid === false) return [];
    const title = str(w.i18nTitle?.en) ?? str(w.i18nTitle?.de) ?? str(d.headline) ?? "";
    return [{ id: w.id, source: "nina", event: str(w.i18nTitle?.en) ?? str(d.provider) ?? "warning", severity: sev(d.severity), headline: str(d.headline) ?? title, onset: str(w.effective) ?? str(w.sent), expires: str(w.expires) }];
  });
}

/** Meteoalarm country feed, only warnings with an area whose name contains `area` (or whose geocode equals it). */
export function parseMeteoalarm(j: any, area: string): Warning[] {
  const want = area.toLowerCase();
  return (Array.isArray(j?.warnings) ? j.warnings : []).flatMap((w: any) => {
    const infos: any[] = Array.isArray(w?.alert?.info) ? w.alert.info : [];
    if (!infos.length || w.alert?.msgType === "Cancel") return [];
    const hit = infos.some((i) =>
      (i.area ?? []).some((a: any) => String(a?.areaDesc ?? "").toLowerCase().includes(want) || (a?.geocode ?? []).some((g: any) => String(g?.value).toLowerCase() === want)),
    );
    if (!hit) return [];
    const i = infos.find((x) => String(x.language ?? "").toLowerCase().startsWith("en")) ?? infos[0];
    return [{ id: str(w.alert?.identifier) ?? str(w.uuid) ?? "", source: "meteoalarm", event: str(i.event) ?? "warning", severity: sev(i.severity), headline: str(i.headline) ?? str(i.event) ?? "", onset: str(i.onset), expires: str(i.expires) }];
  });
}

export function sourceUrl(s: WarningSource, loc?: Location): string {
  switch (s.source) {
    case "nws":
      return `https://api.weather.gov/alerts/active?point=${loc!.latitude.toFixed(4)},${loc!.longitude.toFixed(4)}`;
    case "dwd":
      return `https://api.brightsky.dev/alerts?lat=${loc!.latitude}&lon=${loc!.longitude}`;
    case "nina":
      return `https://warnung.bund.de/api31/dashboard/${s.region}.json`;
    case "meteoalarm":
      return `https://feeds.meteoalarm.org/api/v1/warnings/feeds-${s.country}`;
  }
}

export function parseSource(s: WarningSource, j: unknown): Warning[] {
  switch (s.source) {
    case "nws":
      return parseNws(j);
    case "dwd":
      return parseBrightSky(j);
    case "nina":
      return parseNina(j);
    case "meteoalarm":
      return parseMeteoalarm(j, s.area!);
  }
}

export interface WarningIO {
  fetch(url: string): Promise<unknown>;
  now(): number;
}

const defaultIO: WarningIO = {
  async fetch(url) {
    // api.weather.gov rejects requests without a User-Agent
    const res = await fetch(url, { headers: { "user-agent": "knx-actions", accept: "application/geo+json, application/json" }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`${new URL(url).host} -> HTTP ${res.status}`);
    return res.json();
  },
  now: () => Date.now(),
};

/** Polls all sources every `every`; hands the merged list of active warnings to `onUpdate` (RuleEngine.onWarnings). */
export class WarningFeed {
  private bySource = new Map<number, Warning[]>(); // source index -> its last good list
  private errors = new Map<number, string>();
  private at?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(
    readonly cfg: WarningsConfig,
    private loc: Location | undefined,
    private onUpdate: (list: Warning[]) => void,
    private io: WarningIO = defaultIO,
  ) {}

  /** Active warnings: not expired, unique by id. */
  get warnings(): Warning[] {
    const now = this.io.now();
    const seen = new Set<string>();
    return [...this.bySource.values()].flat().filter((w) => {
      if (w.expires && Date.parse(w.expires) < now) return false;
      if (seen.has(w.id)) return false;
      seen.add(w.id);
      return true;
    });
  }

  async refresh() {
    await Promise.all(
      this.cfg.sources.map(async (s, i) => {
        try {
          this.bySource.set(i, parseSource(s, await this.io.fetch(sourceUrl(s, this.loc))));
          this.errors.delete(i);
          metrics.warningFetches.inc({ source: s.source, result: "ok" });
        } catch (e) {
          const msg = (e as Error).message;
          if (this.errors.get(i) !== msg) log.warn(`warnings (${s.source}): fetch failed: ${msg}`);
          this.errors.set(i, msg);
          metrics.warningFetches.inc({ source: s.source, result: "error" });
        }
      }),
    );
    if (this.bySource.size === 0) return; // nothing known yet: no baseline from an empty guess
    this.at = new Date(this.io.now()).toISOString();
    this.onUpdate(this.warnings);
  }

  start() {
    const every = parseDuration(this.cfg.every ?? "5m")!;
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
    const errors = [...this.errors].map(([i, e]) => `${this.cfg.sources[i]!.source}: ${e}`);
    return { at: this.at, ...(errors.length && { errors }), active: this.warnings };
  }
}
