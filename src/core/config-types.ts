import { readFileSync } from "node:fs";
import type { Location, MoonPhase } from "../operators/sun";
import type { CircadianSettings } from "../operators/circadian";
import type { Season } from "../operators/dates";
import type { AggregateSpec } from "../operators/aggregate";
import type { HistoryCondition, HistorySource } from "../operators/history";
import type { AnomalySpec } from "../operators/anomaly";
import type { GridLimits, Region } from "../monitors/gridlimits";
import type { Severity } from "../feeds/warnings";

// Config types, constants and small helpers on them (parseDuration, ...). The Config interface here is what
// scripts/gen-config-keys.ts reads. Loading and parsing: config.ts. Validation: config-validate.ts. Everything is
// re-exported by config.ts, import from there.

// Config shape + loading. Kept dependency-free: light validation, fail fast on startup.

export type Protocol = "TunnelUDP" | "TunnelTCP" | "Multicast";

export interface InterfaceConfig {
  name: string;
  host: string; // IP or hostname (resolved to IPv4 at startup; e.g. a reverse proxy / tunnel endpoint)
  port?: number; // default 3671
  localAddress?: string; // local source IP to use (pick NIC / VPN interface)
  protocol?: Protocol; // default TunnelUDP
  physAddr?: string; // required for Multicast (routing)
  /** KNX Secure. Only with TunnelTCP (secure tunnelling) or Multicast (secure routing). */
  secure?: SecureInterfaceConfig;
}

/**
 * Credentials come either from an ETS keyring (keyring + keyringPassword) or, for TunnelTCP,
 * manually (tunnelUserId + tunnelPassword). Use ${ENV} for the secrets.
 */
export interface SecureInterfaceConfig {
  keyring?: string; // path to the ETS .knxkeys export
  keyringPassword?: string;
  tunnelAddress?: string; // individual address of the secure tunnel, e.g. "1.1.254"; omit = try all from keyring
  tunnelUserId?: number; // from ETS (per tunnel), required with tunnelPassword
  tunnelPassword?: string; // overrides/replaces the keyring's tunnel password
  deviceAuthenticationPassword?: string; // authenticates the gateway (keyring has it too)
  requireDeviceAuthentication?: boolean; // refuse gateways we can't authenticate (recommended), default false
  strictSecurity?: boolean; // drop plain telegrams to Data Secure GAs etc., default false
  groupKeys?: Record<string, string>; // Data Secure keys: GA -> 32 hex chars or base64 (16 bytes)
}

export interface McpConfig {
  token: string; // bearer token, at least 16 characters; use "${MCP_TOKEN}"
}

export interface GroupAddressConfig {
  name?: string;
  dpt: string; // e.g. "1.001", "9.001" — DPT is not discoverable from the bus
}

export type TelegramEvent = "write" | "response" | "read";

/**
 * Optional on telegram, mqtt, http and modbus triggers (one source: a single ga / topic).
 * increase: fire each time a growing value (energy meter) rose by at least this much since its starting point.
 *   As { min, max }: a rise past max (a bogus value, a replaced meter) restarts counting instead of firing.
 * since: reset that starting point when this telegram arrives (e.g. the channel switching on).
 * for: value/above/below must hold this long; fires once per time the value enters the range.
 */
export interface IncreaseRange {
  min: number;
  max?: number;
}

/** `increase` in its range form; a plain number is { min: n }. */
export function increaseRange(i: number | IncreaseRange): IncreaseRange {
  return typeof i === "number" ? { min: i } : i;
}

export interface Tracking {
  increase?: number | IncreaseRange;
  since?: { ga: string; interface?: string; value?: unknown };
  for?: string;
  /** Rate of change: fire when the value rose (rise) or fell (drop) by at least this much within `within`; "3%" = relative. */
  rise?: number | string;
  drop?: number | string;
  within?: string;
}

/** rise/drop set on a trigger. */
export const isRate = (t: Tracking) => t.rise !== undefined || t.drop !== undefined;

/** Fires when a matching telegram arrives. All fields optional = match everything. */
export interface TelegramTrigger extends Tracking {
  type: "telegram";
  interface?: string;
  ga?: string;
  gas?: string[]; // any of these group addresses (not with ga, increase, for, since, rise, drop)
  group?: string; // a name in top-level groups: becomes gas
  event?: TelegramEvent | TelegramEvent[]; // default: write
  from?: unknown; // the value before this one: fires only on a change from it (exact match; not with for/increase/rise/drop)
  value?: unknown; // exact match (deep for objects)
  above?: number;
  below?: number;
}

/** Fires once a day `at` a time, or `every` N minutes/hours counted from midnight (local time; set timezone). */
export interface ScheduleTrigger {
  type: "schedule";
  at?: string; // "HH:MM", "sunrise", "sunset", "dawn", "dusk", optional offset: "sunset-30m"
  every?: string; // "15m", "2h": at :00, :15, ... (whole minutes, counted from midnight)
}

/** Fires on an MQTT message. Payload is JSON-parsed when possible ("true" -> true, "21.5" -> 21.5). */
export interface MqttTrigger extends Tracking {
  type: "mqtt";
  topic: string; // filter, + and # wildcards allowed
  /** Match one field of a JSON payload instead of the whole payload, e.g. "action" or "state.temperature". */
  path?: string;
  from?: unknown; // the value before this one (of this topic and path): fires only on a change from it
  value?: unknown;
  above?: number;
  below?: number;
}

/**
 * Polls a URL every `every` and fires when the (path) value starts matching value/above/below, or,
 * without those, whenever it changes. The first poll only sets the baseline. JSON bodies are parsed.
 */
export interface HttpTrigger extends Tracking {
  type: "http";
  url: string;
  every: string; // "30s", "10m"
  method?: string; // default GET
  headers?: Record<string, string>;
  body?: unknown; // strings as is, others as JSON
  timeout?: string; // default "10s"
  path?: string; // field of a JSON body, e.g. "current.wind_speed_10m"
  value?: unknown;
  above?: number;
  below?: number;
}

/**
 * Polls one SNMP value (v1 / v2c GET) like the http trigger polls a URL: a printer's toner level, a switch port's status,
 * a NAS temperature, a UPS card. Same firing rules (value / above / below, else on change; the first poll is the baseline).
 */
export interface SnmpTrigger extends Tracking {
  type: "snmp";
  host: string; // IP or hostname, optional ":port" (default 161)
  oid: string; // numeric, like "1.3.6.1.2.1.1.3.0"; scalars end in .0
  community?: string; // default "public"; use ${VAR} for anything else
  version?: "1" | "2c"; // default 2c
  every: string;
  timeout?: string; // default "5s"
  scale?: number; // raw * scale (tenths of a degree: 0.1)
  value?: unknown;
  above?: number;
  below?: number;
}

/**
 * Reads one value of a smart meter's P1 port (DSMR) from a P1 reader's TCP port (ESP reader, ser2net, ...): power now, a meter
 * reading, voltage, gas. Same firing rules as the http trigger (value / above / below, else on change; the first poll is the baseline).
 */
export interface P1Trigger extends Tracking {
  type: "p1";
  host: string; // IP or hostname of the reader, optional ":port" (default 23)
  field: string; // a name (power, powerExport, import1, import2, export1, export2, tariff, powerL1.., voltageL1.., currentL1.., gas) or an OBIS code like "1-0:1.7.0"
  every: string; // at least 1s
  timeout?: string; // default "15s": a DSMR 4 meter sends every 10 s
  scale?: number; // value * scale (kW to W: 1000)
  value?: unknown;
  above?: number;
  below?: number;
}

/** Where an input of a derived value comes from: a group address (address or name), or an object saying which kind. */
export type DerivedInput = string | { ga: string; interface?: string } | { weather: string } | { variable: string } | { derived: string };

/**
 * A value computed from others (top-level `derived`): `expr` uses the names of `inputs` with + - * / % ^, ( ) and
 * min, max, avg, sum, abs, sqrt, floor, ceil, round, pow, clamp. Unknown while an input is unknown.
 */
export interface DerivedConfig {
  expr: string; // "import - export", "round(heat / power, 2)"
  inputs: Record<string, DerivedInput>;
  round?: number; // digits of the result, default 6
}

/** Fires on a derived value like the http trigger on a polled one: when it enters value/above/below, else on change; the first value is the baseline. */
export interface DerivedTrigger extends Tracking {
  type: "derived";
  derived: string; // a name in `derived`
  every: string; // how often it is computed, at least 1s
  value?: unknown;
  above?: number;
  below?: number;
}

/** if.compare entry: a formula over live values, compared right here (no name in `derived` needed): two sensors against each other, a margin. */
export interface CompareCondition extends DerivedConfig {
  value?: unknown;
  above?: number;
  below?: number;
}

/** if.derived entry: the derived value now compared like any number (unknown never matches). */
export interface DerivedCondition {
  name: string;
  value?: unknown;
  above?: number;
  below?: number;
}

export type ModbusKind = "holding" | "input" | "coil" | "discrete";
export type ModbusFormat = "uint16" | "int16" | "uint32" | "int32" | "float32" | "bool";

