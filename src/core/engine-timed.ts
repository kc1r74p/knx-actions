// RuleEngine, part 2: the triggers the minute tick drives, and those that keep their own clock.

import { everyMatches,moonNow,moonPassed,resolveTime,sunMatches,sunPosition } from "../operators/sun";
import {
parseDuration,
parseOffset,type Rule,
type AggregateTrigger,type SequenceStep,
type SequenceTrigger,
type SilentTrigger,type WeatherTrigger
} from "./config";
import { metrics } from "./metrics";
import { bestBlock,slotAt,windowAt,type PriceBlock,type PriceSlot } from "../feeds/prices";
import { matching } from "../feeds/calendar";
import { log } from "./log";
import {
type KnxTelegram,
type MqttMessage,type PriceEvent,type RenewableEvent,
type SunEvent,type SilentEvent,
type BusLoadEvent,
type MoonEvent,
type CalendarEvent,type TriggerEvent,
type AggregateEvent,type AnomalyEvent
} from "./events";
import { isAnomalous } from "../operators/anomaly";
import {
fmtDuration,matchesValue,pollStep
} from "../operators/match";
import { aggregate } from "../operators/aggregate";
import { localDay } from "../feeds/holidays";

import { EngineBase,iso } from "./engine-base";
export class TimedTriggers extends EngineBase {
  /** Called once per minute by the scheduler: schedules and price triggers. */
  async onTick(now = new Date()) {
    const runs: Promise<void>[] = [];
    for (const r of this.scheduleHits(now)) if (this.hit(r, now, "schedule")) runs.push(this.fire(r));
    for (const { r, ev } of this.priceHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const { r, ev } of this.sunHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const { r, ev } of this.silentHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const { r, ev } of this.busHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const { r, ev } of this.moonHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const { r, ev } of this.calendarHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    for (const { r, ev } of this.anomalyHits(now)) if (this.hit(r, now, ev)) runs.push(this.fire(r, ev));
    await Promise.all(runs);
  }

  /**
   * Anomaly rules, every minute: unusual = far from the learned usual value of this hour (operators/anomaly.ts).
   * start once it lasted `for`, end when it is back to normal after a start. The first check is the baseline
   * (unusual already: fires after it was normal again); while an hour is still learning nothing is unusual.
   */
  protected anomalyHits(now: Date): { r: Rule; ev: AnomalyEvent }[] {
    const out: { r: Rule; ev: AnomalyEvent }[] = [];
    const t = now.getTime();
    for (const r of this.active()) {
      if (r.when.type !== "anomaly") continue;
      const w = r.when;
      const rd = this.ctx.anomaly?.(w, now);
      if (!rd) continue; // nothing recorded lately: keep the state
      const inside = isAnomalous(w, rd);
      let st = this.anomalyRuns.get(r.name);
      const ev = (event: "start" | "end"): AnomalyEvent => ({
        kind: "anomaly",
        event,
        source: (["ga", "weather", "space", "ups", "water", "stock", "poll"] as const).filter((k) => w[k] !== undefined).map((k) => `${k} ${w[k]}${w.field ? ` ${w.field}` : ""}`)[0]!,
        value: rd.value,
        expected: rd.expected,
        deviation: rd.deviation,
        ...(rd.sigmas !== undefined && { sigmas: rd.sigmas }),
        days: rd.days,
      });
      if (!st) {
        const now1 = inside && w.immediate; // unusual at the first check and asked to fire anyway
        this.anomalyRuns.set(r.name, { inside, ...(inside && { since: t, done: !now1, started: false }), armed: rd.armed });
        if (!rd.armed) this.note(r, `learning: ${rd.days} day(s) of data for this hour`, ev("start"));
        else if (inside && !now1) this.note(r, "baseline: unusual already (fires after it was normal again)", ev("start"));
        if (!now1) continue;
        st = this.anomalyRuns.get(r.name)!;
      }
      if (rd.armed !== st.armed) this.note(r, rd.armed ? `armed: learned ${rd.days} days for this hour` : `learning: ${rd.days} day(s) of data for this hour`, ev("start"));
      st.armed = rd.armed;
      if (inside) {
        if (!st.inside) Object.assign(st, { inside: true, since: t, done: false, started: false });
        if (st.done || t - st.since! < (w.for ? parseDuration(w.for)! : 0)) continue;
        st.done = st.started = true;
        log.info(`rule "${r.name}": anomaly, ${rd.value} against usual ${rd.expected}`);
        if (!this.shadow) metrics.anomalies.inc({ rule: r.name });
        if ((w.event ?? "start") === "start") out.push({ r, ev: ev("start") });
        else this.note(r, `anomaly started (${rd.value}, usual ${rd.expected}): fires when it ends`, ev("start"));
      } else if (st.inside) {
        const started = st.started;
        Object.assign(st, { inside: false, since: undefined, done: false, started: false });
        if (started && w.event === "end") out.push({ r, ev: ev("end") });
      }
    }
    return out;
  }

  /** Calendar rules: occurrences whose start (or end) + offset falls in this minute. */
  protected calendarHits(now: Date): { r: Rule; ev: CalendarEvent }[] {
    const minute = Math.floor(now.getTime() / 60_000);
    const out: { r: Rule; ev: CalendarEvent }[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "calendar") continue;
      const w = r.when;
      const event = w.event ?? "start";
      const shift = w.offset ? parseOffset(w.offset)! : 0;
      for (const o of matching(this.ctx.calendar?.(w.calendar) ?? [], w.match)) {
        if (Math.floor(((event === "start" ? o.start : o.end) + shift) / 60_000) !== minute) continue;
        out.push({
          r,
          ev: { kind: "calendar", calendar: w.calendar, event, summary: o.summary, start: iso(o.start), end: iso(o.end), allDay: o.allDay, ...(o.location && { location: o.location }) },
        });
      }
    }
    return out;
  }

