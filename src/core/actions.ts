// Action registry. Add a new action type: extend `Action` in config.ts and add a case here.

import { parseDuration, type Action, type Conditions, type DerivedConfig, type ModbusTarget, type NotifyAck, type OcppCommand, type Verify } from "./config";
import type { Outgoing } from "./alerts";
import type { SnapshotImage } from "../integrations/snapshot";
import { sendWled, wledState } from "../integrations/wled";
import { sendHue } from "../integrations/hue";
import { modbusRead, modbusWrite, sunspecRead, sunspecWrite } from "../integrations/modbus";
import { sendWol } from "../integrations/wol";
import { payloadBytes, showPayload } from "../operators/netsend";
import { fadeSteps } from "../operators/fade";
import { recipients } from "../integrations/mail";
import { isTelegram, type KnxTelegram, type TriggerEvent } from "./events";
import { render, renderString } from "./template";
import type { PublishOptions } from "../integrations/mqtt";
import type { PriceSlot } from "../feeds/prices";
import type { Warning } from "../feeds/warnings";
import type { Occurrence } from "../feeds/calendar";
import { usesCircadian, type CircadianValues } from "../operators/circadian";
import type { HistoryCondition } from "../operators/history";
import type { AnomalyReading, AnomalySpec } from "../operators/anomaly";
import { metrics } from "./metrics";
import { log } from "./log";