/** Where a Modbus TCP value lives. Shared by the modbus trigger and action. */
export interface ModbusTarget {
  host: string; // IP or hostname, optional ":port" (default 502)
  unit?: number; // unit / slave id, default 1
  register: number; // protocol address, 0-based (register "40001" in vendor docs is often 0)
  kind?: ModbusKind; // default holding
  format?: ModbusFormat; // default uint16; coil/discrete are always bool
  wordOrder?: "big" | "little"; // 32-bit values: high word first (big, default) or low word first
  scale?: number; // read: raw * scale; write: value / scale (e.g. 0.1 for tenths)
  timeout?: string; // default "5s"
}

/**
 * Polls a Modbus TCP register like the http trigger polls a URL (same firing rules). With `sunspec` a named
 * SunSpec point is read instead (register/kind/format/wordOrder/scale come from the device's SunSpec map).
 */
export interface ModbusTrigger extends Omit<ModbusTarget, "register">, Tracking {
  type: "modbus";
  register?: number; // required without sunspec
  sunspec?: string; // "W", "WH", "inverter.DCW", "meter.TotWhImp", ...
  every: string;
  value?: unknown;
  above?: number;
  below?: number;
}

/**
 * Fires when the grid monitor (top-level `grid`) changes state: `down` after a check failed for downAfter,
 * `up` once all checks held for upAfter. `for`: only after the new state lasted that much longer
 * (staged reconnect); canceled when the state flips back first.
 */
export interface GridTrigger {
  type: "grid";
  event: "down" | "up" | "unstable";
  /** up only: where the grid came back from (down = after an outage, unstable = after bad quality). Default: both. */
  from?: "down" | "unstable";
  for?: string;
}

/**
 * Electricity prices (top-level `prices`). A block (cheapest / expensive: a duration) fires at the start or end
 * of the cheapest / most expensive stretch of that length inside `within` (default: the whole day). below / above
 * fire when a price slot starts that enters (start) or leaves (end) the range.
 */
export interface PriceTrigger {
  type: "price";
  cheapest?: string; // "3h": the cheapest 3 hours in a row
  expensive?: string;
  within?: [string, string]; // ["18:00", "07:00"], wraps midnight; default the whole day
  below?: number; // per kWh, in the source's unit (EUR for energy-charts/aWATTar, your currency for Tibber)
  above?: number;
  event?: "start" | "end"; // default start
}

/**
 * A value from the weather feed (top-level `weather`) or the space feed (top-level `space`: Kp index, ISS), like a
 * poll trigger: fires on entering the range / on change.
 */
export interface WeatherTrigger extends Tracking {
  type: "weather" | "space";
  field: string; // weather: "gusts", "nextHour.rainChance", "today.pv", "air.pm25", ...; space: "kp", "iss.visible", ...
  value?: unknown;
  above?: number;
  below?: number;
}

/** Fires when a reachability monitor (top-level `monitors`) goes down or comes back up. */
export interface ReachableTrigger {
  type: "reachable";
  monitor: string;
  event: "down" | "up";
}

/**
 * An aircraft (top-level `aircraft` feed) comes within `within` of the center (enter) or all matching ones left /
 * were lost (leave). Without hex/callsign any aircraft matches.
 */
export interface AircraftTrigger {
  type: "aircraft";
  hex?: string; // ICAO 24-bit address, e.g. "3c6444"
  callsign?: string; // e.g. "DLH4AB", case-insensitive
  within: string; // "100m", "2km"
  below?: string; // altitude above sea level as reported, "500m"
  event?: "enter" | "leave"; // default enter
}

/** The sun's position (needs location), checked every minute: enter when it starts matching, leave when it stops. */
export interface SunTrigger {
  type: "sun";
  azimuth?: [number, number]; // compass degrees, [from, to] clockwise, may wrap north: [300, 30]
  elevation?: { above?: number; below?: number }; // degrees above the horizon
  event?: "enter" | "leave"; // default enter
}

/** Renewable share of the grid (top-level `renewables`), like the price trigger: a greenest block, or above/below a share. */
export interface RenewableTrigger {
  type: "renewable";
  greenest?: string; // "3h": the stretch with the highest renewable share
  within?: [string, string];
  above?: number; // % renewable
  below?: number;
  event?: "start" | "end";
}

/** A new earthquake (top-level `earthquakes`, USGS) of at least `magnitude`, optionally within a distance. */
export interface EarthquakeTrigger {
  type: "earthquake";
  magnitude?: number; // default 0 (all)
  within?: string; // "300km"; default anywhere
}

/** Official warnings (top-level `warnings`): start for each new matching warning, end when the last one is over. */
export interface WarningTrigger {
  type: "warning";
  severity?: Severity; // minimum, default moderate
  match?: string; // text in the event or headline, case-insensitive, e.g. "thunderstorm"
  source?: string; // only from this source (nws, dwd, nina, meteoalarm)
  event?: "start" | "end"; // default start
}

/** No telegram (write/response) on `ga`, or no message on `topic`, for `after`: the device or the line is dead. */
export interface SilentTrigger {
  type: "silent";
  ga?: string;
  interface?: string;
  topic?: string; // MQTT topic filter
  after: string; // at least 1m
  event?: "silent" | "back"; // default silent; back: the first telegram/message after it was silent
}

/** One step of a sequence: a telegram (ga) or an MQTT message (topic) that matches. */
export interface SequenceStep {
  ga?: string;
  interface?: string;
  event?: TelegramEvent | TelegramEvent[]; // default write
  topic?: string;
  path?: string;
  value?: unknown;
  above?: number;
  below?: number;
}

/** The steps happen in this order, all within `within` of the first one: "door, then hall motion", double-tap. */
export interface SequenceTrigger {
  type: "sequence";
  steps: SequenceStep[];
  within: string;
}

/**
 * Presses in a row on one address, counted until it stays quiet for `gap`: a wall button as a number input.
 * The actions see `{{count}}`.
 */
export interface PressesTrigger {
  type: "presses";
  ga: string;
  interface?: string;
  value?: unknown; // count only telegrams with this value; default: every write (a toggling button)
  gap?: string; // default "1s", 200ms-10s
}

/** Telegrams per second on an interface (own telegrams not counted), averaged over `window`: a rule loop or a broken device. */
export interface BusLoadTrigger {
  type: "busload";
  above: number; // telegrams per second
  interface?: string; // default: the first interface
  window?: string; // default "10s", 1s-60s
  event?: "start" | "end"; // default start
}

/** The moon reaches a phase (computed, no location needed): fires in that minute. */
export interface MoonTrigger {
  type: "moon";
  phase: MoonPhase;
}

/** An event of a calendar (top-level `calendars`) starts or ends, shifted by `offset` ("-12h": 12 hours before). */
export interface CalendarTrigger {
  type: "calendar";
  calendar: string;
  match?: string; // text in the summary, case-insensitive
  event?: "start" | "end"; // default start
  offset?: string; // "-1h", "+15m"
}

/** A value of a UPS (top-level `ups`, NUT): onBattery, lowBattery, online, battery.charge, ... Fires like a poll trigger. */
export interface UpsTrigger extends Pick<Tracking, "for"> {
  type: "ups";
  ups: string;
  field: string;
  value?: unknown;
  above?: number;
  below?: number;
}

/** A value of a named source for if.ups. */
export interface UpsCondition {
  ups: string;
  field: string;
  value?: unknown;
  above?: number;
  below?: number;
}

/** A river/lake level (top-level `water`), cm: fires like a poll trigger. */
export interface WaterTrigger extends Pick<Tracking, "for"> {
  type: "water";
  gauge: string;
  field?: "level" | "trend"; // default level
  value?: unknown;
  above?: number;
  below?: number;
}

/** A quote of a symbol (top-level `stocks`): price, or change in % against the previous close. Fires like a poll trigger; rise/drop also work. */
export interface StockTrigger extends Pick<Tracking, "for" | "rise" | "drop" | "within"> {
  type: "stock";
  symbol: string; // name in stocks.symbols
  field?: "price" | "change"; // default price
  value?: unknown;
  above?: number;
  below?: number;
}

/** An incoming HTTP call: POST /hooks/<hook> with the hook's token (top-level `webhooks`). Fires on every call, or when `path`/`query` matches. */
export interface WebhookTrigger {
  type: "webhook";
  hook: string; // name in webhooks
  path?: string; // field of the request body ("state", "data.temp"); without it the whole body
  query?: string; // instead of path: a URL parameter ("event" in /hooks/door?event=call)
  value?: unknown;
  above?: number;
  below?: number;
}

/** A new item of an RSS/Atom feed (top-level `rss`); the first fetch is the baseline. */
export interface RssTrigger {
  type: "rss";
  feed: string; // name in rss
  match?: string; // text in title or summary, case-insensitive, e.g. "outage"
}

/** The next departure of a watched stop (top-level `departures`); fires like a poll trigger. */
export interface DepartureTrigger extends Pick<Tracking, "for"> {
  type: "departure";
  stop: string; // name in departures.stops
  field?: "delay" | "cancelled" | "in"; // default delay (minutes)
  value?: unknown;
  above?: number;
  below?: number;
}

export interface StockCondition {
  symbol: string;
  field?: "price" | "change";
  value?: unknown;
  above?: number;
  below?: number;
}

export interface WaterCondition {
  gauge: string;
  field?: "level" | "trend";
  value?: unknown;
  above?: number;
  below?: number;
}

/** A variable (top-level `variables`) changed, optionally to `value`. */
export interface VariableTrigger {
  type: "variable";
  name: string;
  from?: string | number | boolean; // the value before: fires only on a change from it
  value?: string | number | boolean;
}

