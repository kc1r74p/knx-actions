// Optimal start (top-level `heating`): per zone, when to start heating so the room reaches its target by `at`.
// Checked once a minute: before `at` the lead time is recomputed from the room and outdoor temperature (history
// store) and the learned rate; `start` fires once the predicted start time is reached, `reached` when the room got
// there, `late` when `at` passed first. Each heat-up that reached the target is learned from (operators/optimalstart.ts)
// and the model is saved in the history store, so it survives restarts. Dry run: events fire, nothing is learned
// (the actions didn't really heat).

import { parseDuration, type Config, type HeatingZoneConfig } from "../core/config";
import type { History } from "../core/history";
import { metrics } from "../core/metrics";
import { log } from "../core/log";
import { historyKey } from "../operators/history";
import type { Location } from "../operators/sun";
import { asModel, heatSample, learn, leadMinutes, nextTarget, rateAt, reachedAt, REACHED_MARGIN, type HeatModel } from "../operators/optimalstart";

/** What a heating trigger hands to its actions. */
export interface HeatingEvent {
  kind: "heating";
  zone: string;
  event: "start" | "reached" | "late";
  at: string; // ISO: when the room should be warm
  start: string; // ISO: (predicted) start
  lead: number; // minutes between start and at
  perKelvin: number; // minutes per K used for the lead
  target: number;
  room?: number;
  outdoor?: number;
  late?: number; // reached: minutes after `at` (0 = in time)
  heatedFor?: number; // reached: minutes since start
}

export interface HeatingIO {
  history: Pick<History, "valueAt" | "points" | "stats" | "getModel" | "setModel">;
  /** Last known value of a GA (target: { ga }). */
  state(ga: string): unknown;
  variable(name: string): unknown;
}

/** One target time of a zone. */
interface Run {
  at: number; // epoch ms
  phase: "waiting" | "heating" | "late" | "done";
  start?: number; // predicted while waiting, actual once heating
  lead?: number;
  rate?: number;
  startRoom?: number;
}

const MINUTE = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);

export class Heating {
  private runs = new Map<string, Run>();
  private models = new Map<string, HeatModel | undefined>();
  private timer?: ReturnType<typeof setInterval>;
  private warned = new Set<string>();

  constructor(
    readonly cfg: Record<string, HeatingZoneConfig>,
    private groupAddresses: Config["groupAddresses"],
    private location: Location | undefined,
    private io: HeatingIO,
    private onEvent: (ev: HeatingEvent) => void,
    private learning = true,
  ) {}

  /** After a reload: zones whose config didn't change keep their current run (no second start). */
  carryOver(old: Heating) {
    for (const [zone, run] of old.runs) if (JSON.stringify(old.cfg[zone]) === JSON.stringify(this.cfg[zone])) this.runs.set(zone, { ...run });
  }

  private model(zone: string): HeatModel | undefined {
    if (!this.models.has(zone)) this.models.set(zone, asModel(this.io.history.getModel(`heating:${zone}`)));
    return this.models.get(zone);
  }

  private target(z: HeatingZoneConfig): number | undefined {
    const t = z.target;
    if (typeof t === "number") return t;
    if ("ga" in t) return num(this.io.state(t.ga));
    return num(this.io.variable(t.variable));
  }

  private value(s: HeatingZoneConfig["room"] | undefined, at: number): number | undefined {
    const key = s && historyKey(s, this.groupAddresses);
    return key ? this.io.history.valueAt(key, at) : undefined;
  }

  private warnOnce(zone: string, msg: string) {
    if (this.warned.has(zone + msg)) return;
    this.warned.add(zone + msg);
    log.warn(`heating ${zone}: ${msg}`);
  }

  /** Check every zone (once a minute); returns the events it fired. */
  tick(now = new Date()): HeatingEvent[] {
    const out: HeatingEvent[] = [];
    for (const [zone, z] of Object.entries(this.cfg)) {
      const ev = this.zoneTick(zone, z, now);
      if (ev) out.push(ev);
    }
    for (const ev of out) {
      metrics.heatingEvents.inc({ zone: ev.zone, event: ev.event });
      this.onEvent(ev);
    }
    return out;
  }