/** What actions may do to the outside world. Injected so tests can stub it. */
export interface ActionContext {
  write(iface: string | undefined, ga: string, value: unknown, dpt?: string): Promise<void>;
  read(iface: string | undefined, ga: string): Promise<void>;
  /** Resolve with the next telegram matching `match`, or null after timeoutMs. Registers synchronously. */
  waitFor(match: (t: KnxTelegram) => boolean, timeoutMs: number): Promise<KnxTelegram | null>;
  /** Name of the interface used when none is given (first configured). */
  defaultInterface: string;
  /** Publish to MQTT; throws if MQTT is not configured/connected. */
  publish(topic: string, payload: string, opts?: PublishOptions): Promise<void>;
  /** Last known value of a GA on an interface (for if.state); undefined when unknown. */
  state?(iface: string, ga: string): unknown;
  /** Presence of a person (for if.home / if.away); undefined when unknown. */
  home?(person: string): boolean | undefined;
  /** OwnTracks: zones the person is in now (if.zone) / m from home (if.distance); undefined when unknown. */
  zones?(person: string): string[] | undefined;
  distance?(person: string): number | undefined;
  /** Grid monitor state (for if.grid); undefined without a grid monitor. */
  grid?(): "up" | "unstable" | "down" | undefined;
  /** Known electricity price slots (for price triggers and if.price); undefined without `prices`. */
  prices?(): PriceSlot[] | undefined;
  /** Is the named tariff window on at `now` (if.tariff); undefined for a name that isn't configured. */
  tariff?(name: string, now: Date): boolean | undefined;
  /** The value of a `derived` entry now (if.derived); undefined while an input is unknown or the name isn't configured. */
  derived?(name: string): number | undefined;
  /** The value of a formula that has no name (if.compare); undefined while an input is unknown. */
  compute?(d: DerivedConfig): number | undefined;
  /** Latest weather value (for if.weather); undefined when unknown. */
  weather?(field: string): number | undefined;
  /** Renewable share slots (renewable triggers, if.renewable); undefined without `renewables`. */
  renewables?(): PriceSlot[] | undefined;
  /** Latest space value (if.space). */
  space?(field: string): number | undefined;
  /** Active official warnings (if.warning); undefined without `warnings`. */
  warnings?(): Warning[] | undefined;
  /** Occurrences of a calendar (calendar triggers, if.calendar); undefined while unknown. */
  calendar?(name: string): Occurrence[] | undefined;
  /** A value of a named source (ups) for if.ups; undefined when unknown. */
  source?(kind: "ups" | "water" | "stock", name: string, field: string): unknown;
  /** Public / school holiday name of a day (YYYY-MM-DD), "" when none, undefined when unknown. */
  publicHoliday?(day: string): string | undefined;
  schoolHoliday?(day: string): string | undefined;
  /** Reachability monitor state (for if.reachable / if.unreachable); undefined without such a monitor. */
  reachable?(monitor: string): boolean | undefined;
  /** The grid operator's power limit is active (if.limited); undefined while unknown or not configured. */
  limited?(): boolean | undefined;
  /** The value an if.history condition compares (operators/history.ts historyValue); undefined when unknown. */
  history?(c: HistoryCondition, now: Date): number | undefined;
  /** The current value of an anomaly spec against its learned usual value (operators/anomaly.ts); undefined when unknown. */
  anomaly?(s: AnomalySpec, now: Date): AnomalyReading | undefined;
  /** State of an appliance (if.appliance): idle, running or done; undefined when not configured. */
  appliance?(name: string): string | undefined;
  /** Send a command to a wallbox (ocpp action); resolves with a short result, throws when refused or unanswered. */
  ocpp?(cmd: OcppCommand): Promise<string>;
  /** Connector statuses of a wallbox (if.ocpp); undefined while not connected. */
  ocppStatus?(charger: string): string[] | undefined;
  /** Current value of a variable (if.variable); undefined when unset. */
  variable?(name: string): unknown;
  /** Set a variable (set action); throws when the value isn't allowed. */
  setVariable?(name: string, value: unknown): void;
  /** Names of rules paused by a rule action (the engine skips them). */
  paused?: ReadonlySet<string>;
  /** Pause (false) or resume (true) a rule until the next restart (rule action). */
  setRuleEnabled?(name: string, enabled: boolean): void;
  /** Name of the rule whose actions run (the engine sets it per run). */
  rule?: string;
  /** Send a push message (notify action); with ack: open an alert of `rule` that escalates until acknowledged. */
  notify?(msg: Outgoing, ack: NotifyAck | undefined, rule: string, signal?: AbortSignal): Promise<string | void>;
  /** Acknowledge the open notify alert(s) of a rule (ack action); returns how many. */
  acknowledge?(rule: string, by: string): number;
  /** Current circadian light values ({{circadian.*}}); undefined without location. */
  circadian?(): CircadianValues | undefined;
  /** Send bytes to host:port over TCP or UDP (tcp / udp actions); `expect` makes a TCP send wait for that text in the reply. */
  socket?(proto: "tcp" | "udp", target: string, data: Buffer, o: { expect?: string; timeoutMs: number }): Promise<void>;
  /** Send an email through a mail account's smtp server (email action); throws when mail isn't configured. */
  sendMail?(account: string | undefined, m: { to: { name?: string; address: string }[]; subject: string; text: string; attachments?: { name: string; mime: string; bytes: Uint8Array }[] }): Promise<void>;
  /** A camera picture of the top-level `snapshots` (attach on notify / email); throws a short reason when it can't be fetched. */
  snapshot?(name: string, trigger?: TriggerEvent | { error: string }): Promise<SnapshotImage>;
  /** Speak a text on named speakers (say action); throws when speech isn't configured or a speaker failed. */
  say?(speakers: string[], text: string, opts: { volume?: number; voice?: string }, signal?: AbortSignal): Promise<void>;
  /** Play a sound on named Sonos speakers (sound action); throws when speech isn't configured or a speaker failed. */
  sound?(speakers: string[], spec: { sound?: string; file?: string; url?: string }, opts: { volume?: number }, signal?: AbortSignal): Promise<void>;
  /** A maintenance item was serviced (serviced action): its counters start over; throws when maintenance isn't configured. */
  serviced?(item: string): void;
  /** Why the conditions don't hold now, or null when they do (escalate `while`); the engine sets it per run. */
  holds?(c: Conditions): string | null;
  /** Only describe actions that change something instead of running them (config `dryRun`). */
  dryRun?: boolean;
}

/**
 * What an action would change, as one line, or null for actions that change nothing (log, delay, read, repeat: reads
 * still go out in a dry run, they switch nothing and keep if.state current). Secrets (hue key, webhook headers)
 * are left out. The text comes from the action's entry in ACTIONS.
 */
