// Appliance monitor: washer, dryer, dishwasher detected from their power draw (KNX GA, MQTT smart plug, Modbus or
// HTTP). Per appliance a small state machine:
//
//   idle    -> running  power above `start` for `startAfter`               (event "start")
//   running -> done     power below `finish` for `finishAfter`             (event "done": duration, energy, peak)
//                       (finishAfter longer than the longest pause: soaking, drying gaps, a dishwasher drying phase)
//   done    -> idle     reset: the door contact / a button (reset.ga), reset.after, or the power dropping to
//                       `standby` or below after the run was done (switched off)  (event "reset")
//   done    -> running  a new run starts without a reset
//
// Power is sampled and held: a sensor that only sends on change still counts, energy is the integral of the held
// value. A value already above `start` at the first sample after a restart resumes a run without a "start" event.

import { parseDuration, type ApplianceConfig, type ApplianceState, type ModbusTarget } from "../core/config";
import type { KnxTelegram, MqttMessage } from "../core/events";
import { lookup } from "../core/template";
import { matchesValue } from "../operators/match";
import { modbusRead, sunspecRead } from "../integrations/modbus";
import { parsePayload } from "../integrations/mqtt";
import { fmtDuration } from "./grid";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

/** Handed to appliance rules as placeholders: {{appliance}} {{event}} {{duration}} {{minutes}} {{energy}} {{peak}} {{power}} ... */
export interface ApplianceEvent {
  kind: "appliance";
  appliance: string;
  event: "start" | "done" | "reset";
  power?: number; // W at the time of the event
  duration?: string; // done / reset: run time of the (last) run, "1h 32m"
  minutes?: number; // the same in whole minutes
  energy?: number; // done / reset: Wh used by the (last) run
  peak?: number; // done / reset: highest W of the (last) run
  waited?: string; // reset: how long it was done
  reason?: "ga" | "after" | "standby"; // reset: what reset it
  since: string; // ISO time the new state began
}

export interface ApplianceIO {
  /** Raw value of a modbus/http source (the http path applied); throws when the device doesn't answer. */
  read(c: ApplianceConfig): Promise<unknown>;
  now(): number;
}

