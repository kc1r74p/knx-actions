// Maintenance counters (top-level `maintenance`): how long an on/off or power address was on, and how often it started, so "change the filter
// after 500 hours" or "descale after 200 cycles" can fire. Counted from the bus telegrams; saved to a small file so a restart keeps them.
//
//   on        true, or a number above `above` (default 0)
//   runtime   the time spent on, including the run going on now
//   cycles    off -> on changes (the first value after a start is not one)
//   due       runtime or cycles reached: the `maintenance` trigger fires once, again every `remind`
//   serviced  the `serviced` action starts the item over
// Time while knx-actions is not running is not counted: the first value after a start only says whether it is on now.

import { parseDuration, type MaintenanceItemConfig } from "../core/config";
import type { KnxTelegram } from "../core/events";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

/** Handed to `maintenance` rules as placeholders: {{item}} {{name}} {{runtime}} {{runtimeHours}} {{cycles}} {{reason}} {{overdue}}. */
export interface MaintenanceEvent {
  kind: "maintenance";
  item: string;
  name: string;
  event: "due";
  runtime: string; // "512 h"
  runtimeHours: number;
  cycles: number;
  reason: string; // "runtime 500 h reached"
  overdue?: string; // a reminder: how long it has been due
}

export interface MaintenanceIO {
  read(path: string): string | undefined;
  write(path: string, text: string): void;
}

interface Counter {
  runtimeMs: number; // finished runs
  cycles: number;
  on?: boolean; // unknown until the first value
  onSince?: number; // the run going on now
  due: boolean;
  dueAt?: number;
  remindedAt?: number;
  servicedAt?: number;
}

const hours = (ms: number) => Math.round((ms / 3_600_000) * 10) / 10;
const SAVE_EVERY_MS = 10 * 60_000;

export class Maintenance {
  private cfg: Record<string, MaintenanceItemConfig> = {};
  private counters = new Map<string, Counter>();
  private lastSave = 0;
  private dirty = false;
  private writeError?: string;

  constructor(
    private path: string | undefined, // undefined: memory only
    private onEvent: (ev: MaintenanceEvent) => void,
    private defaultInterface: () => string,
    private io: MaintenanceIO,
    private now: () => number = Date.now,
  ) {
    const text = path ? io.read(path) : undefined;
    if (!text) return;
    try {
      for (const [id, c] of Object.entries(JSON.parse(text) as Record<string, Partial<Counter>>))
        this.counters.set(id, { runtimeMs: Number(c.runtimeMs) || 0, cycles: Number(c.cycles) || 0, due: !!c.due, ...(c.dueAt && { dueAt: c.dueAt }), ...(c.remindedAt && { remindedAt: c.remindedAt }), ...(c.servicedAt && { servicedAt: c.servicedAt }) });
    } catch (e) {
      log.warn(`maintenance: cannot read ${path} (${(e as Error).message}); counting from zero`);
    }
  }

  /** New definitions (start, config reload): counters of items that are gone are forgotten, new ones start at zero. */
  configure(cfg: Record<string, MaintenanceItemConfig>) {
    this.cfg = cfg;
    for (const id of [...this.counters.keys()]) if (!cfg[id]) this.counters.delete(id);
    for (const id of Object.keys(cfg)) if (!this.counters.has(id)) this.counters.set(id, { runtimeMs: 0, cycles: 0, due: false });
    this.dirty = true;
  }

  /** The runtime of an item so far, the run going on now included. */
  private total(c: Counter, at: number) {
    return c.runtimeMs + (c.onSince !== undefined ? at - c.onSince : 0);
  }

  /** A bus telegram: does it change whether an item is on? */
  onTelegram(t: KnxTelegram, at = this.now()) {
    if (t.event === "read") return;
    for (const [id, m] of Object.entries(this.cfg)) {
      if (m.ga !== t.ga || (m.interface ?? this.defaultInterface()) !== t.interface) continue;
      const on = typeof t.value === "number" ? t.value > (m.above ?? 0) : t.value === true;
      const c = this.counters.get(id)!;
      if (c.on === undefined) {
        c.on = on; // the first value only says where it is now
        if (on) c.onSince = at;
      } else if (on && !c.on) {
        c.on = true;
        c.onSince = at;
        c.cycles++;
        this.dirty = true;
      } else if (!on && c.on) {
        c.on = false;
        c.runtimeMs += at - (c.onSince ?? at);
        c.onSince = undefined;
        this.dirty = true;
      }
      this.check(id, at);
    }
  }

