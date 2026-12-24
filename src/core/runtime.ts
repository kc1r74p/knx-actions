// Everything a config reload can swap: rule engine, pollers, presence (with its routers), grid monitor, feeds.
// The KNX hub and the MQTT bridge live longer (tunnel slots, broker session); a reload reconfigures them.

import { conditionBlocks, parseDuration, type Action, type Conditions, type Config, type PollTrigger } from "./config";
import { Derived } from "./derived";
import type { ActionContext } from "./actions";
import type { KnxHub } from "../integrations/knx";
import type { MqttBridge } from "../integrations/mqtt";
import type { OcppServer } from "../integrations/ocpp";
import { RuleEngine } from "./engine";
import { poll, Pollers } from "../integrations/poll";
import { circadian } from "../operators/circadian";
import { Presence } from "../monitors/presence";
import { GridMonitor } from "../monitors/grid";
import { PriceFeed, RenewableFeed } from "../feeds/prices";
import { tariffActive } from "../operators/tariff";
import { SpaceFeed } from "../feeds/space";
import { QuakeFeed } from "../feeds/quakes";
import { WarningFeed } from "../feeds/warnings";
import { WeatherFeed } from "../feeds/weather";
import { Monitors } from "../monitors/reachability";
import { AircraftFeed } from "../feeds/aircraft";
import { CalendarFeed } from "../feeds/calendar";
import { HolidayFeed } from "../feeds/holidays";
import { UpsMonitor } from "../integrations/ups";
import { WaterFeed } from "../feeds/water";
import { StockFeed } from "../feeds/stocks";
import { RssFeed } from "../feeds/rss";
import { DepartureFeed } from "../feeds/departures";
import { OnvifFeed } from "../integrations/onvif";
import { MailFeed } from "../integrations/imap";
import { sendMail } from "../integrations/smtp";
import { sendSocket } from "../integrations/netsend";
import { fetchSnapshot } from "../integrations/snapshot";
import { renderString } from "./template";
import { CallMonitor } from "../integrations/callmonitor";
import { OwnTracks } from "../integrations/owntracks";
import type { Variables } from "./variables";
import type { Alerts } from "./alerts";
import { Speech, type AudioStore } from "../integrations/speech";
import { entityTopics } from "../integrations/ha-discovery";
import type { History } from "./history";
import { historyKey, historyValue } from "../operators/history";
import { Baselines } from "../operators/anomaly";
import { PowerLimit } from "../monitors/powerlimit";
import { Appliances } from "../monitors/appliance";
import { log } from "./log";

export interface Runtime {
  config: Config;
  derived?: Derived;
  ctx: ActionContext;
  engine: RuleEngine;
  pollers: Pollers;
  presence?: Presence;
  owntracks?: OwnTracks;
  grid?: GridMonitor;
  prices?: PriceFeed;
  weather?: WeatherFeed;
  monitors?: Monitors;
  aircraft?: AircraftFeed;
  renewables?: RenewableFeed;
  space?: SpaceFeed;
  earthquakes?: QuakeFeed;
  warnings?: WarningFeed;
  calendars?: CalendarFeed;
  holidays?: HolidayFeed;
  ups?: UpsMonitor;
  water?: WaterFeed;
  stocks?: StockFeed;
  rss?: RssFeed;
  departures?: DepartureFeed;
  onvif?: OnvifFeed;
  mail?: MailFeed;
  callMonitor?: CallMonitor;
  powerLimit?: PowerLimit;
  /** Learned usual values for anomaly rules (relearned daily from the history): kept across reloads. */
  baselines: Baselines;
  appliances?: Appliances;
  speech?: Speech;
  /** Every running part of this build (kept or new): shutdown and /status walk this list, so a new feed can't be forgotten. */
  parts: RuntimePart[];
  /** Parts created by this build (not reused from the previous one): start them once the runtime is current. */
  fresh: { start(): void }[];
}

export interface RuntimePart {
  /** Its field in /status; none = not shown there. */
  key?: string;
  stop(): void;
  status?: () => unknown;
}

