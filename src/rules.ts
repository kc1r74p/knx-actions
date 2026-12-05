// Rule engine: pure matching logic + dispatch to actions. No KNX dependency here,
// so it is trivially testable.

import type { GridEvent } from "./grid";
import {
  isPollTrigger,
  isValueTrigger,
  parseDuration,
  type Conditions,
  type Day,
  type MqttTrigger,
  type PollTrigger,
  type Rule,
  type StateCondition,
  type TelegramEvent,
  type TelegramTrigger,
  type ValueTrigger,
} from "./config";
import { topicMatches } from "./mqtt";
import { lookup } from "./template";
import { resolveTime, type Location } from "./sun";
import { metrics } from "./metrics";
import { runAction, type ActionContext } from "./actions";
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

/** Whatever fired a rule; available to actions as {{placeholders}}. Undefined for schedules. */
/** `increase` triggers add how much the value rose ({{increase}}) and from where ({{baseline}}). */
export type TriggerEvent = (KnxTelegram | MqttMessage | PollEvent | GridEvent) & { increase?: number; baseline?: number };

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

export function conditionsMet(
  c: Conditions | undefined,
  now: Date,
  loc?: Location,
  state?: StateLookup,
  home?: HomeLookup,
  grid?: () => "up" | "unstable" | "down" | undefined,
): boolean {
  if (!c) return true;
  if (c.grid && grid?.() !== c.grid) return false; // no monitor / unknown never matches
  if (c.home && !c.home.some((p) => home?.(p) === true)) return false;
  if (c.away && !c.away.every((p) => home?.(p) === false)) return false;
  for (const s of c.state ?? []) {
    const v = state?.(s);
    if (v === undefined || !matchesValue(s, v)) return false; // unknown state never matches
  }
  if (c.days && !c.days.includes(DAYS[now.getDay()]!)) return false;
  if (c.between) {
    const from = resolveTime(c.between[0], now, loc);
    const to = resolveTime(c.between[1], now, loc);
    if (from === null || to === null) return false; // sun event doesn't occur today (polar day/night)
    const cur = now.getHours() * 60 + now.getMinutes();
    const inside = from <= to ? cur >= from && cur < to : cur >= from || cur < to; // wraps midnight
    if (!inside) return false;
  }
  return true;
}

/** Per poll trigger: what the previous poll saw. */
export interface PollState {
  known: boolean; // false until the first successful poll (the baseline)
  matched: boolean;
  value?: unknown;
  since?: number; // with `for`: when the value entered the range (epoch ms)
  done?: boolean; // with `for`: already fired (or was in range at the baseline) in this stretch
}

export const pollValue = (t: PollTrigger, polled: unknown) => (t.type === "http" && t.path !== undefined ? lookup(polled, t.path) : polled);

/**
 * Edge detection for polled values. With value/above/below: fire when the value starts matching, or
 * with `for`, once it has matched that long. Without: fire whenever it changes. The first poll never
 * fires, it only sets the baseline. With `increase` every new value is handed on (the engine counts).
 */
export function pollStep(t: PollTrigger, prev: PollState, polled: unknown, now = Date.now()): { fire: boolean; state: PollState } {
  const v = pollValue(t, polled);
  if (v === undefined) return { fire: false, state: prev }; // field missing in this response: skip it
  if (t.increase !== undefined) return { fire: !prev.known || !Bun.deepEquals(prev.value, v), state: { known: true, matched: true, value: v } };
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
}

export class RuleEngine {
  /** rule name -> epoch ms until which the rule is locked (in memory: resets on restart) */
  private lockedUntil = new Map<string, number>();
  /** rule name -> its runs still in progress (restart mode cancels them) */
  private running = new Map<string, Set<AbortController>>();
  /** rule name -> for/increase state */
  private tracks = new Map<string, Track>();

  constructor(
    private rules: Rule[],
    private ctx: ActionContext,
    private location?: Location, // for sunrise/sunset times
  ) {}

  private met(r: Rule, now: Date) {
    return conditionsMet(r.if, now, this.location, (c) => this.ctx.state?.(c.interface ?? this.ctx.defaultInterface, c.ga), (p) => this.ctx.home?.(p), () => this.ctx.grid?.());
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
    const out: Record<string, { waitingFor?: boolean; baseline?: number; last?: number }> = {};
    for (const [name, t] of this.tracks)
      out[name] = { ...(t.timer && { waitingFor: true }), ...(t.baseline !== undefined && { baseline: t.baseline, last: t.last }) };
    return out;
  }

  /** Stop pending `for` timers (shutdown). */
  stop() {
    for (const t of this.tracks.values()) clearTimeout(t.timer);
  }

  /**
   * One value for a rule's trigger source. Plain triggers: fire if it matches. `for`: start/cancel the
   * timer. `increase`: count. Returns the event to fire with, or null.
   */
  private step(r: Rule, v: unknown, ev: TriggerEvent): TriggerEvent | null {
    const w = r.when as ValueTrigger;
    if (w.increase !== undefined) return this.count(r, w.increase, v, ev);
    if (w.for === undefined) return matchesValue(w, v) ? ev : null;
    const t = this.track(r);
    const matched = matchesValue(w, v);
    if (!t.known) {
      // baseline: already in range at start doesn't count as entering it
      Object.assign(t, { known: true, matched });
      return null;
    }
    if (!matched) {
      clearTimeout(t.timer);
      Object.assign(t, { matched: false, timer: undefined, event: undefined });
      return null;
    }
    t.event = ev; // the actions see the latest value
    if (t.matched) return null; // already in range: waiting, or fired for this stretch
    t.matched = true;
    t.timer = setTimeout(() => {
      t.timer = undefined;
      log.info(`rule "${r.name}": held for ${w.for}`);
      if (this.met(r, new Date()) && this.acquire(r, new Date())) void this.fire(r, t.event);
    }, parseDuration(w.for)!);
    return null;
  }

