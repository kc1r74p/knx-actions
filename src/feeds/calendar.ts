// Calendars from iCalendar (ICS) URLs: Nextcloud/CalDAV export links, Google's secret iCal address, Outlook's
// published calendar, a waste collection calendar. Hand-written parser: events, all-day events, TZID, recurring
// events (RRULE: DAILY/WEEKLY/MONTHLY/YEARLY with INTERVAL, COUNT, UNTIL, BYDAY, BYMONTHDAY, BYMONTH), EXDATE and
// moved single occurrences (RECURRENCE-ID).

import { parseDuration, type CalendarConfig } from "../core/config";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

/** One occurrence of an event. */
export interface Occurrence {
  summary: string;
  start: number; // epoch ms
  end: number;
  allDay: boolean;
  location?: string;
  uid?: string;
}

interface Wall {
  y: number;
  mo: number; // 1-12
  d: number;
  h: number;
  mi: number;
  s: number;
}

interface Stamp {
  wall: Wall;
  tz?: string; // IANA zone, "UTC", or undefined = local (floating and all-day)
  date: boolean; // VALUE=DATE
}

interface Rrule {
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
  interval: number;
  count?: number;
  until?: number;
  byday?: { n?: number; wd: number }[]; // wd: 0 = Sunday
  bymonthday?: number[];
  bymonth?: number[];
}

interface VEvent {
  uid?: string;
  summary: string;
  location?: string;
  start: Stamp;
  end?: Stamp;
  duration?: number; // ms
  rrule?: Rrule;
  exdates: number[];
  recurrenceId?: number;
  cancelled: boolean;
}

const WD = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

const fmts = new Map<string, Intl.DateTimeFormat>();
/** Offset of `tz` from UTC at the instant `ms`, in ms. */
function offsetMs(ms: number, tz: string): number {
  let f = fmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    fmts.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!) - Math.floor(ms / 1000) * 1000;
}

/** Wall clock time in a zone -> epoch ms. Unknown zones (e.g. Windows names from Outlook) count as local time. */
export function wallToMs(w: Wall, tz?: string): number {
  const guess = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
  if (tz === "UTC") return guess;
  if (tz) {
    try {
      const first = guess - offsetMs(guess, tz);
      return guess - offsetMs(first, tz); // second pass: right offset around DST changes
    } catch {
      // not an IANA zone
    }
  }
  return new Date(w.y, w.mo - 1, w.d, w.h, w.mi, w.s).getTime();
}

/** Calendar day arithmetic on a wall time (DST-free, via UTC). */
function addDays(w: Wall, n: number): Wall {
  const d = new Date(Date.UTC(w.y, w.mo - 1, w.d + n));
  return { ...w, y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate() };
}
const weekday = (w: Wall) => new Date(Date.UTC(w.y, w.mo - 1, w.d)).getUTCDay();
const daysIn = (y: number, mo: number) => new Date(Date.UTC(y, mo, 0)).getUTCDate();
const dayKey = (w: Wall) => w.y * 10000 + w.mo * 100 + w.d;

function parseStamp(value: string, params: Record<string, string>): Stamp | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(value.trim());
  if (!m) return undefined;
  const wall = { y: +m[1]!, mo: +m[2]!, d: +m[3]!, h: +(m[4] ?? 0), mi: +(m[5] ?? 0), s: +(m[6] ?? 0) };
  const date = !m[4] || params.VALUE === "DATE";
  return { wall, date, tz: date ? undefined : m[7] ? "UTC" : params.TZID?.replace(/^"|"$/g, "") };
}

const stampMs = (s: Stamp) => wallToMs(s.wall, s.tz);

/** "PT1H30M", "P1D" -> ms. */
function parseIcsDuration(v: string): number | undefined {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v.trim());
  if (!m) return undefined;
  const [w, d, h, mi, s] = m.slice(2).map((x) => Number(x ?? 0)) as [number, number, number, number, number];
  return (m[1] === "-" ? -1 : 1) * ((((w * 7 + d) * 24 + h) * 60 + mi) * 60 + s) * 1000;
}