/** Stop everything a runtime started (shutdown). */
export function stopRuntime(rt: Runtime) {
  for (const p of rt.parts) p.stop();
  rt.engine.stop();
}

/** The /status fields of the running parts, by their key. */
export function partStatus(rt: Runtime): Record<string, unknown> {
  return Object.fromEntries(rt.parts.flatMap((p) => (p.key && p.status ? [[p.key, p.status()]] : [])));
}

export interface Shared {
  hub: Pick<KnxHub, "defaultInterface" | "write" | "read" | "waitFor" | "state" | "stateAt">;
  mqtt?: Pick<MqttBridge, "publish">;
  /** OCPP central system: owned by index.ts (wallboxes stay connected across reloads). */
  ocpp?: Pick<OcppServer, "command" | "statuses">;
  /** Maintenance counters: owned by index.ts, outlive reloads (the serviced action resets them). */
  maintenance?: { serviced(item: string): void };
  /** Variables outlive reloads (and restarts, via STATE_PATH). */
  variables?: Pick<Variables, "get" | "set">;
  /** Open notify alerts (ack/escalation): kept across reloads, lost on restart. */
  alerts?: Pick<Alerts, "send" | "alert" | "ackRule">;
  /** History store (top-level history): outlives reloads; feeds hand it their values, if.history reads it. */
  history?: Pick<History, "onValues" | "onPoll" | "stats" | "valueAt" | "points" | "series">;
  /** Clips of the say action, served at /tts/<id>: owned by index.ts, outlive reloads. */
  audio?: AudioStore;
  /** Rules paused by a rule action: kept across reloads, forgotten on restart (by design). */
  paused: Set<string>;
  /** The engine of the runtime in use: long-lived parts (grid, weather) deliver there, also after a reload. */
  current(): RuleEngine;
}

const j = (v: unknown) => JSON.stringify(v);

/** Top-level fields a reload can't apply (the connections would have to be rebuilt): they need a restart. */
export const RESTART_FIELDS = ["knxInterfaces", "mqtt", "http", "updates", "persist"] as const;

export function restartNeeded(before: Config, after: Config): string[] {
  const out: string[] = RESTART_FIELDS.filter((k) => j(before[k]) !== j(after[k]));
  // the OCPP server keeps its port; chargers, idTags and timeouts apply on reload
  if (!!before.ocpp !== !!after.ocpp) out.push("ocpp");
  else if (before.ocpp && (before.ocpp.port ?? 9000) !== (after.ocpp!.port ?? 9000)) out.push("ocpp.port");
  return out;
}

/** Topics of enabled mqtt triggers. */
export function mqttTopics(cfg: Config): string[] {
  const topics = (r: Config["rules"][number]): string[] => {
    if (r.enabled === false) return [];
    if (r.when.type === "mqtt") return [r.when.topic];
    if (r.when.type === "silent" && r.when.topic) return [r.when.topic];
    if (r.when.type === "sequence") return (r.when.steps ?? []).flatMap((s) => (s.topic ? [s.topic] : []));
    return [];
  };
  const seenTopics = cfg.rules.flatMap((r) => (r.enabled === false ? [] : [...conditionBlocks(r.if)].flatMap((c) => (c.seen ?? []).flatMap((s) => (s.topic ? [s.topic] : [])))));
  return [...new Set([...cfg.rules.flatMap(topics), ...seenTopics, ...(cfg.powerLimit?.mqtt?.topic ? [cfg.powerLimit.mqtt.topic] : []), ...Object.values(cfg.appliances ?? {}).flatMap((a) => (a.mqtt ? [a.mqtt.topic] : [])), ...ownTracksTopics(cfg), ...entityTopics(cfg)])];
}

/** OwnTracks topics: subscribed, but their payloads (locations) are never logged. */
export function ownTracksTopics(cfg: Config): string[] {
  return cfg.presence?.owntracks ? [`${cfg.presence.owntracks.topic ?? "owntracks"}/#`] : [];
}

