// Events: what comes in (telegrams, MQTT messages, polls) and what each trigger hands to the actions
// as {{placeholders}}.

import type { GridEvent } from "../monitors/grid";
import type { MonitorEvent } from "../monitors/reachability";
import type { Quake } from "../feeds/quakes";
import type { TelegramEvent } from "./config";
import type { LimitEvent } from "../monitors/powerlimit";
import type { ApplianceEvent } from "../monitors/appliance";
import type { MaintenanceEvent } from "../monitors/maintenance";
import type { OcppEvent } from "../integrations/ocpp";

export interface KnxTelegram {
  interface: string;
  ga: string;
  src: string;
  event: TelegramEvent;
  value: unknown; // decoded if the GA's DPT is known, else hex string
}

export interface MqttMessage {
  topic: string;
  value: unknown; // JSON-parsed payload, or the raw string
  payload: string;
}

/** Result of an http trigger poll. */
export interface HttpPollEvent {
  url: string;
  status: number;
  value: unknown; // JSON-parsed body, or the raw string
  body: string;
}

/** Result of a modbus trigger poll. */
export interface ModbusPollEvent {
  host: string;
  unit: number;
  register?: number;
  sunspec?: string; // point name instead of a register
  value: boolean | number | undefined; // undefined: SunSpec point not implemented by the device
}

/** Result of an snmp trigger poll. */
export interface SnmpPollEvent {
  host: string;
  oid: string;
  value: number | string;
}

/** Result of a p1 trigger poll. */
export interface P1PollEvent {
  host: string;
  obis: string; // the OBIS code of the value, like "1-0:1.7.0"
  field: string; // what the rule asked for (a name or the code)
  value: number | string;
}

/** Result of a derived trigger evaluation. */
export interface DerivedPollEvent {
  derived: string;
  value: number | undefined;
}

export type PollEvent = HttpPollEvent | ModbusPollEvent | SnmpPollEvent | P1PollEvent | DerivedPollEvent;

/** A price trigger fired: the slot's price (below/above) or the block's average (cheapest/expensive). */
export interface PriceEvent {
  price: number;
  start: string; // ISO
  end: string;
  event: "start" | "end";
}

/** An aircraft trigger fired: the nearest matching aircraft (enter) or the last one that was inside (leave). */
export interface AircraftEvent {
  event: "enter" | "leave";
  hex: string;
  flight?: string;
  distance: number; // m
  altitude?: number; // m above sea level
  count: number; // matching aircraft inside now
}

/** A renewable trigger fired: the slot's share (above/below) or the block's average (greenest), in %. */
export interface RenewableEvent {
  share: number;
  start: string;
  end: string;
  event: "start" | "end";
}

/** A sun trigger fired. */
export interface SunEvent {
  event: "enter" | "leave";
  azimuth: number;
  elevation: number;
}

/** A warning trigger fired: the new warning (start) or the last one that ended (end). */
export interface WarningEvent {
  event: "start" | "end";
  id: string;
  warning: string; // the warning's event name, e.g. "Thunderstorm Warning"
  severity: string;
  headline: string;
  source: string;
  onset?: string;
  expires?: string;
  count: number; // matching warnings active now
}

/** A silent trigger fired: nothing heard from the source since `since` (silent), or it came back. */
export interface SilentEvent {
  kind: "silent";
  event: "silent" | "back";
  source: string; // the GA or topic
  since: string; // ISO: last telegram/message before the silence (or when watching started)
  silentFor: string; // "1h5m"
}

/** A busload trigger fired: telegrams per second went above the limit (start) or back below it (end). */
export interface BusLoadEvent {
  kind: "busload";
  event: "start" | "end";
  interface: string;
  rate: number; // telegrams per second over the window
}

/** A moon trigger fired. */
export interface MoonEvent {
  kind: "moon";
  phase: string;
  illumination: number; // %
}

/** A calendar trigger fired. */
export interface CalendarEvent {
  kind: "calendar";
  calendar: string;
  event: "start" | "end";
  summary: string;
  start: string; // ISO
  end: string;
  allDay: boolean;
  location?: string;
}

export type SourceKind = "ups" | "water" | "stock" | "departure";

/** A ups (or other named source) trigger fired. */
export interface SourceEvent {
  kind: SourceKind;
  name: string; // the UPS, gauge, stock or watched stop
  field: string;
  value: unknown;
  symbol?: string; // stock: the Yahoo symbol
  currency?: string; // stock
  [extra: string]: unknown; // departure: line, direction, departs, planned, platform, in, delay, ...
}

/** An rss trigger fired: a new item of the feed. */
export interface RssEvent {
  kind: "rss";
  feed: string;
  id: string;
  title: string;
  link?: string;
  summary?: string;
  published?: string;
}

