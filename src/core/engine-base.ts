// RuleEngine, part 1: the state of the rules, trigger tracking (for / increase / rise), conditions, cooldowns and
// running the actions. The triggers are in engine-timed.ts (time-driven) and engine.ts (event-driven).

import type { Warning } from "../feeds/warnings";
import { type Location } from "../operators/sun";
import {
increaseRange,type Conditions,
isRate,
rateAmount,
conditionBlocks,
isValueTrigger,
parseDuration,type IncreaseRange,
type Rule,type SeenCondition,type ValueTrigger,type Tracking
} from "./config";
import { metrics } from "./metrics";
import { runAction,type ActionContext } from "./actions";
import { slotAt,type PriceBlock } from "../feeds/prices";
import { Trace } from "./trace";
import { log } from "./log";
import {
type KnxTelegram,
type MqttMessage,type AircraftEvent,type TriggerEvent
} from "./events";
import type { Snapshot } from "./persist";
import {
matchesValue,telegramSource,
seenKey,
seenMatches,
type PollState
} from "../operators/match";
import { conditionFailure } from "../operators/conditions";

/** Drop float noise (0.1 + 0.2). */
export const round = (n: number) => Math.round(n * 1e6) / 1e6;

/** Per rule state for `for` and `increase` on telegram/mqtt triggers (and `increase` on polls). */
export interface Track {
  known?: boolean; // for: a value was seen (the first one is the baseline)
  matched?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  event?: TriggerEvent; // for: latest matching event, handed to the actions
  baseline?: number; // increase: starting point
  last?: number; // increase: latest value seen
  samples?: { t: number; v: number }[]; // rise/drop: values seen within `within`
  presses?: number; // presses: counted so far, until `timer` sees a quiet gap
}

/** Per price block rule: the window it is in and the block picked there. */
export interface PriceRun {
  window?: number; // start of the window occurrence (epoch ms)
  block?: PriceBlock; // fixed once it started
  started?: boolean;
  ended?: boolean;
}

export const iso = (ms: number) => new Date(ms).toISOString();
export const j = (v: unknown) => JSON.stringify(v);

export abstract class EngineBase {
  /** rule name -> epoch ms until which the rule is locked (in memory: resets on restart) */
  protected lockedUntil = new Map<string, number>();
  /** maxFires: when each rule ran lately, and the rules whose breaker tripped (rule -> epoch ms) */
  protected fireTimes = new Map<string, number[]>();
  protected trippedAt = new Map<string, number>();
  /** rule name -> its runs still in progress (restart mode cancels them) */
  protected running = new Map<string, Set<AbortController>>();
  /** rule name -> for/increase state */
  protected tracks = new Map<string, Track>();
  /** `from` triggers: the last value this rule saw per source (rule + address / topic), to know what a value changed from */
  protected lastValue = new Map<string, unknown>();
  protected priceRuns = new Map<string, PriceRun>();
  protected weatherStates = new Map<string, PollState>();
  /** ocpp meter rules with a field: edge state per rule and connector ("rule#1") */
  protected ocppStates = new Map<string, PollState>();
  /** zone distance rules: edge state per rule and person */
  protected distanceStates = new Map<string, PollState>();
  /** aircraft rules: whether a matching aircraft is inside, and the last one seen inside (for leave) */
  protected aircraftRuns = new Map<string, { inside: boolean; last?: AircraftEvent }>();
  protected sunInside = new Map<string, boolean>();
  protected warningRuns = new Map<string, { ids: Set<string>; last?: Warning }>();
  protected quakesSeen?: Set<string>; // ids of the last list; undefined until the first list (the baseline)
  /** silent rules: last telegram/message (or when watching started), and the ones silent right now */
  protected heardAt = new Map<string, number>();
  /** sequence rules: next step to match and when the first one matched */
  protected seqs = new Map<string, { next: number; start: number }>();
  /** received telegram times per interface (last minute), and busload rules currently above their limit */
  protected busTimes = new Map<string, number[]>();
  protected busHigh = new Map<string, boolean>();
  protected moonPhase?: number; // at the last tick
  /** schedule rules: the local day they last ran on (once per day, also when DST repeats an hour) */
  protected scheduledOn = new Map<string, string>();
  protected lastTick?: { day: string; minute: number }; // local day and minute of the previous tick
  protected silentNow = new Set<string>();
  /** anomaly rules: unusual now, since when, whether start fired (or it was unusual at the first check) */
  protected anomalyRuns = new Map<string, { inside: boolean; since?: number; done?: boolean; started?: boolean; armed?: boolean }>();
  /** a dry-run copy (simulate): leaves the metrics alone */
  protected shadow = false;
  /** Recent decisions per rule (/trace). */
  trace = new Trace();