  /** increase: fire when the value rose by `by` since the starting point; a drop restarts counting. */
  private count(r: Rule, by: number, v: unknown, ev: TriggerEvent): TriggerEvent | null {
    if (typeof v !== "number") return null;
    const t = this.track(r);
    t.last = v;
    if (t.baseline === undefined || v < t.baseline) {
      t.baseline = v;
      return null;
    }
    const inc = v - t.baseline;
    if (inc < by) return null;
    return { ...ev, increase: round(inc), baseline: t.baseline };
  }

  /** After a rule with `increase` fired: the current value is the new starting point. */
  private moveBaseline(r: Rule) {
    const t = this.tracks.get(r.name);
    if (t && t.last !== undefined) t.baseline = t.last;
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
    }
  }

  /** Conditions, cooldown, fire. `increase` rules move their starting point only when they really fire. */
  private hit(r: Rule, now: Date): boolean {
    if (!this.met(r, now) || !this.acquire(r, now)) return false;
    if (isValueTrigger(r.when) && r.when.increase !== undefined) this.moveBaseline(r);
    return true;
  }

  /** Remaining lock in ms per rule, for /status. */
  locks(now = Date.now()) {
    return Object.fromEntries(
      [...this.lockedUntil].filter(([, until]) => until > now).map(([name, until]) => [name, until - now]),
    );
  }

  /** True if the rule may fire now; if so, starts its cooldown. Checked before any await, so no races. */
  private acquire(rule: Rule, now: Date): boolean {
    if (!rule.cooldown) return true;
    const t = now.getTime();
    if ((this.lockedUntil.get(rule.name) ?? 0) > t) {
      log.info(`rule "${rule.name}" skipped: cooldown active`);
      metrics.ruleSkipped.inc({ rule: rule.name, reason: "cooldown" });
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
    for (const r of this.active()) {
      if (r.when.type !== "telegram" || !telegramSource(r.when, msg)) continue;
      const ev = this.step(r, msg.value, msg);
      if (ev && this.hit(r, now)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** Called for every incoming MQTT message on a subscribed topic. */
  async onMqtt(msg: MqttMessage, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "mqtt") continue;
      const v = mqttValue(r.when, msg);
      if (v === undefined) continue;
      const ev = this.step(r, v, msg);
      if (ev && this.hit(r, now)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** Called once per minute by the scheduler. */
  async onTick(now = new Date()) {
    const cur = now.getHours() * 60 + now.getMinutes();
    const hits = this.active().filter(
      (r) => r.when.type === "schedule" && resolveTime(r.when.at, now, this.location) === cur && this.met(r, now) && this.acquire(r, now),
    );
    await Promise.all(hits.map((r) => this.fire(r)));
  }

  /**
   * Called by the grid monitor on a state change. Rules for this event fire (after their `for`, if any);
   * rules for the other events lose their pending `for` and their running actions are cancelled, so a staged
   * "grid up" sequence never keeps switching loads on after the grid failed again or became unstable.
   */
  async onGrid(ev: GridEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "grid") continue;
      const t = this.track(r);
      clearTimeout(t.timer);
      t.timer = undefined;
      if (r.when.event !== ev.event) {
        this.cancel(r, `grid is ${ev.event}`);
        continue;
      }
      if (r.when.from !== undefined && r.when.from !== ev.from) continue; // e.g. "up after an outage" only
      if (r.when.for === undefined) {
        if (this.hit(r, now)) runs.push(this.fire(r, ev));
        continue;
      }
      const wait = r.when.for;
      t.timer = setTimeout(() => {
        t.timer = undefined;
        log.info(`rule "${r.name}": grid ${ev.event} for ${wait}`);
        if (this.hit(r, new Date())) void this.fire(r, ev);
      }, parseDuration(wait)!);
    }
    await Promise.all(runs);
  }

  /** Abort the rule's runs in progress. */
  private cancel(rule: Rule, why: string) {
    const runs = this.running.get(rule.name);
    for (const old of runs ?? []) {
      log.info(`rule "${rule.name}": run cancelled (${why})`);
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
    const fireEv = w.increase !== undefined ? this.count(rule, w.increase, pollValue(w, ev.value), ev) : ev;
    if (fireEv && this.hit(rule, now)) await this.fire(rule, fireEv);
  }

  private async fire(rule: Rule, trigger?: TriggerEvent) {
    log.info(`rule fired: "${rule.name}"`);
    metrics.ruleFired.inc({ rule: rule.name });
    let runs = this.running.get(rule.name);
    if (!runs) this.running.set(rule.name, (runs = new Set()));
    if ((rule.mode ?? "restart") === "restart") this.cancel(rule, "mode restart");
    const ac = new AbortController();
    runs.add(ac);
    try {
      for (const a of rule.then) {
        if (ac.signal.aborted) return;
        try {
          await runAction(a, this.ctx, trigger, ac.signal);
          metrics.actions.inc({ action: a.action, result: "ok" });
        } catch (e) {
          if (ac.signal.aborted) return; // cancelled while waiting: not an error
          metrics.actions.inc({ action: a.action, result: "error" });
          log.error(`rule "${rule.name}" action ${a.action} failed: ${(e as Error).message}`);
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