/** GAs to read after each connect, per interface: if.state, `since` meters and grid checks need their value early. */
export function readOnConnectFor(cfg: Config): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const add = (iface: string | undefined, ga: string) => {
    const gas = (out[iface ?? cfg.knxInterfaces[0]!.name] ??= []);
    if (!gas.includes(ga)) gas.push(ga);
  };
  for (const r of cfg.rules) {
    if (r.enabled === false) continue;
    const walk = (c: Conditions | undefined): void => {
      if (!c) return;
      for (const s of c.state ?? []) add(s.interface, s.ga);
      for (const x of c.compare ?? []) for (const i of Object.values(x.inputs ?? {})) typeof i === "string" ? add(undefined, i) : "ga" in i && add(i.interface, i.ga);
      for (const q of c.climate ?? []) for (const ga of [q.temperature, q.humidity, q.surface]) if (ga) add(q.interface, ga);
      for (const a of c.aggregate ?? []) for (const ga of a.gas ?? []) add(a.interface, ga);
      c.any?.forEach(walk);
      walk(c.not);
    };
    walk(r.if);
    // a fade without a start value begins at the last known value of the address (or its status address)
    const fades = (list: Action[] | undefined): void => {
      for (const a of list ?? []) {
        if (a.action === "fade" && a.from === undefined) add(a.interface, a.state ?? a.ga);
        if (a.action === "repeat") fades(a.then);
        if (a.action === "escalate") {
          for (const s of a.steps ?? []) fades(s.then);
          walk(a.while); // its state conditions need their value early too
        }
        if (a.action === "write" && typeof a.verify === "object") fades(a.verify.onFail);
      }
    };
    fades(r.then);
    // aggregate triggers combine the new value with the others' last known values
    if (r.when.type === "aggregate") for (const ga of r.when.gas ?? []) add(r.when.interface, ga);
    // `since` starts counting at the meter's last known value: know it before the first switch-on
    if (r.when.type === "telegram" && r.when.since && r.when.ga) add(r.when.interface, r.when.ga);
  }
  for (const c of cfg.grid?.checks ?? []) if (c.ga) add(c.interface, c.ga);
  // derived values compute from addresses that must have a value early
  for (const d of Object.values(cfg.derived ?? {})) for (const i of Object.values(d.inputs ?? {})) typeof i === "string" ? add(undefined, i) : "ga" in i && add(i.interface, i.ga);
  if (cfg.powerLimit?.ga) add(cfg.powerLimit.interface, cfg.powerLimit.ga);
  // entities show their state in Home Assistant right after a start
  for (const e of Object.values(cfg.entities ?? {})) for (const ga of [e.state, e.brightness?.state, e.colorTemp?.state, e.position?.state, e.setpoint?.state, e.temperature, e.enable?.state, e.preset?.state, e.active]) if (ga) add(e.interface, ga);
  // a counter knows whether it runs right after a start
  for (const m of Object.values(cfg.maintenance ?? {})) add(m.interface, m.ga);
  // an appliance running at start shows up before its actuator sends the next value
  for (const a of Object.values(cfg.appliances ?? {})) if (a.ga) add(a.interface, a.ga);
  return out;
}

/**
 * Build a runtime for `cfg`. With `prev` (a reload): presence, grid, prices and weather are kept when their config
 * didn't change (no "everyone home" / "assumed up" restart, no refetch), the rest is stopped; the new engine takes
 * over cooldowns and other state of unchanged rules. Nothing new is started: call `fresh[].start()` after.
 */