  /** Every minute: a running item can become due without a telegram; reminders; saving. */
  tick(at = this.now()) {
    for (const id of Object.keys(this.cfg)) this.check(id, at);
    if (this.dirty || at - this.lastSave >= SAVE_EVERY_MS) this.save(at);
  }

  private check(id: string, at: number) {
    const m = this.cfg[id]!;
    const c = this.counters.get(id)!;
    const runtime = m.runtime !== undefined ? parseDuration(m.runtime)! : undefined;
    const byRuntime = runtime !== undefined && this.total(c, at) >= runtime;
    const byCycles = m.cycles !== undefined && c.cycles >= m.cycles;
    if (!byRuntime && !byCycles) return;
    const remind = m.remind !== undefined ? parseDuration(m.remind)! : undefined;
    if (c.due && !(remind !== undefined && at - (c.remindedAt ?? c.dueAt ?? at) >= remind)) return;
    const first = !c.due;
    c.due = true;
    c.dueAt ??= at;
    c.remindedAt = at;
    this.dirty = true;
    const total = this.total(c, at);
    const reason = byRuntime ? `runtime ${m.runtime} reached` : `${m.cycles} cycles reached`;
    log.info(`maintenance: ${m.name ?? id} is due (${reason}, ${hours(total)} h, ${c.cycles} cycles)${first ? "" : " [reminder]"}`);
    metrics.maintenanceDue.inc({ item: id });
    this.onEvent({
      kind: "maintenance",
      item: id,
      name: m.name ?? id,
      event: "due",
      runtime: `${hours(total)} h`,
      runtimeHours: hours(total),
      cycles: c.cycles,
      reason,
      ...(!first && { overdue: `${Math.round((at - c.dueAt!) / 3_600_000)} h` }),
    });
  }

  /** The item was serviced: counting starts over. Throws for an unknown item. */
  serviced(id: string, at = this.now()) {
    const c = this.counters.get(id);
    if (!c || !this.cfg[id]) throw new Error(`unknown maintenance item "${id}"`);
    Object.assign(c, { runtimeMs: 0, cycles: 0, due: false, dueAt: undefined, remindedAt: undefined, servicedAt: at, onSince: c.on ? at : undefined });
    log.info(`maintenance: ${this.cfg[id]!.name ?? id} serviced, counting from zero`);
    this.save(at);
  }

  /** Save now (also at shutdown). */
  stop(at = this.now()) {
    this.save(at);
  }

  private save(at: number) {
    this.lastSave = at;
    this.dirty = false;
    if (!this.path) return;
    const out: Record<string, unknown> = {};
    for (const [id, c] of this.counters)
      out[id] = { runtimeMs: this.total(c, at), cycles: c.cycles, due: c.due, ...(c.dueAt && { dueAt: c.dueAt }), ...(c.remindedAt && { remindedAt: c.remindedAt }), ...(c.servicedAt && { servicedAt: c.servicedAt }) };
    try {
      this.io.write(this.path, JSON.stringify(out, null, 2));
      if (this.writeError) log.info(`maintenance: saved to ${this.path} again`);
      this.writeError = undefined;
    } catch (e) {
      const msg = (e as Error).message;
      if (msg !== this.writeError) log.warn(`maintenance: cannot save to ${this.path} (${msg}); counters are kept in memory only`);
      this.writeError = msg;
    }
  }

  /** For /status and the metrics. */
  status(at = this.now()) {
    return Object.fromEntries(
      Object.entries(this.cfg).map(([id, m]) => {
        const c = this.counters.get(id)!;
        const total = this.total(c, at);
        return [
          id,
          {
            name: m.name ?? id,
            runtimeHours: hours(total),
            cycles: c.cycles,
            ...(m.runtime !== undefined && { runtimeLimit: m.runtime }),
            ...(m.cycles !== undefined && { cyclesLimit: m.cycles }),
            running: c.on === true,
            due: c.due,
            ...(c.servicedAt && { servicedAt: new Date(c.servicedAt).toISOString() }),
          },
        ];
      }),
    );
  }
}
