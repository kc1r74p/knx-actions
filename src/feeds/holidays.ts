// Public holidays (Nager.Date, about 120 countries) and school holidays (OpenHolidays API, mostly Europe), for
// if.holiday / if.schoolHoliday. Fetched for this year and next, refreshed daily.

import { parseDuration, type HolidaysConfig } from "../core/config";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

export interface SchoolHoliday {
  start: string; // YYYY-MM-DD, inclusive
  end: string;
  name: string;
}

/** Local date as YYYY-MM-DD. */
export const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Nager.Date PublicHolidays -> date -> name; regional ones only for `region` (e.g. "DE-BY"). */
export function parseNager(j: unknown, region?: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const h of Array.isArray(j) ? j : []) {
    if (typeof h?.date !== "string") continue;
    const counties: unknown = h.counties;
    const applies = h.global !== false || counties == null || (!!region && Array.isArray(counties) && counties.includes(region.toUpperCase()));
    if (applies) out.set(h.date, String(h.localName ?? h.name ?? "holiday"));
  }
  return out;
}

/** OpenHolidays SchoolHolidays -> periods (nationwide ones, or those of `region`). */
export function parseOpenHolidays(j: unknown, region?: string): SchoolHoliday[] {
  const out: SchoolHoliday[] = [];
  for (const h of Array.isArray(j) ? j : []) {
    if (typeof h?.startDate !== "string" || typeof h?.endDate !== "string") continue;
    const subs: unknown[] = Array.isArray(h.subdivisions) ? h.subdivisions : [];
    if (region && !h.nationwide && subs.length && !subs.some((s: any) => String(s?.code ?? "").toUpperCase() === region.toUpperCase())) continue;
    const names: any[] = Array.isArray(h.name) ? h.name : [];
    out.push({ start: h.startDate, end: h.endDate, name: String((names.find((n) => n?.language === "EN") ?? names[0])?.text ?? "school holiday") });
  }
  return out;
}

export interface HolidayIO {
  fetch(url: string): Promise<unknown>;
}

const defaultIO: HolidayIO = {
  async fetch(url) {
    const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`${new URL(url).host} -> HTTP ${res.status}`);
    return res.json();
  },
};

export class HolidayFeed {
  publicDays?: Map<string, string>; // undefined until the first successful fetch
  school?: SchoolHoliday[];
  private error?: string;
  private at?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(
    readonly cfg: HolidaysConfig,
    private io: HolidayIO = defaultIO,
  ) {}

  async refresh(now = new Date()) {
    const cc = this.cfg.country.toUpperCase();
    const years = [now.getFullYear(), now.getFullYear() + 1];
    try {
      const pub = new Map<string, string>();
      for (const y of years) for (const [d, n] of parseNager(await this.io.fetch(`https://date.nager.at/api/v3/PublicHolidays/${y}/${cc}`), this.cfg.region)) pub.set(d, n);
      this.publicDays = pub;
      if (this.cfg.school) {
        const sub = this.cfg.region ? `&subdivisionCode=${encodeURIComponent(this.cfg.region.toUpperCase())}` : "";
        const url = `https://openholidaysapi.org/SchoolHolidays?countryIsoCode=${cc}${sub}&languageIsoCode=EN&validFrom=${years[0]}-01-01&validTo=${years[1]}-12-31`;
        this.school = parseOpenHolidays(await this.io.fetch(url), this.cfg.region);
      }
      this.at = now.toISOString();
      this.error = undefined;
      metrics.holidayFetches.inc({ result: "ok" });
    } catch (e) {
      const msg = (e as Error).message;
      if (msg !== this.error) log.warn(`holidays: fetch failed: ${msg}`);
      this.error = msg;
      metrics.holidayFetches.inc({ result: "error" });
    }
  }

  /** Name of today's public holiday, "" when none, undefined when unknown. */
  publicHoliday(day: string): string | undefined {
    return this.publicDays ? (this.publicDays.get(day) ?? "") : undefined;
  }

  schoolHoliday(day: string): string | undefined {
    return this.school ? (this.school.find((h) => h.start <= day && day <= h.end)?.name ?? "") : undefined;
  }

  start() {
    const every = parseDuration(this.cfg.every ?? "1d")!;
    const tick = async () => {
      await this.refresh();
      // retry sooner after a failure: a missing list makes if.holiday fail
      if (!this.stopped) this.timer = setTimeout(tick, this.error ? Math.min(every, 15 * 60_000) : every);
    };
    void tick();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  status(now = new Date()) {
    const day = localDay(now);
    return {
      at: this.at,
      ...(this.error && { error: this.error }),
      today: { public: this.publicHoliday(day) || undefined, school: this.schoolHoliday(day) || undefined },
      nextPublic: [...(this.publicDays ?? [])].filter(([d]) => d >= day).slice(0, 3).map(([date, name]) => ({ date, name })),
    };
  }
}