function parseRrule(v: string): Rrule | undefined {
  const p = Object.fromEntries(v.split(";").map((kv) => kv.split("=") as [string, string]));
  if (!["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(p.FREQ ?? "")) return undefined; // HOURLY etc.: not supported
  const until = p.UNTIL ? parseStamp(p.UNTIL, {}) : undefined;
  return {
    freq: p.FREQ as Rrule["freq"],
    interval: Math.max(1, Number(p.INTERVAL ?? 1) || 1),
    ...(p.COUNT && { count: Number(p.COUNT) }),
    // an all-day UNTIL includes that whole day
    ...(until && { until: until.date ? wallToMs(addDays(until.wall, 1), undefined) - 1 : stampMs(until) }),
    ...(p.BYDAY && {
      byday: p.BYDAY.split(",").flatMap((x) => {
        const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(x.trim());
        return m ? [{ ...(m[1] && { n: Number(m[1]) }), wd: WD.indexOf(m[2]!) }] : [];
      }),
    }),
    ...(p.BYMONTHDAY && { bymonthday: p.BYMONTHDAY.split(",").map(Number) }),
    ...(p.BYMONTH && { bymonth: p.BYMONTH.split(",").map(Number) }),
  };
}

const unescape = (v: string) => v.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");

/** ICS text -> events (VEVENTs only). */
export function parseIcs(text: string): VEvent[] {
  const lines = text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/); // unfold continuation lines
  const out: VEvent[] = [];
  let cur: Partial<VEvent> & { exdates: number[] } | undefined;
  let depth = 0; // VALARM etc. inside an event
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") {
      cur = { exdates: [], cancelled: false, summary: "" };
      depth = 0;
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("BEGIN:")) depth++;
    else if (line === "END:VEVENT") {
      if (cur.start) out.push(cur as VEvent);
      cur = undefined;
    } else if (line.startsWith("END:")) depth--;
    if (!cur || depth > 0) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const [name, ...rawParams] = line.slice(0, colon).split(";");
    const params = Object.fromEntries(rawParams.map((p) => p.split("=") as [string, string]));
    const value = line.slice(colon + 1);
    switch (name!.toUpperCase()) {
      case "UID":
        cur.uid = value;
        break;
      case "SUMMARY":
        cur.summary = unescape(value);
        break;
      case "LOCATION":
        cur.location = unescape(value);
        break;
      case "STATUS":
        cur.cancelled = value.trim().toUpperCase() === "CANCELLED";
        break;
      case "DTSTART":
        cur.start = parseStamp(value, params);
        break;
      case "DTEND":
        cur.end = parseStamp(value, params);
        break;
      case "DURATION":
        cur.duration = parseIcsDuration(value);
        break;
      case "RRULE":
        cur.rrule = parseRrule(value);
        break;
      case "EXDATE":
        for (const v of value.split(",")) {
          const s = parseStamp(v, params);
          if (s) cur.exdates.push(stampMs(s));
        }
        break;
      case "RECURRENCE-ID": {
        const s = parseStamp(value, params);
        if (s) cur.recurrenceId = stampMs(s);
        break;
      }
    }
  }
  return out;
}

/** Candidate days of one period of a rule, in order. */
function periodDays(r: Rrule, base: Wall, k: number): Wall[] {
  const monthDays = (y: number, mo: number): Wall[] => {
    const n = daysIn(y, mo);
    const at = (d: number) => ({ ...base, y, mo, d });
    if (r.byday?.length) {
      const days: Wall[] = [];
      for (const { n: nth, wd } of r.byday) {
        const all: Wall[] = [];
        for (let d = 1; d <= n; d++) if (weekday(at(d)) === wd) all.push(at(d));
        if (nth === undefined) days.push(...all);
        else {
          const pick = nth > 0 ? all[nth - 1] : all[all.length + nth];
          if (pick) days.push(pick);
        }
      }
      return days;
    }
    const want = r.bymonthday ?? [base.d];
    return want.map((d) => (d < 0 ? n + d + 1 : d)).filter((d) => d >= 1 && d <= n).map(at);
  };
  let days: Wall[];
  switch (r.freq) {
    case "DAILY":
      days = [addDays(base, k * r.interval)];
      if (r.byday) days = days.filter((d) => r.byday!.some((b) => b.wd === weekday(d)));
      break;
    case "WEEKLY": {
      const monday = addDays(base, -((weekday(base) + 6) % 7) + 7 * k * r.interval);
      const wds = r.byday?.map((b) => b.wd) ?? [weekday(base)];
      days = wds.map((wd) => addDays(monday, (wd + 6) % 7));
      break;
    }
    case "MONTHLY": {
      const m = base.mo - 1 + k * r.interval;
      days = monthDays(base.y + Math.floor(m / 12), (m % 12) + 1);
      break;
    }
    case "YEARLY": {
      const y = base.y + k * r.interval;
      days = (r.bymonth ?? [base.mo]).flatMap((mo) => monthDays(y, mo));
      break;
    }
  }
  if (r.bymonth && r.freq !== "YEARLY") days = days.filter((d) => r.bymonth!.includes(d.mo));
  return days.sort((a, b) => dayKey(a) - dayKey(b));
}