/** The grid operator's power limit (top-level `powerLimit`, §14a EnWG) starts, ends or changes. */
export interface LimitTrigger {
  type: "limit";
  event?: "start" | "end" | "change"; // default start
}

/** A maintenance counter (top-level `maintenance`) is due: its run time or its number of starts reached the limit. Fires once, again every `remind`. */
export interface MaintenanceTrigger {
  type: "maintenance";
  item?: string; // name in maintenance; left out: any item
}

/** An appliance (top-level `appliances`) started, is done, or was reset (emptied, switched off). */
export interface ApplianceTrigger {
  type: "appliance";
  appliance: string; // name in appliances
  event?: "start" | "done" | "reset"; // default done
}

/** An aggregate over several GAs (min, max, avg, sum, count) changes / enters a range; checked on each of their telegrams. */
export interface AggregateTrigger extends AggregateSpec {
  type: "aggregate";
  for?: string;
}

/** An ONVIF event of a device in the top-level `onvif` (motion, person, doorbell, ...): start/end edges. */
export interface OnvifTrigger {
  type: "onvif";
  camera: string; // name in onvif
  detect?: OnvifDetect; // friendly topic filter; default any
  topic?: string; // text in the topic, case-insensitive ("MyRuleDetector/PeopleDetect"); /status lists the seen ones
  source?: string; // a value of the event's source items, e.g. an NVR channel's video source token
  event?: "start" | "end"; // default start
}

/** A notify alert with ack (top-level `notify`) was acknowledged, escalated a step or timed out. */
export interface NotifyTrigger {
  type: "notify";
  rule?: string; // the rule whose notify action sent the alert; default: any
  event?: "ack" | "escalate" | "timeout"; // default ack
}

/** A new message in a mailbox of a mail account (top-level `mail`, imap); the first connect is the baseline. */
export interface MailTrigger {
  type: "mail";
  account?: string; // name in mail; may be left out when only one account has imap
  mailbox?: string; // default INBOX
  from?: string; // text in the sender ("Name <address>"), case-insensitive, or a /regex/
  subject?: string; // text or /regex/
  body?: string; // text or /regex/ in the decoded text (first 16 KB)
  markSeen?: boolean; // mark the message as read after the rule fired; default false
  moveTo?: string; // move the message to this folder after the rule fired, e.g. "Archive"
}

/**
 * OwnTracks (presence.owntracks): a person enters or leaves a zone (from the zones in the config, or a region
 * defined in the app), or their distance from home enters a range (edge, like value triggers).
 */
export interface ZoneTrigger {
  type: "zone";
  person?: string; // default: anyone
  zone?: string; // with event
  event?: "enter" | "leave"; // default enter
  distance?: { above?: number; below?: number }; // m from home, instead of zone
}

/**
 * A device nobody listed in `presence.people` shows up on a router (presence.routers): a guest, a new gadget, an
 * intruder. What a router already shows at start (or on its first poll) is the baseline and doesn't fire.
 */
export interface NetworkTrigger {
  type: "network";
  event?: "new"; // default new
  router?: string; // a name in presence.routers, default any
  ignore?: string[]; // MACs or prefixes of them ("a4:cf:12") that never fire (guest phones, your own gadgets)
}

/** A phone call on a FRITZ!Box (top-level callMonitor): ring (incoming), call (outgoing), connect, disconnect. */
export interface CallTrigger {
  type: "call";
  event?: CallEventName; // default ring
  from?: string | string[]; // caller number(s); "0171*" = prefix, "anonymous" = hidden number
  to?: string | string[]; // called number(s), same syntax
  answered?: boolean; // disconnect only: was the call connected (false = missed call)
}

export const CALL_EVENTS = ["ring", "call", "connect", "disconnect"] as const;
export type CallEventName = (typeof CALL_EVENTS)[number];

/**
 * A recorded value (top-level history) is far from its usual value at this hour of the day, learned from the
 * history: start once it lasted `for`, end when it is back to normal. Checked every minute.
 */
export interface AnomalyTrigger extends AnomalySpec {
  type: "anomaly";
  for?: string; // the anomaly must last this long (checked each minute)
  event?: "start" | "end"; // default start
  immediate?: boolean; // an anomaly already going on at the first check (start/reload) fires right away (default: baseline)
}

export const ONVIF_DETECTS = ["any", "motion", "person", "vehicle", "animal", "face", "package", "visitor", "line", "intrusion", "tamper", "input"] as const;
export type OnvifDetect = (typeof ONVIF_DETECTS)[number];

/** A wallbox (top-level `ocpp`): connection, connector status, transactions, meter values. */
export interface OcppTrigger {
  type: "ocpp";
  charger: string; // name in ocpp.chargers
  event: (typeof OCPP_EVENTS)[number];
  connector?: number; // default any
  status?: OcppStatus | OcppStatus[]; // event status: the new status
  from?: OcppStatus | OcppStatus[]; // event status: the status before
  idTag?: string; // event start/stop: only this card / app id
  field?: (typeof OCPP_FIELDS)[number]; // event meter: fire on edges of this value (like poll triggers)
  value?: unknown;
  above?: number;
  below?: number;
  for?: string;
}

/** Connector states of StatusNotification (OCPP 1.6). */
export const OCPP_STATUSES = ["Available", "Preparing", "Charging", "SuspendedEVSE", "SuspendedEV", "Finishing", "Reserved", "Unavailable", "Faulted"] as const;
export type OcppStatus = (typeof OCPP_STATUSES)[number];
export const OCPP_EVENTS = ["connected", "disconnected", "status", "start", "stop", "meter"] as const;
export const OCPP_FIELDS = ["power", "energy", "sessionEnergy", "current", "soc"] as const;
export const OCPP_COMMANDS = ["start", "stop", "limit", "clear", "unlock", "reset", "available", "unavailable"] as const;

export type Trigger =
  | OcppTrigger
  | NotifyTrigger
  | ZoneTrigger
  | CallTrigger
  | SnmpTrigger
  | P1Trigger
  | DerivedTrigger
  | NetworkTrigger
  | AnomalyTrigger
  | ApplianceTrigger
  | MaintenanceTrigger
  | MailTrigger
  | OnvifTrigger
  | WebhookTrigger
  | RssTrigger
  | DepartureTrigger
  | AggregateTrigger
  | LimitTrigger
  | VariableTrigger
  | StockTrigger
  | WaterTrigger
  | UpsTrigger
  | CalendarTrigger
  | MoonTrigger
  | BusLoadTrigger
  | SequenceTrigger
  | PressesTrigger
  | SilentTrigger
  | SunTrigger
  | RenewableTrigger
  | EarthquakeTrigger
  | WarningTrigger
  | AircraftTrigger
  | TelegramTrigger
  | ScheduleTrigger
  | MqttTrigger
  | HttpTrigger
  | ModbusTrigger
  | GridTrigger
  | PriceTrigger
  | WeatherTrigger
  | ReachableTrigger;
/** Triggers that look at a value (all but schedule, grid, price and reachable): value/above/below, increase, for. */
export type ValueTrigger = TelegramTrigger | MqttTrigger | HttpTrigger | ModbusTrigger | SnmpTrigger | P1Trigger | DerivedTrigger | WeatherTrigger;
export const isValueTrigger = (t: Trigger): t is ValueTrigger =>
  ["telegram", "mqtt", "http", "modbus", "snmp", "p1", "derived", "weather", "space"].includes(t.type);
export type PollTrigger = HttpTrigger | ModbusTrigger | SnmpTrigger | P1Trigger | DerivedTrigger;
export const isPollTrigger = (t: Trigger): t is PollTrigger => t.type === "http" || t.type === "modbus" || t.type === "snmp" || t.type === "p1" || t.type === "derived";

/** Last known value of a group address (from the bus, our own writes, or a read at connect). */
export interface StateCondition {
  ga: string; // must be in groupAddresses
  group?: string; // instead of ga: a name in groups; every member must match, or with match: any one of them
  match?: "all" | "any"; // group only, default all
  interface?: string; // default: the first interface
  value?: unknown;
  above?: number;
  below?: number;
}

