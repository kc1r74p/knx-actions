// Grid monitor: is mains power there? knx-actions, the network and KNX may run on a UPS, so a meter
// (phase voltages, frequency via Modbus/SunSpec) or a KNX binary input on a grid-powered relay tells.
//
// State machine, polled every `every`:
//   up   -> down: any check failed for `downAfter` without a break        -> event "down"
//   down -> up:   all checks passed for `upAfter` without a break (stable)  -> event "up"
// A check that fails again while waiting to come back restarts the upAfter wait ("unstable").
// Assumed up at start: a start during an outage reports "down" after downAfter, a start with grid never "up".

import { parseDuration, type GridCheck, type GridConfig, type ModbusTarget } from "./config";
import { matchesValue } from "./rules";
import { modbusRead, sunspecRead } from "./modbus";
import { metrics } from "./metrics";
import { log } from "./log";

export type GridState = "up" | "down";

/** Handed to grid rules as placeholders: {{event}} {{reason}} {{downFor}} {{since}}. */
export interface GridEvent {
  event: GridState;
  reason?: string; // down: the failing check and its value
  downFor?: string; // up: how long the outage lasted, e.g. "12m 5s"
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

type Result = { ok: true; value: unknown } | { ok: false; value?: unknown; reason: string } | { ok: undefined; value?: unknown; reason?: string };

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
  private badSince?: number; // up: first failing sample of the current stretch
  private goodSince?: number; // down: first sample of the current all-good stretch
  private reason?: string;
  private results: Result[] = [];
  private started: number;
  private lastRead = new Map<GridCheck, number>(); // maxAge: when we last asked for a fresh value
  private timer?: ReturnType<typeof setTimeout>;
  private every: number;
  private downAfter: number;
  private upAfter: number;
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
    this.since = this.started = this.io.now();
  }

  get state(): GridState {
    return this.st;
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
        if (age > max) {
          const reason = `${checkName(c)}: no value for ${fmtDuration(age)}`;
          return (this.cfg.unreachable ?? "down") === "ignore" ? { ok: undefined, reason } : { ok: false, reason };
        }
      }
      v = s?.value;
    } else
      try {
        v = await this.io.readModbus(c);
      } catch (e) {
        if ((this.cfg.unreachable ?? "down") === "ignore") return { ok: undefined, reason: (e as Error).message };
        return { ok: false, reason: `${checkName(c)} unreachable` };
      }
    if (v === undefined) return { ok: undefined }; // unknown: neither proves nor disproves the grid
    return matchesValue(c, v) ? { ok: true, value: v } : { ok: false, value: v, reason: `${checkName(c)} = ${JSON.stringify(v)}` };
  }

  /** One sample of all checks; switches state and emits events. */
  async tick() {
    this.results = await Promise.all(this.cfg.checks.map((c) => this.check(c)));
    const now = this.io.now();
    const bad = this.results.find((r) => r.ok === false) as { reason: string } | undefined;
    const good = !bad && this.results.some((r) => r.ok === true);
    if (this.st === "up") {
      if (!bad) return void (this.badSince = undefined);
      this.badSince ??= now;
      if (now - this.badSince < this.downAfter) return;
      this.switchTo("down", now, bad.reason);
    } else {
      if (bad) {
        if (this.goodSince !== undefined) {
          log.warn(`grid: unstable, ${bad.reason}; waiting ${fmtDuration(this.upAfter)} again`);
          metrics.gridUnstable.inc();
        }
        this.goodSince = undefined;
        this.reason = bad.reason;
        return;
      }
      if (!good) return; // only unknowns: no evidence either way
      if (this.goodSince === undefined) {
        this.goodSince = now;
        if (this.upAfter) log.info(`grid: checks pass again, up if stable for ${fmtDuration(this.upAfter)}`);
      }
      if (now - this.goodSince < this.upAfter) return;
      this.switchTo("up", now);
    }
  }

  private switchTo(st: GridState, now: number, reason?: string) {
    const ev: GridEvent = { event: st, since: new Date(now).toISOString() };
    if (st === "down") ev.reason = reason;
    else ev.downFor = fmtDuration(now - this.since);
    this.st = st;
    this.since = now;
    this.reason = reason;
    this.badSince = this.goodSince = undefined;
    metrics.gridEvents.inc({ event: st });
    if (st === "down") log.warn(`grid: DOWN (${reason})`);
    else log.info(`grid: up again, stable for ${fmtDuration(this.upAfter)} (outage ${ev.downFor})`);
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
      ...(this.st === "down" && this.goodSince !== undefined && { upInSeconds: Math.ceil((this.goodSince + this.upAfter - this.io.now()) / 1000) }),
      checks: this.cfg.checks.map((c, i) => ({ name: checkName(c), value: this.results[i]?.value, ok: this.results[i]?.ok })),
    };
  }
}
