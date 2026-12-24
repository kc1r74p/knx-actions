// Rule engine: matches incoming events against the rules, checks conditions and cooldowns, runs the actions.
// No KNX dependency here (everything goes through ActionContext), so it is testable with fakes.
// This file: what happens on each incoming event. See engine-base.ts and engine-timed.ts for the rest.

import type { GridEvent } from "../monitors/grid";
import type { MonitorEvent } from "../monitors/reachability";
import { parseDistance,type Aircraft } from "../feeds/aircraft";
import type { Quake } from "../feeds/quakes";
import type { Warning } from "../feeds/warnings";
import {
isPollTrigger,isRate,parseDuration,type Rule,type SequenceStep,type WeatherTrigger
} from "./config";
import { topicMatches } from "../operators/match";
import { lookup } from "./template";
import { metrics } from "./metrics";
import type { LimitEvent } from "../monitors/powerlimit";
import type { ApplianceEvent } from "../monitors/appliance";
import type { MaintenanceEvent } from "../monitors/maintenance";
import type { OcppEvent } from "../integrations/ocpp";
import { log } from "./log";
import {
type KnxTelegram,
type MqttMessage,
type PollEvent,type AircraftEvent,type WarningEvent,type SourceEvent,
type VariableEvent,
type WeatherEvent,type RssEvent,
type OnvifEvent,
type MailEvent,
type CallEvent,
type NetworkEvent,
type ZoneEvent,
type SourceKind,
type WebhookEvent,
type NotifyEvent
} from "./events";
import { onvifMatches } from "../integrations/onvif";
import type { MailFollowUp,MailMessage } from "../integrations/imap";
import { callMismatch } from "../integrations/callmonitor";
import { itemMatches,type RssItem } from "../feeds/rss";
import {
hhmm,
mailMatches,
matchesValue,
networkMismatch,
matchingWarnings,
mqttValue,
pollStep,
pollValue,
telegramSource
} from "../operators/match";
import { TimedTriggers } from "./engine-timed";
import { j } from "./engine-base";

/** URL parameters are text: a number where one is compared (`value: 1`, above/below), "true"/"false" for `value: true`. */
function queryValue(raw: string | undefined, want: unknown): unknown {
  if (raw === undefined) return undefined;
  if (typeof want === "boolean" && (raw === "true" || raw === "false")) return raw === "true";
  return typeof want !== "string" && raw.trim() !== "" && Number.isFinite(Number(raw)) ? Number(raw) : raw;
}