/** An onvif trigger fired: an event of a camera, NVR or intercom started or ended. */
export interface OnvifEvent {
  kind: "onvif";
  camera: string;
  topic: string; // namespace prefixes removed: "RuleEngine/CellMotionDetector/Motion"
  event: "start" | "end";
  value: boolean | string; // the state item (IsMotion, State, ...), or the first data item of a stateless event
  source: Record<string, string>; // VideoSourceConfigurationToken, InputToken, ...
  data: Record<string, string>;
}

/** A mail trigger fired: a new message in a watched mailbox. */
export interface MailEvent {
  kind: "mail";
  account: string;
  mailbox: string;
  uid: number;
  from: string; // "Name <address>" or the address
  address: string;
  subject: string;
  date: string; // ISO
  text: string; // snippet of the decoded text, at most 500 characters
}

/** A device that is on a router and in nobody's `presence.people` list showed up for the first time. */
export interface NetworkEvent {
  kind: "network";
  event: "new";
  router: string;
  mac: string; // lower case, colon separated
  ip?: string;
  name?: string; // the name the router knows it by
}

/** A call trigger fired: a FRITZ!Box call monitor event. */
export interface CallEvent {
  kind: "call";
  event: "ring" | "call" | "connect" | "disconnect";
  id: string; // connection id of the box: the same for all events of one call
  time: string; // as the box sends it: "12.12.26 18:30:05"
  direction: "in" | "out";
  caller: string; // "" when hidden
  callee: string;
  line?: string; // SIP0, POTS, ISDN, ...
  extension?: string; // the box's internal port (CALL, CONNECT)
  duration?: number; // disconnect: seconds connected
  answered?: boolean; // disconnect: whether the call was connected
}

/**
 * OwnTracks (presence.owntracks): a person entered or left a zone, or (event "move") a new location fix for
 * distance triggers. No coordinates: events end up in /trace and in actions.
 */
export interface ZoneEvent {
  kind: "zone";
  event: "enter" | "leave" | "move";
  person: string;
  zone: string; // enter/leave: that zone; move: the zones the person is in now, comma-separated ("" when none)
  distance?: number; // m from home, rounded to 10 m
  speed?: number; // km/h, as the app reports it (vel)
  battery?: number; // % (batt)
  accuracy?: number; // m (acc)
  device: string;
  via: "location" | "transition"; // computed from a fix, or a region event of the app
}

/** A webhook trigger fired: POST (or GET) /hooks/<hook>. */
export interface WebhookEvent {
  kind: "webhook";
  hook: string;
  body: unknown; // JSON, form fields as an object, or text
  query: Record<string, string>; // URL parameters (token removed)
  value?: unknown; // the body field at the trigger's path, or the URL parameter at its query
}

/** A variable changed. */
/** A notify alert with ack was acknowledged, escalated a step or timed out (src/core/alerts.ts). */
export interface NotifyEvent {
  kind: "notify";
  event: "ack" | "escalate" | "timeout";
  rule: string; // the rule that sent the alert
  id: string;
  title?: string;
  message: string;
  by?: string; // ack: the target whose link/receipt acknowledged, or the rule with the ack action
  step?: number; // escalation steps run so far (escalate: this step, 1-based)
  to?: string; // escalate: the step's targets
}

export interface VariableEvent {
  kind: "variable";
  name: string;
  value: unknown;
  previous?: unknown;
}

/** A weather trigger fired. */
export interface WeatherEvent {
  field: string;
  value: number;
  feed?: "space"; // set for space values ({{feed}})
}

/** Whatever fired a rule; available to actions as {{placeholders}}. Undefined for schedules. */
/** `increase` triggers add how much the value rose ({{increase}}) and from where ({{baseline}}). */
/** An aggregate trigger fired. */
export interface AggregateEvent {
  kind: "aggregate";
  fn: string;
  value: number;
  known: number; // GAs with a known value
  source: string; // the GA whose telegram caused the check
}

/** An anomaly trigger fired: the current value against the usual value of this hour. */
export interface AnomalyEvent {
  kind: "anomaly";
  event: "start" | "end";
  source: string; // history key, e.g. "ga:4/1/1"
  value: number; // average over the window
  expected: number; // usual value at this hour
  deviation: number; // value - expected
  sigmas?: number; // |deviation| / spread (left out when the usual value never varies)
  days: number; // days learned for this hour
}

export type TriggerEvent = (AnomalyEvent | ApplianceEvent | MaintenanceEvent | KnxTelegram | MqttMessage | PollEvent | GridEvent | PriceEvent | WeatherEvent | MonitorEvent | AircraftEvent | RenewableEvent | SunEvent | WarningEvent | Quake | SilentEvent | BusLoadEvent | MoonEvent | CalendarEvent | SourceEvent | VariableEvent | LimitEvent | AggregateEvent | RssEvent | WebhookEvent | OnvifEvent | MailEvent | ZoneEvent | NetworkEvent | CallEvent | NotifyEvent | OcppEvent) & { increase?: number; baseline?: number; change?: number; fromValue?: number; took?: string };

export const isTelegram = (e?: object): e is KnxTelegram => !!e && "ga" in e;