/** Extra conditions checked after the trigger matched. All must hold. */
export interface Conditions {
  between?: [string, string]; // ["22:00", "06:00"] or ["sunset", "sunrise"] — wraps over midnight
  days?: Day[];
  months?: string[]; // ["dec", "jan"] or ranges ["nov..mar"] (wrap the year)
  date?: [string, string]; // ["12-01", "01-06"]: month-day range, inclusive, wraps New Year
  seasons?: Season[]; // meteorological: winter Dec-Feb (north; flipped when location.latitude < 0)
  state?: StateCondition[];
  home?: string[]; // presence: at least one of these people is home
  away?: string[]; // presence: all of these people are away
  zone?: Record<string, string | string[]>; // OwnTracks: person -> zone(s) they are in now (any of them)
  distance?: Record<string, { above?: number; below?: number }>; // OwnTracks: person -> m from home
  grid?: "up" | "unstable" | "down"; // state of the grid monitor
  price?: { below?: number; above?: number; cheapest?: number; expensive?: number; of?: string }; // current electricity price (top-level `prices`); cheapest/expensive: in the cheapest/dearest N % of the next `of` (default 24h)
  tariff?: string | string[]; // a window of the top-level `tariffs` is on now (any of them)
  weather?: WeatherCondition[]; // values from the weather feed (top-level `weather`)
  sun?: { azimuth?: [number, number]; elevation?: { above?: number; below?: number } }; // sun position (needs location)
  renewable?: { below?: number; above?: number }; // current renewable share in % (top-level `renewables`)
  space?: WeatherCondition[]; // values from the space feed (top-level `space`)
  warning?: { severity?: Severity; match?: string; source?: string }; // any such official warning active now
  reachable?: string[]; // monitors (top-level `monitors`) that must all be up
  unreachable?: string[]; // monitors that must all be down
  moon?: { illumination?: { above?: number; below?: number }; waxing?: boolean }; // lit part of the moon in %
  calendar?: { calendar: string; match?: string }; // an event of that calendar is on now
  ups?: UpsCondition[]; // UPS values (top-level `ups`)
  water?: WaterCondition[]; // gauge levels (top-level `water`)
  stock?: StockCondition[]; // quotes (top-level `stocks`)
  holiday?: boolean; // today is a public holiday (top-level `holidays`)
  schoolHoliday?: boolean; // today is in the school holidays (holidays.school)
  limited?: boolean; // the grid operator's power limit is active (top-level `powerLimit`)
  ocpp?: Record<string, OcppStatus | OcppStatus[]>; // { garage: Charging }: any connector of the charger has that status
  appliance?: Record<string, ApplianceState | ApplianceState[]>; // { washer: running } or { dryer: [running, done] }
  variable?: Record<string, string | number | boolean | { above?: number; below?: number }>; // { mode: away, guests: false }
  aggregate?: AggregateSpec[]; // e.g. { gas: [...], fn: min, below: 18 }; count + match: n of them have that value
  fired?: { rule: string; within: string }; // that rule fired within the last `within` (use not: for "didn't")
  seen?: SeenCondition[]; // each: a telegram / MQTT message (with that value) came within `within`
  climate?: ClimateCondition[]; // dew point, absolute humidity, mold risk, airing, from temperature and humidity addresses
  derived?: DerivedCondition[]; // a value of the top-level `derived` section
  compare?: CompareCondition[]; // a formula over live values compared on the spot: { expr: "inside - outside", inputs: {...}, above: 1 }
  history?: HistoryCondition[]; // recorded values (top-level history): { ga: 1/2/3, window: 24h, stat: avg, above: 21 }
  anomaly?: AnomalySpec[]; // each: that recorded value is unusual now, like the anomaly trigger (without for)
  any?: Conditions[]; // at least one of these blocks holds (each block: all of its conditions)
  not?: Conditions; // this block does not hold (as a whole)
}

/** Climate values of a room, computed from its temperature and humidity addresses: compared with value / above / below. */
export const CLIMATE_FIELDS = ["dewPoint", "absoluteHumidity", "moldRisk", "airing"] as const;
export interface ClimateCondition {
  temperature: string; // GA of the room temperature in °C (must be in groupAddresses)
  humidity: string; // GA of the relative humidity in %
  interface?: string;
  field?: (typeof CLIMATE_FIELDS)[number]; // dewPoint (°C, default) | absoluteHumidity (g/m³) | moldRisk (% humidity at `surface`; 80+ feeds mold) | airing (g/m³ drier outside than inside; needs the weather feed)
  surface?: string; // moldRisk: GA of the temperature of the coldest wall / window in °C
  value?: unknown;
  above?: number;
  below?: number;
}

/** A telegram (ga) or MQTT message (topic), optionally with a value, seen within `within` ("motion in the last 10 minutes"). */
export interface SeenCondition {
  ga?: string;
  interface?: string;
  topic?: string;
  path?: string;
  value?: unknown;
  within: string;
}

/** A condition block and all blocks nested in it (any / not). */
export function* conditionBlocks(c?: Conditions): Generator<Conditions> {
  if (!c || typeof c !== "object") return;
  yield c;
  for (const x of Array.isArray(c.any) ? c.any : []) yield* conditionBlocks(x);
  yield* conditionBlocks(c.not);
}

/** A weather value that must match (unknown never matches). */
export interface WeatherCondition {
  field: string;
  value?: unknown;
  above?: number;
  below?: number;
}

/** Where a Modbus value comes from: a register, or a named SunSpec point (then no register/kind/format/...). */
export type ModbusSource = Omit<ModbusTarget, "register"> & { register?: number; sunspec?: string };

/** One grid check: a value source and what "grid OK" looks like (value / above / below). */
export interface GridCheck {
  name?: string; // label in /status and {{reason}}, default: the source
  modbus?: ModbusSource; // e.g. a meter's phase voltage { host, unit, sunspec: meter.PhVphA }
  ga?: string; // or a KNX GA (grid relay on a binary input, RMS voltage of an energy actuator), must be in groupAddresses
  interface?: string;
  /** ga only: a value older than this counts like an unreachable meter (devices that stop sending); a read is sent at half of it. */
  maxAge?: string;
  /** Judge the value by the region's limits: voltage (outage -> down, outside normal -> unstable) or frequency (-> unstable). */
  measure?: "voltage" | "frequency";
  value?: unknown;
  above?: number;
  below?: number;
}

/**
 * Grid monitor: polls the checks every `every`. Grid down when any check fails for `downAfter`, up again once
 * all checks pass for `upAfter` without interruption (stability). Assumed up at start.
 */
export interface GridConfig {
  every?: string; // default "2s"
  downAfter?: string; // default "5s"
  upAfter?: string; // default "1m"
  /** A modbus check that doesn't answer: "down" (default: meters are usually powered by the grid) or "ignore". */
  unreachable?: "down" | "ignore";
  /** Normal ranges for `measure` checks: eu (default), uk, au, na, nz, cn, in, kr, jp-east, jp-west. */
  region?: Region;
  /** Override the region's ranges, e.g. { frequency: [49.8, 50.2] } or { voltage: [220, 240] } for 240 V legs. */
  limits?: Partial<GridLimits>;
  /** A measure check outside its normal range this long = unstable. Default "10s". */
  unstableAfter?: string;
  checks: GridCheck[];
}

export type Day = "sun" | "mon" | "tue" | "wed" | "thu" | "fri" | "sat";

/**
 * Confirm a write via the actuator's status GA. Per attempt: write, wait `timeout` for a
 * status telegram with the expected value; if none, send a read to the status GA and wait
 * `timeout` again. Still nothing -> log, retry the write (up to `retries` more times).
 */
export interface Verify {
  ga: string; // status GA, must be in groupAddresses (needs a DPT to decode)
  value?: unknown; // expected status, default: the written value
  interface?: string; // default: the write's interface
  timeout?: string; // per wait, default "5s"
  retries?: number; // extra attempts after the first, default 2
  read?: boolean; // send a GroupValue_Read when no status came on its own, default true
  onFail?: Action[]; // run when all attempts failed; {{error}} holds the reason
}

/** Read the register (or SunSpec point) back after a modbus write and compare it with what was written. */
export interface ModbusVerify {
  after?: string; // wait before reading back, default "1s" (some devices apply writes with a delay)
  tolerance?: number; // allowed difference, default 0 (the read value must equal the encoded written one)
  onFail?: Action[]; // run when the value read back differs or the read fails; {{error}} holds the reason
}

/** One rung of an `escalate` ladder: its actions run `after` this long from the start of the action (rungs in rising order). */
export interface EscalateStep {
  after: string; // "0s", "30s", "10m"
  then: Action[];
}

/** A script with parameters: `params` is a list of required names, or a mapping of names to defaults (null: no default, required). */
export interface ScriptDef {
  params?: string[] | Record<string, unknown>;
  then: Action[];
}

export type Action =
  | { action: "write"; interface?: string; ga: string; group?: string; value: unknown; dpt?: string; verify?: Verify } // group (a name in groups) instead of ga: one write per member
  | { action: "read"; interface?: string; ga: string; group?: string }
  | { action: "fade"; interface?: string; ga: string; from?: number | string; state?: string; to: number | string; over: string; every?: string; dpt?: string } // a ramp: whole steps from `from` (default: the last known value of ga, or of state, its status address) to `to` over `over`, at most one write per `every` (default 2s)
  | { action: "log"; message: string }
  | {
      action: "webhook";
      url: string;
      method?: string; // default POST
      headers?: Record<string, string>;
      body?: unknown; // default {"trigger": <event>}; strings are sent as is, others as JSON
      timeout?: string; // default "10s"
    }
  | { action: "mqtt"; topic: string; payload?: unknown; retain?: boolean; qos?: 0 | 1 | 2 }
  | { action: "delay"; for: string }
  | { action: "call"; script: string; with?: Record<string, unknown> } // a named list of `scripts`, inlined at load (with: its parameters)
  | { action: "repeat"; times: number; every?: string; then: Action[] } // run `then` times times, `every` apart (blink)
  | { action: "escalate"; steps: EscalateStep[]; while?: Conditions } // a ladder: each step's actions run `after` that long, until `while` stops holding
  | TcpAction
  | UdpAction
  | { action: "wol"; mac: string; address?: string; port?: number } // address: broadcast IP, default 255.255.255.255
  | ({ action: "modbus"; value: unknown; verify?: boolean | ModbusVerify } & ModbusSource) // register, or a writable sunspec point
  | { action: "rule"; rule: string; enabled: boolean | string } // pause (false) / resume (true) a rule until restart; may be a {{placeholder}}
  | { action: "set"; variable: string; value: unknown } // set a variable (top-level `variables`); value may be a {{placeholder}}
  | { action: "serviced"; item: string } // the item of `maintenance` was serviced (filter changed): its counter starts at zero
  | { action: "ack"; rule: string } // acknowledge the pending notify alert(s) of a rule: stops their escalation
  | SayAction
  | SoundAction
  | NotifyAction
  | EmailAction
  | WledAction
  | HueAction
  | ({ action: "ocpp" } & OcppCommand);