  /** when each rule last fired, and when each if.seen entry was last seen (epoch ms) */
  protected firedAt = new Map<string, number>();
  protected seenAt = new Map<string, number>();
  /** every if.seen entry of the rules (also nested in any / not), by key */
  protected seenWatch: [string, SeenCondition][];

  constructor(
    protected rules: Rule[],
    protected ctx: ActionContext,
    protected location?: Location, // for sunrise/sunset times
  ) {
    const all = rules.flatMap((r) => [...conditionBlocks(r.if)].flatMap((c) => c.seen ?? []));
    this.seenWatch = [...new Map(all.map((s) => [seenKey(s), s])).entries()];
  }

  /** Remember when watched if.seen sources sent something. */
  protected see(ev: { telegram?: KnxTelegram; mqtt?: MqttMessage }, now: Date) {
    for (const [key, s] of this.seenWatch) if (seenMatches(s, ev)) this.seenAt.set(key, now.getTime());
  }

  /** Why the rule's conditions fail now, or null. */
  protected why(r: Rule, now: Date) {
    return this.whyConditions(r.if, now);
  }

  /** Why these conditions don't hold now (the rule's `if`, or an escalate `while`), or null. */
  protected whyConditions(c: Conditions | undefined, now: Date) {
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

  protected note(r: Rule, result: string, ev?: object | "schedule") {
    this.trace.add(r.name, result, ev);
  }

  /**
   * After a config reload: keep what the old engine knew about rules that didn't change (cooldowns, increase
   * baselines, price blocks, weather edges) and the runs in progress of same-named rules (so restart still cancels
   * them). Pending `for` waits start over.
   */
  carryOver(old: EngineBase) {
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
  dryRunCopy(rules: Rule[] = this.rules): this {
    const Engine = this.constructor as new (...a: ConstructorParameters<typeof EngineBase>) => this;
    const e = new Engine(rules, { ...this.ctx, dryRun: true, read: async () => {} }, this.location);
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

  protected active() {
    return this.rules.filter((r) => r.enabled !== false && !this.ctx.paused?.has(r.name));
  }

  protected track(r: Rule): Track {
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
  protected step(r: Rule, v: unknown, ev: TriggerEvent, now = Date.now()): TriggerEvent | null {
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
  protected count(r: Rule, step: number | IncreaseRange, v: unknown, ev: TriggerEvent): TriggerEvent | null {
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
  protected rate(r: Rule, w: Pick<Tracking, "rise" | "drop" | "within">, v: unknown, ev: TriggerEvent, now: number): TriggerEvent | null {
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
  protected moveBaseline(r: Rule) {
    const t = this.tracks.get(r.name);
    if (t && t.last !== undefined) t.baseline = t.last;
    const last = t?.samples?.at(-1);
    if (t && last) t.samples = [last];
  }

  /** `since` telegrams reset the starting point of increase rules to the current meter value. */
  protected resetBaselines(msg: KnxTelegram) {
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
  protected hit(r: Rule, now: Date, ev?: object | "schedule"): boolean {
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
  protected tripped(r: Rule, now: Date, ev?: object | "schedule"): boolean {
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
  protected acquire(rule: Rule, now: Date, ev?: object | "schedule"): boolean {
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

  /** Abort the rule's runs in progress. */
  protected cancel(rule: Rule, why: string) {
    const runs = this.running.get(rule.name);
    for (const old of runs ?? []) {
      log.info(`rule "${rule.name}": run canceled (${why})`);
      this.note(rule, `run canceled (${why})`);
      metrics.ruleCancelled.inc({ rule: rule.name });
      old.abort();
      runs!.delete(old);
    }
  }

  protected async fire(rule: Rule, trigger?: TriggerEvent) {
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