/** Start times (ms) of an event's occurrences up to `to`, oldest first. */
function* startsOf(ev: VEvent, to: number): Generator<number> {
  const first = stampMs(ev.start);
  if (!ev.rrule) {
    if (first <= to) yield first;
    return;
  }
  const r = ev.rrule;
  const ex = new Set(ev.exdates);
  let count = 0;
  for (let k = 0; k < 20_000; k++) {
    for (const day of periodDays(r, ev.start.wall, k)) {
      if (dayKey(day) < dayKey(ev.start.wall)) continue;
      const ms = wallToMs(day, ev.start.tz);
      if (r.until !== undefined && ms > r.until) return;
      if (r.count !== undefined && ++count > r.count) return;
      if (ms > to) return;
      if (!ex.has(ms)) yield ms;
    }
  }
}

/** All occurrences that overlap [from, to], sorted by start. */
export function expand(events: VEvent[], from: number, to: number): Occurrence[] {
  // moved/changed single occurrences replace the original slot of their series
  const moved = new Map<string, Set<number>>();
  for (const e of events) if (e.uid && e.recurrenceId !== undefined) (moved.get(e.uid) ?? moved.set(e.uid, new Set()).get(e.uid)!).add(e.recurrenceId);
  const out: Occurrence[] = [];
  for (const e of events) {
    if (e.cancelled) continue;
    const series = e.recurrenceId === undefined && e.uid ? moved.get(e.uid) : undefined;
    for (const start of startsOf(e, to)) {
      if (series?.has(start)) continue;
      let end: number;
      if (e.start.date) {
        // all-day: whole days in local time (DTEND is exclusive)
        const days = e.end ? Math.max(1, Math.round((Date.UTC(e.end.wall.y, e.end.wall.mo - 1, e.end.wall.d) - Date.UTC(e.start.wall.y, e.start.wall.mo - 1, e.start.wall.d)) / 86_400_000)) : 1;
        const d = new Date(start);
        end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime();
      } else end = start + (e.end ? stampMs(e.end) - stampMs(e.start) : (e.duration ?? 0));
      if (end <= from && !(end === start && start >= from)) continue;
      out.push({ summary: e.summary, start, end, allDay: e.start.date, ...(e.location && { location: e.location }), ...(e.uid && { uid: e.uid }) });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Occurrences matching a trigger / if.calendar filter (text in the summary, case-insensitive). */
export const matching = (list: Occurrence[], match?: string) => (match ? list.filter((o) => o.summary.toLowerCase().includes(match.toLowerCase())) : list);

export interface CalendarIO {
  fetch(url: string, headers?: Record<string, string>): Promise<string>;
}

const defaultIO: CalendarIO = {
  async fetch(url, headers) {
    const res = await fetch(url.replace(/^webcal:/i, "https:"), { headers, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  },
};

const DAY = 86_400_000;

/** Fetches each calendar every `every` and keeps the occurrences from 2 days back to 60 days ahead. */
export class CalendarFeed {
  readonly occurrences = new Map<string, Occurrence[]>();
  private errors = new Map<string, string>();
  private at = new Map<string, string>();
  private timers: ReturnType<typeof setTimeout>[] = [];
  private stopped = false;

  constructor(
    readonly cfg: Record<string, CalendarConfig>,
    private io: CalendarIO = defaultIO,
  ) {}

  async refresh(name: string, now = Date.now()) {
    const c = this.cfg[name]!;
    try {
      const events = parseIcs(await this.io.fetch(c.url, c.headers));
      this.occurrences.set(name, expand(events, now - 2 * DAY, now + 60 * DAY));
      this.at.set(name, new Date(now).toISOString());
      this.errors.delete(name);
      metrics.calendarFetches.inc({ calendar: name, result: "ok" });
    } catch (e) {
      const msg = (e as Error).message;
      if (this.errors.get(name) !== msg) log.warn(`calendar ${name}: fetch failed: ${msg}`);
      this.errors.set(name, msg);
      metrics.calendarFetches.inc({ calendar: name, result: "error" });
    }
  }

  start() {
    for (const name of Object.keys(this.cfg)) {
      const every = parseDuration(this.cfg[name]!.every ?? "15m")!;
      const tick = async () => {
        await this.refresh(name);
        if (!this.stopped) this.timers.push(setTimeout(tick, every));
      };
      void tick();
    }
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
  }

  status(now = Date.now()) {
    return Object.fromEntries(
      Object.keys(this.cfg).map((name) => [
        name,
        {
          at: this.at.get(name),
          ...(this.errors.has(name) && { error: this.errors.get(name) }),
          next: (this.occurrences.get(name) ?? [])
            .filter((o) => o.end > now)
            .slice(0, 5)
            .map((o) => ({ summary: o.summary, start: new Date(o.start).toISOString(), end: new Date(o.end).toISOString(), ...(o.allDay && { allDay: true }) })),
        },
      ]),
    );
  }
}