export function buildRuntime(cfg: Config, shared: Shared, prev?: Runtime): Runtime {
  const { hub, mqtt } = shared;
  const same = (...keys: (keyof Config)[]) => !!prev && keys.every((k) => j(prev.config[k]) === j(cfg[k]));
  const fresh: { start(): void }[] = [];
  const parts: RuntimePart[] = [];
  const keepOrMake = <T extends { stop(): void; start(): void; status(): unknown }>(key: string, old: T | undefined, want: boolean, keep: boolean, make: () => T) => {
    const next = want ? (keep && old ? old : make()) : undefined;
    if (old && old !== next) old.stop();
    if (next && next !== old) fresh.push(next);
    if (next) parts.push({ key, stop: () => next.stop(), status: () => next.status() });
    return next;
  };

  // named sources: recorded (history) and handed to the current engine
  const source = (kind: "ups" | "water" | "stock", name: string, values: Record<string, unknown>) => {
    shared.history?.onValues(`${kind}:${name}`, values);
    void shared.current().onSource(kind, name, values);
  };

  const presence = keepOrMake("presence", prev?.presence, !!cfg.presence, same("presence"), () => new Presence(cfg.presence!));
  if (presence) presence.onNewDevice = (d) => void shared.current().onNetwork({ kind: "network", event: "new", ...d });
  // OwnTracks feeds presence: a new presence (config changed) or another home location means a new one
  const owntracks = keepOrMake("owntracks", prev?.owntracks, !!cfg.presence?.owntracks, presence === prev?.presence && same("location"), () =>
    new OwnTracks(cfg.presence!.owntracks!, cfg.location, presence, (ev) => void shared.current().onZone(ev)),
  );
  const grid = keepOrMake("grid", prev?.grid, !!cfg.grid, same("grid"), () =>
    new GridMonitor(cfg.grid!, (ev) => void shared.current().onGrid(ev), {
      state: (iface, ga) => hub.stateAt(iface ?? hub.defaultInterface, ga),
      read: (iface, ga) => hub.read(iface, ga),
    }),
  );
  const prices = keepOrMake("prices", prev?.prices, !!cfg.prices, same("prices"), () => new PriceFeed(cfg.prices!));
  const weather = keepOrMake("weather", prev?.weather, !!cfg.weather, same("weather", "location"), () =>
    new WeatherFeed(cfg.weather!, cfg.location!, (values) => {
      shared.history?.onValues("weather", values);
      void shared.current().onWeather(values);
    }),
  );

  const monitors = keepOrMake("monitors", prev?.monitors, !!cfg.monitors, same("monitors"), () =>
    new Monitors(cfg.monitors!, (ev) => void shared.current().onMonitor(ev)),
  );

  const aircraft = keepOrMake("aircraft", prev?.aircraft, !!cfg.aircraft, same("aircraft", "location"), () =>
    new AircraftFeed(cfg.aircraft!, cfg.location, (list) => void shared.current().onAircraft(list)),
  );

  const renewables = keepOrMake("renewables", prev?.renewables, !!cfg.renewables, same("renewables"), () => new RenewableFeed(cfg.renewables!));
  const space = keepOrMake("space", prev?.space, !!cfg.space, same("space", "location"), () =>
    new SpaceFeed(cfg.space!, cfg.location!, (values) => {
      shared.history?.onValues("space", values);
      void shared.current().onSpace(values);
    }),
  );
  const earthquakes = keepOrMake("earthquakes", prev?.earthquakes, !!cfg.earthquakes, same("earthquakes", "location"), () =>
    new QuakeFeed(cfg.earthquakes!, cfg.location!, (list) => void shared.current().onQuakes(list)),
  );
  const warnings = keepOrMake("warnings", prev?.warnings, !!cfg.warnings, same("warnings", "location"), () =>
    new WarningFeed(cfg.warnings!, cfg.location, (list) => void shared.current().onWarnings(list)),
  );

  const calendars = keepOrMake("calendars", prev?.calendars, !!cfg.calendars, same("calendars"), () => new CalendarFeed(cfg.calendars!));
  const holidays = keepOrMake("holidays", prev?.holidays, !!cfg.holidays, same("holidays"), () => new HolidayFeed(cfg.holidays!));

  const ups = keepOrMake("ups", prev?.ups, !!cfg.ups, same("ups"), () => new UpsMonitor(cfg.ups!, (name, values) => source("ups", name, values)));

  const water = keepOrMake("water", prev?.water, !!cfg.water, same("water"), () => new WaterFeed(cfg.water!, (gauge, values) => source("water", gauge, values)));

  const stocks = keepOrMake("stocks", prev?.stocks, !!cfg.stocks, same("stocks"), () => new StockFeed(cfg.stocks!, (name, values) => source("stock", name, values)));

  const rss = keepOrMake("rss", prev?.rss, !!cfg.rss, same("rss"), () => new RssFeed(cfg.rss!, (feed, items) => void shared.current().onRss(feed, items)));

  const departures = keepOrMake("departures", prev?.departures, !!cfg.departures, same("departures"), () =>
    new DepartureFeed(cfg.departures!, (watch, values) => void shared.current().onSource("departure", watch, values)),
  );

  const onvif = keepOrMake("onvif", prev?.onvif, !!cfg.onvif, same("onvif"), () => new OnvifFeed(cfg.onvif!, (ev) => void shared.current().onOnvif(ev)));

  // one connection per watched account + mailbox: kept while accounts and watched mailboxes stay the same
  const mailFeed = cfg.mail ? new MailFeed(cfg.mail, cfg.rules, (m) => shared.current().onMail(m)) : undefined;
  const mail = keepOrMake("mail", prev?.mail, !!mailFeed?.watches.length, prev?.mail?.key === mailFeed?.key, () => mailFeed!);
  const callMonitor = keepOrMake("calls", prev?.callMonitor, !!cfg.callMonitor, same("callMonitor"), () => new CallMonitor(cfg.callMonitor!, (ev) => void shared.current().onCall(ev)));

  const powerLimit = keepOrMake("powerLimit", prev?.powerLimit, !!cfg.powerLimit, same("powerLimit"), () => new PowerLimit(cfg.powerLimit!, (ev) => void shared.current().onLimit(ev)));

  const baselines = prev?.baselines ?? new Baselines(parseDuration);
  // appliances: a changed config builds a new set, but unchanged appliances keep their state (a run, a done waiting)
  const appliances = keepOrMake("appliances", prev?.appliances, !!cfg.appliances, same("appliances", "groupAddresses"), () => {
    const a = new Appliances(cfg.appliances!, (ev) => void shared.current().onAppliance(ev), undefined, (ga) => cfg.groupAddresses?.[ga]?.dpt);
    if (prev?.appliances) a.carryOver(prev.appliances);
    return a;
  });

  // say action: an unchanged speech section keeps its speaker queues across a reload
  const speech =
    prev?.speech && same("speech")
      ? prev.speech
      : cfg.speech && shared.audio
        ? new Speech(cfg.speech, { audio: shared.audio, ...(shared.mqtt && { publish: (t, p, o) => shared.mqtt!.publish(t, p, o) }) })
        : undefined;

  // derived values read the same live sources as the rules (their own context is built right below, so look it up lazily)
  const derivedValues = new Derived(cfg.derived ?? {}, {
    defaultInterface: hub.defaultInterface,
    state: (iface, ga) => hub.state(iface, ga),
    weather: (field) => weather?.values[field],
    variable: (name) => shared.variables?.get(name),
  });
  const ctx: ActionContext = {
    defaultInterface: hub.defaultInterface,
    derived: (name) => derivedValues.value(name),
    compute: (d) => derivedValues.evaluate(d),
    snapshot: async (name, trigger) => {
      const def = cfg.snapshots?.[name];
      if (!def) throw new Error(`no snapshot "${name}" in snapshots`);
      return fetchSnapshot(def, renderString(def.url, trigger));
    },
    write: (...a) => hub.write(...a),
    read: (...a) => hub.read(...a),
    waitFor: (...a) => hub.waitFor(...a),
    publish: async (...a) => {
      if (!mqtt) throw new Error("mqtt not configured");
      return mqtt.publish(...a);
    },
    state: (iface, ga) => hub.state(iface, ga),
    home: (person) => presence?.isHome(person),
    zones: (person) => owntracks?.zonesFor(person),
    distance: (person) => owntracks?.distanceFor(person),
    grid: () => grid?.state,
    prices: () => prices?.slots,
    tariff: (name, now) => (cfg.tariffs?.[name] ? tariffActive(cfg.tariffs[name]!, now, cfg.location) : undefined),
    weather: (field) => weather?.values[field],
    reachable: (name) => monitors?.isUp(name),
    renewables: () => renewables?.slots,
    space: (field) => space?.values[field],
    warnings: () => warnings?.warnings,
    calendar: (name) => calendars?.occurrences.get(name),
    variable: (name) => shared.variables?.get(name),
    limited: () => powerLimit?.limited,
    appliance: (name) => appliances?.state(name),
    ocpp: async (cmd) => {
      if (!shared.ocpp) throw new Error("ocpp not configured");
      return shared.ocpp.command(cmd);
    },
    ocppStatus: (charger) => shared.ocpp?.statuses(charger),
    paused: shared.paused,
    setRuleEnabled: (name, enabled) => {
      if (enabled ? !shared.paused.delete(name) : shared.paused.has(name)) return;
      if (!enabled) shared.paused.add(name);
      log.info(`rule "${name}" ${enabled ? "resumed" : "paused until resumed or restart"}`);
    },
    setVariable: (name, value) => {
      if (!shared.variables) throw new Error("variables not configured");
      shared.variables.set(name, value);
    },
    source: (kind, name, field) =>
      kind === "ups" ? ups?.values.get(name)?.[field] : kind === "stock" ? stocks?.quotes.get(name)?.[field as "price"] : water?.readings.get(name)?.[field as "level"],
    publicHoliday: (day) => holidays?.publicHoliday(day),
    schoolHoliday: (day) => holidays?.schoolHoliday(day),
    notify: async (msg, ack, rule, signal) => {
      if (!cfg.notify || !shared.alerts) throw new Error("notify not configured");
      if (!ack) return shared.alerts.send(cfg.notify, msg, signal);
      return shared.alerts.alert(cfg.notify, msg, ack, rule, signal);
    },
    acknowledge: (rule, by) => shared.alerts?.ackRule(rule, by) ?? 0,
    sendMail: (account, m) => sendMail(cfg.mail, account, m),
    socket: sendSocket,
    serviced: (item) => {
      if (!shared.maintenance) throw new Error("maintenance not configured");
      shared.maintenance.serviced(item);
    },
    say: speech && ((speakers, text, opts, signal) => speech.say(speakers, text, opts, signal)),
    sound: speech && ((speakers, spec, opts, signal) => speech.sound(speakers, spec, opts, signal)),
    circadian: () => (cfg.location ? circadian(new Date(), cfg.location, cfg.circadian) : undefined),
    history: (c, now) => {
      const key = shared.history && historyKey(c, cfg.groupAddresses);
      return key ? historyValue(shared.history!, key, c, now.getTime(), parseDuration) : undefined;
    },
    anomaly: (s, now) => {
      const key = shared.history && historyKey(s, cfg.groupAddresses);
      return key ? baselines.reading(shared.history!, key, s, now) : undefined;
    },
    dryRun: cfg.dryRun === true,
  };

  const engine = new RuleEngine(cfg.rules, ctx, cfg.location);
  if (prev) {
    engine.carryOver(prev.engine);
    prev.engine.stop();
    prev.pollers.stop();
  }
  // pollers deliver to their own engine: a poll still in flight after a reload can't fire a rule in the new one
  const pollFn = (t: PollTrigger) => (t.type === "derived" ? Promise.resolve({ derived: t.derived, value: derivedValues.value(t.derived) }) : poll(t));
  const pollers = new Pollers(cfg.rules, (r, ev) => void engine.onPoll(r, ev), pollFn, (r, v) => shared.history?.onPoll(r.name, v));
  fresh.push(pollers);
  parts.push({ stop: () => pollers.stop() });
  // a kept weather feed has values already: new weather rules get their baseline now, not in 15 minutes
  if (weather && !fresh.includes(weather) && Object.keys(weather.values).length)
    fresh.push({ start: () => void engine.onWeather(weather.values) });
  return { config: cfg, derived: cfg.derived ? derivedValues : undefined, ctx, engine, pollers, presence, owntracks, grid, prices, weather, monitors, aircraft, renewables, space, earthquakes, warnings, calendars, holidays, ups, water, stocks, rss, departures, onvif, callMonitor, powerLimit, appliances, speech, baselines, parts, fresh };
}
