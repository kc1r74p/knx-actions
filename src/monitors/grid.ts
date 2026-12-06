// Grid monitor: is mains power there, and is it within spec? knx-actions, the network and KNX may run on a
// UPS, so a meter (phase voltages, frequency via Modbus/SunSpec) or KNX values (a grid relay on a binary
// input, an energy actuator's RMS voltage) tell.
//
// Each check, each sample, is one of:
//   ok      normal (inside the region's range for `measure` checks, or matching value/above/below)
//   off     outside the normal range but supplied (measure checks only: voltage dip/swell, frequency off)
//   fail    no supply: voltage below the outage level, plain check not matching, meter unreachable, stale GA
//   unknown no value: proves nothing either way
//
// States, polled every `every`:
//   any check fail for downAfter             -> down       (event "down")
//   any check off (none fail) for unstableAfter -> unstable (event "unstable"; also when power returns out of spec)
//   all checks ok for upAfter, no break      -> up         (event "up", from down or unstable)
// Assumed up at start: a start during an outage reports "down" after downAfter, a start with grid never "up".

import { parseDuration, type GridCheck, type GridConfig, type ModbusTarget } from "../core/config";
import { gridLimits, type GridLimits } from "./gridlimits";
import { matchesValue } from "../operators/match";
import { modbusRead, sunspecRead } from "../integrations/modbus";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

export type GridState = "up" | "unstable" | "down";

/** Handed to grid rules as placeholders: {{event}} {{reason}} {{from}} {{downFor}} {{since}}. */
export interface GridEvent {
  event: GridState;
  reason?: string; // down / unstable: the failing or out-of-range check and its value
  from?: GridState; // the state before
  downFor?: string; // after an outage: how long it lasted, e.g. "12m 5s"
  since: string; // ISO time the new state began
}

/** What the monitor needs from the KNX side (KnxHub). */
export interface GridKnx {
  /** Last known value of a GA and when it was seen (epoch ms). */
  state(iface: string | undefined, ga: string): { value: unknown; at: number } | undefined;
  /** Send a GroupValue_Read (for maxAge). */
  read(iface: string | undefined, ga: string): Promise<void>;
}

export interface GridIO extends GridKnx {
  /** Value of a modbus check; throws when the device doesn't answer, undefined when it has no value. */
  readModbus(c: GridCheck): Promise<unknown>;
  now(): number;
}

type Status = "ok" | "off" | "fail" | "unknown";
interface Result {
  status: Status;
  value?: unknown;
  reason?: string;
}

export const checkName = (c: GridCheck) =>
  c.name ?? (c.ga ? c.ga : c.modbus?.sunspec ? `${c.modbus.host} ${c.modbus.sunspec}` : `${c.modbus?.host} register ${c.modbus?.register}`);

/** "12m 5s" */
export function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  const parts = [
    [Math.floor(s / 86400), "d"],
    [Math.floor((s % 86400) / 3600), "h"],
    [Math.floor((s % 3600) / 60), "m"],
    [s % 60, "s"],
  ] as const;
  return parts.filter(([n]) => n).map(([n, u]) => `${n}${u}`).join(" ") || "0s";
}

/** Judge one value: measure checks by the limits, plain checks by value/above/below. */
export function judge(c: GridCheck, v: unknown, limits: GridLimits): Status {
  if (c.measure === undefined) return matchesValue(c, v) ? "ok" : "fail";
  if (typeof v !== "number") return "unknown";
  if (c.measure === "voltage" && v < limits.outage) return "fail";
  const [lo, hi] = limits[c.measure];
  return v >= lo && v <= hi ? "ok" : "off";
}

const realIO = (knx: GridKnx): GridIO => ({
  readModbus: (c) => {
    const m = c.modbus!;
    return m.sunspec !== undefined ? sunspecRead({ ...m, sunspec: m.sunspec }) : modbusRead(m as ModbusTarget);
  },
  state: (iface, ga) => knx.state(iface, ga),
  read: (iface, ga) => knx.read(iface, ga),
  now: Date.now,
});

export class GridMonitor {
  private st: GridState = "up";
  private since: number;
  private outageStart?: number; // when the last outage began (for downFor, also across down -> unstable -> up)
  private failSince?: number; // first sample of the current stretch with a failing check
  private offSince?: number; // first sample of the current stretch with an out-of-range check (none failing)
  private goodSince?: number; // first sample of the current all-ok stretch
  private reason?: string;
  private results: Result[] = [];
  private started: number;
  private lastRead = new Map<GridCheck, number>(); // maxAge: when we last asked for a fresh value
  private timer?: ReturnType<typeof setTimeout>;
  private every: number;
  private downAfter: number;
  private upAfter: number;
  private unstableAfter: number;
  readonly limits: GridLimits;
  private io: GridIO;

  constructor(
    private cfg: GridConfig,
    private onEvent: (ev: GridEvent) => void,
    io: GridIO | GridKnx,
  ) {
    this.io = "readModbus" in io ? io : realIO(io);
    this.every = parseDuration(cfg.every ?? "2s")!;
    this.downAfter = parseDuration(cfg.downAfter ?? "5s")!;
    this.upAfter = parseDuration(cfg.upAfter ?? "1m")!;
    this.unstableAfter = parseDuration(cfg.unstableAfter ?? "10s")!;
    this.limits = gridLimits(cfg.region, cfg.limits);
    this.since = this.started = this.io.now();
  }

