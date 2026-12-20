// Rule engine: matches incoming events against the rules, checks conditions and cooldowns, runs the actions.
// No KNX dependency here (everything goes through ActionContext), so it is testable with fakes.

import type { GridEvent } from "../monitors/grid";
import type { MonitorEvent } from "../monitors/reachability";
import { parseDistance, type Aircraft } from "../feeds/aircraft";
import type { Quake } from "../feeds/quakes";
import type { Warning } from "../feeds/warnings";
import { everyMatches, moonNow, moonPassed, resolveTime, sunMatches, sunPosition, type Location } from "../operators/sun";
import {
  increaseRange,
  isPollTrigger,
  type Conditions,
  isRate,
  rateAmount,
  conditionBlocks,
  isValueTrigger,
  parseDuration,
  parseOffset,
  type IncreaseRange,
  type Rule,
  type AggregateTrigger,
  type SeenCondition,
  type SequenceStep,
  type SequenceTrigger,
  type SilentTrigger,
  type ValueTrigger,
  type WeatherTrigger,
  type Tracking,
} from "./config";
import { topicMatches } from "../operators/match";
import { lookup } from "./template";
import { metrics } from "./metrics";
import { runAction, type ActionContext } from "./actions";
import { bestBlock, slotAt, windowAt, type PriceBlock, type PriceSlot } from "../feeds/prices";
import { Trace } from "./trace";
import { matching } from "../feeds/calendar";
import type { LimitEvent } from "../monitors/powerlimit";
import type { ApplianceEvent } from "../monitors/appliance";
import type { MaintenanceEvent } from "../monitors/maintenance";
import type { OcppEvent } from "../integrations/ocpp";
import { log } from "./log";
import {
  type KnxTelegram,
  type MqttMessage,
  type PollEvent,
  type PriceEvent,
  type AircraftEvent,
  type RenewableEvent,
  type SunEvent,
  type WarningEvent,
  type SilentEvent,
  type BusLoadEvent,
  type MoonEvent,
  type CalendarEvent,
  type SourceEvent,
  type VariableEvent,
  type WeatherEvent,
  type TriggerEvent,
  type AggregateEvent,
  type RssEvent,
  type OnvifEvent,
  type MailEvent,
  type CallEvent,
  type NetworkEvent,
  type ZoneEvent,
  type SourceKind,
  type WebhookEvent,
  type NotifyEvent,
  type AnomalyEvent,
} from "./events";
import type { Snapshot } from "./persist";
import { isAnomalous } from "../operators/anomaly";
import { onvifMatches } from "../integrations/onvif";
import type { MailFollowUp, MailMessage } from "../integrations/imap";
import { callMismatch } from "../integrations/callmonitor";
import { itemMatches, type RssItem } from "../feeds/rss";
import {
  fmtDuration,
  hhmm,
  mailMatches,
  matchesValue,
  networkMismatch,
  matchingWarnings,
  mqttValue,
  pollStep,
  pollValue,
  telegramSource,
  seenKey,
  seenMatches,
  type PollState,
} from "../operators/match";
import { conditionFailure } from "../operators/conditions";
import { aggregate } from "../operators/aggregate";
import { localDay } from "../feeds/holidays";

/** Drop float noise (0.1 + 0.2). */
const round = (n: number) => Math.round(n * 1e6) / 1e6;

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
const j = (v: unknown) => JSON.stringify(v);

/** URL parameters are text: a number where one is compared (`value: 1`, above/below), "true"/"false" for `value: true`. */
function queryValue(raw: string | undefined, want: unknown): unknown {
  if (raw === undefined) return undefined;
  if (typeof want === "boolean" && (raw === "true" || raw === "false")) return raw === "true";
  return typeof want !== "string" && raw.trim() !== "" && Number.isFinite(Number(raw)) ? Number(raw) : raw;
}

