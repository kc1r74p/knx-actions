// Poll triggers: http (GET a URL), modbus (read a register), snmp (GET an OID) and p1 (a smart meter's telegram) every `every`, fire on edges (pollStep).

import { isPollTrigger, parseDuration, type HttpTrigger, type ModbusTarget, type PollTrigger, type Rule } from "../core/config";
import { pollStep, type PollState } from "../operators/match";
import type { PollEvent } from "../core/events";
import { parsePayload } from "./mqtt";
import { modbusRead, sunspecRead } from "./modbus";
import { snmpRead } from "./snmp";
import { obisOf, p1Read } from "./p1";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

export async function httpPoll(t: HttpTrigger): Promise<PollEvent> {
  const method = (t.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = {};
  if (t.body !== undefined) headers["content-type"] = "application/json";
  for (const [k, v] of Object.entries(t.headers ?? {})) headers[k.toLowerCase()] = v;
  const res = await fetch(t.url, {
    method,
    headers,
    body: t.body === undefined ? undefined : typeof t.body === "string" ? t.body : JSON.stringify(t.body),
    signal: AbortSignal.timeout(parseDuration(t.timeout ?? "10s")!),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`${method} ${t.url} -> HTTP ${res.status}`);
  return { url: t.url, status: res.status, value: parsePayload(body), body };
}

export async function poll(t: PollTrigger): Promise<PollEvent> {
  if (t.type === "http") return httpPoll(t);
  if (t.type === "derived") throw new Error("derived values are computed by the runtime, not polled");
  if (t.type === "snmp") return { host: t.host, oid: t.oid, value: await snmpRead(t, parseDuration(t.timeout ?? "5s")!) };
  if (t.type === "p1") return { host: t.host, obis: obisOf(t.field) ?? t.field, field: t.field, value: await p1Read(t, parseDuration(t.timeout ?? "15s")!) };
  if (t.sunspec !== undefined) return { host: t.host, unit: t.unit ?? 1, sunspec: t.sunspec, value: await sunspecRead({ ...t, sunspec: t.sunspec }) };
  return { host: t.host, unit: t.unit ?? 1, register: t.register, value: await modbusRead(t as ModbusTarget) };
}

export interface PollStatus {
  value?: unknown; // last polled value (the path field for http)
  at?: string; // time of the last successful poll
  error?: string; // last error, cleared by the next success
}

/** One loop per enabled poll rule. `onFire` runs the rule (RuleEngine.onPoll). */
export class Pollers {
  private timers = new Map<string, ReturnType<typeof setTimeout>>(); // rule name -> next poll
  private stopped = false;
  readonly status = new Map<string, PollStatus>();

  constructor(
    private rules: Rule[],
    private onFire: (rule: Rule, ev: PollEvent) => void,
    private pollFn: (t: PollTrigger) => Promise<PollEvent> = poll,
    /** Every polled value (the path field for http), fired or not: the history store records it. */
    private onValue: (rule: Rule, value: unknown) => void = () => {},
  ) {}

  start() {
    for (const r of this.rules) {
      if (r.enabled === false || !isPollTrigger(r.when)) continue;
      const t = r.when;
      const every = parseDuration(t.every)!;
      let state: PollState = { known: false, matched: false };
      const st: PollStatus = {};
      this.status.set(r.name, st);
      const tick = async () => {
        try {
          const ev = await this.pollFn(t);
          const step = pollStep(t, state, ev.value);
          state = step.state;
          Object.assign(st, { value: step.state.value, at: new Date().toISOString(), error: undefined });
          metrics.polls.inc({ rule: r.name, result: "ok" });
          this.onValue(r, step.state.value);
          if (step.fire) this.onFire(r, ev);
        } catch (e) {
          st.error = (e as Error).message;
          metrics.polls.inc({ rule: r.name, result: "error" });
          log.warn(`rule "${r.name}": ${t.type} poll failed: ${st.error}`);
        }
        // next poll after this one finished: a slow device never gets overlapping requests
        if (!this.stopped) this.timers.set(r.name, setTimeout(tick, every));
      };
      void tick();
    }
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
  }
}
