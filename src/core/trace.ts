// Why did (or didn't) a rule fire? The engine notes each decision per rule; the last few are served at /trace.

import { maskNumber } from "../integrations/callmonitor";

export interface TraceEntry {
  at: string; // ISO time
  trigger?: string; // what came in, e.g. "telegram 1/1/1 write true from 1.1.5"
  result: string; // "fired", "skipped: between 22:00-06:00", "dry run: write house 1/1/2 = true", ...
}

const short = (v: unknown, max = 120) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s === undefined ? "undefined" : s.length > max ? `${s.slice(0, max)}...` : s;
};

/** One line for whatever fired (or tried to fire) a rule. */
export function describeEvent(ev?: object): string {
  if (!ev) return "schedule";
  const e = ev as Record<string, any>;
  if ("kind" in e) {
    const { kind, ...rest } = e;
    if (kind === "call") return `${kind} ${short({ ...rest, caller: maskNumber(rest.caller ?? ""), callee: maskNumber(rest.callee ?? "") })}`; // /trace is open
    if (kind === "network") return `${kind} ${short({ ...rest, mac: String(rest.mac ?? "").replace(/(:[0-9a-f]{2}){3}$/, ":xx:xx:xx") })}`; // /trace is open: no full MACs
    return `${kind} ${short(rest)}`;
  }
  if ("ga" in e) return `telegram ${e.ga} ${e.event} ${short(e.value)} from ${e.src}`;
  if ("topic" in e) return `mqtt ${e.topic} ${short(e.payload)}`;
  if ("url" in e) return `http ${e.url} ${short(e.value)}`;
  if ("derived" in e) return `derived ${e.derived} = ${short(e.value)}`;
  if ("obis" in e) return `p1 ${e.host} ${e.field} = ${short(e.value)}`;
  if ("oid" in e) return `snmp ${e.host} ${e.oid} = ${short(e.value)}`;
  if ("host" in e) return `modbus ${e.host} ${e.sunspec ?? e.register} = ${short(e.value)}`;
  if ("share" in e) return `renewable ${e.share} % (${e.start} - ${e.end})`;
  if ("azimuth" in e) return `sun ${e.event} at azimuth ${e.azimuth}°, elevation ${e.elevation}°`;
  if ("headline" in e) return `warning ${e.event}: ${e.severity} ${short(e.headline)} (${e.source})`;
  if ("magnitude" in e) return `earthquake M${e.magnitude} ${e.distance} km away (${e.place ?? "?"})`;
  if ("hex" in e) return `aircraft ${e.flight ?? e.hex} ${e.event} ${e.distance} m${e.altitude !== undefined ? `, ${e.altitude} m high` : ""}`;
  if ("monitor" in e) return `monitor ${e.monitor} ${e.event}${e.reason ? ` (${short(e.reason)})` : ""}`;
  if ("field" in e) return `${e.feed ?? "weather"} ${e.field} = ${short(e.value)}`;
  if ("price" in e) return `price ${e.price} (${e.start} - ${e.end})`;
  if ("event" in e) return `grid ${e.event}${e.reason ? ` (${e.reason})` : ""}`;
  return short(ev);
}

export class Trace {
  private byRule = new Map<string, TraceEntry[]>();

  constructor(private perRule = 20) {}

  add(rule: string, result: string, ev?: object | "schedule") {
    let list = this.byRule.get(rule);
    if (!list) this.byRule.set(rule, (list = []));
    list.push({ at: new Date().toISOString(), trigger: ev === "schedule" ? "schedule" : ev ? describeEvent(ev) : undefined, result });
    if (list.length > this.perRule) list.shift();
  }

  /** Newest last, per rule; optionally one rule only, or only entries since `since` (epoch ms). */
  list(rule?: string, since = 0): Record<string, TraceEntry[]> {
    const out: Record<string, TraceEntry[]> = {};
    for (const [name, entries] of this.byRule) {
      if (rule !== undefined && name !== rule) continue;
      const e = since ? entries.filter((x) => Date.parse(x.at) >= since) : entries;
      if (e.length) out[name] = e;
    }
    return out;
  }
}