/** A command to a wallbox (ocpp action). limit, gridPower and the like may be {{placeholders}}. */
export interface OcppCommand {
  charger: string; // name in ocpp.chargers
  command: (typeof OCPP_COMMANDS)[number];
  connector?: number; // start: let the box pick; stop / tx limit: the one charging; limit / availability: 0 = whole box; unlock: 1; clear: default all
  idTag?: string; // start: default the charger's idTag
  limit?: number | string; // limit: in unit (0 = pause)
  gridPower?: number | string; // limit: instead of limit, W at the grid connection (+ import, - export)
  reserve?: number; // gridPower: W kept for the house, default 0
  min?: number; // gridPower: below this the box pauses (0), default 6 A
  max?: number; // gridPower: cap
  unit?: "A" | "W"; // default A
  phases?: number; // numberPhases in the profile; gridPower: phases for W -> A, default 3
  profile?: "default" | "tx"; // TxDefaultProfile (default, stays) or TxProfile (this transaction only)
  stackLevel?: number; // default 0
  hard?: boolean; // reset: hard instead of soft
  timeout?: string; // wait for the answer, default ocpp.timeout
}

export const NOTIFY_PRIORITIES = ["low", "normal", "high", "urgent"] as const;
export type NotifyPriority = (typeof NOTIFY_PRIORITIES)[number];

/** A push message to named targets (top-level `notify.targets`). Text fields may be {{placeholders}}. */
export interface NotifyAction {
  action: "notify";
  to: string | string[]; // target name(s) in notify.targets
  title?: string;
  message: string;
  priority?: NotifyPriority; // overrides the target's priority
  click?: string; // URL to open when the message is tapped (ntfy, gotify)
  tags?: string[]; // ntfy tags / emojis, added to the target's
  attach?: string; // a name in `snapshots`: the picture is sent with the message (ntfy, Pushover, Telegram; Gotify has no attachments)
  ack?: NotifyAck;
}

/** Wait for a human to acknowledge; without an ack in time, run the escalation steps one after another. */
export interface NotifyAck {
  within: string; // wait before each step (and after the last one, then the alert times out), e.g. "5m"
  escalate?: NotifyEscalation[];
}

/** One escalation step: notify more targets (`to`) or run actions (`then`), after `after` (default: ack.within). */
export interface NotifyEscalation {
  to?: string | string[];
  then?: Action[];
  after?: string;
}

/** An ntfy action button (max 3 per message, the ack button counts). */
export interface NtfyButton {
  action: "view" | "http";
  label: string;
  url: string;
  method?: string; // http, default POST
  headers?: Record<string, string>; // http
  body?: string; // http
  clear?: boolean; // dismiss the notification after the tap
}

export interface NtfyTarget {
  url?: string; // server, default https://ntfy.sh
  topic: string;
  token?: string; // access token; use ${VAR}
  priority?: number | string; // 1-5 or min, low, default, high, max, urgent
  tags?: string[];
  click?: string;
  actions?: NtfyButton[];
}

export interface PushoverTarget {
  token: string; // application token; use ${VAR}
  user: string; // user or group key; use ${VAR}
  device?: string;
  sound?: string;
  retry?: string; // emergency (ack) messages: repeat every, default "1m" (at least 30s)
  expire?: string; // emergency: stop repeating after, default "1h" (at most 3h)
  url?: string; // API base, default https://api.pushover.net
}

export interface TelegramTarget {
  token: string; // bot token from @BotFather; use ${VAR}
  chat: string | number; // chat id
  url?: string; // API base, default https://api.telegram.org
}

export interface GotifyTarget {
  url: string; // server
  token: string; // application token; use ${VAR}
  priority?: number; // 0-10
}

/** A named push target: exactly one provider. */
/**
 * Quiet hours of a notify target: messages without an ack that come in between `from` and `to` (times or sun times, wrapping midnight)
 * wait and arrive as one digest when the window ends. A message of priority `allow` or higher (default high) and every alert with
 * an ack goes through at once. `drop: true` throws the held messages away instead.
 */
export interface QuietConfig {
  from: string;
  to: string;
  allow?: NotifyPriority;
  drop?: boolean;
}

export interface NotifyTargetConfig {
  quiet?: QuietConfig;
  ntfy?: NtfyTarget;
  pushover?: PushoverTarget;
  telegram?: TelegramTarget;
  gotify?: GotifyTarget;
}

export interface NotifyConfig {
  /** Public base URL of this server (reverse proxy) for ack links/buttons, e.g. https://knx.example.org. */
  ackUrl?: string;
  timeout?: string; // per send, default "10s"
  targets: Record<string, NotifyTargetConfig>;
}

/** Send an email through a mail account's smtp server (top-level `mail`). Fields may hold {{placeholders}}. */
/** A camera picture for `attach`: the URL answers with a jpeg / png / gif / webp (placeholders of the trigger event are filled in, e.g. a Frigate event id). */
export interface SnapshotConfig {
  url: string;
  headers?: Record<string, string>; // e.g. { Authorization: "Basic ${CAM_AUTH}" }
  timeout?: string; // default "10s"
}

export interface EmailAction {
  action: "email";
  account?: string; // name in mail; may be left out when only one account has smtp
  to: string | string[]; // "a@example.com", "Name <a@example.com>", a list, or comma-separated
  subject: string;
  body?: string; // plain text
  attach?: string; // a name in `snapshots`: the picture goes along as an attachment
}

/**
 * Philips Hue via the bridge's local v2 API. Target: light, room or zone (name or id), or a scene
 * (optionally with room/zone to pick among same-named scenes). Any field may be a {{placeholder}}.
 */
export interface HueAction {
  action: "hue";
  bridge: string; // bridge IP or hostname (https), or a full base URL
  key: string; // application key from `bun run hue pair <bridge>`; use ${HUE_KEY}
  light?: string;
  room?: string;
  zone?: string;
  scene?: string;
  on?: boolean | "toggle" | string;
  brightness?: number | string; // 0..100 % (0 = off), fits KNX DPT 5.001
  color?: string | [number, number, number]; // "#rrggbb" or [r,g,b]
  kelvin?: number | string; // color temperature 2000..6500 K
  transition?: string | number; // "2s" or seconds (0.5)
  timeout?: string; // default "5s"
  state?: Record<string, unknown>; // raw CLIP v2 fields, win over the friendly ones
}

/** WLED JSON API. Any field may be a {{placeholder}}. `state` is passed through raw and wins. */
export interface WledAction {
  action: "wled";
  host: string; // controller IP or hostname[:port], or a full http(s):// base URL
  timeout?: string; // default "5s"
  on?: boolean | "toggle" | string;
  brightness?: number | string; // 0..100 %, maps to bri 0..255 (fits KNX DPT 5.001)
  preset?: number | string; // ps
  color?: string | [number, number, number]; // "#rrggbb" or [r,g,b], primary color of the segment
  cct?: number | string; // white spectrum 0 (warm) .. 255 (cold) -> seg cct (fits {{circadian.cct}})
  effect?: number | string; // fx id
  segment?: number | string; // segment id, default: WLED's main segment
  transition?: string | number; // "2s" or seconds (0.5) -> tt
  state?: Record<string, unknown>; // raw /json/state fields
}

/** What the tcp and udp actions send: `send` (text, UTF-8) or `hex` (bytes), both may hold {{placeholders}}. */
interface SocketSend {
  host: string; // "ip:port" or "name:port"; no placeholders (an incoming message must not pick the target)
  send?: string; // text; use "double quotes" in YAML for \r\n
  hex?: string; // "50 57 4F 4E 0D": bytes instead of text
  timeout?: string; // default "3s"
}

/** Open a TCP connection to host:port, send, and close, or wait for a reply that contains `expect` (the action fails without it). */
export interface TcpAction extends SocketSend {
  action: "tcp";
  expect?: string;
}

/** Send one UDP datagram to host:port (a broadcast address works): Art-Net, sACN, magic packets, simple device commands. */
export interface UdpAction extends SocketSend {
  action: "udp";
}

/** Speak a text on one or more speakers of the top-level `speech` section. Fields may hold {{placeholders}}. */
export interface SayAction {
  action: "say";
  text: string; // at most 600 characters
  speaker: string | string[]; // names in speech.speakers
  volume?: number | string; // 0-100 %; sonos: the old volume comes back afterwards
  voice?: string; // overrides the engine's voice (piper: voice name, openai: voice)
}

export const BUILTIN_SOUNDS = ["chime", "doorbell", "beep", "alarm", "success"] as const;
export type BuiltinSound = (typeof BUILTIN_SOUNDS)[number];
/** File types a speaker can play (by extension). */
export const SOUND_FILE_TYPES = ["mp3", "wav", "flac", "ogg", "m4a", "aac"] as const;