export class RuleEngine {
  /** rule name -> epoch ms until which the rule is locked (in memory: resets on restart) */
  private lockedUntil = new Map<string, number>();
  /** maxFires: when each rule ran lately, and the rules whose breaker tripped (rule -> epoch ms) */
  private fireTimes = new Map<string, number[]>();
  private trippedAt = new Map<string, number>();
  /** rule name -> its runs still in progress (restart mode cancels them) */
  private running = new Map<string, Set<AbortController>>();
  /** rule name -> for/increase state */
  private tracks = new Map<string, Track>();
  /** `from` triggers: the last value this rule saw per source (rule + address / topic), to know what a value changed from */
  private lastValue = new Map<string, unknown>();
  private priceRuns = new Map<string, PriceRun>();
  private weatherStates = new Map<string, PollState>();
  /** ocpp meter rules with a field: edge state per rule and connector ("rule#1") */
  private ocppStates = new Map<string, PollState>();
  /** zone distance rules: edge state per rule and person */
  private distanceStates = new Map<string, PollState>();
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
  /** schedule rules: the local day they last ran on (once per day, also when DST repeats an hour) */
  private scheduledOn = new Map<string, string>();
  private lastTick?: { day: string; minute: number }; // local day and minute of the previous tick
  private silentNow = new Set<string>();
  /** anomaly rules: unusual now, since when, whether start fired (or it was unusual at the first check) */
  private anomalyRuns = new Map<string, { inside: boolean; since?: number; done?: boolean; started?: boolean; armed?: boolean }>();
  /** a dry-run copy (simulate): leaves the metrics alone */
  private shadow = false;
  /** Recent decisions per rule (/trace). */
  trace = new Trace();

  /** when each rule last fired, and when each if.seen entry was last seen (epoch ms) */
  private firedAt = new Map<string, number>();
  private seenAt = new Map<string, number>();
  /** every if.seen entry of the rules (also nested in any / not), by key */
  private seenWatch: [string, SeenCondition][];

  constructor(
    private rules: Rule[],
    private ctx: ActionContext,
    private location?: Location, // for sunrise/sunset times
  ) {
    const all = rules.flatMap((r) => [...conditionBlocks(r.if)].flatMap((c) => c.seen ?? []));
    this.seenWatch = [...new Map(all.map((s) => [seenKey(s), s])).entries()];
  }

  /** Remember when watched if.seen sources sent something. */
  private see(ev: { telegram?: KnxTelegram; mqtt?: MqttMessage }, now: Date) {
    for (const [key, s] of this.seenWatch) if (seenMatches(s, ev)) this.seenAt.set(key, now.getTime());
  }

  /** Why the rule's conditions fail now, or null. */
  private why(r: Rule, now: Date) {
    return this.whyConditions(r.if, now);
  }

