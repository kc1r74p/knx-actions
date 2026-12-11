// Public transport departures for `departure` triggers: the next departure per watched stop (line, direction,
// walking time), with delay and cancellation. Providers: MOTIS (Transitous, open data for most of Europe; free for
// non-commercial open-source use, asks for a User-Agent with contact) or a hafas-rest-api instance (transport.rest
// format, e.g. v6.vbb.transport.rest, or a self-hosted db-rest).

import { parseDuration, type DeparturesConfig, type DepartureWatch } from "../core/config";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

export interface Departure {
  line: string;
  direction: string;
  planned: number; // epoch ms
  when: number; // expected (real-time if known, else planned)
  delay: number; // minutes
  realtime: boolean;
  cancelled: boolean;
  platform?: string;
}

export const DEFAULT_MOTIS = "https://api.transitous.org";
const base = (url: string) => url.replace(/\/+$/, "");

export function departuresUrl(cfg: DeparturesConfig, stop: string): string {
  return cfg.provider === "hafas"
    ? `${base(cfg.url!)}/stops/${encodeURIComponent(stop)}/departures?duration=120&results=50&remarks=false`
    : `${base(cfg.url ?? DEFAULT_MOTIS)}/api/v5/stoptimes?stopId=${encodeURIComponent(stop)}&n=50`;
}

const time = (s: unknown) => (typeof s === "string" ? Date.parse(s) : NaN);
const str = (...v: unknown[]) => v.find((x): x is string => typeof x === "string" && x.trim() !== "")?.trim();

/** MOTIS /api/v5/stoptimes: { stopTimes: [{ place: { departure, scheduledDeparture, track }, displayName, headsign, realTime, cancelled }] }. */
export function parseMotis(j: any): Departure[] {
  if (!Array.isArray(j?.stopTimes)) throw new Error(String(j?.error ?? j?.message ?? "no stopTimes in the answer"));
  const out: Departure[] = [];
  for (const s of j.stopTimes) {
    const p = s?.place ?? {};
    if (p.pickupType === "NOT_ALLOWED") continue; // arrival only (end of the line)
    const planned = time(p.scheduledDeparture);
    const real = time(p.departure);
    if (Number.isNaN(planned) && Number.isNaN(real)) continue;
    const plannedAt = Number.isNaN(planned) ? real : planned;
    const realtime = s.realTime === true && !Number.isNaN(real);
    const when = realtime ? real : plannedAt;
    out.push({
      line: str(s.displayName, s.routeShortName, s.tripShortName, s.routeLongName) ?? "?",
      direction: str(s.headsign, s.tripTo?.name) ?? "",
      planned: plannedAt,
      when,
      delay: Math.round((when - plannedAt) / 60_000),
      realtime,
      cancelled: s.cancelled === true || s.tripCancelled === true || p.cancelled === true,
      ...(str(p.track, p.scheduledTrack) && { platform: str(p.track, p.scheduledTrack) }),
    });
  }
  return out;
}

/** hafas-rest-api /stops/:id/departures: { departures: [{ when, plannedWhen, delay (s), line: { name }, direction, platform, cancelled }] }. */
export function parseHafas(j: any): Departure[] {
  const list = Array.isArray(j) ? j : j?.departures;
  if (!Array.isArray(list)) throw new Error(String(j?.message ?? j?.msg ?? "no departures in the answer"));
  const out: Departure[] = [];
  for (const d of list) {
    const planned = time(d?.plannedWhen);
    const real = time(d?.when);
    if (Number.isNaN(planned) && Number.isNaN(real)) continue;
    const plannedAt = Number.isNaN(planned) ? real : planned;
    const realtime = typeof d.delay === "number" || (!Number.isNaN(real) && d.prognosisType != null);
    const when = Number.isNaN(real) ? plannedAt : real;
    out.push({
      line: str(d.line?.name, d.line?.fahrtNr) ?? "?",
      direction: str(d.direction) ?? "",
      planned: plannedAt,
      when,
      delay: typeof d.delay === "number" ? Math.round(d.delay / 60) : Math.round((when - plannedAt) / 60_000),
      realtime,
      cancelled: d.cancelled === true,
      ...(str(d.platform, d.plannedPlatform) && { platform: str(d.platform, d.plannedPlatform) }),
    });
  }
  return out;
}