  /**
   * Schedule rules due this minute, at most once per local day. Daylight saving time: a time in the hour the clock
   * skips runs at the first minute after the jump; in the hour it repeats, it runs the first time only.
   */
  protected scheduleHits(now: Date): Rule[] {
    const day = localDay(now);
    const cur = now.getHours() * 60 + now.getMinutes();
    const prev = this.lastTick?.day === day ? this.lastTick.minute : undefined;
    this.lastTick = { day, minute: cur };
    // a jump forward of up to an hour within the same day (spring DST); longer gaps (suspend) are not caught up
    const skipped = prev !== undefined && cur - prev > 1 && cur - prev <= 61;
    const out: Rule[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "schedule") continue;
      if (r.when.every !== undefined) {
        if (everyMatches(Math.round(parseDuration(r.when.every)! / 60_000), cur)) out.push(r); // no catch-up after a clock jump
        continue;
      }
      if (this.scheduledOn.get(r.name) === day || r.when.at === undefined) continue;
      const at = resolveTime(r.when.at, now, this.location);
      if (at === null || !(at === cur || (skipped && at > prev! && at < cur))) continue;
      this.scheduledOn.set(r.name, day);
      if (at !== cur) this.note(r, `${r.when.at} was skipped by the clock change: running now`);
      out.push(r);
    }
    return out;
  }

  /** Moon rules whose phase was passed since the last tick (the first tick is the baseline). */
  protected moonHits(now: Date): { r: Rule; ev: MoonEvent }[] {
    const m = moonNow(now);
    const before = this.moonPhase;
    this.moonPhase = m.phase;
    if (before === undefined) return [];
    return this.active().flatMap((r) =>
      r.when.type === "moon" && moonPassed(r.when.phase, before, m.phase) ? [{ r, ev: { kind: "moon" as const, phase: r.when.phase, illumination: m.illumination } }] : [],
    );
  }

  /**
   * Sequence: an event that matches the next step moves on (the first step starts the clock); one that matches the
   * first step starts over. Other events are ignored. All steps within `within` of the first: fire with the last
   * event (+ {{took}}), then start over.
   */
  protected advance(r: Rule, w: SequenceTrigger, matches: (s: SequenceStep) => boolean, now: Date, ev: KnxTelegram | MqttMessage): TriggerEvent | null {
    const t = now.getTime();
    let st = this.seqs.get(r.name) ?? { next: 0, start: t };
    if (st.next > 0 && t - st.start > parseDuration(w.within)!) {
      this.note(r, `sequence timed out after step ${st.next} of ${w.steps.length}`, ev);
      st = { next: 0, start: t };
    }
    if (matches(w.steps[st.next]!)) st = { next: st.next + 1, start: st.next === 0 ? t : st.start };
    else if (st.next > 0 && matches(w.steps[0]!)) st = { next: 1, start: t };
    else return null;
    if (st.next < w.steps.length) {
      this.seqs.set(r.name, st);
      this.note(r, `sequence step ${st.next} of ${w.steps.length}`, ev);
      return null;
    }
    this.seqs.delete(r.name);
    return { ...ev, took: `${((t - st.start) / 1000).toFixed(1)}s` } as TriggerEvent;
  }

  /** Busload rules whose rate crossed the limit (checked on each telegram and each minute). */
  protected busHits(now: Date): { r: Rule; ev: BusLoadEvent }[] {
    const t = now.getTime();
    const out: { r: Rule; ev: BusLoadEvent }[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "busload") continue;
      const iface = r.when.interface ?? this.ctx.defaultInterface;
      const win = parseDuration(r.when.window ?? "10s")!;
      const n = (this.busTimes.get(iface) ?? []).filter((x) => x > t - win).length;
      const rate = Math.round((n / (win / 1000)) * 10) / 10;
      const high = rate > r.when.above;
      if (high === (this.busHigh.get(r.name) ?? false)) continue;
      this.busHigh.set(r.name, high);
      const ev: BusLoadEvent = { kind: "busload", event: high ? "start" : "end", interface: iface, rate };
      if (high) log.warn(`bus load on ${iface}: ${rate} telegrams/s (rule "${r.name}")`);
      if ((r.when.event ?? "start") === ev.event) out.push({ r, ev });
    }
    return out;
  }

  /** Aggregate trigger: recompute with the new value (others from the last known state), then edges like a poll. */
  protected aggregateStep(r: Rule, w: AggregateTrigger, msg: KnxTelegram, now: Date): AggregateEvent | null {
    const iface = w.interface ?? this.ctx.defaultInterface;
    const res = aggregate(w, (ga) => (ga === msg.ga ? msg.value : this.ctx.state?.(iface, ga)));
    if (res.value === undefined) return null;
    const prev = this.weatherStates.get(r.name) ?? { known: false, matched: false };
    const step = pollStep(w as unknown as WeatherTrigger, prev, res.value, now.getTime());
    this.weatherStates.set(r.name, step.state);
    const ev: AggregateEvent = { kind: "aggregate", fn: w.fn, value: res.value, known: res.known, source: msg.ga };
    if (step.fire) return ev;
    this.note(r, !prev.known ? `baseline ${w.fn} ${res.value}` : `no fire: ${w.fn} ${res.value}${step.state.matched ? " (in range)" : ""}`, ev);
    return null;
  }

  /** A silent rule's source sent something: remember when; a source that was silent is back. */
  protected heard(r: Rule, now: Date): Promise<void> | undefined {
    const w = r.when as SilentTrigger;
    const last = this.heardAt.get(r.name) ?? now.getTime();
    this.heardAt.set(r.name, now.getTime());
    if (!this.silentNow.delete(r.name)) return;
    const ev: SilentEvent = { kind: "silent", event: "back", source: (w.ga ?? w.topic)!, since: iso(last), silentFor: fmtDuration(now.getTime() - last) };
    log.info(`rule "${r.name}": ${ev.source} is back after ${ev.silentFor}`);
    if ((w.event ?? "silent") !== "back") return void this.note(r, `${ev.source} back after ${ev.silentFor}`, ev);
    if (this.hit(r, now, ev)) return this.fire(r, ev);
  }

  /** Silent rules whose source has been quiet for `after` (once per silence). Watching starts at the first tick. */
  protected silentHits(now: Date): { r: Rule; ev: SilentEvent }[] {
    const t = now.getTime();
    const out: { r: Rule; ev: SilentEvent }[] = [];
    for (const r of this.active()) {
      if (r.when.type !== "silent") continue;
      const last = this.heardAt.get(r.name);
      if (last === undefined) {
        this.heardAt.set(r.name, t);
        continue;
      }
      if (this.silentNow.has(r.name) || t - last < parseDuration(r.when.after)!) continue;
      this.silentNow.add(r.name);
      const ev: SilentEvent = { kind: "silent", event: "silent", source: (r.when.ga ?? r.when.topic)!, since: iso(last), silentFor: fmtDuration(t - last) };
      log.warn(`rule "${r.name}": nothing from ${ev.source} for ${ev.silentFor}`);
      if ((r.when.event ?? "silent") === "silent") out.push({ r, ev });
      else this.note(r, `${ev.source} silent for ${ev.silentFor}`, ev);
    }
    return out;
  }

  /**
   * Price rules that are due this minute. Blocks: picked from the known prices of the current window occurrence and
   * fixed once they start (so prices arriving later can't fire a second block); start fires on the first tick inside
   * the block (also right after a restart), end on the first tick after it. below/above: on a slot's first minute,
   * when the range is entered (start) or left (end).
   */
  protected priceHits(now: Date): { r: Rule; ev: PriceEvent | RenewableEvent }[] {
    const t = now.getTime();
    const out: { r: Rule; ev: PriceEvent | RenewableEvent }[] = [];
    const sources: Record<"price" | "renewable", PriceSlot[] | undefined> = { price: this.ctx.prices?.(), renewable: this.ctx.renewables?.() };
    for (const r of this.active()) {
      if (r.when.type !== "price" && r.when.type !== "renewable") continue;
      const slots = sources[r.when.type];
      if (!slots?.length) continue;
      const key = r.when.type === "price" ? "price" : "share";
      const mk = (value: number, start: number, end: number, event: "start" | "end") => ({ [key]: value, start: iso(start), end: iso(end), event }) as unknown as PriceEvent | RenewableEvent;
      const blockEv = (b: PriceBlock, event: "start" | "end") => mk(b.average, b.start, b.end, event);
      const w = r.when;
      const event = w.event ?? "start";
      // greenest = the block with the highest share
      const [mode, dur] =
        w.type === "price"
          ? w.cheapest !== undefined ? (["cheapest", w.cheapest] as const) : w.expensive !== undefined ? (["expensive", w.expensive] as const) : [undefined, undefined]
          : w.greenest !== undefined ? (["expensive", w.greenest] as const) : [undefined, undefined];
      if (!mode) {
        const slot = slotAt(slots, t);
        if (!slot || t - slot.start >= 60_000) continue;
        const prev = slotAt(slots, slot.start - 1);
        const inNow = matchesValue(w, slot.price);
        const inBefore = prev !== undefined && matchesValue(w, prev.price);
        if (event === "start" ? inNow && !inBefore : !inNow && inBefore)
          out.push({ r, ev: mk(slot.price, slot.start, slot.end, event) });
        continue;
      }
      let st = this.priceRuns.get(r.name);
      if (!st) this.priceRuns.set(r.name, (st = {}));
      if (st.block && st.started && !st.ended && t >= st.block.end) {
        st.ended = true;
        if (event === "end") out.push({ r, ev: blockEv(st.block, "end") });
      }
      const win = windowAt(now, w.within, this.location);
      if (!win) continue;
      if (st.window !== win.from) this.priceRuns.set(r.name, (st = { window: win.from }));
      if (st.started) continue;
      const b = bestBlock(slots, win.from, win.to, parseDuration(dur!)!, mode);
      if (!b || t < b.start || t >= b.end) continue;
      Object.assign(st, { block: b, started: true });
      const what = w.type === "price" ? mode : "greenest";
      log.info(`rule "${r.name}": ${what} ${dur} ${iso(b.start)} - ${iso(b.end)}, average ${b.average}`);
      if (event === "start") out.push({ r, ev: blockEv(b, "start") });
      else this.note(r, `${what} block started (average ${b.average}): fires at its end ${iso(b.end)}`);
    }
    return out;
  }

  /** Sun triggers: inside while the position matches; enter/leave on a change. The first tick is the baseline. */
  protected sunHits(now: Date): { r: Rule; ev: SunEvent }[] {
    if (!this.location) return [];
    const out: { r: Rule; ev: SunEvent }[] = [];
    let pos: { azimuth: number; elevation: number } | undefined;
    for (const r of this.active()) {
      if (r.when.type !== "sun") continue;
      pos ??= sunPosition(now, this.location);
      const inside = sunMatches(r.when, pos);
      const before = this.sunInside.get(r.name);
      this.sunInside.set(r.name, inside);
      const ev: SunEvent = { event: inside ? "enter" : "leave", ...pos };
      if (before === undefined) {
        if (inside) this.note(r, "baseline: sun already in range (fires after it left and came back)", ev);
        continue;
      }
      if (before !== inside && ev.event === (r.when.event ?? "enter")) out.push({ r, ev });
    }
    return out;
  }
}