  /** Why these conditions don't hold now (the rule's `if`, or an escalate `while`), or null. */
  private whyConditions(c: Conditions | undefined, now: Date) {
    return conditionFailure(
      c,
      now,
      this.location,
      (c) => this.ctx.state?.(c.interface ?? this.ctx.defaultInterface, c.ga),
      (p) => this.ctx.home?.(p),
      () => this.ctx.grid?.(),
      {
        price: () => slotAt(this.ctx.prices?.() ?? [], now.getTime())?.price,
        priceSlots: () => this.ctx.prices?.(),
        derived: (n) => this.ctx.derived?.(n),
        compute: (d) => this.ctx.compute?.(d),
        tariff: (n) => this.ctx.tariff?.(n, now),
        weather: (f) => this.ctx.weather?.(f),
        reachable: (m) => this.ctx.reachable?.(m),
        renewable: () => slotAt(this.ctx.renewables?.() ?? [], now.getTime())?.price,
        space: (f) => this.ctx.space?.(f),
        warnings: () => this.ctx.warnings?.(),
        calendar: (n) => this.ctx.calendar?.(n),
        variable: (n) => this.ctx.variable?.(n),
        limited: () => this.ctx.limited?.(),
        zones: (p) => this.ctx.zones?.(p),
        distance: (p) => this.ctx.distance?.(p),
        appliance: (n) => this.ctx.appliance?.(n),
        ocpp: (n) => this.ctx.ocppStatus?.(n),
        firedAt: (rule) => this.firedAt.get(rule),
        seenAt: (key) => this.seenAt.get(key),
        source: (k, n, f) => this.ctx.source?.(k, n, f),
        publicHoliday: (d) => this.ctx.publicHoliday?.(d),
        schoolHoliday: (d) => this.ctx.schoolHoliday?.(d),
        history: (h) => this.ctx.history?.(h, now),
        anomaly: (a) => this.ctx.anomaly?.(a, now),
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
    this.firedAt = new Map(old.firedAt);
    this.seenAt = new Map(old.seenAt);
    this.moonPhase = old.moonPhase;
    this.lastTick = old.lastTick;
    const before = new Map(old.rules.map((r) => [r.name, j(r)]));
    for (const r of this.rules) {
      const runs = old.running.get(r.name);
      if (runs) this.running.set(r.name, runs);
      if (before.get(r.name) !== j(r)) continue;
      const ran = old.scheduledOn.get(r.name);
      if (ran) this.scheduledOn.set(r.name, ran);
      const until = old.lockedUntil.get(r.name);
      if (until) this.lockedUntil.set(r.name, until);
      for (const [k, v] of old.lastValue) if (k.startsWith(`${r.name}\0`)) this.lastValue.set(k, v);
      const ft = old.fireTimes.get(r.name);
      if (ft) this.fireTimes.set(r.name, [...ft]);
      const tr = old.trippedAt.get(r.name);
      if (tr) this.trippedAt.set(r.name, tr);
      const t = old.tracks.get(r.name);
      if (t?.baseline !== undefined) this.tracks.set(r.name, { baseline: t.baseline, last: t.last });
      const p = old.priceRuns.get(r.name);
      if (p) this.priceRuns.set(r.name, { ...p });
      const w = old.weatherStates.get(r.name);
      if (w) this.weatherStates.set(r.name, { ...w });
      for (const [k, st] of old.ocppStates) if (k.startsWith(`${r.name}#`)) this.ocppStates.set(k, { ...st });
      for (const [k, d] of old.distanceStates) if (k.startsWith(`${r.name}\0`)) this.distanceStates.set(k, { ...d });
      const a = old.aircraftRuns.get(r.name);
      if (a) this.aircraftRuns.set(r.name, { ...a });
      const s = old.sunInside.get(r.name);
      if (s !== undefined) this.sunInside.set(r.name, s);
      const h = old.heardAt.get(r.name);
      if (h !== undefined) this.heardAt.set(r.name, h);
      if (old.silentNow.has(r.name)) this.silentNow.add(r.name);
      const an = old.anomalyRuns.get(r.name);
      if (an) this.anomalyRuns.set(r.name, { ...an });
      const wr = old.warningRuns.get(r.name);
      if (wr) this.warningRuns.set(r.name, { ids: new Set(wr.ids), last: wr.last });
    }
  }

  /**
   * A dry-run copy for "what would happen if": the same state (cooldowns, starting points, last fired, last seen),
   * its own trace, no shared runs, and nothing sent (changing actions are only described, reads do nothing).
   * `rules` replaces the rule list (a draft); rules that differ start fresh, like after a reload.
   */
  dryRunCopy(rules: Rule[] = this.rules): RuleEngine {
    const e = new RuleEngine(rules, { ...this.ctx, dryRun: true, read: async () => {} }, this.location);
    e.carryOver(this);
    e.trace = new Trace();
    e.running = new Map();
    e.shadow = true;
    return e;
  }

  /** End a dry-run copy: pending `for` timers and runs still waiting in a delay stop. */
  dispose() {
    this.stop();
    for (const runs of this.running.values()) for (const ac of runs) ac.abort();
    this.running.clear();
  }

  /** When each rule last fired (epoch ms). */
  lastFired(): Record<string, number> {
    return Object.fromEntries(this.firedAt);
  }

  /** Runs in progress per rule, for /status. */
  runs() {
    return Object.fromEntries([...this.running].filter(([, s]) => s.size).map(([name, s]) => [name, s.size]));
  }

  private active() {
    return this.rules.filter((r) => r.enabled !== false && !this.ctx.paused?.has(r.name));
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
    if ("from" in w && w.from !== undefined) {
      // from: fire only on a change away from that value: the first value of a source is the baseline, a repeat is no change
      const key = `${r.name}\0${"ga" in ev ? `${ev.interface}/${ev.ga}` : (ev as { topic?: string }).topic}`;
      const had = this.lastValue.has(key);
      const prev = this.lastValue.get(key);
      this.lastValue.set(key, v);
      if (!had) {
        this.note(r, `baseline ${j(v)} (from ${j(w.from)}: waiting for a change)`, ev);
        return null;
      }
      if (Bun.deepEquals(prev, v)) {
        this.note(r, `no change: still ${j(v)}`, ev);
        return null;
      }
      if (!Bun.deepEquals(prev, w.from)) {
        this.note(r, `no match: changed from ${j(prev)}, not from ${j(w.from)}`, ev);
        return null;
      }
    }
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
  private rate(r: Rule, w: Pick<Tracking, "rise" | "drop" | "within">, v: unknown, ev: TriggerEvent, now: number): TriggerEvent | null {
    if (typeof v !== "number") return null;
    const t = this.track(r);
    const win = parseDuration(w.within!)!;
    const s = (t.samples ?? []).filter((x) => now - x.t <= win);
    s.push({ t: now, v });
    t.samples = s;
    const vals = s.map((x) => x.v);
    const from = w.rise !== undefined ? Math.min(...vals) : Math.max(...vals);
    const change = round(v - from);
    const amount = rateAmount(w.rise ?? w.drop)!;
    // "3%": relative to the starting point (no percentage from 0)
    const moved = amount.pct !== undefined ? (from === 0 ? 0 : (Math.abs(change) / Math.abs(from)) * 100) : Math.abs(change);
    const need = amount.pct ?? amount.abs!;
    const unit = amount.pct !== undefined ? "%" : "";
    if (moved < need || (w.rise !== undefined ? change < 0 : change > 0)) {
      this.note(r, `${w.rise !== undefined ? "rise" : "drop"} ${round(moved)}${unit} of ${need}${unit} within ${w.within}`, ev);
      return null;
    }
    return { ...ev, change, fromValue: from, ...(amount.pct !== undefined && { changePercent: round((change / Math.abs(from)) * 100) }) };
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
    if (r.maxFires && !this.shadow && this.tripped(r, now, ev)) return false;
    this.firedAt.set(r.name, now.getTime());
    if ((isValueTrigger(r.when) && r.when.increase !== undefined) || isRate(r.when as Tracking)) this.moveBaseline(r);
    return true;
  }

  /** maxFires: counts this run; true (and the rule is paused) when it is one too many within `per`. */
  private tripped(r: Rule, now: Date, ev?: object | "schedule"): boolean {
    const { count, per, notify } = r.maxFires!;
    const t = now.getTime();
    const times = (this.fireTimes.get(r.name) ?? []).filter((x) => x > t - parseDuration(per)!);
    if (times.length < count) {
      this.fireTimes.set(r.name, [...times, t]);
      return false;
    }
    const why = `circuit breaker: ${times.length} runs within ${per} (maxFires ${count}): paused until it is resumed or the server restarts`;
    this.trippedAt.set(r.name, t);
    this.fireTimes.delete(r.name);
    metrics.ruleTripped.inc({ rule: r.name });
    log.error(`rule "${r.name}" ${why}`);
    this.note(r, `skipped: ${why}`, ev);
    this.ctx.setRuleEnabled?.(r.name, false);
    if (notify && this.ctx.notify)
      this.ctx
        .notify({ to: [notify].flat(), title: `Rule paused: ${r.name}`, message: `"${r.name}" ran ${times.length} times within ${per} and was paused (circuit breaker). Check it, then resume it or restart.`, priority: "high" }, undefined, r.name)
        .catch((e: Error) => log.warn(`rule "${r.name}": breaker notification failed: ${e.message}`));
    return true;
  }

  /** What a restart would otherwise forget (top-level `persist`): see core/persist.ts. */
  snapshot(now = Date.now()): Omit<Snapshot, "paused"> {
    const plain = (m: Map<string, number>, keep: (v: number) => boolean = () => true) => Object.fromEntries([...m].filter(([, v]) => keep(v)));
    return {
      version: 1,
      savedAt: now,
      locks: plain(this.lockedUntil, (until) => until > now),
      fired: plain(this.firedAt),
      fires: Object.fromEntries(this.fireTimes),
      trips: plain(this.trippedAt),
    };
  }

  /** Load a snapshot from before the restart: only rules that exist, nothing older than maxAgeMs. */
  restore(s: Snapshot, now = Date.now(), maxAgeMs = 7 * 86_400_000) {
    const known = new Set(this.rules.map((r) => r.name));
    for (const [name, until] of Object.entries(s.locks ?? {})) if (known.has(name) && until > now) this.lockedUntil.set(name, until);
    for (const [name, at] of Object.entries(s.fired ?? {})) if (known.has(name) && now - at <= maxAgeMs) this.firedAt.set(name, at);
    for (const [name, times] of Object.entries(s.fires ?? {})) {
      const fresh = times.filter((t) => now - t <= maxAgeMs);
      if (known.has(name) && fresh.length) this.fireTimes.set(name, fresh);
    }
    for (const [name, at] of Object.entries(s.trips ?? {})) if (known.has(name) && now - at <= maxAgeMs) this.trippedAt.set(name, at);
  }

  /** Rules whose breaker tripped since start, for /status (ISO time). */
  trips(): Record<string, string> {
    return Object.fromEntries([...this.trippedAt].map(([n, t]) => [n, new Date(t).toISOString()]));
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
    this.see({ telegram: msg }, now); // before the rules: "seen within" includes this telegram
    this.resetBaselines(msg);
    const runs: Promise<void>[] = [];
    const times = this.busTimes.get(msg.interface) ?? [];
    times.push(now.getTime());
    while (times.length && times[0]! < now.getTime() - 60_000) times.shift();
    this.busTimes.set(msg.interface, times);
    for (const { r, ev } of this.busHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const r of this.active()) {
      if (r.when.type === "aggregate" && msg.event !== "read" && r.when.gas.includes(msg.ga) && msg.interface === (r.when.interface ?? this.ctx.defaultInterface)) {
        const ev = this.aggregateStep(r, r.when, msg, now);
        if (ev && this.hit(r, now, ev)) runs.push(this.fire(r, ev));
      }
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
    this.see({ mqtt: msg }, now);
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
    const runs: Promise<void>[] = [];
    for (const r of this.scheduleHits(now)) if (this.hit(r, now, "schedule")) runs.push(this.fire(r));
    for (const { r, ev } of this.priceHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const { r, ev } of this.sunHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const { r, ev } of this.silentHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const { r, ev } of this.busHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const { r, ev } of this.moonHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const { r, ev } of this.calendarHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const { r, ev } of this.anomalyHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    await Promise.all(runs);
  }

  /**
   * Anomaly rules, every minute: unusual = far from the learned usual value of this hour (operators/anomaly.ts).
   * start once it lasted `for`, end when it is back to normal after a start. The first check is the baseline
   * (unusual already: fires after it was normal again); while an hour is still learning nothing is unusual.
   */
  private anomalyHits(now: Date): { r: Rule; ev: AnomalyEvent }[] {
    const out: { r: Rule; ev: AnomalyEvent }[] = [];
    const t = now.getTime();
    for (const r of this.active()) {
      if (r.when.type !== "anomaly") continue;
      const w = r.when;
      const rd = this.ctx.anomaly?.(w, now);
      if (!rd) continue; // nothing recorded lately: keep the state
      const inside = isAnomalous(w, rd);
      let st = this.anomalyRuns.get(r.name);
      const ev = (event: "start" | "end"): AnomalyEvent => ({
        kind: "anomaly",
        event,
        source: (["ga", "weather", "space", "ups", "water", "stock", "poll"] as const).filter((k) => w[k] !== undefined).map((k) => `${k} ${w[k]}${w.field ? ` ${w.field}` : ""}`)[0]!,
        value: rd.value,
        expected: rd.expected,
        deviation: rd.deviation,
        ...(rd.sigmas !== undefined && { sigmas: rd.sigmas }),
        days: rd.days,
      });
      if (!st) {
        const now1 = inside && w.immediate; // unusual at the first check and asked to fire anyway
        this.anomalyRuns.set(r.name, { inside, ...(inside && { since: t, done: !now1, started: false }), armed: rd.armed });
        if (!rd.armed) this.note(r, `learning: ${rd.days} day(s) of data for this hour`, ev("start"));
        else if (inside && !now1) this.note(r, "baseline: unusual already (fires after it was normal again)", ev("start"));
        if (!now1) continue;
        st = this.anomalyRuns.get(r.name)!;
      }
      if (rd.armed !== st.armed) this.note(r, rd.armed ? `armed: learned ${rd.days} days for this hour` : `learning: ${rd.days} day(s) of data for this hour`, ev("start"));
      st.armed = rd.armed;
      if (inside) {
        if (!st.inside) Object.assign(st, { inside: true, since: t, done: false, started: false });
        if (st.done || t - st.since! < (w.for ? parseDuration(w.for)! : 0)) continue;
        st.done = st.started = true;
        log.info(`rule "${r.name}": anomaly, ${rd.value} against usual ${rd.expected}`);
        if (!this.shadow) metrics.anomalies.inc({ rule: r.name });
        if ((w.event ?? "start") === "start") out.push({ r, ev: ev("start") });
        else this.note(r, `anomaly started (${rd.value}, usual ${rd.expected}): fires when it ends`, ev("start"));
      } else if (st.inside) {
        const started = st.started;
        Object.assign(st, { inside: false, since: undefined, done: false, started: false });
        if (started && w.event === "end") out.push({ r, ev: ev("end") });
      }
    }
    return out;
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

  /**
   * Schedule rules due this minute, at most once per local day. Daylight saving time: a time in the hour the clock
   * skips runs at the first minute after the jump; in the hour it repeats, it runs the first time only.
   */
  private scheduleHits(now: Date): Rule[] {
    const day = localDay(now);
    const cur = now.getHours() * 60 + now.getMinutes();
    const prev = this.lastTick?.day === day ? this.lastTick.minute : undefined;
    this.lastTick = { day, minute: cur };
    // a jump forward of up to an hour within the same day (spring DST); longer gaps (suspend) are not caught up
    const skipped = prev !== undefined && cur - prev > 1 && cur - prev <= 61;
    const out: Rule[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "schedule") continue;
      if (r.when.every !== undefined) {
        if (everyMatches(Math.round(parseDuration(r.when.every)! / 60_000), cur)) out.push(r); // no catch-up after a clock jump
        continue;
      }
      if (this.scheduledOn.get(r.name) === day || r.when.at === undefined) continue;
      const at = resolveTime(r.when.at, now, this.location);
      if (at === null || !(at === cur || (skipped && at > prev! && at < cur))) continue;
      this.scheduledOn.set(r.name, day);
      if (at !== cur) this.note(r, `${r.when.at} was skipped by the clock change: running now`);
      out.push(r);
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

  /** Aggregate trigger: recompute with the new value (others from the last known state), then edges like a poll. */
  private aggregateStep(r: Rule, w: AggregateTrigger, msg: KnxTelegram, now: Date): AggregateEvent | null {
    const iface = w.interface ?? this.ctx.defaultInterface;
    const res = aggregate(w, (ga) => (ga === msg.ga ? msg.value : this.ctx.state?.(iface, ga)));
    if (res.value === undefined) return null;
    const prev = this.weatherStates.get(r.name) ?? { known: false, matched: false };
    const step = pollStep(w as unknown as WeatherTrigger, prev, res.value, now.getTime());
    this.weatherStates.set(r.name, step.state);
    const ev: AggregateEvent = { kind: "aggregate", fn: w.fn, value: res.value, known: res.known, source: msg.ga };
    if (step.fire) return ev;
    this.note(r, !prev.known ? `baseline ${w.fn} ${res.value}` : `no fire: ${w.fn} ${res.value}${step.state.matched ? " (in range)" : ""}`, ev);
    return null;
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

  /** New items of an RSS/Atom feed (oldest first); each matching item fires the feed's rss rules. */
  async onRss(feed: string, items: RssItem[], now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const item of items)
      for (const r of this.active()) {
        if (r.when.type !== "rss" || r.when.feed !== feed) continue;
        const ev: RssEvent = { kind: "rss", feed, ...item };
        if (!itemMatches(item, r.when.match)) {
          this.note(r, `no match: ${item.title}`, ev);
          continue;
        }
        if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
      }
    await Promise.all(runs);
  }

  /** An incoming webhook call (POST /hooks/<hook>): fires the hook's rules, or those whose path value matches. */
  async onWebhook(hook: string, body: unknown, query: Record<string, string>, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      const w = r.when;
      if (w.type !== "webhook" || w.hook !== hook) continue;
      const field = w.query ?? w.path;
      let v = w.query ? queryValue(query[w.query], w.value) : w.path ? lookup(body, w.path) : body;
      // a form body is all text ("windgustmph=35.2"): above / below read numeric text as a number
      if (typeof v === "string" && (w.above !== undefined || w.below !== undefined) && /^\s*-?\d+(\.\d+)?\s*$/.test(v)) v = Number(v);
      const ev: WebhookEvent = { kind: "webhook", hook, body, query, ...(field && { value: v }) };
      if ((w.value !== undefined || w.above !== undefined || w.below !== undefined) && !matchesValue(w, v)) {
        this.note(r, `${w.query ? `query ${w.query}` : (w.path ?? "body")} is ${j(v)}`, ev);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /**
   * A new mail (MailFeed): fires the mail rules of its account and mailbox whose from/subject/body filters match.
   * Returns at once what the fired rules want done with the message (markSeen, moveTo; nothing in a dry run) and
   * `done` for their actions.
   */
  onMail(m: MailMessage, now = new Date()): MailFollowUp & { done: Promise<void> } {
    const runs: Promise<void>[] = [];
    const next: MailFollowUp = {};
    const { body: _body, ...rest } = m;
    const ev: MailEvent = { kind: "mail", ...rest };
    for (const r of this.active()) {
      const w = r.when;
      if (w.type !== "mail" || (w.account !== undefined && w.account !== m.account)) continue;
      if ((!w.mailbox || w.mailbox.toUpperCase() === "INBOX" ? "INBOX" : w.mailbox) !== m.mailbox) continue;
      if (!mailMatches(m, w)) {
        this.note(r, `no match: ${m.subject}`, ev);
        continue;
      }
      if (!this.hit(r, now, ev)) continue;
      runs.push(this.fire(r, ev));
      if (w.markSeen) next.seen = true;
      next.moveTo ??= w.moveTo;
    }
    if (runs.length) metrics.mailMatched.inc({ account: m.account });
    if (this.ctx.dryRun && (next.seen || next.moveTo)) {
      log.info(`dry run: mail ${m.account} ${m.mailbox} ${m.uid}:${next.seen ? " mark seen" : ""}${next.moveTo ? ` move to ${next.moveTo}` : ""}`);
      return { done: Promise.all(runs).then(() => {}) };
    }
    return { ...next, done: Promise.all(runs).then(() => {}) };
  }

  /** An ONVIF event edge (OnvifFeed): fires the camera's onvif rules whose detect/topic/source and event match. */
  async onOnvif(ev: OnvifEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      const w = r.when;
      if (w.type !== "onvif" || w.camera !== ev.camera) continue;
      if (!onvifMatches(ev, w)) continue; // other topics of the same camera: not worth a trace line each
      if ((w.event ?? "start") !== ev.event) {
        this.note(r, `${ev.topic} ${ev.event}`, ev);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /**
   * OwnTracks: a person entered or left a zone (zone rules), or a new fix (event move: distance rules fire on
   * entering their range, per person; the first fix after a start is the baseline).
   */
  async onZone(ev: ZoneEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      const w = r.when;
      if (w.type !== "zone" || (w.person !== undefined && w.person !== ev.person)) continue;
      if (w.distance !== undefined) {
        if (ev.event !== "move" || ev.distance === undefined) continue;
        const key = `${r.name}\0${ev.person}`;
        const prev = this.distanceStates.get(key) ?? { known: false, matched: false };
        const step = pollStep({ type: "weather", field: "distance", ...w.distance } as WeatherTrigger, prev, ev.distance, now.getTime());
        this.distanceStates.set(key, step.state);
        if (!step.fire) {
          if (!prev.known) this.note(r, `baseline: ${ev.person} ${ev.distance} m from home`, ev);
          continue;
        }
        if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
        continue;
      }
      if (ev.event === "move" || w.zone?.toLowerCase() !== ev.zone.toLowerCase()) continue;
      if ((w.event ?? "enter") !== ev.event) {
        this.note(r, `${ev.person} ${ev.event === "enter" ? "entered" : "left"} ${ev.zone}`, ev);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** A router shows a device nobody listed in presence.people: fires the network rules whose router / ignore filters match. */
  async onNetwork(ev: NetworkEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "network") continue;
      const why = networkMismatch(ev, r.when);
      if (why) {
        this.note(r, why, ev);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** A FRITZ!Box call monitor event: fires the call rules whose event and number filters match. */
  async onCall(ev: CallEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "call") continue;
      const why = callMismatch(ev, r.when);
      if (why) {
        this.note(r, why, ev);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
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

  /** A notify alert was acknowledged, escalated or timed out: `notify` rules for that rule (or any) and event fire. */
  async onNotify(ev: NotifyEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      const w = r.when;
      if (w.type !== "notify" || (w.rule !== undefined && w.rule !== ev.rule)) continue;
      if ((w.event ?? "ack") !== ev.event) continue;
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** A maintenance counter became due (or is reminded): the rules of that item, or of any item, fire. */
  async onMaintenance(ev: MaintenanceEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "maintenance" || (r.when.item !== undefined && r.when.item !== ev.item)) continue;
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /**
   * An appliance started, is done or was reset: its rules for that event fire; running actions of the same
   * appliance's other events are canceled (a "not emptied yet" reminder stops once the door opens or a new run starts).
   */
  async onAppliance(ev: ApplianceEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "appliance" || r.when.appliance !== ev.appliance) continue;
      if ((r.when.event ?? "done") !== ev.event) {
        this.cancel(r, `${ev.appliance} ${ev.event}`);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /**
   * A wallbox event (OcppServer): connected / disconnected, a connector status change, a transaction start / stop,
   * meter values. Meter rules with a field fire on edges like poll triggers (per connector; the first value is the
   * baseline), without a field on every MeterValues message.
   */
  async onOcpp(ev: OcppEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    const list = (v: string | string[] | undefined) => (v === undefined ? undefined : Array.isArray(v) ? v : [v]);
    for (const r of this.active()) {
      const w = r.when;
      if (w.type !== "ocpp" || w.charger !== ev.charger || w.event !== ev.event) continue;
      if (w.connector !== undefined && ev.connector !== undefined && w.connector !== ev.connector) continue;
      let fireEv: OcppEvent = ev;
      if (ev.event === "status") {
        const want = list(w.status);
        const from = list(w.from);
        if ((want && !want.includes(ev.status!)) || (from && !from.includes(ev.previous ?? ""))) {
          this.note(r, `connector ${ev.connector}: ${ev.previous ?? "?"} -> ${ev.status}`, ev);
          continue;
        }
      }
      if ((ev.event === "start" || ev.event === "stop") && w.idTag !== undefined && w.idTag !== ev.idTag) {
        this.note(r, `idTag ${ev.idTag}`, ev);
        continue;
      }
      if (ev.event === "meter" && w.field) {
        const v = ev[w.field];
        if (v === undefined) continue;
        const key = `${r.name}#${ev.connector ?? 0}`;
        const prev = this.ocppStates.get(key) ?? { known: false, matched: false };
        const step = pollStep(w as unknown as WeatherTrigger, prev, v, now.getTime());
        this.ocppStates.set(key, step.state);
        fireEv = { ...ev, field: w.field, value: v };
        if (!step.fire) {
          if (!prev.known) this.note(r, `baseline ${w.field} ${v}`, fireEv);
          continue;
        }
      }
      if (this.hit(r, now, fireEv)) runs.push(this.fire(r, fireEv));
    }
    await Promise.all(runs);
  }

  /** A variable changed (set action): its rules fire. */
  async onVariable(name: string, value: unknown, previous?: unknown, now = new Date()) {
    const runs: Promise<void>[] = [];
    const ev: VariableEvent = { kind: "variable", name, value, ...(previous !== undefined && { previous }) };
    for (const r of this.active()) {
      if (r.when.type !== "variable" || r.when.name !== name) continue;
      if (r.when.from !== undefined && r.when.from !== previous) {
        this.note(r, `no match: changed from ${j(previous)}, not from ${j(r.when.from)}`, ev);
        continue;
      }
      if (r.when.value !== undefined && r.when.value !== value) continue;
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** Fresh values of a named source (UPS, gauge, stock): its rules fire on edges like poll triggers (first values = baseline); rise/drop on stocks. */
  async onSource(kind: SourceKind, name: string, values: Record<string, unknown>, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      const w = r.when;
      if (w.type !== kind) continue;
      const source = w.type === "ups" ? w.ups : w.type === "water" ? w.gauge : w.type === "stock" ? w.symbol : w.type === "departure" ? w.stop : undefined;
      if (source !== name) continue;
      const field =
        w.type === "ups" ? w.field : w.type === "water" ? (w.field ?? "level") : w.type === "stock" ? (w.field ?? "price") : w.type === "departure" ? (w.field ?? "delay") : "";
      const v = values[field];
      if (v === undefined) continue;
      if (w.type === "stock" && isRate(w)) {
        const fireEv = this.rate(r, w, v, { kind, name, field, value: v, ...extras(kind, values) }, now.getTime());
        if (fireEv && this.hit(r, now, fireEv)) runs.push(this.fire(r, fireEv));
        continue;
      }
      const prev = this.weatherStates.get(r.name) ?? { known: false, matched: false };
      const step = pollStep(w as unknown as WeatherTrigger, prev, v, now.getTime());
      this.weatherStates.set(r.name, step.state);
      const ev: SourceEvent = { ...extras(kind, values), kind, name, field, value: v };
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
    if (!this.shadow) metrics.ruleFired.inc({ rule: rule.name });
    this.note(rule, "fired", trigger ?? "schedule");
    let runs = this.running.get(rule.name);
    if (!runs) this.running.set(rule.name, (runs = new Set()));
    if ((rule.mode ?? "restart") === "restart") this.cancel(rule, "mode restart");
    const ac = new AbortController();
    runs.add(ac);
    const ctx = { ...this.ctx, rule: rule.name, holds: (c: Conditions) => this.whyConditions(c, new Date()) }; // notify alerts belong to their rule; escalate re-checks its `while`
    try {
      for (const a of rule.then) {
        if (ac.signal.aborted) return;
        try {
          const dry = await runAction(a, ctx, trigger, ac.signal);
          if (dry) this.note(rule, dry);
          if (!this.shadow) metrics.actions.inc({ action: a.action, result: "ok" });
        } catch (e) {
          if (ac.signal.aborted) return; // canceled while waiting: not an error
          if (!this.shadow) metrics.actions.inc({ action: a.action, result: "error" });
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

/**
 * Extra placeholders of a source event: stocks carry symbol and currency (`{{symbol}}`, `{{currency}}`);
 * departures carry all their values (`{{line}}`, `{{departs}}`, `{{platform}}`, ...).
 */
function extras(kind: SourceKind, values: Record<string, unknown>): Record<string, unknown> {
  if (kind === "departure") return { ...values };
  if (kind !== "stock") return {};
  return { ...(typeof values.symbol === "string" && { symbol: values.symbol }), ...(typeof values.currency === "string" && { currency: values.currency }) };
}