export const realIO: ApplianceIO = {
  async read(c) {
    if (c.modbus) {
      const m = c.modbus;
      return m.sunspec !== undefined ? sunspecRead({ ...m, sunspec: m.sunspec }) : modbusRead(m as ModbusTarget);
    }
    const h = c.http!;
    const res = await fetch(h.url, {
      headers: Object.fromEntries(Object.entries(h.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
      signal: AbortSignal.timeout(parseDuration(h.timeout ?? "10s")!),
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`GET ${h.url} -> HTTP ${res.status}`);
    const v = parsePayload(body);
    return h.path !== undefined ? lookup(v, h.path) : v;
  },
  now: () => Date.now(),
};

/** A power reading: numbers and numeric text; anything else is no reading. */
export function watts(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

interface Run {
  start: number;
  startTotal: number; // Wh counter at the start
  peak: number;
}

interface LastRun {
  start: number;
  end: number;
  energy: number;
  peak: number;
}

interface St {
  state: ApplianceState;
  since: number;
  power?: number; // last reading, W (held until the next one)
  powerAt?: number;
  at?: number; // the Wh counter is integrated up to here
  total: number; // Wh since this state began to be tracked (only differences are used)
  seen: boolean; // a reading arrived (the first one decides whether a run is resumed)
  resumed: boolean; // the first reading was above start: the run began before we watched
  aboveSince?: number;
  aboveTotal?: number;
  abovePeak?: number;
  belowSince?: number;
  belowTotal?: number;
  run?: Run;
  last?: LastRun;
  armed: boolean; // done: power was above standby since done (a drop to standby resets)
  error?: string;
}

const iso = (t: number) => new Date(t).toISOString();

/** All configured appliances; `onEvent` gets every state change (RuleEngine.onAppliance). */
export class Appliances {
  private states = new Map<string, St>();
  private timers: ReturnType<typeof setTimeout>[] = [];
  private ticker?: ReturnType<typeof setInterval>;
  private stopped = false;

  constructor(
    readonly cfg: Record<string, ApplianceConfig>,
    private onEvent: (ev: ApplianceEvent) => void,
    private io: ApplianceIO = realIO,
    /** DPT of a GA (groupAddresses): 9.024 is kW, converted to W. */
    private dpt: (ga: string) => string | undefined = () => undefined,
  ) {
    for (const name of Object.keys(cfg)) this.states.set(name, { state: "idle", since: io.now(), total: 0, seen: false, resumed: false, armed: false });
  }

  /** After a reload: appliances whose config didn't change keep their state (a run in progress, a done waiting). */
  carryOver(old: Appliances) {
    for (const name of Object.keys(this.cfg)) {
      const s = old.states.get(name);
      if (s && JSON.stringify(old.cfg[name]) === JSON.stringify(this.cfg[name])) this.states.set(name, s);
    }
  }

  /** idle / running / done; undefined: no such appliance. */
  state(name: string): ApplianceState | undefined {
    return this.states.get(name)?.state;
  }

  onTelegram(t: KnxTelegram, now = this.io.now()) {
    if (t.event === "read") return;
    for (const [name, c] of Object.entries(this.cfg)) {
      if (c.ga === t.ga && (!c.interface || c.interface === t.interface)) {
        const w = watts(t.value);
        if (w !== undefined) this.sample(name, this.dpt(t.ga) === "9.024" ? w * 1000 : w, now);
      }
      const r = c.reset;
      if (r?.ga === t.ga && (!r.interface || r.interface === t.interface) && matchesValue({ value: r.value ?? true }, t.value)) {
        const s = this.states.get(name)!;
        if (s.state === "done") this.reset(name, s, "ga", now);
      }
    }
  }

  onMqtt(m: MqttMessage, now = this.io.now()) {
    for (const [name, c] of Object.entries(this.cfg)) {
      if (!c.mqtt || c.mqtt.topic !== m.topic) continue;
      const w = watts(c.mqtt.path !== undefined ? lookup(m.value, c.mqtt.path) : m.value);
      if (w === undefined) log.warn(`appliance "${name}": no power reading in ${m.topic}${c.mqtt.path ? ` at ${c.mqtt.path}` : ""}`);
      else this.sample(name, w, now);
    }
  }

  /** Add the held power since the last step to the Wh counter. */
  private integrate(s: St, now: number) {
    if (s.power !== undefined && s.at !== undefined && now > s.at) s.total += (s.power * (now - s.at)) / 3_600_000;
    s.at = now;
  }

  /** A new power reading in W. */
  sample(name: string, w: number, now = this.io.now()) {
    const c = this.cfg[name]!;
    const s = this.states.get(name)!;
    this.integrate(s, now);
    if (!s.seen) {
      s.seen = true;
      s.resumed = s.state === "idle" && w > c.start;
    }
    s.power = w;
    s.powerAt = now;
    if (s.state === "running") {
      s.run!.peak = Math.max(s.run!.peak, w);
      if (w < (c.finish ?? c.start)) {
        s.belowSince ??= now;
        s.belowTotal ??= s.total;
      } else s.belowSince = s.belowTotal = undefined;
    } else if (w > c.start) {
      if (s.aboveSince === undefined) Object.assign(s, { aboveSince: now, aboveTotal: s.total, abovePeak: w });
      else s.abovePeak = Math.max(s.abovePeak!, w);
    } else s.aboveSince = s.aboveTotal = s.abovePeak = undefined;
    if (s.state === "done" && c.standby !== undefined && w > c.standby) s.armed = true;
    this.step(name, s, now);
  }

  /** Time-based changes (startAfter, finishAfter, reset.after); also run by the ticker between readings. */
  check(now = this.io.now()) {
    for (const [name, s] of this.states) {
      this.integrate(s, now);
      this.step(name, s, now);
    }
  }

  private step(name: string, s: St, now: number) {
    const c = this.cfg[name]!;
    if (s.state !== "running") {
      if (s.aboveSince !== undefined && now - s.aboveSince >= parseDuration(c.startAfter ?? "1m")!) return this.toRunning(name, s);
      if (s.state !== "done") return;
      if (c.reset?.after !== undefined && now - s.since >= parseDuration(c.reset.after)!) return this.reset(name, s, "after", now);
      if (c.standby !== undefined && s.armed && s.power !== undefined && s.power <= c.standby) return this.reset(name, s, "standby", now);
      return;
    }
    if (s.belowSince !== undefined && now - s.belowSince >= parseDuration(c.finishAfter ?? "5m")!) this.toDone(name, s, now);
  }

  private toRunning(name: string, s: St) {
    const run: Run = { start: s.aboveSince!, startTotal: s.aboveTotal!, peak: s.abovePeak! };
    const resumed = s.resumed;
    Object.assign(s, { state: "running", since: run.start, run, resumed: false, armed: false });
    s.aboveSince = s.aboveTotal = s.abovePeak = s.belowSince = s.belowTotal = undefined;
    if (resumed) return log.info(`appliance "${name}": already running at start, watching the rest of the run (no start event)`);
    log.info(`appliance "${name}": running (${s.power} W)`);
    this.onEvent({ kind: "appliance", appliance: name, event: "start", power: s.power, since: iso(run.start) });
  }

  private toDone(name: string, s: St, now: number) {
    const c = this.cfg[name]!;
    const r = s.run!;
    const last: LastRun = { start: r.start, end: s.belowSince!, energy: s.belowTotal! - r.startTotal, peak: r.peak };
    Object.assign(s, { state: "done", since: now, run: undefined, last, armed: c.standby !== undefined && s.power !== undefined && s.power > c.standby });
    s.belowSince = s.belowTotal = undefined;
    metrics.applianceRuns.inc({ appliance: name });
    const ev: ApplianceEvent = { kind: "appliance", appliance: name, event: "done", power: s.power, ...runInfo(last), since: iso(now) };
    log.info(`appliance "${name}": done after ${ev.duration}, ${ev.energy} Wh, peak ${ev.peak} W`);
    this.onEvent(ev);
  }

  private reset(name: string, s: St, reason: "ga" | "after" | "standby", now: number) {
    const waited = fmtDuration(now - s.since);
    Object.assign(s, { state: "idle", since: now, armed: false });
    log.info(`appliance "${name}": reset (${reason}) after ${waited} done`);
    this.onEvent({ kind: "appliance", appliance: name, event: "reset", power: s.power, ...(s.last && runInfo(s.last)), waited, reason, since: iso(now) });
  }

  start() {
    this.ticker = setInterval(() => this.check(), 5000);
    for (const [name, c] of Object.entries(this.cfg)) {
      if (!c.modbus && !c.http) continue;
      const every = parseDuration(c.every ?? "10s")!;
      const s = this.states.get(name)!;
      const tick = async () => {
        try {
          const raw = await this.io.read(c);
          if (this.stopped) return;
          const w = watts(raw);
          if (w === undefined) throw new Error(`no power reading: ${JSON.stringify(raw)}`);
          s.error = undefined;
          metrics.appliancePolls.inc({ appliance: name, result: "ok" });
          this.sample(name, w);
        } catch (e) {
          if (this.stopped) return;
          if (s.error === undefined) log.warn(`appliance "${name}": ${(e as Error).message}`);
          s.error = (e as Error).message;
          metrics.appliancePolls.inc({ appliance: name, result: "error" });
        }
        if (!this.stopped) this.timers.push(setTimeout(tick, every));
      };
      void tick();
    }
  }

  stop() {
    this.stopped = true;
    clearInterval(this.ticker);
    for (const t of this.timers) clearTimeout(t);
  }

  /** W per appliance (for the power gauge). */
  powers(): [string, number][] {
    return [...this.states].flatMap(([name, s]) => (s.power === undefined ? [] : [[name, s.power] as [string, number]]));
  }

  status() {
    return Object.fromEntries(
      [...this.states].map(([name, s]) => [
        name,
        {
          state: s.state,
          since: iso(s.since),
          ...(s.power !== undefined && { power: s.power, powerAt: iso(s.powerAt!) }),
          ...(s.run && { run: { started: iso(s.run.start), energy: round(s.total - s.run.startTotal), peak: s.run.peak } }),
          ...(s.last && { lastRun: { started: iso(s.last.start), ended: iso(s.last.end), ...runInfo(s.last) } }),
          ...(s.error && { error: s.error }),
        },
      ]),
    );
  }
}

const round = (wh: number) => Math.round(wh * 10) / 10;

function runInfo(r: LastRun) {
  return { duration: fmtDuration(r.end - r.start), minutes: Math.round((r.end - r.start) / 60_000), energy: round(r.energy), peak: r.peak };
}
