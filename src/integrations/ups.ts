// UPS status from a NUT server (Network UPS Tools, upsd, TCP 3493): Synology/QNAP NAS, a Raspberry Pi with the UPS
// on USB, Home Assistant's NUT add-on. Hand-written client for one command: LIST VAR <ups> (no login needed).

import { createConnection } from "node:net";
import { parseDuration, type UpsConfig } from "../core/config";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

/** Raw NUT reply -> variables ("battery.charge" -> "100"). Throws on "ERR ...". */
export function parseNutVars(text: string): Record<string, string> {
  const err = /^ERR (\S+)/m.exec(text);
  if (err) throw new Error(`NUT: ${err[1]}`);
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/^VAR \S+ (\S+) "((?:[^"\\]|\\.)*)"$/gm)) out[m[1]!] = m[2]!.replace(/\\(.)/g, "$1");
  return out;
}

/**
 * Variables -> values for triggers: numbers parsed, plus onBattery / online / lowBattery (booleans) from ups.status
 * ("OL", "OB DISCHRG", "OB LB", ...).
 */
export function upsValues(vars: Record<string, string>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(vars)) out[k] = /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : v;
  const flags = (vars["ups.status"] ?? "").split(/\s+/);
  if (vars["ups.status"] !== undefined) {
    out.onBattery = flags.includes("OB");
    out.online = flags.includes("OL");
    out.lowBattery = flags.includes("LB");
  }
  return out;
}

/** "host" or "host:port" -> LIST VAR reply text. */
export function nutList(target: string, ups: string, timeoutMs = 5000): Promise<string> {
  const [host, port] = target.includes(":") ? [target.slice(0, target.lastIndexOf(":")), Number(target.slice(target.lastIndexOf(":") + 1))] : [target, 3493];
  return new Promise((resolve, reject) => {
    let buf = "";
    const sock = createConnection({ host, port }, () => sock.write(`LIST VAR ${ups}\n`));
    const done = (fn: () => void) => {
      sock.destroy();
      fn();
    };
    sock.setTimeout(timeoutMs, () => done(() => reject(new Error(`NUT ${target}: timeout`))));
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      if (/^END LIST VAR /m.test(buf) || /^ERR /m.test(buf)) done(() => resolve(buf));
    });
    sock.on("error", (e) => done(() => reject(new Error(`NUT ${target}: ${e.message}`))));
    sock.on("close", () => reject(new Error(`NUT ${target}: connection closed`))); // no-op after resolve
  });
}

export interface UpsIO {
  list(host: string, ups: string): Promise<string>;
}

const defaultIO: UpsIO = { list: (host, ups) => nutList(host, ups) };

/** Polls each configured UPS; hands fresh values to `onUpdate` (RuleEngine.onSource). A failed poll empties them (unknown). */
export class UpsMonitor {
  readonly values = new Map<string, Record<string, string | number | boolean>>();
  private errors = new Map<string, string>();
  private at = new Map<string, string>();
  private timers: ReturnType<typeof setTimeout>[] = [];
  private stopped = false;

  constructor(
    readonly cfg: Record<string, UpsConfig>,
    private onUpdate: (name: string, values: Record<string, unknown>) => void,
    private io: UpsIO = defaultIO,
  ) {}

  async poll(name: string) {
    const c = this.cfg[name]!;
    try {
      const v = upsValues(parseNutVars(await this.io.list(c.host, c.ups ?? "ups")));
      this.values.set(name, v);
      this.at.set(name, new Date().toISOString());
      if (this.errors.delete(name)) log.info(`ups ${name}: reachable again`);
      metrics.upsPolls.inc({ ups: name, result: "ok" });
      this.onUpdate(name, v);
    } catch (e) {
      const msg = (e as Error).message;
      if (this.errors.get(name) !== msg) log.warn(`ups ${name}: ${msg}`);
      this.errors.set(name, msg);
      this.values.delete(name);
      metrics.upsPolls.inc({ ups: name, result: "error" });
    }
  }

  start() {
    for (const name of Object.keys(this.cfg)) {
      const every = parseDuration(this.cfg[name]!.every ?? "5s")!;
      const tick = async () => {
        await this.poll(name);
        if (!this.stopped) this.timers.push(setTimeout(tick, every));
      };
      void tick();
    }
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
  }

  status() {
    const pick = ["ups.status", "battery.charge", "battery.runtime", "ups.load", "input.voltage", "onBattery", "lowBattery"];
    return Object.fromEntries(
      Object.keys(this.cfg).map((name) => {
        const v = this.values.get(name) ?? {};
        return [name, { at: this.at.get(name), ...(this.errors.has(name) && { error: this.errors.get(name) }), ...Object.fromEntries(pick.filter((k) => k in v).map((k) => [k, v[k]])) }];
      }),
    );
  }
}