const norm = (s: string) => s.replace(/\s+/g, "").toLowerCase();

/** The next departure of a watch: matching line and direction, leaving after now + walk (a canceled one counts, so "canceled" can fire). */
export function nextDeparture(list: Departure[], w: DepartureWatch, now: number): Departure | undefined {
  const from = now + (parseDuration(w.walk ?? "0s") ?? 0);
  return list
    .filter((d) => (!w.line || norm(d.line) === norm(w.line)) && (!w.direction || d.direction.toLowerCase().includes(w.direction.toLowerCase())))
    .filter((d) => (d.cancelled ? d.planned : d.when) >= from)
    .sort((a, b) => (a.cancelled ? a.planned : a.when) - (b.cancelled ? b.planned : b.when))[0];
}

const hhmm = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** Values handed to the engine for one watch ({{line}}, {{departs}}, ...); `in` = whole minutes until it leaves. */
export function departureValues(d: Departure, now: number): Record<string, unknown> {
  return {
    delay: d.delay,
    cancelled: d.cancelled,
    in: Math.max(0, Math.floor((d.when - now) / 60_000)),
    line: d.line,
    direction: d.direction,
    planned: hhmm(d.planned),
    departs: hhmm(d.when),
    realtime: d.realtime,
    ...(d.platform && { platform: d.platform }),
  };
}

export interface DepartureIO {
  fetch(url: string): Promise<unknown>;
  now(): number;
}

const version = process.env.APP_VERSION ?? "dev";
const defaultIO: DepartureIO = {
  async fetch(url) {
    // Transitous asks every client for a User-Agent with name, version and a contact: the project page, never user data
    const res = await fetch(url, {
      headers: { accept: "application/json", "user-agent": `knx-actions/${version} (+https://github.com/kc1r74p/knx-actions)` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },
  now: () => Date.now(),
};

/** Polls every watched stop (one request per stop id); hands each watch's next departure to `onUpdate` (RuleEngine.onSource). */
export class DepartureFeed {
  readonly next = new Map<string, Record<string, unknown>>(); // by watch name
  private errors = new Map<string, string>(); // by stop id
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(
    readonly cfg: DeparturesConfig,
    private onUpdate: (watch: string, values: Record<string, unknown>) => void,
    private io: DepartureIO = defaultIO,
  ) {}

  async refresh() {
    const watches = Object.entries(this.cfg.stops);
    const parse = this.cfg.provider === "hafas" ? parseHafas : parseMotis;
    for (const stop of new Set(watches.map(([, w]) => w.stop))) {
      try {
        const list = parse(await this.io.fetch(departuresUrl(this.cfg, stop)));
        const now = this.io.now();
        for (const [name, w] of watches) {
          if (w.stop !== stop) continue;
          const d = nextDeparture(list, w, now);
          if (!d) {
            this.next.delete(name);
            continue;
          }
          const values = departureValues(d, now);
          this.next.set(name, values);
          this.onUpdate(name, values);
        }
        this.errors.delete(stop);
        metrics.departureFetches.inc({ result: "ok" });
      } catch (e) {
        const msg = (e as Error).message;
        if (this.errors.get(stop) !== msg) log.warn(`departures ${stop}: ${msg}`);
        this.errors.set(stop, msg);
        metrics.departureFetches.inc({ result: "error" });
      }
    }
  }

  start() {
    const every = parseDuration(this.cfg.every ?? "2m")!;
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
    return Object.fromEntries(
      Object.entries(this.cfg.stops).map(([n, w]) => [n, { stop: w.stop, ...(this.next.get(n) ?? { next: "none in the next 2 h" }), ...(this.errors.has(w.stop) && { error: this.errors.get(w.stop) }) }]),
    );
  }
}