  private zoneTick(zone: string, z: HeatingZoneConfig, now: Date): HeatingEvent | undefined {
    const t = now.getTime();
    let run = this.runs.get(zone);
    if (!run || (run.phase === "done" && t >= run.at)) {
      const next = nextTarget(z.at, z.days, now, this.location);
      if (!next) {
        this.runs.delete(zone);
        this.warnOnce(zone, `can't work out when "${z.at}" is next`);
        return;
      }
      this.runs.set(zone, (run = { at: next.getTime(), phase: "waiting" }));
    }
    const target = this.target(z);
    if (target === undefined) {
      this.warnOnce(zone, "target temperature unknown yet (no value of its GA / variable)");
      return;
    }
    const room = this.value(z.room, t);
    const outdoor = this.value(z.outdoor, t);
    const maxLead = parseDuration(z.maxLead ?? "3h")! / MINUTE;
    const base = { kind: "heating" as const, zone, at: iso(run.at), target, ...(room !== undefined && { room }), ...(outdoor !== undefined && { outdoor }) };

    if (run.phase === "waiting") {
      const { rate } = rateAt(this.model(zone), outdoor, parseDuration(z.perKelvin ?? "30m")! / MINUTE);
      const lead = leadMinutes(rate, room, target, parseDuration(z.minLead ?? "0m")! / MINUTE, maxLead);
      Object.assign(run, { lead, rate, start: run.at - lead * MINUTE });
      if (t < run.start!) return;
      if (t >= run.at) {
        // the clock jumped past the start (suspend, long outage): nothing to do for this one
        run.phase = "done";
        return;
      }
      if (t - run.start! > MINUTE) log.info(`heating ${zone}: starting late (should have started at ${iso(run.start!)})`);
      Object.assign(run, { phase: "heating", start: t, startRoom: room });
      log.info(`heating ${zone}: start, ${lead} min before ${iso(run.at)} (room ${room ?? "?"}, target ${target}, ${rate} min/K)`);
      return { ...base, event: "start", start: iso(t), lead, perKelvin: rate };
    }
    if (run.phase === "done") return;
    const info = { start: iso(run.start!), lead: run.lead!, perKelvin: run.rate! };
    if (room !== undefined && room >= target - REACHED_MARGIN) {
      const key = historyKey(z.room, this.groupAddresses)!;
      const when = Math.min(t, reachedAt(this.io.history.points(key, run.start!, t), run.start!, target) ?? t);
      const minutes = (when - run.start!) / MINUTE;
      const outKey = z.outdoor && historyKey(z.outdoor, this.groupAddresses);
      const outAvg = outKey ? (this.io.history.stats(outKey, run.start!, Math.max(when, run.start! + 1))?.avg ?? outdoor) : undefined;
      const sample = run.startRoom !== undefined ? heatSample(run.startRoom, target, minutes, outAvg) : undefined;
      if (sample && this.learning) {
        const m = learn(this.model(zone), sample, t);
        this.models.set(zone, m);
        this.io.history.setModel(`heating:${zone}`, m);
        log.info(`heating ${zone}: learned ${sample.rate} min/K (${sample.kelvin} K in ${sample.minutes} min${sample.outdoor !== undefined ? `, outdoor ${sample.outdoor}` : ""})`);
      }
      const late = Math.max(0, Math.round((when - run.at) / MINUTE));
      run.phase = "done";
      return { ...base, ...info, event: "reached", late, heatedFor: Math.round(minutes) };
    }
    if (run.phase === "heating" && t >= run.at) {
      run.phase = "late";
      log.warn(`heating ${zone}: ${target} not reached by ${iso(run.at)} (room ${room ?? "?"})`);
      return { ...base, ...info, event: "late" };
    }
    if (run.phase === "late" && t >= run.at + maxLead * MINUTE) {
      run.phase = "done";
      log.warn(`heating ${zone}: still not at ${target} ${maxLead} min after ${iso(run.at)}; not learned from`);
    }
    return;
  }

  /** Per zone for /status: next target time, (predicted) start, the rate used and what was learned. */
  status() {
    return Object.fromEntries(
      Object.keys(this.cfg).map((zone) => {
        const r = this.runs.get(zone);
        const m = this.model(zone);
        return [
          zone,
          {
            ...(r && { at: iso(r.at), phase: r.phase }),
            ...(r?.start !== undefined && { start: iso(r.start) }),
            ...(r?.lead !== undefined && { lead: r.lead, perKelvin: r.rate }),
            learned: { runs: m?.runs ?? 0, bands: m?.bands ?? {}, ...(m?.last && { last: m.last }) },
          },
        ];
      }),
    );
  }

  start() {
    this.timer = setInterval(() => this.tick(), MINUTE);
  }

  stop() {
    clearInterval(this.timer);
  }
}
