// Power limit from the grid operator (Germany: §14a EnWG, "steuerbare Verbrauchseinrichtungen"): the control box
// (FNN Steuerbox) signals a limit for heat pumps, wallboxes and storage, at least 4.2 kW must stay available.
// Sources: the box's relay contact on a KNX binary input (ga), or a bridge that speaks EEBus (LPC use case) and
// publishes the limit over MQTT. A failsafe applies when the signal stops (timeout), like EEBus' heartbeat.

import type { PowerLimitConfig } from "../core/config";
import { parseDuration } from "../core/config";
import { lookup } from "../core/template";
import type { KnxTelegram, MqttMessage } from "../core/events";
import { log } from "../core/log";

export interface LimitEvent {
  kind: "limit";
  event: "start" | "end" | "change"; // change: a new limit while limited
  limit?: number; // W while limited
  failsafe: boolean; // limited because the signal stopped
}

/** A signal value -> limited? Booleans, numbers (non-zero) and on/off/true/false/active/inactive text. */
export function signalActive(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (["1", "on", "true", "active", "limited"].includes(s)) return true;
    if (["0", "off", "false", "inactive", "unlimited"].includes(s)) return false;
  }
  return undefined;
}

export class PowerLimit {
  /** Signal from the source; undefined until the first one. */
  private signal?: boolean;
  private sourceLimit?: number;
  private lastSeen = Date.now(); // the timeout counts from start, too
  private failsafe = false;
  private limitedBefore = false;
  private limitBefore?: number;
  private since = new Date().toISOString();
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    readonly cfg: PowerLimitConfig,
    private onChange: (ev: LimitEvent) => void,
  ) {}

  /** Limited right now: undefined while nothing is known yet (no signal, no failsafe). */
  get limited(): boolean | undefined {
    if (this.failsafe) return true;
    return this.signal;
  }

  /** The limit in W while limited. */
  get limit(): number | undefined {
    if (!this.limited) return undefined;
    if (this.failsafe) return this.cfg.failsafe ?? this.cfg.limit ?? 4200;
    return this.sourceLimit ?? this.cfg.limit ?? 4200;
  }

  onTelegram(t: KnxTelegram) {
    const c = this.cfg;
    if (!c.ga || t.ga !== c.ga || (c.interface && t.interface !== c.interface) || t.event === "read") return;
    this.update(t.value);
  }

  onMqtt(m: MqttMessage) {
    const c = this.cfg.mqtt;
    if (!c || m.topic !== c.topic) return;
    const lim = c.limitPath !== undefined ? lookup(m.value, c.limitPath) : undefined;
    this.update(c.path !== undefined ? lookup(m.value, c.path) : m.value, typeof lim === "number" ? lim : undefined);
  }

  private update(raw: unknown, limit?: number, now = Date.now()) {
    const a = signalActive(raw);
    if (a === undefined) return log.warn(`power limit: can't read signal ${JSON.stringify(raw)} (want true/false, 1/0, on/off)`);
    this.lastSeen = now;
    this.signal = this.cfg.invert ? !a : a;
    if (limit !== undefined) this.sourceLimit = limit;
    if (this.failsafe) log.info("power limit: signal is back, failsafe over");
    this.failsafe = false;
    this.emit(now);
  }

  /** Timeout check (every few seconds): no signal for `timeout` = failsafe. */
  check(now = Date.now()) {
    const t = this.cfg.timeout ? parseDuration(this.cfg.timeout)! : undefined;
    if (t === undefined || this.failsafe || now - this.lastSeen < t) return;
    log.warn(`power limit: no signal for ${this.cfg.timeout}, failsafe limit ${this.cfg.failsafe ?? this.cfg.limit ?? 4200} W`);
    this.failsafe = true;
    this.emit(now);
  }

  private emit(now: number) {
    const limited = this.limited === true;
    const limit = this.limit;
    let event: LimitEvent["event"] | undefined;
    if (limited !== this.limitedBefore) event = limited ? "start" : "end";
    else if (limited && limit !== this.limitBefore) event = "change";
    this.limitedBefore = limited;
    this.limitBefore = limit;
    if (!event) return;
    if (event !== "change") this.since = new Date(now).toISOString();
    log.info(`power limit: ${event}${limited ? ` (${limit} W${this.failsafe ? ", failsafe" : ""})` : ""}`);
    this.onChange({ kind: "limit", event, ...(limit !== undefined && { limit }), failsafe: this.failsafe });
  }

  start() {
    this.lastSeen = Date.now();
    this.timer = setInterval(() => this.check(), 5000);
  }

  stop() {
    clearInterval(this.timer);
  }

  status() {
    return { limited: this.limited ?? null, ...(this.limit !== undefined && { limit: this.limit }), failsafe: this.failsafe, since: this.since, lastSignal: new Date(this.lastSeen).toISOString() };
  }
}