/**
 * Play a sound on Sonos / UPnP speakers of the top-level `speech` section: one of the built-in sounds, a `file` (served by this server),
 * or a `url` the speaker fetches itself. Exactly one of the three. The old volume and music come back afterwards.
 */
export interface SoundAction {
  action: "sound";
  speaker: string | string[]; // names in speech.speakers (type sonos or upnp)
  sound?: string; // chime | doorbell | beep | alarm | success (may be a {{placeholder}})
  file?: string; // absolute path of an mp3, wav, flac, ogg, m4a or aac file, at most 10 MB (no placeholders)
  url?: string; // http(s) URL of a clip on your network
  volume?: number | string; // 0-100 %
}

/**
 * The text-to-speech engine: Piper's HTTP server (type piper, the default: url = the server's base URL, WAV audio)
 * or an OpenAI-compatible /v1/audio/speech endpoint (type openai: url = the full endpoint).
 */
export interface SpeechEngineConfig {
  type?: "piper" | "openai";
  url: string;
  voice?: string;
  speaker?: string | number; // piper: speaker name or id of multi-speaker voices
  speed?: number; // 1 = normal, 1.25 = faster
  model?: string; // openai: default tts-1
  format?: "mp3" | "wav"; // openai: default mp3 (piper always answers wav)
  apiKey?: string; // sent as a Bearer token; use ${VAR}
  timeout?: string; // default "30s"
}

/** Where an announcement comes out: a Sonos or another UPnP/DLNA renderer (plays the engine's audio), or MQTT / HTTP (get the text). */
export type SpeakerConfig =
  | { type: "sonos"; host: string; volume?: number; resume?: boolean } // resume: put the music back (default true)
  | { type: "upnp"; url: string; volume?: number; resume?: boolean } // url: the renderer's device description, like http://192.168.1.70:49152/description.xml
  | { type: "mqtt"; topic: string; payload?: unknown; retain?: boolean } // payload default: the text; {{text}}, {{volume}}, {{speaker}}
  | { type: "http"; url: string; method?: string; headers?: Record<string, string>; body?: unknown; timeout?: string }; // body default { text }

/** Text to speech for the say action. */
export interface SpeechConfig {
  engine?: SpeechEngineConfig; // needed by sonos speakers
  baseUrl?: string; // public URL of this server as the speakers see it (they fetch /tts/<id>.<ext> there); needed by sonos speakers
  speakers: Record<string, SpeakerConfig>;
}

export interface MqttConfig {
  url: string; // mqtt://, mqtts://, ws://, wss://
  username?: string;
  password?: string;
  clientId?: string;
  /** Mirror bus telegrams to <prefix>/<interface>/<ga> as JSON {value, src, event, name, ts}. */
  publishTelegrams?: { prefix?: string; retain?: boolean };
  /** Home Assistant MQTT discovery for the top-level `entities` (also what Alexa, Google Home and HomeKit see through HA). */
  discovery?: DiscoveryConfig;
}

export interface DiscoveryConfig {
  prefix?: string; // discovery topic prefix, default "homeassistant" (HA's default)
  base?: string; // topic prefix of states and commands, default "knx-actions"
  node?: string; // the device's id in HA, default "knx-actions"
  name?: string; // the device's name in HA, default "KNX house"
}

/** A group address pair: write `command`, read back `state` (the actuator's status object; left out: the command is assumed to work). */
export interface EntityGa {
  command: string;
  state?: string;
}

export const ENTITY_TYPES = ["light", "switch", "cover", "sensor", "binary_sensor", "scene", "climate"] as const;

/**
 * Something that shows up in Home Assistant (and from there in Alexa, Google Home, HomeKit) through MQTT discovery.
 * light/switch: `command` (+ `state`); light also `brightness`, `colorTemp`. cover: `move` (up/down), `stop`, `position`.
 * sensor/binary_sensor: `state`. scene: `command` + `value` (the raw value written to the scene GA).
 * climate (a thermostat: heating, floor heating, AC): `setpoint`, `temperature`, `enable`, `preset`, `active`.
 */
export interface EntityConfig {
  type: (typeof ENTITY_TYPES)[number];
  name: string;
  area?: string; // suggested area in HA
  interface?: string; // default: the first KNX interface
  command?: string;
  state?: string;
  brightness?: EntityGa; // light, 0-100 % (DPT 5.001)
  colorTemp?: EntityGa & { min?: number; max?: number }; // light, kelvin (DPT 7.600); min/max default 2200/6500
  move?: string; // cover: up/down GA (DPT 1.008, true = down)
  stop?: string; // cover: stop GA (DPT 1.007)
  position?: EntityGa; // cover: 0-100 % (DPT 5.001)
  invert?: boolean; // cover position: KNX 0 % = open, HA 100 % = open: inverted by default
  unit?: string; // sensor
  class?: string; // sensor / binary_sensor: HA device class (temperature, humidity, power, window, motion, ...)
  precision?: number; // sensor: decimals
  value?: number; // scene: the value written to `command`
  // climate
  setpoint?: EntityGa; // target temperature (DPT 9.001)
  temperature?: string; // current room temperature GA (DPT 9.001)
  enable?: EntityGa; // on / off (DPT 1.001 / 1.003): "off" and "heat"/"cool" in HA; without it the thermostat is always on
  preset?: EntityGa; // HVAC mode (DPT 20.102): none = Auto, comfort, away = Standby, eco = Economy, protection = Building protection
  active?: string; // GA that is true while it is heating / cooling (a valve or actuator status, DPT 1.001): HA shows "heating" or "idle"
  kind?: "heat" | "cool"; // default heat
  min?: number; // target range, default 10..30 °C
  max?: number;
  step?: number; // default 0.5
}

export interface Rule {
  name: string;
  enabled?: boolean; // default true
  when: Trigger;
  if?: Conditions;
  then: Action[];
  /** Lock time after firing, e.g. "90s", "30m", "2h", "1h30m", "1d". Triggers during the lock are ignored. */
  cooldown?: string;
  /**
   * What happens when the rule fires while an earlier run is still busy (e.g. in a delay).
   * restart (default): the earlier run is canceled. parallel: both keep running.
   */
  mode?: "restart" | "parallel";
  /**
   * Circuit breaker for a rule that loops or flaps: more than `count` runs within `per` pauses the rule (like the `rule` action,
   * until it is resumed or the server restarts), says so in the trace and the log, and sends a push to `notify`.
   */
  maxFires?: { count: number; per: string; notify?: string | string[] };
}

const DURATION = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?(?:(\d+)ms)?$/;

/** "-12h" -> -43200000, "+15m" -> 900000; null if malformed. */
export function parseOffset(s: string): number | null {
  const m = typeof s === "string" ? /^([+-])(.+)$/.exec(s.trim()) : null;
  const d = m ? parseDuration(m[2]!) : null;
  return d === null ? null : m![1] === "-" ? -d : d;
}

/** "1h30m" -> milliseconds ("500ms" works too). Returns null if malformed. */
export function parseDuration(s: string): number | null {
  if (typeof s !== "string") return null;
  const m = DURATION.exec(s.trim());
  if (!m || !s.trim()) return null;
  const [d, h, min, sec, ms] = m.slice(1).map((x) => Number(x ?? 0)) as [number, number, number, number, number];
  return (((d * 24 + h) * 60 + min) * 60 + sec) * 1000 + ms;
}

/**
 * Who is home: a person is home while any of their devices was seen within `awayAfter`. Seen by the kernel's ARP
 * table (Linux, host networking) and/or by routers that list their connected devices.
 */
export interface PresenceConfig {
  every?: string; // ARP probe interval, default "15s"
  awayAfter?: string; // default "10m"
  arp?: boolean; // ARP probing; default true without routers, false with
  routers?: Record<string, RouterConfig>;
  owntracks?: OwnTracksConfig;
  people: Record<string, string[]>; // name -> devices they carry (phones, watches, ...): MACs, or hostnames as the router reports them; [] with owntracks only
}

/**
 * OwnTracks (presence.owntracks): the app reports the phone's location over MQTT (owntracks/<user>/<device>) or
 * HTTP (POST /owntracks). Inside the home zone counts as home, leaving it as away at once; zone triggers and
 * if.zone / if.distance use the zones.
 */
export interface OwnTracksConfig {
  users: Record<string, string>; // OwnTracks user ("anna") or user/device ("anna/phone") -> person in presence.people
  topic?: string; // MQTT base topic, default "owntracks" (used when top-level mqtt is set)
  http?: Record<string, string>; // HTTP mode: user -> password (Basic auth) for POST /owntracks; use ${VAR}
  maxAccuracy?: number; // m, default 200: fixes less accurate than this are ignored
  keepFor?: string; // a fix inside home counts this long without a newer message, default "1d"
  zones?: Record<string, OwnTracksZone>; // "home" is always there (default: location, radius 100)
  distance?: boolean; // /status shows distance from home, age, battery and accuracy of the last fix; default false (privacy)
  coordinates?: boolean; // /status shows latitude/longitude of the last fix; default false (privacy)
}

/** A circle; home defaults to the top-level location. */
export interface OwnTracksZone {
  latitude?: number;
  longitude?: number;
  radius?: number; // m, default 100
}

