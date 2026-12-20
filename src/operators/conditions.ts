// The `if` part of a rule: why conditions fail (for the trace), or null when they all hold.

import type { Warning } from "../feeds/warnings";
import { moonNow, resolveTime, sunMatches, sunPosition, type Location } from "./sun";
import { parseDuration, type Conditions, type DerivedConfig, type Day, type StateCondition } from "../core/config";
import { matching, type Occurrence } from "../feeds/calendar";
import { localDay } from "../feeds/holidays";
import { matchesValue, matchingWarnings, seenKey } from "./match";
import { inDateRange, MONTHS, parseMonths, seasonOf } from "./dates";
import { aggregate } from "./aggregate";
import type { HistoryCondition } from "./history";
import { climateValue } from "./climate";
import { priceRank, type RankSlot } from "./pricerank";
import { anomalyText, isAnomalous, type AnomalyReading, type AnomalySpec } from "./anomaly";

const DAYS: Day[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** Last known value of a GA; undefined when unknown. */
export type StateLookup = (c: StateCondition) => unknown;

/** Presence of a person: true home, false away, undefined unknown. */
export type HomeLookup = (person: string) => boolean | undefined;

/** Current price and weather values for if.price / if.weather; undefined = unknown (never matches). */
export interface FeedLookups {
  price?: () => number | undefined;
  /** Price slots, for the rank of the current price (if.price cheapest / expensive). */
  priceSlots?: () => RankSlot[] | undefined;
  /** A derived value (top-level `derived`); undefined = unknown. */
  derived?: (name: string) => number | undefined;
  /** A formula without a name (if.compare). */
  compute?: (d: DerivedConfig) => number | undefined;
  /** Is a named tariff window on now (if.tariff); undefined = no such tariff. */
  tariff?: (name: string) => boolean | undefined;
  weather?: (field: string) => number | undefined;
  /** Reachability monitor: true up, false down, undefined unknown. */
  reachable?: (monitor: string) => boolean | undefined;
  renewable?: () => number | undefined; // current renewable share %
  space?: (field: string) => number | undefined;
  warnings?: () => Warning[] | undefined;
  calendar?: (name: string) => Occurrence[] | undefined;
  variable?: (name: string) => unknown;
  limited?: () => boolean | undefined;
  /** OwnTracks: zones a person is in now, m from home; undefined = unknown. */
  zones?: (person: string) => string[] | undefined;
  distance?: (person: string) => number | undefined;
  /** Appliance state (idle, running, done); undefined unknown. */
  appliance?: (name: string) => string | undefined;
  /** Connector statuses of a wallbox (OCPP); undefined while it isn't connected. */
  ocpp?: (charger: string) => string[] | undefined;
  /** When a rule last fired / an if.seen entry was last seen (epoch ms); undefined = not since start. */
  firedAt?: (rule: string) => number | undefined;
  seenAt?: (key: string) => number | undefined;
  /** A value of a named source (a UPS); undefined when unknown. */
  source?: (kind: "ups" | "water" | "stock", name: string, field: string) => unknown;
  /** Name of the day's public / school holiday, "" when none, undefined when unknown. */
  publicHoliday?: (day: string) => string | undefined;
  schoolHoliday?: (day: string) => string | undefined;
  /** The value of an if.history entry (statistic or past value); undefined when nothing is recorded. */
  history?: (c: HistoryCondition) => number | undefined;
  /** The current value of an if.anomaly entry against its learned usual value; undefined when unknown. */
  anomaly?: (a: AnomalySpec) => AnomalyReading | undefined;
}


/** Short text of a condition block for trace messages: "home anna, days sat,sun". */
function describeConditions(c: Conditions): string {
  return Object.entries(c)
    .map(([k, v]) => `${k} ${typeof v === "object" ? JSON.stringify(v) : v}`)
    .join(", ");
}

/** "ga 1/2/3" for messages. */
const sourceText = (h: HistoryCondition | AnomalySpec) =>
  (["ga", "weather", "space", "ups", "water", "stock", "poll"] as const).filter((k) => h[k] !== undefined).map((k) => `${k} ${h[k]}${h.field ? ` ${h.field}` : ""}`)[0] ?? "history";

/** "avg of ga 1/2/3 over 24h, 24h ago" for messages. */
function historyText(h: HistoryCondition): string {
  const src = sourceText(h);
  const base = h.window ? `${h.stat ?? "avg"} of ${src} over ${h.window}` : src;
  return h.ago ? (h.change ? `change of ${base} vs ${h.ago} ago` : `${base} ${h.ago} ago`) : base;
}

/** "= true, > 20" for messages. */
const want = (m: { value?: unknown; above?: number; below?: number }) =>
  [m.value !== undefined && `= ${JSON.stringify(m.value)}`, m.above !== undefined && `> ${m.above}`, m.below !== undefined && `< ${m.below}`]
    .filter(Boolean)
    .join(", ");

/** Why the conditions don't hold (the first one that fails), or null when they all do. */
export function conditionFailure(
  c: Conditions | undefined,
  now: Date,
  loc?: Location,
  state?: StateLookup,
  home?: HomeLookup,
  grid?: () => "up" | "unstable" | "down" | undefined,
  feeds?: FeedLookups,
): string | null {
  if (!c) return null;
  if (c.any) {
    const why = c.any.map((x) => conditionFailure(x, now, loc, state, home, grid, feeds));
    if (why.every((w) => w !== null)) return `none of any: ${why.join(" | ")}`;
  }
  if (c.not) {
    const why = conditionFailure(c.not, now, loc, state, home, grid, feeds);
    if (why === null) return `not: ${describeConditions(c.not)} holds`;
    // unknown isn't "doesn't hold": not { window open } with an unknown window must not fire
    if (why.includes("unknown")) return `not: ${why}`;
  }
  if (c.grid) {
    const g = grid?.(); // no monitor / unknown never matches
    if (g !== c.grid) return `grid is ${g ?? "unknown"} (want ${c.grid})`;
  }
  if (c.home && !c.home.some((p) => home?.(p) === true)) return `nobody home of ${c.home.join(", ")}`;
  if (c.away) {
    const notAway = c.away.filter((p) => home?.(p) !== false);
    if (notAway.length) return `not away: ${notAway.join(", ")}`;
  }
  for (const [p, z] of Object.entries(c.zone ?? {})) {
    const now_ = feeds?.zones?.(p);
    if (now_ === undefined) return `zone of ${p} unknown`;
    const want_ = Array.isArray(z) ? z : [z];
    const lower = now_.map((x) => x.toLowerCase());
    if (!want_.some((x) => lower.includes(x.toLowerCase()))) return `${p} is ${now_.length ? `in ${now_.join(", ")}` : "in no zone"} (want ${want_.join(" or ")})`;
  }
  for (const [p, m] of Object.entries(c.distance ?? {})) {
    const d = feeds?.distance?.(p);
    if (d === undefined) return `distance of ${p} unknown`;
    if (!matchesValue(m, d)) return `${p} is ${d} m from home (want ${want(m)})`;
  }
  for (const s of c.state ?? []) {
    const v = state?.(s);
    if (v === undefined) return `state ${s.ga} unknown`; // unknown state never matches
    if (!matchesValue(s, v)) return `state ${s.ga} is ${JSON.stringify(v)} (want ${want(s)})`;
  }
  if (c.price) {
    const p = feeds?.price?.();
    if (p === undefined) return "price unknown";
    if (!matchesValue(c.price, p)) return `price is ${p} (want ${want(c.price)})`;
    for (const k of ["cheapest", "expensive"] as const) {
      const n = c.price[k];
      if (n === undefined) continue;
      const span = parseDuration(c.price.of ?? "24h")!;
      const r = priceRank(feeds?.priceSlots?.() ?? [], now.getTime(), span);
      if (!r) return `price rank over the next ${c.price.of ?? "24h"} unknown (prices known for less than half of it)`;
      const share = k === "cheapest" ? r.cheaper : r.dearer;
      if (share >= n) return `price ${p} is not in the ${k} ${n} % of the next ${c.price.of ?? "24h"} (${share} % of the time is ${k === "cheapest" ? "cheaper" : "dearer"})`;
    }
  }
  if (c.tariff !== undefined) {
    const names = Array.isArray(c.tariff) ? c.tariff : [c.tariff];
    const on = names.map((n) => feeds?.tariff?.(n));
    if (!on.some((x) => x === true)) return on.every((x) => x === undefined) ? `tariff ${names.join(", ")} unknown` : `tariff ${names.join(" or ")} is off`;
  }
  const down = (c.reachable ?? []).filter((m) => feeds?.reachable?.(m) !== true);
  if (down.length) return `not reachable: ${down.join(", ")}`;
  const up = (c.unreachable ?? []).filter((m) => feeds?.reachable?.(m) !== false);
  if (up.length) return `reachable: ${up.join(", ")}`;
  if (c.renewable) {
    const p = feeds?.renewable?.();
    if (p === undefined) return "renewable share unknown";
    if (!matchesValue(c.renewable, p)) return `renewable share is ${p} % (want ${want(c.renewable)})`;
  }
  for (const w of c.space ?? []) {
    const v = feeds?.space?.(w.field);
    if (v === undefined) return `space ${w.field} unknown`;
    if (!matchesValue(w, v)) return `space ${w.field} is ${v} (want ${want(w)})`;
  }
  if (c.warning) {
    const list = feeds?.warnings?.();
    if (list === undefined) return "warnings unknown";
    if (!matchingWarnings(list, c.warning).length) return `no ${c.warning.severity ?? "moderate"}+ warning${c.warning.match ? ` matching "${c.warning.match}"` : ""} active`;
  }
  if (c.sun) {
    if (!loc) return "sun position unknown (no location)";
    const pos = sunPosition(now, loc);
    if (!sunMatches(c.sun, pos)) return `sun at azimuth ${pos.azimuth}°, elevation ${pos.elevation}° (want ${c.sun.azimuth ? `azimuth ${c.sun.azimuth.join("-")}` : ""}${c.sun.azimuth && c.sun.elevation ? ", " : ""}${c.sun.elevation ? `elevation ${want(c.sun.elevation)}` : ""})`;
  }
  for (const w of c.weather ?? []) {
    const v = feeds?.weather?.(w.field);
    if (v === undefined) return `weather ${w.field} unknown`;
    if (!matchesValue(w, v)) return `weather ${w.field} is ${v} (want ${want(w)})`;
  }
  if (c.moon) {
    const m = moonNow(now);
    if (c.moon.illumination && !matchesValue(c.moon.illumination, m.illumination)) return `moon ${m.illumination} % lit (want ${want(c.moon.illumination)})`;
    if (c.moon.waxing !== undefined && m.waxing !== c.moon.waxing) return `moon is ${m.waxing ? "waxing" : "waning"}`;
  }
  for (const [name, want_] of Object.entries(c.ocpp ?? {})) {
    const s = feeds?.ocpp?.(name);
    const wanted: string[] = Array.isArray(want_) ? want_ : [want_];
    if (s === undefined) return `wallbox ${name} unknown (not connected)`;
    if (!s.some((x) => wanted.includes(x))) return `wallbox ${name} is ${s.join(", ")} (want ${wanted.join(" or ")})`;
  }
  for (const [name, want_] of Object.entries(c.appliance ?? {})) {
    const s = feeds?.appliance?.(name);
    const wanted: string[] = Array.isArray(want_) ? want_ : [want_];
    if (s === undefined) return `appliance ${name} unknown`;
    if (!wanted.includes(s)) return `appliance ${name} is ${s} (want ${wanted.join(" or ")})`;
  }
  if (c.limited !== undefined) {
    const l = feeds?.limited?.();
    if (l === undefined) return "power limit unknown";
    if (l !== c.limited) return l ? "power limit active" : "no power limit";
  }
  for (const [name, want_] of Object.entries(c.variable ?? {})) {
    const v = feeds?.variable?.(name);
    if (v === undefined) return `variable ${name} unknown`;
    const m = want_ !== null && typeof want_ === "object" ? want_ : { value: want_ };
    if (!matchesValue(m, v)) return `variable ${name} is ${JSON.stringify(v)} (want ${want(m)})`;
  }
  for (const u of c.ups ?? []) {
    const v = feeds?.source?.("ups", u.ups, u.field);
    if (v === undefined) return `ups ${u.ups} ${u.field} unknown`;
    if (!matchesValue(u, v)) return `ups ${u.ups} ${u.field} is ${JSON.stringify(v)} (want ${want(u)})`;
  }
  for (const g of c.water ?? []) {
    const f = g.field ?? "level";
    const v = feeds?.source?.("water", g.gauge, f);
    if (v === undefined) return `water ${g.gauge} ${f} unknown`;
    if (!matchesValue(g, v)) return `water ${g.gauge} ${f} is ${JSON.stringify(v)} (want ${want(g)})`;
  }
  for (const q of c.stock ?? []) {
    const f = q.field ?? "price";
    const v = feeds?.source?.("stock", q.symbol, f);
    if (v === undefined) return `stock ${q.symbol} ${f} unknown`;
    if (!matchesValue(q, v)) return `stock ${q.symbol} ${f} is ${JSON.stringify(v)} (want ${want(q)})`;
  }
  if (c.calendar) {
    const list = feeds?.calendar?.(c.calendar.calendar);
    if (list === undefined) return `calendar ${c.calendar.calendar} unknown`;
    const t = now.getTime();
    if (!matching(list, c.calendar.match).some((o) => o.start <= t && t < o.end)) return `no ${c.calendar.match ? `"${c.calendar.match}" ` : ""}event in ${c.calendar.calendar} now`;
  }
  for (const k of ["holiday", "schoolHoliday"] as const) {
    if (c[k] === undefined) continue;
    const name = (k === "holiday" ? feeds?.publicHoliday : feeds?.schoolHoliday)?.(localDay(now));
    if (name === undefined) return `${k === "holiday" ? "holidays" : "school holidays"} unknown`;
    if (!!name !== c[k]) return name ? `today is ${k === "holiday" ? "a holiday" : "in the school holidays"} (${name})` : `today is no ${k === "holiday" ? "holiday" : "school holiday"}`;
  }
  for (const a of c.aggregate ?? []) {
    const r = aggregate(a, (ga) => state?.({ ga, interface: a.interface }));
    if (r.value === undefined) return `${a.fn} of ${a.gas.join(", ")} unknown`;
    if (!matchesValue(a, r.value)) return `${a.fn} of ${a.gas.join(", ")} is ${r.value} (want ${want(a)})`;
  }
  for (const d of c.derived ?? []) {
    const v = feeds?.derived?.(d.name);
    if (v === undefined) return `derived ${d.name} unknown`;
    if (!matchesValue(d, v)) return `derived ${d.name} is ${v} (want ${want(d)})`;
  }
  for (const x of c.compare ?? []) {
    const v = feeds?.compute?.(x);
    if (v === undefined) return `compare "${x.expr}" unknown`;
    if (!matchesValue(x, v)) return `compare "${x.expr}" is ${v} (want ${want(x)})`;
  }
  for (const q of c.climate ?? []) {
    const f = q.field ?? "dewPoint";
    const v = climateValue(q, (ga) => state?.({ ga, interface: q.interface }), (w) => feeds?.weather?.(w));
    if (v === undefined) return `climate ${f} of ${q.temperature} / ${q.humidity} unknown`;
    if (!matchesValue(q, v)) return `climate ${f} of ${q.temperature} / ${q.humidity} is ${v} (want ${want(q)})`;
  }
  for (const h of c.history ?? []) {
    const v = feeds?.history?.(h);
    const what = historyText(h);
    if (v === undefined) return `${what} unknown`;
    if (!matchesValue(h, v)) return `${what} is ${v} (want ${want(h)})`;
  }
  for (const a of c.anomaly ?? []) {
    const src = sourceText(a);
    const r = feeds?.anomaly?.(a);
    if (!r) return `anomaly of ${src} unknown`;
    if (!r.armed) return `anomaly of ${src}: still learning (${r.days} day(s) of data for this hour)`;
    if (!isAnomalous(a, r)) return `${src} is ${r.value}, usual ${r.expected}: not ${anomalyText(a)}`;
  }
  if (c.fired) {
    const at = feeds?.firedAt?.(c.fired.rule);
    if (at === undefined || now.getTime() - at > parseDuration(c.fired.within)!) return `"${c.fired.rule}" didn't fire within ${c.fired.within}`;
  }
  for (const s of c.seen ?? []) {
    const at = feeds?.seenAt?.(seenKey(s));
    if (at === undefined || now.getTime() - at > parseDuration(s.within)!)
      return `${s.ga ?? s.topic}${s.value !== undefined ? ` = ${JSON.stringify(s.value)}` : ""} not seen within ${s.within}`;
  }
  if (c.months && !c.months.some((m) => parseMonths(m)?.includes(now.getMonth() + 1))) return `it's ${MONTHS[now.getMonth()]} (want ${c.months.join(", ")})`;
  if (c.date && !inDateRange(c.date, now)) return `outside ${c.date[0]} to ${c.date[1]}`;
  if (c.seasons) {
    const s = seasonOf(now, loc?.latitude);
    if (!c.seasons.includes(s)) return `it's ${s} (want ${c.seasons.join(", ")})`;
  }
  if (c.days && !c.days.includes(DAYS[now.getDay()]!)) return `today is ${DAYS[now.getDay()]} (want ${c.days.join(", ")})`;
  if (c.between) {
    const from = resolveTime(c.between[0], now, loc);
    const to = resolveTime(c.between[1], now, loc);
    if (from === null || to === null) return `${c.between.join(" / ")} doesn't occur today`; // polar day/night
    const cur = now.getHours() * 60 + now.getMinutes();
    const inside = from <= to ? cur >= from && cur < to : cur >= from || cur < to; // wraps midnight
    if (!inside) return `outside ${c.between[0]}-${c.between[1]}`;
  }
  return null;
}

export function conditionsMet(
  c: Conditions | undefined,
  now: Date,
  loc?: Location,
  state?: StateLookup,
  home?: HomeLookup,
  grid?: () => "up" | "unstable" | "down" | undefined,
  feeds?: FeedLookups,
): boolean {
  return conditionFailure(c, now, loc, state, home, grid, feeds) === null;
}