export function dryRunText(a: Action, ctx: ActionContext, trigger?: TriggerEvent | { error: string }): string | null {
  const h = ACTIONS[a.action] as Handler<Action> | undefined;
  return h?.dry?.(a, ctx, trigger) ?? null;
}

/** Resolves after ms, rejects early when the signal aborts (the rule run was canceled). */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("canceled"));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("canceled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * `trigger` feeds {{placeholders}}; onFail adds {{error}} on top of the original event.
 * `signal` aborts a delay when the rule run is canceled.
 */
export async function runAction(
  a: Action,
  ctx: ActionContext,
  trigger?: TriggerEvent | { error: string },
  signal?: AbortSignal,
): Promise<string | void> {
  // {{circadian.*}}: added only for actions that use it (a default webhook body stays the bare event)
  if (usesCircadian(a) && !(trigger && "circadian" in trigger)) {
    const c = ctx.circadian?.();
    if (c) trigger = { ...(trigger ?? {}), circadian: c } as TriggerEvent;
  }
  if (ctx.dryRun) {
    const text = dryRunText(a, ctx, trigger);
    if (text !== null) {
      metrics.dryRunActions.inc({ action: a.action });
      log.info(`dry run: ${text}`);
      return `dry run: ${text}`; // the engine notes it in the trace
    }
  }
  const h = ACTIONS[a.action] as Handler<Action> | undefined;
  if (!h) throw new Error(`unknown action ${(a as { action: string }).action}`);
  return h.run(a, ctx, trigger, signal);
}

/** How often an escalate ladder looks at its `while` condition while waiting for the next rung. */
const ESCALATE_CHECK_MS = 2000;

const j = (v: unknown) => JSON.stringify(v);

/** The command with its {{placeholders}} filled (limit, gridPower, idTag). */
function ocppCommand(a: Extract<Action, { action: "ocpp" }>, trigger?: TriggerEvent | { error: string }): OcppCommand {
  const { action: _a, ...cmd } = a;
  const r = render(cmd, trigger) as OcppCommand;
  // a placeholder gives text for numbers inside a string ("{{value}} "): numbers where numbers are meant
  for (const k of ["limit", "gridPower"] as const) if (typeof r[k] === "string" && r[k] !== "" && Number.isFinite(Number(r[k]))) r[k] = Number(r[k]);
  return r;
}

const ocppText = (c: OcppCommand) =>
  `${c.charger} ${c.command}${c.connector !== undefined ? ` connector ${c.connector}` : ""}${c.limit !== undefined ? ` ${j(c.limit)} ${c.unit ?? "A"}` : ""}${c.gridPower !== undefined ? ` from grid ${j(c.gridPower)} W` : ""}${c.idTag ? ` idTag ${c.idTag}` : ""}${c.hard ? " (hard)" : ""}`;
/** The notify action's message with its {{placeholders}} filled in. */
function notifyText(a: Extract<Action, { action: "notify" }>, trigger?: TriggerEvent | { error: string }): Outgoing {
  return {
    to: [a.to].flat(),
    message: renderString(a.message, trigger),
    ...(a.title !== undefined && { title: renderString(a.title, trigger) }),
    ...(a.priority && { priority: a.priority }),
    ...(a.click !== undefined && { click: renderString(a.click, trigger) }),
    ...(a.tags && { tags: a.tags.map((t) => renderString(t, trigger)) }),
  };
}
/** A snapshot for attach: the picture, or why there is none (a failing camera must never stop the message). */
async function picture(ctx: ActionContext, name: string, t?: TriggerEvent | { error: string }): Promise<{ image?: SnapshotImage; failed?: string }> {
  if (!ctx.snapshot) return { failed: "snapshots are not configured" };
  try {
    return { image: await ctx.snapshot(name, t) };
  } catch (e) {
    log.warn(`snapshot ${name}: ${(e as Error).message}`);
    return { failed: (e as Error).message };
  }
}

/** The say action with its {{placeholders}} filled in. */
function say(a: Extract<Action, { action: "say" }>, trigger?: TriggerEvent | { error: string }) {
  const volume = a.volume === undefined ? undefined : Number(render(a.volume, trigger));
  if (volume !== undefined && !(volume >= 0 && volume <= 100)) throw new Error(`say: volume ${j(render(a.volume, trigger))} is not a number 0-100`);
  return {
    text: renderString(a.text, trigger),
    speakers: [a.speaker].flat().map((n) => renderString(n, trigger)),
    opts: { ...(volume !== undefined && { volume }), ...(a.voice !== undefined && { voice: renderString(a.voice, trigger) }) },
  };
}

/** The sound action with its {{placeholders}} filled in (a file path never has any). */
function sound(a: Extract<Action, { action: "sound" }>, trigger?: TriggerEvent | { error: string }) {
  const volume = a.volume === undefined ? undefined : Number(render(a.volume, trigger));
  if (volume !== undefined && !(volume >= 0 && volume <= 100)) throw new Error(`sound: volume ${j(render(a.volume, trigger))} is not a number 0-100`);
  return {
    speakers: [a.speaker].flat().map((n) => renderString(n, trigger)),
    spec: { ...(a.sound !== undefined && { sound: renderString(a.sound, trigger) }), ...(a.file !== undefined && { file: a.file }), ...(a.url !== undefined && { url: renderString(a.url, trigger) }) },
    opts: { ...(volume !== undefined && { volume }) },
  };
}

/** enabled from a placeholder: true, 1, "true", "on", "1" resume; anything else pauses. */
const truthy = (v: unknown) => v === true || v === 1 || (typeof v === "string" && /^(true|on|1|yes)$/i.test(v.trim()));

/** Modbus write (register or SunSpec point); with verify: read it back after `after` and compare. */
async function writeModbus(a: Extract<Action, { action: "modbus" }>, ctx: ActionContext, trigger?: TriggerEvent | { error: string }, signal?: AbortSignal) {
  const target = { ...a, host: renderString(a.host, trigger) };
  const value = render(a.value, trigger);
  const where = `modbus ${target.host} unit ${a.unit ?? 1} ${a.sunspec ?? `register ${a.register}`}`;
  const written = a.sunspec !== undefined ? await sunspecWrite({ ...target, sunspec: a.sunspec }, value) : await modbusWrite(target as ModbusTarget, value);
  if (!a.verify) return;
  const v = a.verify === true ? {} : a.verify;
  await sleep(parseDuration(v.after ?? "1s")!, signal);
  let error: string | undefined;
  try {
    const got = a.sunspec !== undefined ? await sunspecRead({ ...target, sunspec: a.sunspec }) : await modbusRead(target as ModbusTarget);
    const same = typeof written === "boolean" ? got === written : typeof got === "number" && Math.abs(got - written) <= (v.tolerance ?? 0) + 1e-9;
    if (!same) error = `${where}: wrote ${j(written)}, read back ${j(got)}`;
  } catch (e) {
    error = `${where}: read back failed: ${(e as Error).message}`;
  }
  if (!error) {
    metrics.modbusVerify.inc({ result: "confirmed" });
    return log.info(`verify ${where} = ${j(written)}: confirmed`);
  }
  metrics.modbusVerify.inc({ result: "failed" });
  for (const f of v.onFail ?? []) {
    try {
      await runAction(f, ctx, { ...trigger, error }, signal);
    } catch (e) {
      log.error(`verify onFail action ${f.action} failed: ${(e as Error).message}`);
    }
  }
  throw new Error(error);
}

/** Write, then confirm through the status GA; retry the write on failure. Throws when all attempts fail. */
async function writeVerified(
  ctx: ActionContext,
  iface: string,
  ga: string,
  value: unknown,
  dpt: string | undefined,
  v: Verify,
  trigger?: TriggerEvent | { error: string },
  signal?: AbortSignal,
) {
  const statusIface = v.interface ?? iface;
  const expected = v.value === undefined ? value : v.value;
  const timeoutMs = parseDuration(v.timeout ?? "5s")!;
  const attempts = (v.retries ?? 2) + 1;
  const isStatus = (t: KnxTelegram) =>
    t.interface === statusIface && t.ga === v.ga && (t.event === "write" || t.event === "response") && Bun.deepEquals(t.value, expected);

  for (let i = 1; i <= attempts; i++) {
    const tag = `verify ${ga}=${JSON.stringify(value)} via ${v.ga} (attempt ${i}/${attempts})`;
    if (i > 1) metrics.verifyRetries.inc();
    try {
      const onChange = ctx.waitFor(isStatus, timeoutMs); // register before writing: status may come fast
      await ctx.write(iface, ga, value, dpt);
      if (await onChange) {
        metrics.verify.inc({ result: "confirmed" });
        return log.info(`${tag}: confirmed`);
      }

      if (v.read !== false) {
        // no status on change (e.g. relay already was in that state): ask for it
        const onResponse = ctx.waitFor(isStatus, timeoutMs);
        await ctx.read(statusIface, v.ga);
        if (await onResponse) {
          metrics.verify.inc({ result: "confirmed_by_read" });
          return log.info(`${tag}: confirmed by read`);
        }
      }
      log.warn(`${tag}: no matching status within ${v.timeout ?? "5s"}`);
    } catch (e) {
      log.warn(`${tag}: ${(e as Error).message}`);
    }
  }
  metrics.verify.inc({ result: "failed" });
  const error = `write ${ga}=${JSON.stringify(value)} not confirmed by ${v.ga} after ${attempts} attempt(s)`;
  for (const f of v.onFail ?? []) {
    try {
      await runAction(f, ctx, { ...trigger, error }, signal); // {{error}} + original placeholders
    } catch (e) {
      log.error(`verify onFail action ${f.action} failed: ${(e as Error).message}`);
    }
  }
  throw new Error(error);
}

type Ev = TriggerEvent | { error: string } | undefined;

/**
 * One entry per action type, in ACTIONS below. `dry`: what it would change, as one line (the dry run logs it instead of running); left out,
 * the action changes nothing and runs even in a dry run. `run`: do it (a string result is a note for the trace).
 * Adding an action: the union in config-types.ts, validation in config-validate.ts, and an entry here: the compiler refuses an
 * Action without one, and actions.test.ts checks the docs mention it.
 */
interface Handler<A> {
  dry?(a: A, ctx: ActionContext, trigger: Ev): string;
  run(a: A, ctx: ActionContext, trigger: Ev, signal?: AbortSignal): Promise<string | void> | string | void;
}
type Handlers = { [K in Action["action"]]: Handler<Extract<Action, { action: K }>> };

/** The interface an action uses: its own, else the one the telegram came from, else the first. */
const ifaceOf = (a: { interface?: string }, ctx: ActionContext, trigger: Ev) => a.interface ?? (isTelegram(trigger) ? trigger.interface : undefined) ?? ctx.defaultInterface;

const ACTIONS: Handlers = {
  write: {
    dry: (a, ctx, t) => `write ${ifaceOf(a, ctx, t)} ${a.ga} = ${j(render(a.value, t))}${a.verify ? ` (verify via ${a.verify.ga})` : ""}`,
    run: (a, ctx, t, signal) => {
      const iface = ifaceOf(a, ctx, t);
      const value = render(a.value, t); // "{{value}}" passes e.g. an MQTT payload through
      if (!a.verify) return ctx.write(iface, a.ga, value, a.dpt);
      return writeVerified(ctx, iface, a.ga, value, a.dpt, a.verify, t, signal);
    },
  },
  read: { run: (a, ctx, t) => ctx.read(ifaceOf(a, ctx, t), a.ga) },
  fade: {
    dry: (a, ctx, t) => `fade ${ifaceOf(a, ctx, t)} ${a.ga} ${a.from === undefined ? "from its current value" : `from ${j(render(a.from, t))}`} to ${j(render(a.to, t))} over ${a.over}`,
    // whole steps, evenly spread; a rule run that is canceled (mode restart, or an abort) stops where it is
    run: async (a, ctx, t, signal) => {
      const iface = ifaceOf(a, ctx, t);
      // an unresolved placeholder renders as "": that is not a 0
      const asNumber = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
      const to = asNumber(render(a.to, t));
      if (!Number.isFinite(to)) throw new Error(`fade ${a.ga}: to is not a number (${j(render(a.to, t))})`);
      let from = a.from === undefined ? undefined : asNumber(render(a.from, t));
      if (from !== undefined && !Number.isFinite(from)) throw new Error(`fade ${a.ga}: from is not a number (${j(render(a.from, t))})`);
      if (from === undefined) {
        const known = ctx.state?.(iface, a.state ?? a.ga);
        if (typeof known !== "number") throw new Error(`fade ${a.ga}: its current value is not known: give from, or state (its status address)`);
        from = known;
      }
      const steps = fadeSteps(from, to, parseDuration(a.over)!, parseDuration(a.every ?? "2s")!);
      const began = Date.now();
      for (const s of steps) {
        const wait = began + s.atMs - Date.now();
        if (wait > 0) await sleep(wait, signal);
        else if (signal?.aborted) throw new Error("canceled");
        await ctx.write(iface, a.ga, s.value, a.dpt);
      }
    },
  },
  log: { run: (a, _ctx, t) => log.info(renderString(a.message, t)) },
  webhook: {
    dry: (a, _ctx, t) => `webhook ${(a.method ?? "POST").toUpperCase()} ${renderString(a.url, t)}`,
    run: async (a, _ctx, t) => {
      const url = renderString(a.url, t);
      const method = (a.method ?? "POST").toUpperCase();
      const body = render(a.body === undefined ? { trigger: t } : a.body, t);
      const headers: Record<string, string> = { "content-type": "application/json" };
      for (const [k, v] of Object.entries(a.headers ?? {})) headers[k.toLowerCase()] = renderString(v, t);
      const res = await fetch(url, {
        method,
        headers,
        body: method === "GET" || method === "HEAD" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(parseDuration(a.timeout ?? "10s")!),
      });
      if (!res.ok) throw new Error(`webhook ${method} ${url} -> HTTP ${res.status}`);
    },
  },
  mqtt: {
    dry: (a, _ctx, t) => {
      const p = render(a.payload === undefined ? "{{value}}" : a.payload, t);
      return `mqtt ${renderString(a.topic, t)} ${typeof p === "string" ? p : j(p)}${a.retain ? " (retain)" : ""}`;
    },
    run: (a, ctx, t) => {
      const p = render(a.payload === undefined ? "{{value}}" : a.payload, t);
      const payload = typeof p === "string" ? p : JSON.stringify(p);
      return ctx.publish(renderString(a.topic, t), payload, { retain: a.retain, qos: a.qos });
    },
  },
  call: { run: () => void log.error("a call action reached the engine: scripts are inlined at load") }, // expandScripts() replaces every call
  delay: {
    run: (a, _ctx, t, signal) => {
      const text = String(render(a.for, t)); // "{{count}}m": the length comes from the trigger
      const ms = parseDuration(text);
      if (ms === null) throw new Error(`delay: for ${j(text)} is not a duration like "5m"`);
      return sleep(ms, signal);
    },
  },
  repeat: {
    // e.g. blink a lamp: then [on, delay, off], every 500ms; a dry run reports the first round
    run: async (a, ctx, t, signal) => {
      const texts: string[] = [];
      for (let i = 0; i < a.times; i++) {
        if (i > 0 && a.every) await sleep(parseDuration(a.every)!, signal);
        for (const x of a.then) {
          if (signal?.aborted) throw new Error("canceled");
          const r = await runAction(x, ctx, t, signal);
          if (i === 0 && typeof r === "string") texts.push(r.replace(/^dry run: /, ""));
        }
      }
      return texts.length ? `dry run: repeat ${a.times}x: ${texts.join("; ")}` : undefined;
    },
  },
  escalate: {
    // e.g. door open: chime after 30s, a spoken warning after 2m, a push after 10m; the door closing ends it
    dry: (a, ctx, t) =>
      `escalate: ${a.steps
        .map((s) => `after ${s.after}: ${s.then.map((x) => dryRunText(x, ctx, t)).filter(Boolean).join(", ") || "(nothing that changes)"}`)
        .join("; ")}${a.while ? " (while its condition holds)" : ""}`,
    run: async (a, ctx, t, signal) => {
      const start = Date.now();
      const failed: string[] = [];
      const stopped = () => {
        const why = a.while ? ctx.holds?.(a.while) : null;
        return why ? `escalate stopped: ${why}` : undefined;
      };
      for (const s of a.steps) {
        const at = start + parseDuration(s.after)!;
        // wait in slices: the ladder ends within a few seconds of the condition going away, not at the next rung
        for (let left = at - Date.now(); left > 0; left = at - Date.now()) {
          await sleep(Math.min(left, ESCALATE_CHECK_MS), signal);
          const why = stopped();
          if (why) return why;
        }
        const why = stopped();
        if (why) return why;
        for (const x of s.then) {
          if (signal?.aborted) throw new Error("canceled");
          try {
            await runAction(x, ctx, t, signal);
          } catch (e) {
            if (signal?.aborted) throw e;
            failed.push(`${x.action}: ${(e as Error).message}`); // a rung that fails must not stop the next one
            log.error(`escalate (after ${s.after}) action ${x.action} failed: ${(e as Error).message}`);
          }
        }
      }
      if (failed.length) throw new Error(`escalate: ${failed.length} action(s) failed: ${failed.join("; ")}`);
    },
  },
  tcp: {
    dry: (a, _ctx, t) => `tcp ${a.host} ${showPayload(a, (s) => renderString(s, t))}${a.expect !== undefined ? ` (expect ${j(a.expect)})` : ""}`,
    run: (a, ctx, t) => {
      if (!ctx.socket) throw new Error("tcp is not available here");
      return ctx.socket("tcp", a.host, payloadBytes(a, (s) => renderString(s, t)), { expect: a.expect === undefined ? undefined : renderString(a.expect, t), timeoutMs: parseDuration(a.timeout ?? "3s")! });
    },
  },
  udp: {
    dry: (a, _ctx, t) => `udp ${a.host} ${showPayload(a, (s) => renderString(s, t))}`,
    run: (a, ctx, t) => {
      if (!ctx.socket) throw new Error("udp is not available here");
      return ctx.socket("udp", a.host, payloadBytes(a, (s) => renderString(s, t)), { timeoutMs: parseDuration(a.timeout ?? "3s")! });
    },
  },
  wol: { dry: (a, _ctx, t) => `wol ${renderString(a.mac, t)}`, run: (a, _ctx, t) => sendWol(renderString(a.mac, t), a.address, a.port) },
  modbus: {
    dry: (a, _ctx, t) =>
      `modbus ${renderString(a.host, t)} unit ${a.unit ?? 1} ${a.sunspec !== undefined ? `sunspec ${a.sunspec}` : `${a.kind ?? "holding"} ${a.register}`} = ${j(render(a.value, t))}${a.verify ? " (verify)" : ""}`,
    run: (a, ctx, t, signal) => writeModbus(a, ctx, t, signal),
  },
  wled: { dry: (a, _ctx, t) => `wled ${renderString(a.host, t)} ${j(wledState(a, t))}`, run: (a, _ctx, t) => sendWled(renderString(a.host, t), wledState(a, t), a.timeout) },
  hue: {
    dry: (a, _ctx, t) => {
      const { key: _key, action: _a, bridge, ...rest } = a;
      return `hue ${bridge} ${j(render(rest, t))}`;
    },
    run: (a, _ctx, t) => sendHue(a, t),
  },
  ocpp: {
    dry: (a, _ctx, t) => `ocpp ${ocppText(ocppCommand(a, t))}`,
    run: async (a, ctx, t) => {
      if (!ctx.ocpp) throw new Error("ocpp not configured");
      const res = await ctx.ocpp(ocppCommand(a, t));
      log.info(`ocpp: ${res}`);
    },
  },
  rule: {
    dry: (a, _ctx, t) => `rule "${a.rule}" ${truthy(render(a.enabled, t)) ? "resume" : "pause"}`,
    run: (a, ctx, t) => {
      if (!ctx.setRuleEnabled) throw new Error("rule action not available here");
      return ctx.setRuleEnabled(a.rule, truthy(render(a.enabled, t)));
    },
  },
  email: {
    dry: (a, _ctx, t) => {
      const to = render(a.to, t);
      return `email${a.account ? ` via ${a.account}` : ""} to ${(Array.isArray(to) ? to : [to]).join(", ")}: ${renderString(a.subject, t)}${a.attach ? ` + snapshot ${a.attach}` : ""}`;
    },
    run: async (a, ctx, t) => {
      if (!ctx.sendMail) throw new Error("mail not configured");
      const to = recipients(render(a.to, t));
      const pic = a.attach ? await picture(ctx, a.attach, t) : undefined;
      await ctx.sendMail(a.account, { to, subject: renderString(a.subject, t), text: renderString(a.body ?? "", t) + (pic?.failed ? `\n\n(no snapshot: ${pic.failed})` : ""), ...(pic?.image && { attachments: [pic.image] }) });
      return pic?.failed ? `email sent without the snapshot: ${pic.failed}` : undefined;
    },
  },
  set: {
    dry: (a, _ctx, t) => `set ${a.variable} = ${j(render(a.value, t))}`,
    run: (a, ctx, t) => {
      if (!ctx.setVariable) throw new Error("variables not configured");
      return ctx.setVariable(a.variable, render(a.value, t));
    },
  },
  notify: {
    dry: (a, _ctx, t) => {
      const m = notifyText(a, t);
      const steps = a.ack?.escalate?.length ?? 0;
      return `notify ${m.to.join(", ")}: ${j(m.title ? `${m.title}: ${m.message}` : m.message)}${a.attach ? ` + snapshot ${a.attach}` : ""}${a.ack ? ` (ack within ${a.ack.within}${steps ? `, ${steps} escalation step(s)` : ""})` : ""}`;
    },
    run: async (a, ctx, t, signal) => {
      if (!ctx.notify) throw new Error("notify not configured");
      const m = notifyText(a, t);
      const pic = a.attach ? await picture(ctx, a.attach, t) : undefined;
      if (pic?.failed) m.message += `\n(no snapshot: ${pic.failed})`;
      const r = await ctx.notify({ ...m, ...(pic?.image && { image: pic.image }) }, a.ack, ctx.rule ?? "", signal);
      return pic?.failed ? `notify sent without the snapshot: ${pic.failed}` : r;
    },
  },
  serviced: {
    dry: (a) => `serviced ${a.item}`,
    run: (a, ctx) => {
      if (!ctx.serviced) throw new Error("maintenance not configured");
      ctx.serviced(a.item);
    },
  },
  ack: {
    dry: (a) => `ack alert of rule "${a.rule}"`,
    run: (a, ctx) => {
      if (!ctx.acknowledge) throw new Error("notify not configured");
      if (!ctx.acknowledge(a.rule, ctx.rule ?? "rule")) log.info(`ack: no open alert of rule "${a.rule}"`);
    },
  },
  say: {
    dry: (a, _ctx, t) => {
      const s = say(a, t);
      return `say ${s.speakers.join(", ")}${s.opts.volume !== undefined ? ` at ${s.opts.volume} %` : ""}: ${j(s.text)}`;
    },
    run: (a, ctx, t, signal) => {
      if (!ctx.say) throw new Error("speech not configured");
      const s = say(a, t);
      return ctx.say(s.speakers, s.text, s.opts, signal);
    },
  },
  sound: {
    dry: (a, _ctx, t) => {
      const s = sound(a, t);
      return `sound ${s.speakers.join(", ")}: ${s.spec.sound ?? s.spec.file ?? s.spec.url}${s.opts.volume !== undefined ? ` at ${s.opts.volume} %` : ""}`;
    },
    run: (a, ctx, t, signal) => {
      if (!ctx.sound) throw new Error("speech not configured");
      const s = sound(a, t);
      return ctx.sound(s.speakers, s.spec, s.opts, signal);
    },
  },
};

/** Every action type, for tests and tools. */
export const ACTION_TYPES = Object.keys(ACTIONS) as Action["action"][];