export const ROUTER_TYPES = ["fritzbox", "glinet", "unifi", "openwrt", "pfsense", "opnsense"] as const;
export type RouterType = (typeof ROUTER_TYPES)[number];

/** A router, access point or firewall that lists the devices connected to it (presence.routers). */
export interface RouterConfig {
  type: RouterType;
  host: string; // IP or hostname, or a URL with scheme and port ("https://192.168.178.1:49443")
  user?: string; // fritzbox, glinet (root), unifi without apiKey, openwrt (root)
  password?: string; // use ${VAR}
  apiKey?: string; // unifi (Integration API), pfsense (pfREST), opnsense (key)
  apiSecret?: string; // opnsense (secret)
  site?: string; // unifi: site name or internal reference, default "default"
  every?: string; // poll interval, default "30s", at least "10s"
  keepFor?: string; // while the router fails, its last list still counts this long; default "5m"
  leases?: boolean; // openwrt: also count devices with a DHCP lease (wired ones), default false
  onFail?: "away" | "home"; // after keepFor: devices age out (away, default) or everyone counts as home
}

/** One window of a tariff: times (wraps midnight), days it starts on, months. Without `between` it is the whole day. */
export interface TariffWindow {
  between?: [string, string]; // ["06:00", "22:00"] or ["sunset", "sunrise"]
  days?: Day[];
  months?: string[]; // ["nov..mar"]
}

/** Day-ahead electricity prices, fetched every `every`. */
export interface PricesConfig {
  source: "energy-charts" | "awattar" | "tibber" | "nordpool" | "octopus";
  zone?: string; // energy-charts: bidding zone like "DE-LU", "AT", "FR", "NL"; awattar: de (default) or at; nordpool: delivery area like "SE3", "NO1", "DK1", "FI"; octopus: region letter A-P (Agile)
  token?: string; // tibber: API token, use ${TIBBER_TOKEN}
  currency?: string; // nordpool: "EUR" (default) or the area's own currency like "SEK", "NOK", "DKK"
  product?: string; // octopus: tariff product code, default "AGILE-24-10-01" (Octopus renames Agile about once a year)
  every?: string; // default "1h"
}

/** Weather and forecast from Open-Meteo for config.location, fetched every `every`. */
export interface WeatherConfig {
  every?: string; // default "15m"
  url?: string; // default https://api.open-meteo.com/v1/forecast (or a self-hosted Open-Meteo)
  /** Rough PV yield for today.pv / tomorrow.pv: daily irradiation (kWh/m²) x kwp x factor. */
  pv?: { kwp: number; factor?: number };
  /** Also fetch air quality and pollen (air.* / pollen.* fields) from Open-Meteo's air-quality API. */
  air?: boolean;
}

/** Renewable share of the public grid from energy-charts (/signal), per 15 minutes. */
export interface RenewablesConfig {
  country: string; // "de", "at", "ch", "fr", ...
  every?: string; // default "15m"
}

/** Space weather and the ISS: NOAA planetary Kp index, ISS position (wheretheiss.at). Needs location. */
export interface SpaceConfig {
  every?: string; // default "1m"
}

/** USGS earthquake feed (last hour, worldwide), polled every `every`. Needs location for `within`. */
export interface EarthquakesConfig {
  every?: string; // default "1m"
}

/** One warning source: nws (US, needs location), dwd (Germany via Bright Sky, needs location), nina (Germany,
 * region = 12-digit ARS of the district), meteoalarm (Europe, country + area name). */
export interface WarningSource {
  source: "nws" | "dwd" | "nina" | "meteoalarm";
  region?: string; // nina: ARS like "091620000000"
  country?: string; // meteoalarm: feed name like "germany", "austria", "united-kingdom"
  area?: string; // meteoalarm: part of the area name (or its geocode), e.g. "Stadt Jena"
}

export interface WarningsConfig {
  sources: WarningSource[];
  every?: string; // default "5m"
}

/**
 * A reachability monitor: probes `targets` ("host:port" = TCP connect, "http(s)://..." = 2xx/3xx answer) every
 * `every`. Down when no target answered for `downAfter`, up again when one answers for `upAfter`.
 */
export interface MonitorConfig {
  targets: string[];
  every?: string; // default "30s"
  timeout?: string; // per probe, default "5s" (at most half of every)
  downAfter?: string; // default "1m"
  upAfter?: string; // default "30s"
}

/** ADS-B aircraft positions, polled every `every`. */
export interface AircraftConfig {
  url: string; // readsb/tar1090 aircraft.json, adsb.lol / adsb.fi /v2/point/..., or OpenSky /api/states/all?...
  every?: string; // default "2s"
  lostAfter?: string; // a position older than this (or no data at all for this long) = gone; default "30s"
  center?: Location; // default: location
}

/** An iCalendar (ICS) feed: an export / "secret address" URL, fetched every `every`. */
export interface CalendarConfig {
  url: string; // https:// or webcal://
  headers?: Record<string, string>; // e.g. { Authorization: "Basic ${CALDAV_AUTH}" }
  every?: string; // default "15m"
}

/** Public holidays (Nager.Date) and optionally school holidays (OpenHolidays). */
export interface HolidaysConfig {
  country: string; // ISO code, "DE"
  region?: string; // subdivision, "DE-BY": regional public holidays and school holidays of that state
  school?: boolean; // also fetch school holidays (OpenHolidays API; mostly European countries)
  every?: string; // default "1d"
}

/** A UPS behind a NUT server (upsd). */
export interface UpsConfig {
  host: string; // "192.168.1.5" or "192.168.1.5:3493"
  ups?: string; // NUT name of the UPS, default "ups" (upsc -l lists them)
  every?: string; // default "5s"
}

/** One gauge: pegelonline (station name or UUID), ea (England, station id), usgs (site number). */
export interface WaterGauge {
  source: "pegelonline" | "ea" | "usgs";
  station: string;
}

/** Quotes from Yahoo Finance: name → symbol (AAPL, SAP.DE, ^GDAXI, EURUSD=X, BTC-EUR). */
export interface StocksConfig {
  symbols: Record<string, string>;
  every?: string; // default "5m"
}

/** An incoming webhook: POST /hooks/<name> with this token (Authorization: Bearer, or ?token=). */
export interface WebhookConfig {
  token: string; // at least 16 characters; use ${VAR}
  get?: boolean; // also accept GET (devices that can only call a URL, like door intercoms); default false
}

/** An ONVIF device: camera, NVR or door intercom. Events through a PullPoint subscription (no callback to us). */
export interface OnvifConfig {
  host: string; // IP or hostname
  port?: number; // ONVIF/HTTP port, default 80 (Reolink: 8000 on some models)
  user?: string; // a user with ONVIF rights
  password?: string; // use ${VAR}
  path?: string; // device service, default "/onvif/device_service"
}

/** Why a `ca` file can't be used (null = fine): must be a readable PEM file with a certificate. */
export function caFileError(path: unknown): string | null {
  if (typeof path !== "string" || !path.trim()) return "must be the path of a PEM file";
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    return `file "${path}" can't be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`;
  }
  return text.includes("-----BEGIN CERTIFICATE-----") ? null : `file "${path}" has no PEM certificate (-----BEGIN CERTIFICATE-----)`;
}

/** A mail server (smtp or imap section of a mail account). */
export interface MailServerConfig {
  host: string;
  port?: number; // smtp: 465 (implicit) / 587 (starttls) / 25 (none); imap: 993 / 143
  tls?: "implicit" | "starttls" | "none"; // default implicit on 465/993 or without a port, else starttls
  user?: string; // instead of the account's user
  password?: string; // use ${VAR}
  timeout?: string; // per command, default "30s"
  ca?: string; // PEM file of the CA that signed the server certificate (private CA / self-signed); instead of the account's ca
}

export interface ImapServerConfig extends MailServerConfig {
  idle?: boolean; // wait with IMAP IDLE when the server can (default true); else poll
  every?: string; // poll interval without IDLE, default "1m", at least "10s"
}

/** A mail account: smtp for the email action, imap for mail triggers (or both). */
export interface MailAccountConfig {
  user?: string; // login for smtp and imap, usually the address
  password?: string; // use ${VAR}
  from?: string; // sender, "KNX <alerts@example.com>"; default user
  ca?: string; // PEM file of a private CA for smtp and imap; certificates are always verified
  smtp?: MailServerConfig;
  imap?: ImapServerConfig;
}

/** The FRITZ!Box call monitor (TCP 1012; turn it on by dialing #96*5* from a phone on the box). */
export interface CallMonitorConfig {
  host: string; // IP or hostname of the FRITZ!Box
  port?: number; // default 1012
}

/** An RSS 2.0 or Atom feed. */
export interface RssFeedConfig {
  url: string;
  every?: string; // default "15m", at least "5m"
}

/** A stop to watch: the next departure that matches line/direction and leaves after `walk`. */
export interface DepartureWatch {
  stop: string; // stop id of the provider
  line?: string; // e.g. "S5", "RE1", "M41" (case-insensitive, exact)
  direction?: string; // text in the destination (case-insensitive)
  walk?: string; // time to get there, e.g. "5m": departures sooner than that are skipped
}

