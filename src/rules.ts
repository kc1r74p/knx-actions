// Rule engine: pure matching logic + dispatch to actions. No KNX dependency here,
// so it is trivially testable.

import type { GridEvent } from "./grid";
import type { MonitorEvent } from "./monitor";
import { parseDistance, type Aircraft } from "./aircraft";
import type { Quake } from "./quakes";
import { severityRank, type Warning } from "./warnings";
import { moonNow, moonPassed, sunMatches, sunPosition } from "./sun";
import {
  increaseRange,
  isPollTrigger,
  isRate,
  isValueTrigger,
  parseDuration,
  parseOffset,
  type Conditions,
  type Day,
  type IncreaseRange,
  type MqttTrigger,
  type PollTrigger,
  type Rule,
  type SequenceStep,
  type SequenceTrigger,
  type SilentTrigger,
  type StateCondition,
  type TelegramEvent,
  type TelegramTrigger,
  type ValueTrigger,
  type WeatherTrigger,
} from "./config";
import { topicMatches } from "./mqtt";
import { lookup } from "./template";
import { resolveTime, type Location } from "./sun";
import { metrics } from "./metrics";
import { runAction, type ActionContext } from "./actions";
import { bestBlock, slotAt, windowAt, type PriceBlock, type PriceSlot } from "./prices";
import { Trace } from "./trace";
import { matching, type Occurrence } from "./calendar";
import { localDay } from "./holidays";
import type { LimitEvent } from "./powerlimit";
import { log } from "./log";

export interface KnxTelegram {
  interface: string;
  ga: string;
  src: string;
  event: TelegramEvent;
  value: unknown; // decoded if the GA's DPT is known, else hex string
}

export interface MqttMessage {
  topic: string;
  value: unknown; // JSON-parsed payload, or the raw string
  payload: string;
}

/** Result of an http trigger poll. */
export interface HttpPollEvent {
  url: string;
  status: number;
  value: unknown; // JSON-parsed body, or the raw string
  body: string;
}

/** Result of a modbus trigger poll. */
export interface ModbusPollEvent {
  host: string;
  unit: number;
  register?: number;
  sunspec?: string; // point name instead of a register
  value: boolean | number | undefined; // undefined: SunSpec point not implemented by the device
}

export type PollEvent = HttpPollEvent | ModbusPollEvent;

/** A price trigger fired: the slot's price (below/above) or the block's average (cheapest/expensive). */
export interface PriceEvent {
  price: number;
  start: string; // ISO
  end: string;
  event: "start" | "end";
}

/** An aircraft trigger fired: the nearest matching aircraft (enter) or the last one that was inside (leave). */
export interface AircraftEvent {
  event: "enter" | "leave";
  hex: string;
  flight?: string;
  distance: number; // m
  altitude?: number; // m above sea level
  count: number; // matching aircraft inside now
}

/** A renewable trigger fired: the slot's share (above/below) or the block's average (greenest), in %. */
export interface RenewableEvent {
  share: number;
  start: string;
  end: string;
  event: "start" | "end";
}

/** A sun trigger fired. */
export interface SunEvent {
  event: "enter" | "leave";
  azimuth: number;
  elevation: number;
}

/** A warning trigger fired: the new warning (start) or the last one that ended (end). */
export interface WarningEvent {
  event: "start" | "end";
  id: string;
  warning: string; // the warning's event name, e.g. "Thunderstorm Warning"
  severity: string;
  headline: string;
  source: string;
  onset?: string;
  expires?: string;
  count: number; // matching warnings active now
}

/** A silent trigger fired: nothing heard from the source since `since` (silent), or it came back. */
export interface SilentEvent {
  kind: "silent";
  event: "silent" | "back";
  source: string; // the GA or topic
  since: string; // ISO: last telegram/message before the silence (or when watching started)
  silentFor: string; // "1h5m"
}

/** A busload trigger fired: telegrams per second went above the limit (start) or back below it (end). */
export interface BusLoadEvent {
  kind: "busload";
  event: "start" | "end";
  interface: string;
  rate: number; // telegrams per second over the window
}

/** A moon trigger fired. */
export interface MoonEvent {
  kind: "moon";
  phase: string;
  illumination: number; // %
}

/** A calendar trigger fired. */
export interface CalendarEvent {
  kind: "calendar";
  calendar: string;
  event: "start" | "end";
  summary: string;
  start: string; // ISO
  end: string;
  allDay: boolean;
  location?: string;
}

/** A ups (or other named source) trigger fired. */
export interface SourceEvent {
  kind: "ups" | "water";
  name: string; // the UPS or gauge
  field: string;
  value: unknown;
}

/** A variable changed. */
export interface VariableEvent {
  kind: "variable";
  name: string;
  value: unknown;
  previous?: unknown;
}

/** A weather trigger fired. */
export interface WeatherEvent {
  field: string;
  value: number;
  feed?: "space"; // set for space values ({{feed}})
}

/** Whatever fired a rule; available to actions as {{placeholders}}. Undefined for schedules. */
/** `increase` triggers add how much the value rose ({{increase}}) and from where ({{baseline}}). */
export type TriggerEvent = (KnxTelegram | MqttMessage | PollEvent | GridEvent | PriceEvent | WeatherEvent | MonitorEvent | AircraftEvent | RenewableEvent | SunEvent | WarningEvent | Quake | SilentEvent | BusLoadEvent | MoonEvent | CalendarEvent | SourceEvent | VariableEvent | LimitEvent) & { increase?: number; baseline?: number; change?: number; fromValue?: number; took?: string };

export const isTelegram = (e?: object): e is KnxTelegram => !!e && "ga" in e;

const DAYS: Day[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];


/** Drop float noise (0.1 + 0.2). */
const round = (n: number) => Math.round(n * 1e6) / 1e6;

