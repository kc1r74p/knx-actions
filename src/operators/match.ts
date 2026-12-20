// Pure matching: does a telegram / message / polled value match a trigger? Edge detection for polls.

import { severityRank, type Warning } from "../feeds/warnings";
import {
  isRate,
  parseDuration,
  type MqttTrigger,
  type NetworkTrigger,
  type SeenCondition,
  type PollTrigger,
  type TelegramEvent,
  type TelegramTrigger,
  type WeatherTrigger,
} from "../core/config";
import { lookup } from "../core/template";
import type { KnxTelegram, MqttMessage, NetworkEvent } from "../core/events";

/** MQTT topic filter match with + (one level) and # (rest). */
export function topicMatches(filter: string, topic: string): boolean {
  const f = filter.split("/");
  const t = topic.split("/");
  for (let i = 0; i < f.length; i++) {
    if (f[i] === "#") return true;
    if (i >= t.length) return false;
    if (f[i] !== "+" && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

/** JSON if it parses ("true", "21.5", '{"a":1}'), else the plain string. */
export function parsePayload(buf: Buffer | string): unknown {
  const s = buf.toString();
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

export const hhmm = (d: Date) =>
  `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

/** Identity of an if.seen entry (what the engine records the last time for). */
export const seenKey = (s: SeenCondition) => JSON.stringify([s.ga ?? null, s.interface ?? null, s.topic ?? null, s.path ?? null, s.value ?? null]);

/** Does this telegram / MQTT message count for an if.seen entry? */
export function seenMatches(s: SeenCondition, ev: { telegram?: KnxTelegram; mqtt?: MqttMessage }): boolean {
  if (s.ga !== undefined) {
    const t = ev.telegram;
    return !!t && telegramSource({ event: ["write", "response"], interface: s.interface, ga: s.ga }, t) && (s.value === undefined || Bun.deepEquals(s.value, t.value));
  }
  const m = ev.mqtt;
  if (!m || s.topic === undefined || !topicMatches(s.topic, m.topic)) return false;
  const v = s.path === undefined ? m.value : lookup(m.value, s.path);
  return v !== undefined && (s.value === undefined || Bun.deepEquals(s.value, v));
}

/** Same event type, interface and GA (value not checked). */
export function telegramSource(t: { event?: TelegramEvent | TelegramEvent[]; interface?: string; ga?: string; gas?: string[] }, msg: KnxTelegram): boolean {
  const events = [t.event ?? "write"].flat();
  if (!events.includes(msg.event)) return false;
  if (t.interface && t.interface !== msg.interface) return false;
  if (t.ga && t.ga !== msg.ga) return false;
  if (t.gas && !t.gas.includes(msg.ga)) return false; // any of a group
  return true;
}

export function matchesTelegram(t: TelegramTrigger, msg: KnxTelegram): boolean {
  return telegramSource(t, msg) && matchesValue(t, msg.value);
}

/** The value an MQTT trigger looks at (the path field, or the whole payload); undefined if it doesn't apply. */
export function mqttValue(t: MqttTrigger, msg: MqttMessage): unknown {
  if (!topicMatches(t.topic, msg.topic)) return undefined;
  return t.path === undefined ? msg.value : lookup(msg.value, t.path); // e.g. Zigbee2MQTT {"action":"single"} with path "action"
}

export function matchesMqtt(t: MqttTrigger, msg: MqttMessage): boolean {
  const v = mqttValue(t, msg);
  return v !== undefined && matchesValue(t, v);
}

export function matchesValue(t: { value?: unknown; above?: number; below?: number }, v: unknown): boolean {
  if (t.value !== undefined && !Bun.deepEquals(t.value, v)) return false;
  if (t.above !== undefined && !(typeof v === "number" && v > t.above)) return false;
  if (t.below !== undefined && !(typeof v === "number" && v < t.below)) return false;
  return true;
}

/** Warnings matching a trigger / if.warning filter (default severity: moderate). */
export function matchingWarnings(list: Warning[], f: { severity?: string; match?: string; source?: string }): Warning[] {
  const min = severityRank(f.severity ?? "moderate");
  const text = f.match?.toLowerCase();
  return list.filter(
    (w) => severityRank(w.severity) >= min && (!f.source || w.source === f.source) && (!text || `${w.event} ${w.headline}`.toLowerCase().includes(text)),
  );
}


/** Per poll trigger: what the previous poll saw. */
export interface PollState {
  known: boolean; // false until the first successful poll (the baseline)
  matched: boolean;
  value?: unknown;
  since?: number; // with `for`: when the value entered the range (epoch ms)
  done?: boolean; // with `for`: already fired (or was in range at the baseline) in this stretch
}

export const pollValue = (t: PollTrigger | WeatherTrigger, polled: unknown) => (t.type === "http" && t.path !== undefined ? lookup(polled, t.path) : polled);

/**
 * Edge detection for polled values. With value/above/below: fire when the value starts matching, or
 * with `for`, once it has matched that long. Without: fire whenever it changes. The first poll never
 * fires, it only sets the baseline. With `increase` every new value is handed on (the engine counts).
 */
export function pollStep(t: PollTrigger | WeatherTrigger, prev: PollState, polled: unknown, now = Date.now()): { fire: boolean; state: PollState } {
  const v = pollValue(t, polled);
  if (v === undefined) return { fire: false, state: prev }; // field missing in this response: skip it
  if (t.increase !== undefined || isRate(t)) return { fire: !prev.known || !Bun.deepEquals(prev.value, v), state: { known: true, matched: true, value: v } };
  const hasCond = t.value !== undefined || t.above !== undefined || t.below !== undefined;
  const matched = !hasCond || matchesValue(t, v);
  if (!prev.known) return { fire: false, state: { known: true, matched, value: v, done: matched } };
  if (t.for !== undefined) {
    if (!matched) return { fire: false, state: { known: true, matched: false, value: v } };
    const since = prev.matched ? prev.since : now;
    const fire = !(prev.matched && prev.done) && since !== undefined && now - since >= parseDuration(t.for)!;
    return { fire, state: { known: true, matched: true, value: v, since, done: fire || (prev.matched && !!prev.done) } };
  }
  const fire = hasCond ? matched && !prev.matched : !Bun.deepEquals(prev.value, v);
  return { fire, state: { known: true, matched, value: v } };
}

/** 3_900_000 -> "1h5m" (minutes; "42s" below a minute). */
export function fmtDuration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const m = Math.floor(ms / 60_000);
  const [d, h, min] = [Math.floor(m / 1440), Math.floor((m % 1440) / 60), m % 60];
  return `${d ? `${d}d` : ""}${h ? `${h}h` : ""}${min || (!d && !h) ? `${min}m` : ""}`;
}

/** A text filter: "/regex/flags" or a case-insensitive substring. Invalid regexes throw (validate() catches them first). */
export function textPattern(p: string): (s: string) => boolean {
  const m = /^\/(.+)\/([a-z]*)$/s.exec(p);
  if (m) {
    const re = new RegExp(m[1]!, m[2]!.replace(/[gy]/g, ""));
    return (s) => re.test(s);
  }
  const needle = p.toLowerCase();
  return (s) => s.toLowerCase().includes(needle);
}

/** Why a text filter is invalid, or undefined. */
export function patternError(p: unknown): string | undefined {
  if (typeof p !== "string" || !p.trim()) return "must be text, or a /regex/";
  try {
    textPattern(p);
    return undefined;
  } catch (e) {
    return `is not a valid regex: ${(e as Error).message}`;
  }
}

/** Does a mail match a mail trigger's from/subject/body filters? */
export function mailMatches(m: { from: string; subject: string; body: string }, t: { from?: string; subject?: string; body?: string }): boolean {
  return (["from", "subject", "body"] as const).every((k) => t[k] === undefined || textPattern(t[k]!)(m[k]));
}

/** Hex digits of a MAC or a prefix of one ("A4:CF:12", "a4-cf-12-34"), lower case. */
const macDigits = (m: string) => m.toLowerCase().replace(/[^0-9a-f]/g, "");

/** Why a new-device event doesn't match the network trigger (for the trace), or undefined when it does. */
export function networkMismatch(ev: NetworkEvent, w: NetworkTrigger): string | undefined {
  if (w.router !== undefined && w.router !== ev.router) return `new device on ${ev.router}`;
  const mac = macDigits(ev.mac);
  if (w.ignore?.some((p) => macDigits(p) && mac.startsWith(macDigits(p)))) return `ignored ${ev.mac}`;
  return undefined;
}