/** Public transport departures: MOTIS (Transitous, default) or a hafas-rest-api instance (transport.rest format). */
export interface DeparturesConfig {
  provider?: "motis" | "hafas"; // default motis
  url?: string; // default https://api.transitous.org (motis); required for hafas, e.g. https://v6.vbb.transport.rest
  every?: string; // default "2m", at least "1m"
  stops: Record<string, DepartureWatch>;
}

export interface WaterConfig {
  gauges: Record<string, WaterGauge>;
  every?: string; // default "15m"
}

/** A variable: a value rules set and check, kept across restarts (STATE_PATH). */
export interface VariableConfig {
  values?: (string | number | boolean)[]; // allowed values, e.g. [home, away, vacation, party, sleep]
  default?: string | number | boolean; // until the first set (and when the saved value isn't allowed anymore)
}

/** Listen mode: GET /telegrams (recent bus telegrams, or live with follow=1) and `bun run listen`. */
export interface ListenConfig {
  token: string; // required: telegrams show what happens in the house (Bearer or ?token=)
  keep?: number; // telegrams kept in memory, default 200 (10-1000)
}

/** History store (SQLite next to STATE_PATH): which values to record and how long to keep them. */
export interface HistoryConfig {
  record: HistorySource[]; // e.g. [{ ga: 1/2/3 }, { weather: temperature }, { poll: PV power }]
  retention?: string; // delete older values, default "30d"
  raw?: string; // keep every value this long, then only `bucket` averages (min/max/count kept); default: retention
  bucket?: string; // downsampling bucket, default "5m"
  token?: string; // protects GET /history (Bearer or ?token=); /status then shows only the row count
}

/** Daily check for a newer knx-actions release (GitHub tags feed); on unless check: false. */
/** Keep cooldowns, when rules last ran and the maxFires counts across restarts (a file next to the state file). */
export interface PersistConfig {
  paused?: boolean; // also keep rules paused by a `rule` action or the breaker (default false: a restart runs every rule as configured)
  maxAge?: string; // forget what is older than this at start, default "7d"
}

export interface UpdatesConfig {
  check?: boolean; // default true
  every?: string; // default "24h", at least "1h"
}

/** A wallbox that connects to us via OCPP 1.6J. */
export interface OcppChargerConfig {
  id?: string; // charge point id (last part of its URL), default the name
  password?: string; // Basic auth (OCPP security profile 1); use ${VAR}
  idTag?: string; // idTag of remote starts, default "knx-actions"
}

/** OCPP 1.6J central system on its own port: wallboxes connect to ws://<host>:<port>/ocpp/<id>. */
export interface OcppConfig {
  port?: number; // default 9000; a change needs a restart
  heartbeat?: string; // interval the boxes are told at boot, default "5m"
  timeout?: string; // wait for answers to commands, default "15s"
  idTags?: string[]; // accepted RFID cards / ids; left out: every idTag is accepted
  chargers: Record<string, OcppChargerConfig>;
}

/**
 * Power limit signal of the grid operator's control box (§14a EnWG): its relay contact on a KNX binary input, or
 * an MQTT topic of a bridge that speaks EEBus. `timeout`: no signal for that long = failsafe (limited).
 */
export interface PowerLimitConfig {
  ga?: string; // binary input of the relay contact (must be in groupAddresses)
  interface?: string;
  mqtt?: { topic: string; path?: string; limitPath?: string }; // path: the on/off field, limitPath: the limit in W
  invert?: boolean; // signal false = limited (e.g. a normally closed contact)
  limit?: number; // W while limited, when the source doesn't say; default 4200
  timeout?: string; // e.g. "2m"; the source must send at least this often (cyclic sending / heartbeat)
  failsafe?: number; // W in failsafe, default: limit
}

export const APPLIANCE_STATES = ["idle", "running", "done"] as const;
export type ApplianceState = (typeof APPLIANCE_STATES)[number];

/**
 * An appliance watched by its power draw (washer, dryer, dishwasher): idle -> running -> done -> idle.
 * One power source: ga, mqtt, modbus or http (the last two polled every `every`).
 */
export interface ApplianceConfig {
  ga?: string; // power in W (DPT 14.056) or kW (9.024, converted), must be in groupAddresses
  interface?: string;
  mqtt?: { topic: string; path?: string }; // e.g. a smart plug: { topic: tele/washer/SENSOR, path: ENERGY.Power }
  modbus?: ModbusSource; // a meter: register or sunspec point, in W
  http?: { url: string; path?: string; headers?: Record<string, string>; timeout?: string }; // GET, JSON field at path
  every?: string; // modbus/http: poll interval, default "10s"
  start: number; // W: running once above this for startAfter
  startAfter?: string; // default "1m"
  finish?: number; // W: done once below this for finishAfter; default: start
  finishAfter?: string; // default "5m"; longer than the longest pause (soaking, drying gaps)
  standby?: number; // W: done -> idle once the power drops to this or below (switched off)
  reset?: { ga?: string; interface?: string; value?: unknown; after?: string }; // door contact / button (value default true), or a time
}

/**
 * Something to service after so much use: a filter after 500 hours of running, a descaling after 200 cycles. The address is on (true, or
 * above `above` for a power value) while it runs; a start is off to on. Counted in the file `maintenance.json` next to the state file.
 */
export interface MaintenanceItemConfig {
  name?: string; // shown in messages, default the id
  ga: string; // on/off (DPT 1.x) or power in W (14.056, 9.024 converted by `above` being in the same unit)
  interface?: string;
  above?: number; // a numeric value counts as running above this, default 0
  runtime?: string; // due after this much running time, e.g. "500h"
  cycles?: number; // or after this many starts
  remind?: string; // while still due: fire again this often, e.g. "7d" (default: once)
}

export interface Config {
  /** Log actions that would change something (KNX writes, webhooks, MQTT, ...) instead of running them. */
  dryRun?: boolean;
  /** Free-form, ignored by the server: a place for YAML anchors (&name) to reuse values, e.g. WLED hosts. */
  vars?: unknown;
  /** More files (relative to this one, patterns allowed): their rules are added, and groupAddresses, groups, entities, variables and appliances merged. */
  include?: string[];
  /** IANA zone, e.g. "Europe/Berlin". Used by schedules and `between`. Falls back to TZ env / system. */
  timezone?: string;
  /** Needed for sunrise/sunset/dawn/dusk times. */
  location?: Location;
  /** Circadian light: settings for the {{circadian.*}} placeholders (needs location). Defaults apply without it. */
  circadian?: CircadianSettings;
  /** token: needed for /status, /trace, /simulate, /metrics and /history (Bearer or ?token=); unset = open. */
  http?: { port?: number; token?: string };
  /** MCP endpoint (POST /mcp) for AI assistants, read-only; on when a token is set. */
  mcp?: McpConfig;
  /** KNX/IP interfaces (key `knxInterfaces`). Empty or left out: no KNX, the other triggers and actions still work. */
  knxInterfaces: InterfaceConfig[];
  groupAddresses?: Record<string, GroupAddressConfig>;
  mqtt?: MqttConfig;
  presence?: PresenceConfig;
  grid?: GridConfig;
  prices?: PricesConfig;
  /** Named lists of actions for `call`: a list, or { params, then } with parameters ({{name}} inside). Inlined at load. */
  scripts?: Record<string, Action[] | ScriptDef>;
  snapshots?: Record<string, SnapshotConfig>; // camera pictures for `attach` on notify and email
  derived?: Record<string, DerivedConfig>; // values computed from others: net power, a heat pump COP, delta-T
  tariffs?: Record<string, TariffWindow | TariffWindow[]>; // named fixed time windows: peak / off-peak, grid fee slots (if.tariff)
  weather?: WeatherConfig;
  monitors?: Record<string, MonitorConfig>;
  aircraft?: AircraftConfig;
  renewables?: RenewablesConfig;
  space?: SpaceConfig;
  earthquakes?: EarthquakesConfig;
  warnings?: WarningsConfig;
  calendars?: Record<string, CalendarConfig>;
  holidays?: HolidaysConfig;
  ups?: Record<string, UpsConfig>;
  onvif?: Record<string, OnvifConfig>;
  mail?: Record<string, MailAccountConfig>;
  callMonitor?: CallMonitorConfig;
  water?: WaterConfig;
  stocks?: StocksConfig;
  webhooks?: Record<string, WebhookConfig>;
  rss?: Record<string, RssFeedConfig>;
  departures?: DeparturesConfig;
  variables?: Record<string, VariableConfig>;
  powerLimit?: PowerLimitConfig;
  history?: HistoryConfig;
  listen?: ListenConfig; // live telegram view while commissioning
  appliances?: Record<string, ApplianceConfig>;
  /** Counters of running time and starts that say when something is due for service. */
  maintenance?: Record<string, MaintenanceItemConfig>;
  ocpp?: OcppConfig;
  persist?: PersistConfig;
  updates?: UpdatesConfig;
  /** Push messages (ntfy, Pushover, Telegram, Gotify): named targets for the notify action. */
  notify?: NotifyConfig;
  /** Text to speech: speakers and an engine for the say action. */
  speech?: SpeechConfig;
  /** Lights, covers, sensors and scenes for Home Assistant MQTT discovery (needs mqtt.discovery). */
  entities?: Record<string, EntityConfig>;
  /** Names for lists of group addresses (or names of groupAddresses entries): `group: all-lights` in write, read, telegram triggers, aggregates and if.state. */
  groups?: Record<string, string[]>;
  rules: Rule[];
}
