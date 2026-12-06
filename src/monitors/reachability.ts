// Reachability monitors: is the internet there, is the NAS up? Each named monitor probes its targets every `every`:
// "host:port" = TCP connect, "http(s)://..." = an HTTP GET answered with 2xx/3xx. A round is ok when ANY target
// answers (one provider's outage isn't "internet down").
//
//   rounds failing for downAfter -> down (event "down")
//   rounds ok for upAfter        -> up   (event "up", with how long it was down)
// Assumed up at start, like the grid monitor: a start without internet reports "down" after downAfter, a start
// with internet never "up". No ICMP ping: it needs raw sockets (root) in a container; a TCP port does the job.

import { connect } from "node:net";
import { parseDuration, type MonitorConfig } from "../core/config";
import { fmtDuration } from "./grid";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

/** Handed to reachable rules as placeholders: {{monitor}} {{event}} {{reason}} {{downFor}} {{since}}. */
export interface MonitorEvent {
  monitor: string;
  event: "down" | "up";
  reason?: string; // down: why each target failed
  downFor?: string; // up: how long it was down, e.g. "4m 30s"
  since: string; // ISO time the new state began
}

const HOST_PORT = /^(\[[0-9a-fA-F:.]+\]|[^\s:/\[\]]+):(\d{1,5})$/;

/** "1.1.1.1:443" -> tcp, "https://..." -> http; null if neither. */
export function parseTarget(t: unknown): { kind: "tcp"; host: string; port: number } | { kind: "http"; url: string } | null {
  if (typeof t !== "string") return null;
  if (/^https?:\/\/\S+$/.test(t)) return { kind: "http", url: t };
  const m = HOST_PORT.exec(t);
  if (!m) return null;
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return null;
  return { kind: "tcp", host: m[1]!.replace(/^\[|\]$/g, ""), port };
}

/** Per probe: `timeout`, default 5s but at most half of `every`. */
export const probeTimeout = (m: MonitorConfig) =>
  m.timeout !== undefined ? parseDuration(m.timeout)! : Math.min(5000, parseDuration(m.every ?? "30s")! / 2);

export interface MonitorIO {
  /** Resolves when the target answers, throws (with the reason) when it doesn't. */
  probe(target: string, timeoutMs: number): Promise<void>;
  now(): number;
}

function tcpProbe(host: string, port: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = connect({ host, port });
    const done = (err?: Error) => {
      clearTimeout(timer);
      s.destroy();
      err ? reject(err) : resolve();
    };
    const timer = setTimeout(() => done(new Error("timeout")), timeoutMs);
    s.once("connect", () => done());
    s.once("error", (e: NodeJS.ErrnoException) => done(new Error(e.code ?? e.message)));
  });
}

export const realIO: MonitorIO = {
  async probe(target, timeoutMs) {
    const t = parseTarget(target)!;
    if (t.kind === "tcp") return tcpProbe(t.host, t.port, timeoutMs);
    const res = await fetch(t.url, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) }).catch((e: Error) => {
      throw new Error(e.name === "TimeoutError" ? "timeout" : e.message);
    });
    await res.body?.cancel();
    if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
  },
  now: () => Date.now(),
};

interface State {
  state: "up" | "down";
  since: number; // current state began
  failingSince?: number; // up: first failed round of the current streak
  okSince?: number; // down: first ok round of the current streak
  lastError?: string;
  checkedAt?: number;
}

/** All configured monitors; `onEvent` gets every state change (RuleEngine.onMonitor). */
export class Monitors {
  private states = new Map<string, State>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private stopped = false;

  constructor(
    private cfg: Record<string, MonitorConfig>,
    private onEvent: (ev: MonitorEvent) => void,
    private io: MonitorIO = realIO,
  ) {
    for (const name of Object.keys(cfg)) this.states.set(name, { state: "up", since: io.now() });
  }

  /** true reachable, false down, undefined: no such monitor. */
  isUp(name: string): boolean | undefined {
    const s = this.states.get(name);
    return s && s.state === "up";
  }

  /** One round for one monitor: probe all targets, update the state, emit on a change. */
  async check(name: string) {
    const m = this.cfg[name]!;
    const s = this.states.get(name)!;
    const timeout = probeTimeout(m);
    const results = await Promise.allSettled(m.targets.map((t) => this.io.probe(t, timeout)));
    const now = this.io.now();
    s.checkedAt = now;
    const ok = results.some((r) => r.status === "fulfilled");
    metrics.monitorChecks.inc({ monitor: name, result: ok ? "ok" : "fail" });
    if (ok) {
      s.failingSince = undefined;
      s.lastError = undefined;
      if (s.state === "down") {
        s.okSince ??= now;
        if (now - s.okSince >= parseDuration(m.upAfter ?? "30s")!) this.change(name, s, "up", now);
      }
      return;
    }
    s.okSince = undefined;
    s.lastError = results.map((r, i) => `${m.targets[i]}: ${r.status === "rejected" ? (r.reason as Error).message : "ok"}`).join("; ");
    if (s.state === "up") {
      s.failingSince ??= now;
      if (now - s.failingSince >= parseDuration(m.downAfter ?? "1m")!) this.change(name, s, "down", now);
    }
  }

  private change(name: string, s: State, to: "up" | "down", now: number) {
    const ev: MonitorEvent =
      to === "down"
        ? { monitor: name, event: "down", reason: s.lastError, since: new Date(s.failingSince ?? now).toISOString() }
        : { monitor: name, event: "up", downFor: fmtDuration((s.okSince ?? now) - s.since), since: new Date(s.okSince ?? now).toISOString() };
    Object.assign(s, { state: to, since: to === "down" ? (s.failingSince ?? now) : (s.okSince ?? now), failingSince: undefined, okSince: undefined });
    metrics.monitorEvents.inc({ monitor: name, event: to });
    if (to === "down") log.warn(`monitor "${name}" down: ${ev.reason}`);
    else log.info(`monitor "${name}" up again after ${ev.downFor}`);
    this.onEvent(ev);
  }

  start() {
    for (const name of Object.keys(this.cfg)) {
      const every = parseDuration(this.cfg[name]!.every ?? "30s")!;
      const tick = async () => {
        try {
          await this.check(name);
        } catch (e) {
          log.error(`monitor "${name}": ${(e as Error).message}`);
        }
        if (!this.stopped) this.timers.set(name, setTimeout(tick, every));
      };
      void tick();
    }
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
  }

  status() {
    return Object.fromEntries(
      [...this.states].map(([name, s]) => [
        name,
        {
          state: s.state,
          since: new Date(s.since).toISOString(),
          ...(s.lastError && { lastError: s.lastError }),
          ...(s.checkedAt && { checkedAt: new Date(s.checkedAt).toISOString() }),
        },
      ]),
    );
  }
}