export class RuleEngine extends TimedTriggers {
  /** Called for every incoming (non-echoed) telegram. */
  // Matching rules run in parallel: a rule waiting on a verify must not hold up the others.
  async onTelegram(msg: KnxTelegram, now = new Date()) {
    this.see({ telegram: msg }, now); // before the rules: "seen within" includes this telegram
    this.resetBaselines(msg);
    const runs: Promise<void>[] = [];
    const times = this.busTimes.get(msg.interface) ?? [];
    times.push(now.getTime());
    while (times.length && times[0]! < now.getTime() - 60_000) times.shift();
    this.busTimes.set(msg.interface, times);
    for (const { r, ev } of this.busHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const r of this.active()) {
      if (r.when.type === "aggregate" && msg.event !== "read" && r.when.gas.includes(msg.ga) && msg.interface === (r.when.interface ?? this.ctx.defaultInterface)) {
        const ev = this.aggregateStep(r, r.when, msg, now);
        if (ev && this.hit(r, now, ev)) runs.push(this.fire(r, ev));
      }
      if (r.when.type === "sequence") {
        const ev = this.advance(r, r.when, (s) => s.ga !== undefined && telegramSource(s, msg) && matchesValue(s, msg.value), now, msg);
        if (ev && this.hit(r, now, ev)) runs.push(this.fire(r, ev));
      }
      if (r.when.type === "presses" && telegramSource({ interface: r.when.interface, ga: r.when.ga }, msg) && matchesValue({ value: r.when.value }, msg.value))
        this.press(r, r.when.gap, msg);
      if (r.when.type === "silent" && r.when.ga && telegramSource({ event: ["write", "response"], interface: r.when.interface, ga: r.when.ga }, msg)) {
        const run = this.heard(r, now);
        if (run) runs.push(run);
      }
      if (r.when.type !== "telegram" || !telegramSource(r.when, msg)) continue;
      const ev = this.step(r, msg.value, msg, now.getTime());
      if (ev && this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** presses: count, and fire once the address stays quiet for the gap. A reload drops a count in progress. */
  private press(r: Rule, gap: string | undefined, msg: KnxTelegram) {
    const t = this.track(r);
    t.presses = (t.presses ?? 0) + 1;
    clearTimeout(t.timer);
    t.timer = setTimeout(() => {
      const ev = { ...msg, count: t.presses! };
      t.timer = undefined;
      t.presses = undefined;
      if (this.hit(r, new Date(), ev)) void this.fire(r, ev);
    }, parseDuration(gap ?? "1s")!);
  }

  /** Called for every incoming MQTT message on a subscribed topic. */
  async onMqtt(msg: MqttMessage, now = new Date()) {
    this.see({ mqtt: msg }, now);
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type === "sequence") {
        const step = (s: SequenceStep) => {
          if (s.topic === undefined || !topicMatches(s.topic, msg.topic)) return false;
          const v = s.path === undefined ? msg.value : lookup(msg.value, s.path);
          return v !== undefined && matchesValue(s, v);
        };
        const ev = this.advance(r, r.when, step, now, msg);
        if (ev && this.hit(r, now, ev)) runs.push(this.fire(r, ev));
      }
      if (r.when.type === "silent" && r.when.topic && topicMatches(r.when.topic, msg.topic)) {
        const run = this.heard(r, now);
        if (run) runs.push(run);
      }
      if (r.when.type !== "mqtt") continue;
      const v = mqttValue(r.when, msg);
      if (v === undefined) continue;
      const ev = this.step(r, v, msg, now.getTime());
      if (ev && this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** Called with every fresh set of weather values: weather triggers fire on edges like poll triggers. */
  onWeather(values: Record<string, number>, now = new Date()) {
    return this.onValues("weather", values, now);
  }

  /** Called with every fresh set of space values (Kp, ISS): same as weather. */
  onSpace(values: Record<string, number>, now = new Date()) {
    return this.onValues("space", values, now);
  }

  /** New earthquakes (USGS list of the last hour). The first list is the baseline; each new quake fires matching rules. */
  async onQuakes(list: Quake[], now = new Date()) {
    const seen = this.quakesSeen;
    this.quakesSeen = new Set(list.map((q) => q.id));
    if (!seen) return;
    const runs: Promise<void>[] = [];
    for (const q of list) {
      if (seen.has(q.id)) continue;
      for (const r of this.active()) {
        if (r.when.type !== "earthquake") continue;
        const within = r.when.within !== undefined ? parseDistance(r.when.within)! / 1000 : Infinity;
        if (q.magnitude < (r.when.magnitude ?? 0) || q.distance > within) continue;
        if (this.hit(r, now, q)) runs.push(this.fire(r, q));
      }
    }
    await Promise.all(runs);
  }

  /** New items of an RSS/Atom feed (oldest first); each matching item fires the feed's rss rules. */
  async onRss(feed: string, items: RssItem[], now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const item of items)
      for (const r of this.active()) {
        if (r.when.type !== "rss" || r.when.feed !== feed) continue;
        const ev: RssEvent = { kind: "rss", feed, ...item };
        if (!itemMatches(item, r.when.match)) {
          this.note(r, `no match: ${item.title}`, ev);
          continue;
        }
        if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
      }
    await Promise.all(runs);
  }

  /** An incoming webhook call (POST /hooks/<hook>): fires the hook's rules, or those whose path value matches. */
  async onWebhook(hook: string, body: unknown, query: Record<string, string>, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      const w = r.when;
      if (w.type !== "webhook" || w.hook !== hook) continue;
      const field = w.query ?? w.path;
      let v = w.query ? queryValue(query[w.query], w.value) : w.path ? lookup(body, w.path) : body;
      // a form body is all text ("windgustmph=35.2"): above / below read numeric text as a number
      if (typeof v === "string" && (w.above !== undefined || w.below !== undefined) && /^\s*-?\d+(\.\d+)?\s*$/.test(v)) v = Number(v);
      const ev: WebhookEvent = { kind: "webhook", hook, body, query, ...(field && { value: v }) };
      if ((w.value !== undefined || w.above !== undefined || w.below !== undefined) && !matchesValue(w, v)) {
        this.note(r, `${w.query ? `query ${w.query}` : (w.path ?? "body")} is ${j(v)}`, ev);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /**
   * A new mail (MailFeed): fires the mail rules of its account and mailbox whose from/subject/body filters match.
   * Returns at once what the fired rules want done with the message (markSeen, moveTo; nothing in a dry run) and
   * `done` for their actions.
   */
  onMail(m: MailMessage, now = new Date()): MailFollowUp & { done: Promise<void> } {
    const runs: Promise<void>[] = [];
    const next: MailFollowUp = {};
    const { body: _body, ...rest } = m;
    const ev: MailEvent = { kind: "mail", ...rest };
    for (const r of this.active()) {
      const w = r.when;
      if (w.type !== "mail" || (w.account !== undefined && w.account !== m.account)) continue;
      if ((!w.mailbox || w.mailbox.toUpperCase() === "INBOX" ? "INBOX" : w.mailbox) !== m.mailbox) continue;
      if (!mailMatches(m, w)) {
        this.note(r, `no match: ${m.subject}`, ev);
        continue;
      }
      if (!this.hit(r, now, ev)) continue;
      runs.push(this.fire(r, ev));
      if (w.markSeen) next.seen = true;
      next.moveTo ??= w.moveTo;
    }
    if (runs.length) metrics.mailMatched.inc({ account: m.account });
    if (this.ctx.dryRun && (next.seen || next.moveTo)) {
      log.info(`dry run: mail ${m.account} ${m.mailbox} ${m.uid}:${next.seen ? " mark seen" : ""}${next.moveTo ? ` move to ${next.moveTo}` : ""}`);
      return { done: Promise.all(runs).then(() => {}) };
    }
    return { ...next, done: Promise.all(runs).then(() => {}) };
  }

  /** An ONVIF event edge (OnvifFeed): fires the camera's onvif rules whose detect/topic/source and event match. */
  async onOnvif(ev: OnvifEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      const w = r.when;
      if (w.type !== "onvif" || w.camera !== ev.camera) continue;
      if (!onvifMatches(ev, w)) continue; // other topics of the same camera: not worth a trace line each
      if ((w.event ?? "start") !== ev.event) {
        this.note(r, `${ev.topic} ${ev.event}`, ev);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /**
   * OwnTracks: a person entered or left a zone (zone rules), or a new fix (event move: distance rules fire on
   * entering their range, per person; the first fix after a start is the baseline).
   */
  async onZone(ev: ZoneEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      const w = r.when;
      if (w.type !== "zone" || (w.person !== undefined && w.person !== ev.person)) continue;
      if (w.distance !== undefined) {
        if (ev.event !== "move" || ev.distance === undefined) continue;
        const key = `${r.name}\0${ev.person}`;
        const prev = this.distanceStates.get(key) ?? { known: false, matched: false };
        const step = pollStep({ type: "weather", field: "distance", ...w.distance } as WeatherTrigger, prev, ev.distance, now.getTime());
        this.distanceStates.set(key, step.state);
        if (!step.fire) {
          if (!prev.known) this.note(r, `baseline: ${ev.person} ${ev.distance} m from home`, ev);
          continue;
        }
        if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
        continue;
      }
      if (ev.event === "move" || w.zone?.toLowerCase() !== ev.zone.toLowerCase()) continue;
      if ((w.event ?? "enter") !== ev.event) {
        this.note(r, `${ev.person} ${ev.event === "enter" ? "entered" : "left"} ${ev.zone}`, ev);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** A router shows a device nobody listed in presence.people: fires the network rules whose router / ignore filters match. */
  async onNetwork(ev: NetworkEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "network") continue;
      const why = networkMismatch(ev, r.when);
      if (why) {
        this.note(r, why, ev);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** A FRITZ!Box call monitor event: fires the call rules whose event and number filters match. */
  async onCall(ev: CallEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "call") continue;
      const why = callMismatch(ev, r.when);
      if (why) {
        this.note(r, why, ev);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** Active official warnings. start: each new matching warning; end: the last matching one is over. First list = baseline. */
  async onWarnings(list: Warning[], now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "warning") continue;
      const hits = matchingWarnings(list, r.when);
      const st = this.warningRuns.get(r.name);
      this.warningRuns.set(r.name, { ids: new Set(hits.map((w) => w.id)), last: hits[0] ?? st?.last });
      const ev = (w: Warning, event: "start" | "end"): WarningEvent => ({
        event,
        id: w.id,
        warning: w.event,
        severity: w.severity,
        headline: w.headline,
        source: w.source,
        ...(w.onset && { onset: w.onset }),
        ...(w.expires && { expires: w.expires }),
        count: hits.length,
      });
      if (!st) {
        if (hits.length) this.note(r, `baseline: ${hits.length} warning(s) already active (${hits.map((w) => w.event).join(", ")})`);
        continue;
      }
      if ((r.when.event ?? "start") === "start") {
        for (const w of hits) if (!st.ids.has(w.id) && this.hit(r, now, ev(w, "start"))) runs.push(this.fire(r, ev(w, "start")));
      } else if (st.ids.size && !hits.length && st.last) {
        if (this.hit(r, now, ev(st.last, "end"))) runs.push(this.fire(r, ev(st.last, "end")));
      }
    }
    await Promise.all(runs);
  }

  /**
   * The power limit started, ended or changed: its rules fire; start and end cancel each other's running actions
   * (a staged "limit over" sequence stops when the limit comes back).
   */
  async onLimit(ev: LimitEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "limit") continue;
      const want = r.when.event ?? "start";
      if (want !== ev.event) {
        if (ev.event !== "change" && want !== "change") this.cancel(r, `power limit ${ev.event}`);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** A notify alert was acknowledged, escalated or timed out: `notify` rules for that rule (or any) and event fire. */
  async onNotify(ev: NotifyEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      const w = r.when;
      if (w.type !== "notify" || (w.rule !== undefined && w.rule !== ev.rule)) continue;
      if ((w.event ?? "ack") !== ev.event) continue;
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** A maintenance counter became due (or is reminded): the rules of that item, or of any item, fire. */
  async onMaintenance(ev: MaintenanceEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "maintenance" || (r.when.item !== undefined && r.when.item !== ev.item)) continue;
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /**
   * An appliance started, is done or was reset: its rules for that event fire; running actions of the same
   * appliance's other events are canceled (a "not emptied yet" reminder stops once the door opens or a new run starts).
   */
  async onAppliance(ev: ApplianceEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "appliance" || r.when.appliance !== ev.appliance) continue;
      if ((r.when.event ?? "done") !== ev.event) {
        this.cancel(r, `${ev.appliance} ${ev.event}`);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /**
   * A wallbox event (OcppServer): connected / disconnected, a connector status change, a transaction start / stop,
   * meter values. Meter rules with a field fire on edges like poll triggers (per connector; the first value is the
   * baseline), without a field on every MeterValues message.
   */
  async onOcpp(ev: OcppEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    const list = (v: string | string[] | undefined) => (v === undefined ? undefined : Array.isArray(v) ? v : [v]);
    for (const r of this.active()) {
      const w = r.when;
      if (w.type !== "ocpp" || w.charger !== ev.charger || w.event !== ev.event) continue;
      if (w.connector !== undefined && ev.connector !== undefined && w.connector !== ev.connector) continue;
      let fireEv: OcppEvent = ev;
      if (ev.event === "status") {
        const want = list(w.status);
        const from = list(w.from);
        if ((want && !want.includes(ev.status!)) || (from && !from.includes(ev.previous ?? ""))) {
          this.note(r, `connector ${ev.connector}: ${ev.previous ?? "?"} -> ${ev.status}`, ev);
          continue;
        }
      }
      if ((ev.event === "start" || ev.event === "stop") && w.idTag !== undefined && w.idTag !== ev.idTag) {
        this.note(r, `idTag ${ev.idTag}`, ev);
        continue;
      }
      if (ev.event === "meter" && w.field) {
        const v = ev[w.field];
        if (v === undefined) continue;
        const key = `${r.name}#${ev.connector ?? 0}`;
        const prev = this.ocppStates.get(key) ?? { known: false, matched: false };
        const step = pollStep(w as unknown as WeatherTrigger, prev, v, now.getTime());
        this.ocppStates.set(key, step.state);
        fireEv = { ...ev, field: w.field, value: v };
        if (!step.fire) {
          if (!prev.known) this.note(r, `baseline ${w.field} ${v}`, fireEv);
          continue;
        }
      }
      if (this.hit(r, now, fireEv)) runs.push(this.fire(r, fireEv));
    }
    await Promise.all(runs);
  }

  /** A variable changed (set action): its rules fire. */
  async onVariable(name: string, value: unknown, previous?: unknown, now = new Date()) {
    const runs: Promise<void>[] = [];
    const ev: VariableEvent = { kind: "variable", name, value, ...(previous !== undefined && { previous }) };
    for (const r of this.active()) {
      if (r.when.type !== "variable" || r.when.name !== name) continue;
      if (r.when.from !== undefined && r.when.from !== previous) {
        this.note(r, `no match: changed from ${j(previous)}, not from ${j(r.when.from)}`, ev);
        continue;
      }
      if (r.when.value !== undefined && r.when.value !== value) continue;
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** Fresh values of a named source (UPS, gauge, stock): its rules fire on edges like poll triggers (first values = baseline); rise/drop on stocks. */
  async onSource(kind: SourceKind, name: string, values: Record<string, unknown>, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      const w = r.when;
      if (w.type !== kind) continue;
      const source = w.type === "ups" ? w.ups : w.type === "water" ? w.gauge : w.type === "stock" ? w.symbol : w.type === "departure" ? w.stop : undefined;
      if (source !== name) continue;
      const field =
        w.type === "ups" ? w.field : w.type === "water" ? (w.field ?? "level") : w.type === "stock" ? (w.field ?? "price") : w.type === "departure" ? (w.field ?? "delay") : "";
      const v = values[field];
      if (v === undefined) continue;
      if (w.type === "stock" && isRate(w)) {
        const fireEv = this.rate(r, w, v, { kind, name, field, value: v, ...extras(kind, values) }, now.getTime());
        if (fireEv && this.hit(r, now, fireEv)) runs.push(this.fire(r, fireEv));
        continue;
      }
      const prev = this.weatherStates.get(r.name) ?? { known: false, matched: false };
      const step = pollStep(w as unknown as WeatherTrigger, prev, v, now.getTime());
      this.weatherStates.set(r.name, step.state);
      const ev: SourceEvent = { ...extras(kind, values), kind, name, field, value: v };
      if (!step.fire) {
        if (!prev.known) this.note(r, `baseline ${j(v)}`, ev);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  private async onValues(kind: "weather" | "space", values: Record<string, number>, now: Date) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== kind) continue;
      const v = values[r.when.field];
      if (v === undefined) continue;
      const prev = this.weatherStates.get(r.name) ?? { known: false, matched: false };
      const step = pollStep(r.when, prev, v, now.getTime());
      this.weatherStates.set(r.name, step.state);
      const ev: WeatherEvent = { field: r.when.field, value: v, ...(kind === "space" && { feed: "space" as const }) };
      if (!step.fire) {
        this.note(r, !prev.known ? `baseline ${v}` : `no fire: ${v}${step.state.matched ? " (in range)" : ""}`, ev);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /**
   * Called by the grid monitor on a state change. Rules for this event fire (after their `for`, if any);
   * rules for the other events lose their pending `for` and their running actions are canceled, so a staged
   * "grid up" sequence never keeps switching loads on after the grid failed again or became unstable.
   */
  async onGrid(ev: GridEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "grid") continue;
      const t = this.track(r);
      if (t.timer && r.when.event !== ev.event) this.note(r, `grid is ${ev.event}: pending for canceled`, ev);
      clearTimeout(t.timer);
      t.timer = undefined;
      if (r.when.event !== ev.event) {
        this.cancel(r, `grid is ${ev.event}`);
        continue;
      }
      if (r.when.from !== undefined && r.when.from !== ev.from) {
        this.note(r, `skipped: grid came up from ${ev.from} (want ${r.when.from})`, ev);
        continue; // e.g. "up after an outage" only
      }
      if (r.when.for === undefined) {
        if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
        continue;
      }
      const wait = r.when.for;
      this.note(r, `waiting ${wait}`, ev);
      t.timer = setTimeout(() => {
        t.timer = undefined;
        log.info(`rule "${r.name}": grid ${ev.event} for ${wait}`);
        if (this.hit(r, new Date(), ev)) void this.fire(r, ev);
      }, parseDuration(wait)!);
    }
    await Promise.all(runs);
  }

  /**
   * Called by the reachability monitors on a state change: rules for this monitor and event fire; running actions
   * of the same monitor's other event are canceled (e.g. a "down" blink sequence once it is back up).
   */
  async onMonitor(ev: MonitorEvent, now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "reachable" || r.when.monitor !== ev.monitor) continue;
      if (r.when.event !== ev.event) {
        this.cancel(r, `${ev.monitor} is ${ev.event}`);
        continue;
      }
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /**
   * Called with every fresh aircraft list (sorted by distance). Per rule: "inside" while any matching aircraft is
   * within the radius (and below the altitude); enter fires when that starts, leave when it ends. The first list
   * after start is the baseline. A leave rule with a larger radius than its enter rule gives hysteresis.
   */
  async onAircraft(list: Aircraft[], now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "aircraft") continue;
      const w = r.when;
      const within = parseDistance(w.within)!;
      const below = w.below !== undefined ? parseDistance(w.below)! : undefined;
      const hex = w.hex?.toLowerCase();
      const callsign = w.callsign?.trim().toUpperCase();
      const hits = list.filter(
        (a) =>
          (!hex || a.hex === hex) &&
          (!callsign || a.flight?.toUpperCase() === callsign) &&
          a.distance <= within &&
          (below === undefined || (a.altitude !== undefined && a.altitude <= below)),
      );
      const near = hits[0];
      const cur: AircraftEvent | undefined = near && {
        event: "enter",
        hex: near.hex,
        ...(near.flight && { flight: near.flight }),
        distance: near.distance,
        ...(near.altitude !== undefined && { altitude: near.altitude }),
        count: hits.length,
      };
      const st = this.aircraftRuns.get(r.name);
      this.aircraftRuns.set(r.name, { inside: !!near, last: cur ?? st?.last });
      if (!st) {
        if (near) this.note(r, `baseline: ${near.hex} already within ${w.within} (fires after it left and came back)`, cur);
        continue;
      }
      if (st.inside === !!near) continue;
      const ev: AircraftEvent = near ? cur! : { ...(st.last ?? { hex: "", distance: 0 }), event: "leave", count: 0 };
      if ((w.event ?? "enter") !== ev.event) continue;
      if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    }
    await Promise.all(runs);
  }

  /** Called by a poller when its (http/modbus) trigger fired for `rule`. */
  async onPoll(rule: Rule, ev: PollEvent, now = new Date()) {
    if (rule.enabled === false || !isPollTrigger(rule.when)) return;
    const w = rule.when;
    // pollStep did the edge/for logic; increase is counted here like for telegrams
    const fireEv =
      w.increase !== undefined
        ? this.count(rule, w.increase, pollValue(w, ev.value), ev)
        : isRate(w)
          ? this.rate(rule, w, pollValue(w, ev.value), ev, now.getTime())
          : ev;
    if (fireEv && this.hit(rule, now, fireEv)) await this.fire(rule, fireEv);
  }
}

/** Minute ticker: calls fn exactly once per wall-clock minute. */
export function startScheduler(fn: (now: Date) => void) {
  let last = hhmm(new Date()); // don't fire for the minute we start in
  return setInterval(() => {
    const now = new Date();
    const cur = hhmm(now);
    if (cur !== last) {
      last = cur;
      fn(now);
    }
  }, 1000);
}

/**
 * Extra placeholders of a source event: stocks carry symbol and currency (`{{symbol}}`, `{{currency}}`);
 * departures carry all their values (`{{line}}`, `{{departs}}`, `{{platform}}`, ...).
 */
function extras(kind: SourceKind, values: Record<string, unknown>): Record<string, unknown> {
  if (kind === "departure") return { ...values };
  if (kind !== "stock") return {};
  return { ...(typeof values.symbol === "string" && { symbol: values.symbol }), ...(typeof values.currency === "string" && { currency: values.currency }) };
}