export const hhmm = (d: Date) =>
  `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

/** Same event type, interface and GA (value not checked). */
export function telegramSource(t: { event?: TelegramEvent | TelegramEvent[]; interface?: string; ga?: string }, msg: KnxTelegram): boolean {
  const events = [t.event ?? "write"].flat();
  if (!events.includes(msg.event)) return false;
  if (t.interface && t.interface !== msg.interface) return false;
  if (t.ga && t.ga !== msg.ga) return false;
  return true;
}

export function matchesTelegram(t: TelegramTrigger, msg: KnxTelegram): boolean {
  return telegramSource(t, msg) && matchesValue(t, msg.value);
}

/** The value an MQTT trigger looks at (the path field, or the whole payload); undefined if it doesn't apply. */
export function mqttValue(t: MqttTrigger, msg: MqttMessage): unknown {
  if (!topicMatches(t.topic, msg.topic)) return undefined;
  return t.path === undefined ? msg.value : lookup(msg.value, t.path); // e.g. Zigbee2MQTT {"action":"single"} with path "action"
}

export function matchesMqtt(t: MqttTrigger, msg: MqttMessage): boolean {
  const v = mqttValue(t, msg);
  return v !== undefined && matchesValue(t, v);
}

export function matchesValue(t: { value?: unknown; above?: number; below?: number }, v: unknown): boolean {
  if (t.value !== undefined && !Bun.deepEquals(t.value, v)) return false;
  if (t.above !== undefined && !(typeof v === "number" && v > t.above)) return false;
  if (t.below !== undefined && !(typeof v === "number" && v < t.below)) return false;
  return true;
}

/** Last known value of a GA; undefined when unknown. */
export type StateLookup = (c: StateCondition) => unknown;

/** Presence of a person: true home, false away, undefined unknown. */
export type HomeLookup = (person: string) => boolean | undefined;

/** Current price and weather values for if.price / if.weather; undefined = unknown (never matches). */
export interface FeedLookups {
  price?: () => number | undefined;
  weather?: (field: string) => number | undefined;
  /** Reachability monitor: true up, false down, undefined unknown. */
  reachable?: (monitor: string) => boolean | undefined;
  renewable?: () => number | undefined; // current renewable share %
  space?: (field: string) => number | undefined;
  warnings?: () => Warning[] | undefined;
  calendar?: (name: string) => Occurrence[] | undefined;
  variable?: (name: string) => unknown;
  limited?: () => boolean | undefined;
  /** A value of a named source (a UPS); undefined when unknown. */
  source?: (kind: "ups" | "water", name: string, field: string) => unknown;
  /** Name of the day's public / school holiday, "" when none, undefined when unknown. */
  publicHoliday?: (day: string) => string | undefined;
  schoolHoliday?: (day: string) => string | undefined;
}

/** Warnings matching a trigger / if.warning filter (default severity: moderate). */
export function matchingWarnings(list: Warning[], f: { severity?: string; match?: string; source?: string }): Warning[] {
  const min = severityRank(f.severity ?? "moderate");
  const text = f.match?.toLowerCase();
  return list.filter(
    (w) => severityRank(w.severity) >= min && (!f.source || w.source === f.source) && (!text || `${w.event} ${w.headline}`.toLowerCase().includes(text)),
  );
}

/** Short text of a condition block for trace messages: "home anna, days sat,sun". */
function describeConditions(c: Conditions): string {
  return Object.entries(c)
    .map(([k, v]) => `${k} ${typeof v === "object" ? JSON.stringify(v) : v}`)
    .join(", ");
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
  for (const s of c.state ?? []) {
    const v = state?.(s);
    if (v === undefined) return `state ${s.ga} unknown`; // unknown state never matches
    if (!matchesValue(s, v)) return `state ${s.ga} is ${JSON.stringify(v)} (want ${want(s)})`;
  }
  if (c.price) {
    const p = feeds?.price?.();
    if (p === undefined) return "price unknown";
    if (!matchesValue(c.price, p)) return `price is ${p} (want ${want(c.price)})`;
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

/** Per poll trigger: what the previous poll saw. */
export interface PollState {
  known: boolean; // false until the first successful poll (the baseline)
  matched: boolean;
  value?: unknown;
  since?: number; // with `for`: when the value entered the range (epoch ms)
  done?: boolean; // with `for`: already fired (or was in range at the baseline) in this stretch
}

export const pollValue = (t: PollTrigger | WeatherTrigger, polled: unknown) => (t.type === "http" && t.path !== undefined ? lookup(polled, t.path) : polled);

/**
 * Edge detection for polled values. With value/above/below: fire when the value starts matching, or
 * with `for`, once it has matched that long. Without: fire whenever it changes. The first poll never
 * fires, it only sets the baseline. With `increase` every new value is handed on (the engine counts).
 */
export function pollStep(t: PollTrigger | WeatherTrigger, prev: PollState, polled: unknown, now = Date.now()): { fire: boolean; state: PollState } {
  const v = pollValue(t, polled);
  if (v === undefined) return { fire: false, state: prev }; // field missing in this response: skip it
  if (t.increase !== undefined || isRate(t)) return { fire: !prev.known || !Bun.deepEquals(prev.value, v), state: { known: true, matched: true, value: v } };
  const hasCond = t.value !== undefined || t.above !== undefined || t.below !== undefined;
  const matched = !hasCond || matchesValue(t, v);
  if (!prev.known) return { fire: false, state: { known: true, matched, value: v, done: matched } };
  if (t.for !== undefined) {
    if (!matched) return { fire: false, state: { known: true, matched: false, value: v } };
    const since = prev.matched ? prev.since : now;
    const fire = !(prev.matched && prev.done) && since !== undefined && now - since >= parseDuration(t.for)!;
    return { fire, state: { known: true, matched: true, value: v, since, done: fire || (prev.matched && !!prev.done) } };
  }
  const fire = hasCond ? matched && !prev.matched : !Bun.deepEquals(prev.value, v);
  return { fire, state: { known: true, matched, value: v } };
}

/** Per rule state for `for` and `increase` on telegram/mqtt triggers (and `increase` on polls). */
interface Track {
  known?: boolean; // for: a value was seen (the first one is the baseline)
  matched?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  event?: TriggerEvent; // for: latest matching event, handed to the actions
  baseline?: number; // increase: starting point
  last?: number; // increase: latest value seen
  samples?: { t: number; v: number }[]; // rise/drop: values seen within `within`
}

/** Per price block rule: the window it is in and the block picked there. */
interface PriceRun {
  window?: number; // start of the window occurrence (epoch ms)
  block?: PriceBlock; // fixed once it started
  started?: boolean;
  ended?: boolean;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** 3_900_000 -> "1h5m" (minutes; "42s" below a minute). */
export function fmtDuration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const m = Math.floor(ms / 60_000);
  const [d, h, min] = [Math.floor(m / 1440), Math.floor((m % 1440) / 60), m % 60];
  return `${d ? `${d}d` : ""}${h ? `${h}h` : ""}${min || (!d && !h) ? `${min}m` : ""}`;
}
const j = (v: unknown) => JSON.stringify(v);

export class RuleEngine {
  /** rule name -> epoch ms until which the rule is locked (in memory: resets on restart) */
  private lockedUntil = new Map<string, number>();
  /** rule name -> its runs still in progress (restart mode cancels them) */
  private running = new Map<string, Set<AbortController>>();
  /** rule name -> for/increase state */
  private tracks = new Map<string, Track>();
  private priceRuns = new Map<string, PriceRun>();
  private weatherStates = new Map<string, PollState>();
  /** aircraft rules: whether a matching aircraft is inside, and the last one seen inside (for leave) */
  private aircraftRuns = new Map<string, { inside: boolean; last?: AircraftEvent }>();
  private sunInside = new Map<string, boolean>();
  private warningRuns = new Map<string, { ids: Set<string>; last?: Warning }>();
  private quakesSeen?: Set<string>; // ids of the last list; undefined until the first list (the baseline)
  /** silent rules: last telegram/message (or when watching started), and the ones silent right now */
  private heardAt = new Map<string, number>();
  /** sequence rules: next step to match and when the first one matched */
  private seqs = new Map<string, { next: number; start: number }>();
  /** received telegram times per interface (last minute), and busload rules currently above their limit */
  private busTimes = new Map<string, number[]>();
  private busHigh = new Map<string, boolean>();
  private moonPhase?: number; // at the last tick
  private silentNow = new Set<string>();
  /** Recent decisions per rule (/trace). */
  trace = new Trace();

  constructor(
    private rules: Rule[],
    private ctx: ActionContext,
    private location?: Location, // for sunrise/sunset times
  ) {}

  /** Why the rule's conditions fail now, or null. */
  private why(r: Rule, now: Date) {
    return conditionFailure(
      r.if,
      now,
      this.location,
      (c) => this.ctx.state?.(c.interface ?? this.ctx.defaultInterface, c.ga),
      (p) => this.ctx.home?.(p),
      () => this.ctx.grid?.(),
      {
        price: () => slotAt(this.ctx.prices?.() ?? [], now.getTime())?.price,
        weather: (f) => this.ctx.weather?.(f),
        reachable: (m) => this.ctx.reachable?.(m),
        renewable: () => slotAt(this.ctx.renewables?.() ?? [], now.getTime())?.price,
        space: (f) => this.ctx.space?.(f),
        warnings: () => this.ctx.warnings?.(),
        calendar: (n) => this.ctx.calendar?.(n),
        variable: (n) => this.ctx.variable?.(n),
        limited: () => this.ctx.limited?.(),
        source: (k, n, f) => this.ctx.source?.(k, n, f),
        publicHoliday: (d) => this.ctx.publicHoliday?.(d),
        schoolHoliday: (d) => this.ctx.schoolHoliday?.(d),
      },
    );
  }

  private note(r: Rule, result: string, ev?: object | "schedule") {
    this.trace.add(r.name, result, ev);
  }

  /**
   * After a config reload: keep what the old engine knew about rules that didn't change (cooldowns, increase
   * baselines, price blocks, weather edges) and the runs in progress of same-named rules (so restart still cancels
   * them). Pending `for` waits start over.
   */
  carryOver(old: RuleEngine) {
    this.trace = old.trace;
    this.quakesSeen = old.quakesSeen;
    this.moonPhase = old.moonPhase;
    const before = new Map(old.rules.map((r) => [r.name, j(r)]));
    for (const r of this.rules) {
      const runs = old.running.get(r.name);
      if (runs) this.running.set(r.name, runs);
      if (before.get(r.name) !== j(r)) continue;
      const until = old.lockedUntil.get(r.name);
      if (until) this.lockedUntil.set(r.name, until);
      const t = old.tracks.get(r.name);
      if (t?.baseline !== undefined) this.tracks.set(r.name, { baseline: t.baseline, last: t.last });
      const p = old.priceRuns.get(r.name);
      if (p) this.priceRuns.set(r.name, { ...p });
      const w = old.weatherStates.get(r.name);
      if (w) this.weatherStates.set(r.name, { ...w });
      const a = old.aircraftRuns.get(r.name);
      if (a) this.aircraftRuns.set(r.name, { ...a });
      const s = old.sunInside.get(r.name);
      if (s !== undefined) this.sunInside.set(r.name, s);
      const h = old.heardAt.get(r.name);
      if (h !== undefined) this.heardAt.set(r.name, h);
      if (old.silentNow.has(r.name)) this.silentNow.add(r.name);
      const wr = old.warningRuns.get(r.name);
      if (wr) this.warningRuns.set(r.name, { ids: new Set(wr.ids), last: wr.last });
    }
  }

  /** Runs in progress per rule, for /status. */
  runs() {
    return Object.fromEntries([...this.running].filter(([, s]) => s.size).map(([name, s]) => [name, s.size]));
  }

  private active() {
    return this.rules.filter((r) => r.enabled !== false);
  }

  private track(r: Rule): Track {
    let t = this.tracks.get(r.name);
    if (!t) this.tracks.set(r.name, (t = {}));
    return t;
  }

  /** for/increase state per rule, for /status. */
  tracking() {
    const out: Record<string, { waitingFor?: boolean; baseline?: number; last?: number; priceBlock?: { start: string; end: string; average: number } }> = {};
    for (const [name, t] of this.tracks)
      out[name] = { ...(t.timer && { waitingFor: true }), ...(t.baseline !== undefined && { baseline: t.baseline, last: t.last }) };
    for (const [name, p] of this.priceRuns)
      if (p.block) out[name] = { ...out[name], priceBlock: { start: iso(p.block.start), end: iso(p.block.end), average: p.block.average } };
    return out;
  }

  /** Stop pending `for` timers (shutdown, reload). */
  stop() {
    for (const t of this.tracks.values()) clearTimeout(t.timer);
  }

  /**
   * One value for a rule's trigger source. Plain triggers: fire if it matches. `for`: start/cancel the
   * timer. `increase`: count. Returns the event to fire with, or null.
   */
  private step(r: Rule, v: unknown, ev: TriggerEvent, now = Date.now()): TriggerEvent | null {
    const w = r.when as ValueTrigger;
    if (w.increase !== undefined) return this.count(r, w.increase, v, ev);
    if (isRate(w)) return this.rate(r, w, v, ev, now);
    if (w.for === undefined) {
      if (matchesValue(w, v)) return ev;
      this.note(r, `no match: value ${j(v)}`, ev);
      return null;
    }
    const t = this.track(r);
    const matched = matchesValue(w, v);
    if (!t.known) {
      // baseline: already in range at start doesn't count as entering it
      Object.assign(t, { known: true, matched });
      this.note(r, `baseline ${j(v)}${matched ? " (already in range: fires after it left and came back)" : ""}`, ev);
      return null;
    }
    if (!matched) {
      this.note(r, t.timer ? `left the range (${j(v)}): for canceled` : `no match: value ${j(v)}`, ev);
      clearTimeout(t.timer);
      Object.assign(t, { matched: false, timer: undefined, event: undefined });
      return null;
    }
    t.event = ev; // the actions see the latest value
    if (t.matched) return null; // already in range: waiting, or fired for this stretch
    t.matched = true;
    this.note(r, `in range (${j(v)}): waiting ${w.for}`, ev);
    t.timer = setTimeout(() => {
      t.timer = undefined;
      log.info(`rule "${r.name}": held for ${w.for}`);
      if (this.hit(r, new Date(), t.event)) void this.fire(r, t.event);
    }, parseDuration(w.for)!);
    return null;
  }

  /**
   * increase: fire when the value rose by at least `min` since the starting point; a drop, or a rise past
   * `max` (bogus value, replaced meter), restarts counting from the new value.
   */
  private count(r: Rule, step: number | IncreaseRange, v: unknown, ev: TriggerEvent): TriggerEvent | null {
    const { min: by, max } = increaseRange(step);
    if (typeof v !== "number") return null;
    const t = this.track(r);
    t.last = v;
    if (t.baseline === undefined || v < t.baseline) {
      t.baseline = v;
      this.note(r, `counting from ${v}`, ev);
      return null;
    }
    const inc = v - t.baseline;
    if (inc < by) {
      this.note(r, `counting: +${round(inc)} of ${by}`, ev);
      return null;
    }
    if (max !== undefined && inc > max) {
      t.baseline = v;
      this.note(r, `jump +${round(inc)} above max ${max}: ignored, counting from ${v}`, ev);
      return null;
    }
    return { ...ev, increase: round(inc), baseline: t.baseline };
  }

  /**
   * rise/drop: fire when the value is at least `rise` above the lowest (or `drop` below the highest) value seen
   * within `within`. The first value is the baseline; after firing, counting starts again from the current value.
   */
  private rate(r: Rule, w: ValueTrigger, v: unknown, ev: TriggerEvent, now: number): TriggerEvent | null {
    if (typeof v !== "number") return null;
    const t = this.track(r);
    const win = parseDuration(w.within!)!;
    const s = (t.samples ?? []).filter((x) => now - x.t <= win);
    s.push({ t: now, v });
    t.samples = s;
    const vals = s.map((x) => x.v);
    const from = w.rise !== undefined ? Math.min(...vals) : Math.max(...vals);
    const change = round(v - from);
    const need = w.rise ?? w.drop!;
    if (Math.abs(change) < need || (w.rise !== undefined ? change < 0 : change > 0)) {
      this.note(r, `${w.rise !== undefined ? "rise" : "drop"} ${round(Math.abs(change))} of ${need} within ${w.within}`, ev);
      return null;
    }
    return { ...ev, change, fromValue: from };
  }

  /** After a rule with `increase` fired: the current value is the new starting point (rise/drop: the only sample). */
  private moveBaseline(r: Rule) {
    const t = this.tracks.get(r.name);
    if (t && t.last !== undefined) t.baseline = t.last;
    const last = t?.samples?.at(-1);
    if (t && last) t.samples = [last];
  }

  /** `since` telegrams reset the starting point of increase rules to the current meter value. */
  private resetBaselines(msg: KnxTelegram) {
    for (const r of this.active()) {
      const w = r.when;
      if (!isValueTrigger(w) || !w.since || !telegramSource({ ga: w.since.ga, interface: w.since.interface }, msg)) continue;
      if (w.since.value !== undefined && !Bun.deepEquals(w.since.value, msg.value)) continue;
      const t = this.track(r);
      // telegram counters: the hub knows the meter's last value even before this rule saw one
      const known = w.type === "telegram" && w.ga ? this.ctx.state?.(w.interface ?? this.ctx.defaultInterface, w.ga) : undefined;
      t.baseline = t.last ?? (typeof known === "number" ? known : undefined);
      log.info(`rule "${r.name}": counting from ${t.baseline ?? "the next value"} (since ${msg.ga})`);
      this.note(r, `counting from ${t.baseline ?? "the next value"} (since)`, msg);
    }
  }

  /** Conditions, cooldown, fire. `increase` rules move their starting point only when they really fire. */
  private hit(r: Rule, now: Date, ev?: object | "schedule"): boolean {
    const why = this.why(r, now);
    if (why) {
      this.note(r, `skipped: ${why}`, ev);
      return false;
    }
    if (!this.acquire(r, now, ev)) return false;
    if (isValueTrigger(r.when) && (r.when.increase !== undefined || isRate(r.when))) this.moveBaseline(r);
    return true;
  }

  /** Remaining lock in ms per rule, for /status. */
  locks(now = Date.now()) {
    return Object.fromEntries(
      [...this.lockedUntil].filter(([, until]) => until > now).map(([name, until]) => [name, until - now]),
    );
  }

  /** True if the rule may fire now; if so, starts its cooldown. Checked before any await, so no races. */
  private acquire(rule: Rule, now: Date, ev?: object | "schedule"): boolean {
    if (!rule.cooldown) return true;
    const t = now.getTime();
    const until = this.lockedUntil.get(rule.name) ?? 0;
    if (until > t) {
      log.info(`rule "${rule.name}" skipped: cooldown active`);
      metrics.ruleSkipped.inc({ rule: rule.name, reason: "cooldown" });
      this.note(rule, `skipped: cooldown (${Math.ceil((until - t) / 1000)}s left)`, ev);
      return false;
    }
    this.lockedUntil.set(rule.name, t + parseDuration(rule.cooldown)!);
    return true;
  }

  /** Called for every incoming (non-echoed) telegram. */
  // Matching rules run in parallel: a rule waiting on a verify must not hold up the others.
  async onTelegram(msg: KnxTelegram, now = new Date()) {
    this.resetBaselines(msg);
    const runs: Promise<void>[] = [];
    const times = this.busTimes.get(msg.interface) ?? [];
    times.push(now.getTime());
    while (times.length && times[0]! < now.getTime() - 60_000) times.shift();
    this.busTimes.set(msg.interface, times);
    for (const { r, ev } of this.busHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const r of this.active()) {
      if (r.when.type === "sequence") {
        const ev = this.advance(r, r.when, (s) => s.ga !== undefined && telegramSource(s, msg) && matchesValue(s, msg.value), now, msg);
        if (ev && this.hit(r, now, ev)) runs.push(this.fire(r, ev));
      }
      if (r.when.type === "silent" && r.when.ga && telegramSource({ event: ["write", "response"], interface: r.when.interface, ga: r.when.ga }, msg)) {
        const run = this.heard(r, now);
        if (run) runs.push(run);
      }
      if (r.when.type !== "telegram" || !telegramSource(r.when, msg)) continue;
      const ev = this.step(r, msg.value, msg, now.getTime());
      if (ev && this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** Called for every incoming MQTT message on a subscribed topic. */
  async onMqtt(msg: MqttMessage, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type === "sequence") {
        const step = (s: SequenceStep) => {
          if (s.topic === undefined || !topicMatches(s.topic, msg.topic)) return false;
          const v = s.path === undefined ? msg.value : lookup(msg.value, s.path);
          return v !== undefined && matchesValue(s, v);
        };
        const ev = this.advance(r, r.when, step, now, msg);
        if (ev && this.hit(r, now, ev)) runs.push(this.fire(r, ev));
      }
      if (r.when.type === "silent" && r.when.topic && topicMatches(r.when.topic, msg.topic)) {
        const run = this.heard(r, now);
        if (run) runs.push(run);
      }
      if (r.when.type !== "mqtt") continue;
      const v = mqttValue(r.when, msg);
      if (v === undefined) continue;
      const ev = this.step(r, v, msg, now.getTime());
      if (ev && this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** Called once per minute by the scheduler: schedules and price triggers. */
  async onTick(now = new Date()) {
    const cur = now.getHours() * 60 + now.getMinutes();
    const runs: Promise<void>[] = [];
    for (const r of this.active())
      if (r.when.type === "schedule" && resolveTime(r.when.at, now, this.location) === cur && this.hit(r, now, "schedule")) runs.push(this.fire(r));
    for (const { r, ev } of this.priceHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const { r, ev } of this.sunHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const { r, ev } of this.silentHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const { r, ev } of this.busHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const { r, ev } of this.moonHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const { r, ev } of this.calendarHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    await Promise.all(runs);
  }

  /** Calendar rules: occurrences whose start (or end) + offset falls in this minute. */
  private calendarHits(now: Date): { r: Rule; ev: CalendarEvent }[] {
    const minute = Math.floor(now.getTime() / 60_000);
    const out: { r: Rule; ev: CalendarEvent }[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "calendar") continue;
      const w = r.when;
      const event = w.event ?? "start";
      const shift = w.offset ? parseOffset(w.offset)! : 0;
      for (const o of matching(this.ctx.calendar?.(w.calendar) ?? [], w.match)) {
        if (Math.floor(((event === "start" ? o.start : o.end) + shift) / 60_000) !== minute) continue;
        out.push({
          r,
          ev: { kind: "calendar", calendar: w.calendar, event, summary: o.summary, start: iso(o.start), end: iso(o.end), allDay: o.allDay, ...(o.location && { location: o.location }) },
        });
      }
    }
    return out;
  }

  /** Moon rules whose phase was passed since the last tick (the first tick is the baseline). */
  private moonHits(now: Date): { r: Rule; ev: MoonEvent }[] {
    const m = moonNow(now);
    const before = this.moonPhase;
    this.moonPhase = m.phase;
    if (before === undefined) return [];
    return this.active().flatMap((r) =>
      r.when.type === "moon" && moonPassed(r.when.phase, before, m.phase) ? [{ r, ev: { kind: "moon" as const, phase: r.when.phase, illumination: m.illumination } }] : [],
    );
  }

  /**
   * Sequence: an event that matches the next step moves on (the first step starts the clock); one that matches the
   * first step starts over. Other events are ignored. All steps within `within` of the first: fire with the last
   * event (+ {{took}}), then start over.
   */
  private advance(r: Rule, w: SequenceTrigger, matches: (s: SequenceStep) => boolean, now: Date, ev: KnxTelegram | MqttMessage): TriggerEvent | null {
    const t = now.getTime();
    let st = this.seqs.get(r.name) ?? { next: 0, start: t };
    if (st.next > 0 && t - st.start > parseDuration(w.within)!) {
      this.note(r, `sequence timed out after step ${st.next} of ${w.steps.length}`, ev);
      st = { next: 0, start: t };
    }
    if (matches(w.steps[st.next]!)) st = { next: st.next + 1, start: st.next === 0 ? t : st.start };
    else if (st.next > 0 && matches(w.steps[0]!)) st = { next: 1, start: t };
    else return null;
    if (st.next < w.steps.length) {
      this.seqs.set(r.name, st);
      this.note(r, `sequence step ${st.next} of ${w.steps.length}`, ev);
      return null;
    }
    this.seqs.delete(r.name);
    return { ...ev, took: `${((t - st.start) / 1000).toFixed(1)}s` } as TriggerEvent;
  }

  /** Busload rules whose rate crossed the limit (checked on each telegram and each minute). */
  private busHits(now: Date): { r: Rule; ev: BusLoadEvent }[] {
    const t = now.getTime();
    const out: { r: Rule; ev: BusLoadEvent }[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "busload") continue;
      const iface = r.when.interface ?? this.ctx.defaultInterface;
      const win = parseDuration(r.when.window ?? "10s")!;
      const n = (this.busTimes.get(iface) ?? []).filter((x) => x > t - win).length;
      const rate = Math.round((n / (win / 1000)) * 10) / 10;
      const high = rate > r.when.above;
      if (high === (this.busHigh.get(r.name) ?? false)) continue;
      this.busHigh.set(r.name, high);
      const ev: BusLoadEvent = { kind: "busload", event: high ? "start" : "end", interface: iface, rate };
      if (high) log.warn(`bus load on ${iface}: ${rate} telegrams/s (rule "${r.name}")`);
      if ((r.when.event ?? "start") === ev.event) out.push({ r, ev });
    }
    return out;
  }

  /** A silent rule's source sent something: remember when; a source that was silent is back. */
  private heard(r: Rule, now: Date): Promise<void> | undefined {
    const w = r.when as SilentTrigger;
    const last = this.heardAt.get(r.name) ?? now.getTime();
    this.heardAt.set(r.name, now.getTime());
    if (!this.silentNow.delete(r.name)) return;
    const ev: SilentEvent = { kind: "silent", event: "back", source: (w.ga ?? w.topic)!, since: iso(last), silentFor: fmtDuration(now.getTime() - last) };
    log.info(`rule "${r.name}": ${ev.source} is back after ${ev.silentFor}`);
    if ((w.event ?? "silent") !== "back") return void this.note(r, `${ev.source} back after ${ev.silentFor}`, ev);
    if (this.hit(r, now, ev)) return this.fire(r, ev);
  }

  /** Silent rules whose source has been quiet for `after` (once per silence). Watching starts at the first tick. */
  private silentHits(now: Date): { r: Rule; ev: SilentEvent }[] {
    const t = now.getTime();
    const out: { r: Rule; ev: SilentEvent }[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "silent") continue;
      const last = this.heardAt.get(r.name);
      if (last === undefined) {
        this.heardAt.set(r.name, t);
        continue;
      }
      if (this.silentNow.has(r.name) || t - last < parseDuration(r.when.after)!) continue;
      this.silentNow.add(r.name);
      const ev: SilentEvent = { kind: "silent", event: "silent", source: (r.when.ga ?? r.when.topic)!, since: iso(last), silentFor: fmtDuration(t - last) };
      log.warn(`rule "${r.name}": nothing from ${ev.source} for ${ev.silentFor}`);
      if ((r.when.event ?? "silent") === "silent") out.push({ r, ev });
      else this.note(r, `${ev.source} silent for ${ev.silentFor}`, ev);
    }
    return out;
  }

  /**
   * Price rules that are due this minute. Blocks: picked from the known prices of the current window occurrence and
   * fixed once they start (so prices arriving later can't fire a second block); start fires on the first tick inside
   * the block (also right after a restart), end on the first tick after it. below/above: on a slot's first minute,
   * when the range is entered (start) or left (end).
   */
  private priceHits(now: Date): { r: Rule; ev: PriceEvent | RenewableEvent }[] {
    const t = now.getTime();
    const out: { r: Rule; ev: PriceEvent | RenewableEvent }[] = [];
    const sources: Record<"price" | "renewable", PriceSlot[] | undefined> = { price: this.ctx.prices?.(), renewable: this.ctx.renewables?.() };
    for (const r of this.active()) {
      if (r.when.type !== "price" && r.when.type !== "renewable") continue;
      const slots = sources[r.when.type];
      if (!slots?.length) continue;
      const key = r.when.type === "price" ? "price" : "share";
      const mk = (value: number, start: number, end: number, event: "start" | "end") => ({ [key]: value, start: iso(start), end: iso(end), event }) as unknown as PriceEvent | RenewableEvent;
      const blockEv = (b: PriceBlock, event: "start" | "end") => mk(b.average, b.start, b.end, event);
      const w = r.when;
      const event = w.event ?? "start";
      // greenest = the block with the highest share
      const [mode, dur] =
        w.type === "price"
          ? w.cheapest !== undefined ? (["cheapest", w.cheapest] as const) : w.expensive !== undefined ? (["expensive", w.expensive] as const) : [undefined, undefined]
          : w.greenest !== undefined ? (["expensive", w.greenest] as const) : [undefined, undefined];
      if (!mode) {
        const slot = slotAt(slots, t);
        if (!slot || t - slot.start >= 60_000) continue;
        const prev = slotAt(slots, slot.start - 1);
        const inNow = matchesValue(w, slot.price);
        const inBefore = prev !== undefined && matchesValue(w, prev.price);
        if (event === "start" ? inNow && !inBefore : !inNow && inBefore)
          out.push({ r, ev: mk(slot.price, slot.start, slot.end, event) });
        continue;
      }
      let st = this.priceRuns.get(r.name);
      if (!st) this.priceRuns.set(r.name, (st = {}));
      if (st.block && st.started && !st.ended && t >= st.block.end) {
        st.ended = true;
        if (event === "end") out.push({ r, ev: blockEv(st.block, "end") });
      }
      const win = windowAt(now, w.within, this.location);
      if (!win) continue;
      if (st.window !== win.from) this.priceRuns.set(r.name, (st = { window: win.from }));
      if (st.started) continue;
      const b = bestBlock(slots, win.from, win.to, parseDuration(dur!)!, mode);
      if (!b || t < b.start || t >= b.end) continue;
      Object.assign(st, { block: b, started: true });
      const what = w.type === "price" ? mode : "greenest";
      log.info(`rule "${r.name}": ${what} ${dur} ${iso(b.start)} - ${iso(b.end)}, average ${b.average}`);
      if (event === "start") out.push({ r, ev: blockEv(b, "start") });
      else this.note(r, `${what} block started (average ${b.average}): fires at its end ${iso(b.end)}`);
    }
    return out;
  }

  /** Sun triggers: inside while the position matches; enter/leave on a change. The first tick is the baseline. */
  private sunHits(now: Date): { r: Rule; ev: SunEvent }[] {
    if (!this.location) return [];
    const out: { r: Rule; ev: SunEvent }[] = [];
    let pos: { azimuth: number; elevation: number } | undefined;
    for (const r of this.active()) {
      if (r.when.type !== "sun") continue;
      pos ??= sunPosition(now, this.location);
      const inside = sunMatches(r.when, pos);
      const before = this.sunInside.get(r.name);
      this.sunInside.set(r.name, inside);
      const ev: SunEvent = { event: inside ? "enter" : "leave", ...pos };
      if (before === undefined) {
        if (inside) this.note(r, "baseline: sun already in range (fires after it left and came back)", ev);
        continue;
      }
      if (before !== inside && ev.event === (r.when.event ?? "enter")) out.push({ r, ev });
    }
    return out;
  }

  /** Called with every fresh set of weather values: weather triggers fire on edges like poll triggers. */
  onWeather(values: Record<string, number>, now = new Date()) {
    return this.onValues("weather", values, now);
  }

  /** Called with every fresh set of space values (Kp, ISS): same as weather. */
  onSpace(values: Record<string, number>, now = new Date()) {
    return this.onValues("space", values, now);
  }

  /** New earthquakes (USGS list of the last hour). The first list is the baseline; each new quake fires matching rules. */
  async onQuakes(list: Quake[], now = new Date()) {
    const seen = this.quakesSeen;
    this.quakesSeen = new Set(list.map((q) => q.id));
    if (!seen) return;
    const runs: Promise<void>[] = [];
    for (const q of list) {
      if (seen.has(q.id)) continue;
      for (const r of this.active()) {
        if (r.when.type !== "earthquake") continue;
        const within = r.when.within !== undefined ? parseDistance(r.when.within)! / 1000 : Infinity;
        if (q.magnitude < (r.when.magnitude ?? 0) || q.distance > within) continue;
        if (this.hit(r, now, q)) runs.push(this.fire(r, q));
      }
    }
    await Promise.all(runs);
  }

  /** Active official warnings. start: each new matching warning; end: the last matching one is over. First list = baseline. */
  async onWarnings(list: Warning[], now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "warning") continue;
      const hits = matchingWarnings(list, r.when);
      const st = this.warningRuns.get(r.name);
      this.warningRuns.set(r.name, { ids: new Set(hits.map((w) => w.id)), last: hits[0] ?? st?.last });
      const ev = (w: Warning, event: "start" | "end"): WarningEvent => ({
        event,
        id: w.id,
        warning: w.event,
        severity: w.severity,
        headline: w.headline,
        source: w.source,
        ...(w.onset && { onset: w.onset }),
        ...(w.expires && { expires: w.expires }),
        count: hits.length,
      });
      if (!st) {
        if (hits.length) this.note(r, `baseline: ${hits.length} warning(s) already active (${hits.map((w) => w.event).join(", ")})`);
        continue;
      }
      if ((r.when.event ?? "start") === "start") {
        for (const w of hits) if (!st.ids.has(w.id) && this.hit(r, now, ev(w, "start"))) runs.push(this.fire(r, ev(w, "start")));
      } else if (st.ids.size && !hits.length && st.last) {
        if (this.hit(r, now, ev(st.last, "end"))) runs.push(this.fire(r, ev(st.last, "end")));
      }
    }
    await Promise.all(runs);
  }

  /**
   * The power limit started, ended or changed: its rules fire; start and end cancel each other's running actions
   * (a staged "limit over" sequence stops when the limit comes back).
   */
  async onLimit(ev: LimitEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "limit") continue;
      const want = r.when.event ?? "start";
      if (want !== ev.event) {
        if (ev.event !== "change" && want !== "change") this.cancel(r, `power limit ${ev.event}`);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** A variable changed (set action): its rules fire. */
  async onVariable(name: string, value: unknown, previous?: unknown, now = new Date()) {
    const runs: Promise<void>[] = [];
    const ev: VariableEvent = { kind: "variable", name, value, ...(previous !== undefined && { previous }) };
    for (const r of this.active()) {
      if (r.when.type !== "variable" || r.when.name !== name) continue;
      if (r.when.value !== undefined && r.when.value !== value) continue;
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** Fresh values of a named source (a UPS): its rules fire on edges like poll triggers (first values = baseline). */
  async onSource(kind: "ups" | "water", name: string, values: Record<string, unknown>, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      const w = r.when;
      if (w.type !== kind || (w.type === "ups" ? w.ups : w.type === "water" ? w.gauge : undefined) !== name) continue;
      const field = w.type === "ups" ? w.field : w.type === "water" ? (w.field ?? "level") : "";
      const v = values[field];
      if (v === undefined) continue;
      const prev = this.weatherStates.get(r.name) ?? { known: false, matched: false };
      const step = pollStep(w as unknown as WeatherTrigger, prev, v, now.getTime());
      this.weatherStates.set(r.name, step.state);
      const ev: SourceEvent = { kind, name, field, value: v };
      if (!step.fire) {
        if (!prev.known) this.note(r, `baseline ${j(v)}`, ev);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  private async onValues(kind: "weather" | "space", values: Record<string, number>, now: Date) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== kind) continue;
      const v = values[r.when.field];
      if (v === undefined) continue;
      const prev = this.weatherStates.get(r.name) ?? { known: false, matched: false };
      const step = pollStep(r.when, prev, v, now.getTime());
      this.weatherStates.set(r.name, step.state);
      const ev: WeatherEvent = { field: r.when.field, value: v, ...(kind === "space" && { feed: "space" as const }) };
      if (!step.fire) {
        this.note(r, !prev.known ? `baseline ${v}` : `no fire: ${v}${step.state.matched ? " (in range)" : ""}`, ev);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /**
   * Called by the grid monitor on a state change. Rules for this event fire (after their `for`, if any);
   * rules for the other events lose their pending `for` and their running actions are canceled, so a staged
   * "grid up" sequence never keeps switching loads on after the grid failed again or became unstable.
   */
  async onGrid(ev: GridEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "grid") continue;
      const t = this.track(r);
      if (t.timer && r.when.event !== ev.event) this.note(r, `grid is ${ev.event}: pending for canceled`, ev);
      clearTimeout(t.timer);
      t.timer = undefined;
      if (r.when.event !== ev.event) {
        this.cancel(r, `grid is ${ev.event}`);
        continue;
      }
      if (r.when.from !== undefined && r.when.from !== ev.from) {
        this.note(r, `skipped: grid came up from ${ev.from} (want ${r.when.from})`, ev);
        continue; // e.g. "up after an outage" only
      }
      if (r.when.for === undefined) {
        if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
        continue;
      }
      const wait = r.when.for;
      this.note(r, `waiting ${wait}`, ev);
      t.timer = setTimeout(() => {
        t.timer = undefined;
        log.info(`rule "${r.name}": grid ${ev.event} for ${wait}`);
        if (this.hit(r, new Date(), ev)) void this.fire(r, ev);
      }, parseDuration(wait)!);
    }
    await Promise.all(runs);
  }

  /**
   * Called by the reachability monitors on a state change: rules for this monitor and event fire; running actions
   * of the same monitor's other event are canceled (e.g. a "down" blink sequence once it is back up).
   */
  async onMonitor(ev: MonitorEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "reachable" || r.when.monitor !== ev.monitor) continue;
      if (r.when.event !== ev.event) {
        this.cancel(r, `${ev.monitor} is ${ev.event}`);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /**
   * Called with every fresh aircraft list (sorted by distance). Per rule: "inside" while any matching aircraft is
   * within the radius (and below the altitude); enter fires when that starts, leave when it ends. The first list
   * after start is the baseline. A leave rule with a larger radius than its enter rule gives hysteresis.
   */
  async onAircraft(list: Aircraft[], now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "aircraft") continue;
      const w = r.when;
      const within = parseDistance(w.within)!;
      const below = w.below !== undefined ? parseDistance(w.below)! : undefined;
      const hex = w.hex?.toLowerCase();
      const callsign = w.callsign?.trim().toUpperCase();
      const hits = list.filter(
        (a) =>
          (!hex || a.hex === hex) &&
          (!callsign || a.flight?.toUpperCase() === callsign) &&
          a.distance <= within &&
          (below === undefined || (a.altitude !== undefined && a.altitude <= below)),
      );
      const near = hits[0];
      const cur: AircraftEvent | undefined = near && {
        event: "enter",
        hex: near.hex,
        ...(near.flight && { flight: near.flight }),
        distance: near.distance,
        ...(near.altitude !== undefined && { altitude: near.altitude }),
        count: hits.length,
      };
      const st = this.aircraftRuns.get(r.name);
      this.aircraftRuns.set(r.name, { inside: !!near, last: cur ?? st?.last });
      if (!st) {
        if (near) this.note(r, `baseline: ${near.hex} already within ${w.within} (fires after it left and came back)`, cur);
        continue;
      }
      if (st.inside === !!near) continue;
      const ev: AircraftEvent = near ? cur! : { ...(st.last ?? { hex: "", distance: 0 }), event: "leave", count: 0 };
      if ((w.event ?? "enter") !== ev.event) continue;
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** Abort the rule's runs in progress. */
  private cancel(rule: Rule, why: string) {
    const runs = this.running.get(rule.name);
    for (const old of runs ?? []) {
      log.info(`rule "${rule.name}": run canceled (${why})`);
      this.note(rule, `run canceled (${why})`);
      metrics.ruleCancelled.inc({ rule: rule.name });
      old.abort();
      runs!.delete(old);
    }
  }

  /** Called by a poller when its (http/modbus) trigger fired for `rule`. */
  async onPoll(rule: Rule, ev: PollEvent, now = new Date()) {
    if (rule.enabled === false || !isPollTrigger(rule.when)) return;
    const w = rule.when;
    // pollStep did the edge/for logic; increase is counted here like for telegrams
    const fireEv =
      w.increase !== undefined
        ? this.count(rule, w.increase, pollValue(w, ev.value), ev)
        : isRate(w)
          ? this.rate(rule, w, pollValue(w, ev.value), ev, now.getTime())
          : ev;
    if (fireEv && this.hit(rule, now, fireEv)) await this.fire(rule, fireEv);
  }

  private async fire(rule: Rule, trigger?: TriggerEvent) {
    log.info(`rule fired: "${rule.name}"`);
    metrics.ruleFired.inc({ rule: rule.name });
    this.note(rule, "fired", trigger ?? "schedule");
    let runs = this.running.get(rule.name);
    if (!runs) this.running.set(rule.name, (runs = new Set()));
    if ((rule.mode ?? "restart") === "restart") this.cancel(rule, "mode restart");
    const ac = new AbortController();
    runs.add(ac);
    try {
      for (const a of rule.then) {
        if (ac.signal.aborted) return;
        try {
          const dry = await runAction(a, this.ctx, trigger, ac.signal);
          if (dry) this.note(rule, dry);
          metrics.actions.inc({ action: a.action, result: "ok" });
        } catch (e) {
          if (ac.signal.aborted) return; // canceled while waiting: not an error
          metrics.actions.inc({ action: a.action, result: "error" });
          log.error(`rule "${rule.name}" action ${a.action} failed: ${(e as Error).message}`);
          this.note(rule, `action ${a.action} failed: ${(e as Error).message}`);
        }
      }
    } finally {
      runs.delete(ac);
    }
  }
}

/** Minute ticker: calls fn exactly once per wall-clock minute. */
export function startScheduler(fn: (now: Date) => void) {
  let last = hhmm(new Date()); // don't fire for the minute we start in
  return setInterval(() => {
    const now = new Date();
    const cur = hhmm(now);
    if (cur !== last) {
      last = cur;
      fn(now);
    }
  }, 1000);
}