  get state(): GridState {
    return this.st;
  }

  private unreachable(reason: string): Result {
    return (this.cfg.unreachable ?? "down") === "ignore" ? { status: "unknown", reason } : { status: "fail", reason };
  }

  private async check(c: GridCheck): Promise<Result> {
    let v: unknown;
    if (c.ga !== undefined) {
      const s = this.io.state(c.interface, c.ga);
      if (c.maxAge !== undefined) {
        const max = parseDuration(c.maxAge)!;
        const now = this.io.now();
        const age = now - (s?.at ?? this.started); // never seen: counts from start (KNX may still be connecting)
        if (age > max / 2 && now - (this.lastRead.get(c) ?? -Infinity) >= max / 2) {
          this.lastRead.set(c, now);
          this.io.read(c.interface, c.ga).catch((e) => log.warn(`grid: read ${c.ga} failed: ${(e as Error).message}`));
        }
        if (age > max) return this.unreachable(`${checkName(c)}: no value for ${fmtDuration(age)}`);
      }
      v = s?.value;
    } else
      try {
        v = await this.io.readModbus(c);
      } catch (e) {
        return this.unreachable(`${checkName(c)} unreachable (${(e as Error).message})`);
      }
    if (v === undefined) return { status: "unknown" }; // neither proves nor disproves the grid
    const status = judge(c, v, this.limits);
    const unit = c.measure === "voltage" ? " V" : c.measure === "frequency" ? " Hz" : "";
    return { status, value: v, ...(status !== "ok" && { reason: `${checkName(c)} = ${JSON.stringify(v)}${unit}` }) };
  }

  /** One sample of all checks; switches state and emits events. */
  async tick() {
    this.results = await Promise.all(this.cfg.checks.map((c) => this.check(c)));
    const now = this.io.now();
    const fail = this.results.find((r) => r.status === "fail");
    const off = this.results.find((r) => r.status === "off");
    const good = !fail && !off && this.results.some((r) => r.status === "ok");

    // stretches: each starts at its first sample and ends at the first sample without it
    this.failSince = fail ? (this.failSince ?? now) : undefined;
    this.offSince = off && !fail ? (this.offSince ?? now) : undefined;
    if (!good && this.goodSince !== undefined && this.st !== "up" && (fail || off)) {
      log.warn(`grid: recovery interrupted, ${(fail ?? off)!.reason}; waiting ${fmtDuration(this.upAfter)} again`);
      metrics.gridRecoveryRestarts.inc();
    }
    if (!good && (fail || off)) this.goodSince = undefined; // only unknowns keep a running recovery wait
    if (fail || off) this.reason = (fail ?? off)!.reason;

    if (fail) {
      if (this.st !== "down" && now - this.failSince! >= this.downAfter) this.switchTo("down", now);
      return;
    }
    if (off) {
      if (this.st !== "unstable" && now - this.offSince! >= this.unstableAfter) this.switchTo("unstable", now);
      return;
    }
    if (!good || this.st === "up") return; // only unknowns: no evidence; or nothing to recover from
    if (this.goodSince === undefined) {
      this.goodSince = now;
      if (this.upAfter) log.info(`grid: checks normal again, up if stable for ${fmtDuration(this.upAfter)}`);
    }
    if (now - this.goodSince >= this.upAfter) this.switchTo("up", now);
  }

  private switchTo(st: GridState, now: number) {
    const ev: GridEvent = { event: st, from: this.st, since: new Date(now).toISOString() };
    if (st === "down") this.outageStart = now;
    else if (this.outageStart !== undefined) {
      ev.downFor = fmtDuration(now - this.outageStart); // power is back (in spec or not)
      this.outageStart = undefined;
    }
    if (st !== "up") ev.reason = this.reason;
    else this.reason = undefined;
    this.st = st;
    this.since = now;
    this.goodSince = undefined;
    metrics.gridEvents.inc({ event: st });
    if (st === "down") log.warn(`grid: DOWN (${ev.reason})`);
    else if (st === "unstable") log.warn(`grid: UNSTABLE (${ev.reason})${ev.downFor ? `, back after ${ev.downFor} but out of range` : ""}`);
    else log.info(`grid: up, stable for ${fmtDuration(this.upAfter)} (was ${ev.from}${ev.downFor ? `, outage ${ev.downFor}` : ""})`);
    this.onEvent(ev);
  }

  start() {
    const loop = async () => {
      await this.tick().catch((e) => log.error(`grid: ${(e as Error).message}`));
      if (this.timer !== undefined) this.timer = setTimeout(loop, this.every); // next sample after this one finished
    };
    this.timer = setTimeout(loop, 0);
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** For /status. */
  status() {
    return {
      state: this.st,
      since: new Date(this.since).toISOString(),
      ...(this.reason && { reason: this.reason }),
      ...(this.st !== "up" && this.goodSince !== undefined && { upInSeconds: Math.ceil((this.goodSince + this.upAfter - this.io.now()) / 1000) }),
      limits: this.limits,
      checks: this.cfg.checks.map((c, i) => ({ name: checkName(c), value: this.results[i]?.value, status: this.results[i]?.status })),
    };
  }
}
