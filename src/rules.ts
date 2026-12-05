// Rule engine: pure matching logic + dispatch to actions. No KNX dependency here,
// so it is trivially testable.

import {
  parseDuration,
  type Conditions,
  type Day,
  type MqttTrigger,
  type PollTrigger,
  type Rule,
  type StateCondition,
  type TelegramEvent,
  type TelegramTrigger,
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
  register: number;
  value: boolean | number;
}

export type PollEvent = HttpPollEvent | ModbusPollEvent;

/** Whatever fired a rule; available to actions as {{placeholders}}. Undefined for schedules. */
export type TriggerEvent = KnxTelegram | MqttMessage | PollEvent;

export const isTelegram = (e?: object): e is KnxTelegram => !!e && "ga" in e;

const DAYS: Day[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];


export const hhmm = (d: Date) =>
  `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

export function matchesTelegram(t: TelegramTrigger, msg: KnxTelegram): boolean {
  const events = [t.event ?? "write"].flat();
  if (!events.includes(msg.event)) return false;
  if (t.interface && t.interface !== msg.interface) return false;
  if (t.ga && t.ga !== msg.ga) return false;
  return matchesValue(t, msg.value);
}

export function matchesMqtt(t: MqttTrigger, msg: MqttMessage): boolean {
  if (!topicMatches(t.topic, msg.topic)) return false;
  if (t.path === undefined) return matchesValue(t, msg.value);
  const v = lookup(msg.value, t.path); // e.g. Zigbee2MQTT {"action":"single","battery":97} with path "action"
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

export function conditionsMet(c: Conditions | undefined, now: Date, loc?: Location, state?: StateLookup): boolean {
  if (!c) return true;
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
}

/**
 * Edge detection for polled values. With value/above/below: fire when the value starts matching.
 * Without: fire whenever it changes. The first poll never fires, it only sets the baseline.
 */
export function pollStep(t: PollTrigger, prev: PollState, polled: unknown): { fire: boolean; state: PollState } {
  const v = t.type === "http" && t.path !== undefined ? lookup(polled, t.path) : polled;
  if (v === undefined) return { fire: false, state: prev }; // field missing in this response: skip it
  const hasCond = t.value !== undefined || t.above !== undefined || t.below !== undefined;
  const matched = !hasCond || matchesValue(t, v);
  const state = { known: true, matched, value: v };
  if (!prev.known) return { fire: false, state };
  const fire = hasCond ? matched && !prev.matched : !Bun.deepEquals(prev.value, v);
  return { fire, state };
}

export class RuleEngine {
  /** rule name -> epoch ms until which the rule is locked (in memory: resets on restart) */
  private lockedUntil = new Map<string, number>();
  /** rule name -> its runs still in progress (restart mode cancels them) */
  private running = new Map<string, Set<AbortController>>();

  constructor(
    private rules: Rule[],
    private ctx: ActionContext,
    private location?: Location, // for sunrise/sunset times
  ) {}

  private met(r: Rule, now: Date) {
    return conditionsMet(r.if, now, this.location, (c) => this.ctx.state?.(c.interface ?? this.ctx.defaultInterface, c.ga));
  }

  /** Runs in progress per rule, for /status. */
  runs() {
    return Object.fromEntries([...this.running].filter(([, s]) => s.size).map(([name, s]) => [name, s.size]));
  }

  private active() {
    return this.rules.filter((r) => r.enabled !== false);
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
    const hits = this.active().filter(
      (r) => r.when.type === "telegram" && matchesTelegram(r.when, msg) && this.met(r, now) && this.acquire(r, now),
    );
    await Promise.all(hits.map((r) => this.fire(r, msg)));
  }

  /** Called for every incoming MQTT message on a subscribed topic. */
  async onMqtt(msg: MqttMessage, now = new Date()) {
    const hits = this.active().filter(
      (r) => r.when.type === "mqtt" && matchesMqtt(r.when, msg) && this.met(r, now) && this.acquire(r, now),
    );
    await Promise.all(hits.map((r) => this.fire(r, msg)));
  }

  /** Called once per minute by the scheduler. */
  async onTick(now = new Date()) {
    const cur = now.getHours() * 60 + now.getMinutes();
    const hits = this.active().filter(
      (r) => r.when.type === "schedule" && resolveTime(r.when.at, now, this.location) === cur && this.met(r, now) && this.acquire(r, now),
    );
    await Promise.all(hits.map((r) => this.fire(r)));
  }

  /** Called by a poller when its (http/modbus) trigger fired for `rule`. */
  async onPoll(rule: Rule, ev: PollEvent, now = new Date()) {
    if (rule.enabled === false || !this.met(rule, now) || !this.acquire(rule, now)) return;
    await this.fire(rule, ev);
  }

  private async fire(rule: Rule, trigger?: TriggerEvent) {
    log.info(`rule fired: "${rule.name}"`);
    metrics.ruleFired.inc({ rule: rule.name });
    let runs = this.running.get(rule.name);
    if (!runs) this.running.set(rule.name, (runs = new Set()));
    if ((rule.mode ?? "restart") === "restart")
      for (const old of runs) {
        log.info(`rule "${rule.name}": earlier run cancelled (mode restart)`);
        metrics.ruleCancelled.inc({ rule: rule.name });
        old.abort();
        runs.delete(old);
      }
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
