import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { checkTimeSpec, MOON_PHASES, type Location, type MoonPhase } from "../operators/sun";
import { CIRCADIAN_DEFAULTS, usesCircadian, type CircadianSettings } from "../operators/circadian";
import { parseMonthDay, parseMonths, SEASONS, type Season } from "../operators/dates";
import { AGGREGATE_FNS, type AggregateSpec } from "../operators/aggregate";
import { HISTORY_STATS, historyKey, resolveGa, type HistoryCondition, type HistorySource } from "../operators/history";
import { ANOMALY_DEFAULTS, ANOMALY_DIRECTIONS, anomalySamples, type AnomalySpec } from "../operators/anomaly";
import { isMac } from "../integrations/wol";
import { parseAddress, recipients } from "../integrations/mail";
import { FAMILIES, isWritable, parsePoint, pointNames, writableNames } from "../integrations/sunspec";
import { regionNames, type GridLimits, type Region } from "../monitors/gridlimits";
import { AIR_FIELDS, WEATHER_FIELDS } from "../feeds/weather";
import { SPACE_FIELDS } from "../feeds/space";
import { SEVERITIES, type Severity } from "../feeds/warnings";
import { parseTarget } from "../monitors/reachability";
import { parseDistance } from "../feeds/aircraft";
import { patternError } from "../operators/match";
import { DEFS, ROOT, type KeyNode } from "./config-keys";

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
  event?: TelegramEvent | TelegramEvent[]; // default: write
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
  value?: string | number | boolean;
}

/** The grid operator's power limit (top-level `powerLimit`, §14a EnWG) starts, ends or changes. */
export interface LimitTrigger {
  type: "limit";
  event?: "start" | "end" | "change"; // default start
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
  | AnomalyTrigger
  | ApplianceTrigger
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
export type ValueTrigger = TelegramTrigger | MqttTrigger | HttpTrigger | ModbusTrigger | WeatherTrigger;
export const isValueTrigger = (t: Trigger): t is ValueTrigger =>
  ["telegram", "mqtt", "http", "modbus", "weather", "space"].includes(t.type);
export type PollTrigger = HttpTrigger | ModbusTrigger;
export const isPollTrigger = (t: Trigger): t is PollTrigger => t.type === "http" || t.type === "modbus";

/** Last known value of a group address (from the bus, our own writes, or a read at connect). */
export interface StateCondition {
  ga: string; // must be in groupAddresses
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
  price?: { below?: number; above?: number }; // current electricity price (top-level `prices`)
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
  history?: HistoryCondition[]; // recorded values (top-level history): { ga: 1/2/3, window: 24h, stat: avg, above: 21 }
  anomaly?: AnomalySpec[]; // each: that recorded value is unusual now, like the anomaly trigger (without for)
  any?: Conditions[]; // at least one of these blocks holds (each block: all of its conditions)
  not?: Conditions; // this block does not hold (as a whole)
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

export type Action =
  | { action: "write"; interface?: string; ga: string; value: unknown; dpt?: string; verify?: Verify }
  | { action: "read"; interface?: string; ga: string }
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
  | { action: "repeat"; times: number; every?: string; then: Action[] } // run `then` times times, `every` apart (blink)
  | { action: "wol"; mac: string; address?: string; port?: number } // address: broadcast IP, default 255.255.255.255
  | ({ action: "modbus"; value: unknown; verify?: boolean | ModbusVerify } & ModbusSource) // register, or a writable sunspec point
  | { action: "rule"; rule: string; enabled: boolean | string } // pause (false) / resume (true) a rule until restart; may be a {{placeholder}}
  | { action: "set"; variable: string; value: unknown } // set a variable (top-level `variables`); value may be a {{placeholder}}
  | { action: "ack"; rule: string } // acknowledge the pending notify alert(s) of a rule: stops their escalation
  | SayAction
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
export interface NotifyTargetConfig {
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
export interface EmailAction {
  action: "email";
  account?: string; // name in mail; may be left out when only one account has smtp
  to: string | string[]; // "a@example.com", "Name <a@example.com>", a list, or comma-separated
  subject: string;
  body?: string; // plain text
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

/** Speak a text on one or more speakers of the top-level `speech` section. Fields may hold {{placeholders}}. */
export interface SayAction {
  action: "say";
  text: string; // at most 600 characters
  speaker: string | string[]; // names in speech.speakers
  volume?: number | string; // 0-100 %; sonos: the old volume comes back afterwards
  voice?: string; // overrides the engine's voice (piper: voice name, openai: voice)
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

/** Where an announcement comes out: a Sonos (plays the engine's audio), or MQTT / HTTP (get the text). */
export type SpeakerConfig =
  | { type: "sonos"; host: string; volume?: number; resume?: boolean } // resume: put the music back (default true)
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

export const ENTITY_TYPES = ["light", "switch", "cover", "sensor", "binary_sensor", "scene"] as const;

/**
 * Something that shows up in Home Assistant (and from there in Alexa, Google Home, HomeKit) through MQTT discovery.
 * light/switch: `command` (+ `state`); light also `brightness`, `colorTemp`. cover: `move` (up/down), `stop`, `position`.
 * sensor/binary_sensor: `state`. scene: `command` + `value` (the raw value written to the scene GA).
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

/** Day-ahead electricity prices, fetched every `every`. */
export interface PricesConfig {
  source: "energy-charts" | "awattar" | "tibber";
  zone?: string; // energy-charts: bidding zone like "DE-LU", "AT", "FR", "NL"; awattar: de (default) or at
  token?: string; // tibber: API token, use ${TIBBER_TOKEN}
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

/** History store (SQLite next to STATE_PATH): which values to record and how long to keep them. */
export interface HistoryConfig {
  record: HistorySource[]; // e.g. [{ ga: 1/2/3 }, { weather: temperature }, { poll: PV power }]
  retention?: string; // delete older values, default "30d"
  raw?: string; // keep every value this long, then only `bucket` averages (min/max/count kept); default: retention
  bucket?: string; // downsampling bucket, default "5m"
  token?: string; // protects GET /history (Bearer or ?token=); /status then shows only the row count
}

/** Daily check for a newer knx-actions release (GitHub tags feed); on unless check: false. */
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

export interface Config {
  /** Log actions that would change something (KNX writes, webhooks, MQTT, ...) instead of running them. */
  dryRun?: boolean;
  /** Free-form, ignored by the server: a place for YAML anchors (&name) to reuse values, e.g. WLED hosts. */
  vars?: unknown;
  /** IANA zone, e.g. "Europe/Berlin". Used by schedules and `between`. Falls back to TZ env / system. */
  timezone?: string;
  /** Needed for sunrise/sunset/dawn/dusk times. */
  location?: Location;
  /** Circadian light: settings for the {{circadian.*}} placeholders (needs location). Defaults apply without it. */
  circadian?: CircadianSettings;
  http?: { port?: number };
  /** MCP endpoint (POST /mcp) for AI assistants, read-only; on when a token is set. */
  mcp?: McpConfig;
  /** KNX/IP interfaces (key `knxInterfaces`). Empty or left out: no KNX, the other triggers and actions still work. */
  knxInterfaces: InterfaceConfig[];
  groupAddresses?: Record<string, GroupAddressConfig>;
  mqtt?: MqttConfig;
  presence?: PresenceConfig;
  grid?: GridConfig;
  prices?: PricesConfig;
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
  appliances?: Record<string, ApplianceConfig>;
  ocpp?: OcppConfig;
  updates?: UpdatesConfig;
  /** Push messages (ntfy, Pushover, Telegram, Gotify): named targets for the notify action. */
  notify?: NotifyConfig;
  /** Text to speech: speakers and an engine for the say action. */
  speech?: SpeechConfig;
  /** Lights, covers, sensors and scenes for Home Assistant MQTT discovery (needs mqtt.discovery). */
  entities?: Record<string, EntityConfig>;
  rules: Rule[];
}


const INDIVIDUAL_ADDR = /^(1[0-5]|\d)\.(1[0-5]|\d)\.(25[0-5]|2[0-4]\d|1\d\d|\d\d?)$/;
const GROUP_ADDR = /^\d{1,2}\/\d{1,2}\/\d{1,3}$/;

/** 16-byte key as 32 hex chars or base64. */
function isGroupKey(k: unknown): boolean {
  if (typeof k !== "string") return false;
  if (/^[0-9a-fA-F]{32}$/.test(k)) return true;
  return /^[A-Za-z0-9+/]+={0,2}$/.test(k) && Buffer.from(k, "base64").length === 16;
}

function checkSecure(i: InterfaceConfig, err: (m: string) => void) {
  const s = i.secure!;
  const proto = i.protocol ?? "TunnelUDP";
  if (proto === "TunnelUDP") err('KNX Secure needs "protocol": "TunnelTCP" (secure tunnelling) or "Multicast" (secure routing); there is no secure UDP tunnel');
  if (!!s.keyring !== !!s.keyringPassword) err("secure.keyring and secure.keyringPassword go together");
  if (s.keyring && !existsSync(s.keyring)) err(`secure.keyring file not found: ${s.keyring}`);
  // without a keyring the user ID can't be looked up, so manual credentials need both parts
  if (!s.keyring && s.tunnelPassword && s.tunnelUserId === undefined)
    err("secure.tunnelPassword needs secure.tunnelUserId (from ETS; a wrong ID fails with 'Secure Session Status = 1')");
  if (!s.keyring && s.tunnelUserId !== undefined && !s.tunnelPassword) err("secure.tunnelUserId needs secure.tunnelPassword");
  if (s.tunnelUserId !== undefined && !(Number.isInteger(s.tunnelUserId) && s.tunnelUserId >= 1 && s.tunnelUserId <= 127))
    err("secure.tunnelUserId must be an integer 1-127");
  if (s.tunnelAddress !== undefined && !INDIVIDUAL_ADDR.test(s.tunnelAddress)) err('secure.tunnelAddress must be an individual address like "1.1.254"');
  if (proto === "TunnelTCP" && !s.keyring && !s.tunnelPassword)
    err("secure tunnelling needs credentials: secure.keyring + keyringPassword, or secure.tunnelUserId + tunnelPassword");
  if (proto === "Multicast" && !s.keyring) err("secure routing needs secure.keyring (it holds the backbone key)");
  for (const [ga, key] of Object.entries(s.groupKeys ?? {})) {
    if (!GROUP_ADDR.test(ga)) err(`secure.groupKeys: "${ga}" is not a group address`);
    if (!isGroupKey(key)) err(`secure.groupKeys["${ga}"] must be 32 hex chars or base64 of 16 bytes`);
  }
}

export const NOTIFY_PROVIDERS = ["ntfy", "pushover", "telegram", "gotify"] as const;
const NTFY_PRIORITIES = ["min", "low", "default", "high", "max", "urgent"];

/** A notify action with ack (escalation steps can't wait for one themselves). */
const hasAck = (a: Action): boolean =>
  !!a && ((a.action === "notify" && a.ack !== undefined) || (a.action === "repeat" && Array.isArray(a.then) && a.then.some(hasAck)));

function checkNotifyTarget(t: NotifyTargetConfig, err: (m: string) => void) {
  const url = (v: unknown) => typeof v === "string" && /^https?:\/\/[^\s/]+/.test(v);
  const secret = (v: unknown, f: string) => {
    if (!(typeof v === "string" && v.trim())) err(`needs "${f}"; use "\${VAR}"`);
  };
  if (t.ntfy) {
    const n = t.ntfy;
    if (n.url !== undefined && !url(n.url)) err("url must be the server's http(s) URL, like https://ntfy.sh");
    if (!(typeof n.topic === "string" && n.topic.length <= 64 && /^[^\s/?#]+$/.test(n.topic))) err('needs "topic" without spaces or slashes (on ntfy.sh pick a hard to guess one)');
    if (n.token !== undefined) secret(n.token, "token");
    if (n.priority !== undefined && !((Number.isInteger(n.priority) && (n.priority as number) >= 1 && (n.priority as number) <= 5) || NTFY_PRIORITIES.includes(n.priority as string)))
      err(`priority must be 1-5 or one of: ${NTFY_PRIORITIES.join(", ")}`);
    if (n.tags !== undefined && !(Array.isArray(n.tags) && n.tags.every((x) => typeof x === "string"))) err("tags must be a list of text");
    if (n.click !== undefined && !url(n.click)) err("click must be an http(s) URL");
    if (n.actions !== undefined) {
      if (!Array.isArray(n.actions) || n.actions.length > 3) err("actions must be a list of at most 3 buttons");
      else
        for (const b of n.actions) {
          if (b?.action !== "view" && b?.action !== "http") err("button action must be view or http");
          if (!(typeof b?.label === "string" && b.label)) err('button needs "label"');
          if (!url(b?.url)) err("button url must be an http(s) URL");
        }
    }
  }
  if (t.pushover) {
    const p = t.pushover;
    secret(p.token, "token");
    secret(p.user, "user");
    if (p.url !== undefined && !url(p.url)) err("url must be an http(s) URL");
    if (p.retry !== undefined && !((parseDuration(p.retry) ?? 0) >= 30_000)) err('retry must be a duration of at least 30s, like "1m"');
    const exp = p.expire === undefined ? 0 : parseDuration(p.expire);
    if (p.expire !== undefined && !(exp !== null && exp >= 30_000 && exp <= 3 * 3_600_000)) err('expire must be a duration from 30s to 3h, like "1h"');
  }
  if (t.telegram) {
    const g = t.telegram;
    secret(g.token, "token");
    if (!(typeof g.chat === "number" || (typeof g.chat === "string" && g.chat.trim()))) err('needs "chat", the chat id; use "\${VAR}"');
    if (g.url !== undefined && !url(g.url)) err("url must be an http(s) URL");
  }
  if (t.gotify) {
    const g = t.gotify;
    if (!url(g.url)) err("needs url, the server's http(s) URL");
    secret(g.token, "token");
    if (g.priority !== undefined && !(Number.isInteger(g.priority) && g.priority >= 0 && g.priority <= 10)) err("priority must be 0-10");
  }
}

function checkCircadian(cfg: Config, err: (m: string) => void) {
  const c = cfg.circadian;
  if (!c || typeof c !== "object" || Array.isArray(c)) return err("must be a mapping (minKelvin, maxKelvin, minBrightness, maxBrightness, sleep)");
  if (!cfg.location) err("needs location: { latitude, longitude }");
  const num = (k: keyof typeof CIRCADIAN_DEFAULTS, lo: number, hi: number, unit: string) => {
    const v = c[k];
    if (v !== undefined && !(typeof v === "number" && v >= lo && v <= hi)) err(`${k} must be a number ${lo}-${hi}${unit}`);
  };
  num("minKelvin", 1000, 10000, " K");
  num("maxKelvin", 1000, 10000, " K");
  num("minBrightness", 0, 100, " %");
  num("maxBrightness", 0, 100, " %");
  const v = { ...CIRCADIAN_DEFAULTS, ...c };
  if (v.minKelvin > v.maxKelvin) err(`minKelvin (${v.minKelvin}) is above maxKelvin (${v.maxKelvin})`);
  if (v.minBrightness > v.maxBrightness) err(`minBrightness (${v.minBrightness}) is above maxBrightness (${v.maxBrightness})`);
  if (c.sleep !== undefined) {
    const sl = c.sleep as unknown;
    const obj = typeof sl === "object" && sl !== null && !Array.isArray(sl);
    if (obj) {
      const o = sl as Record<string, unknown>;
      for (const k of Object.keys(o)) if (!["from", "to", "kelvin", "brightness"].includes(k)) err(`sleep: unknown field "${k}" (from, to, kelvin, brightness)`);
      if (o.kelvin !== undefined && !(typeof o.kelvin === "number" && o.kelvin >= 1000 && o.kelvin <= 10000)) err("sleep.kelvin must be a number 1000-10000 K");
      if (o.brightness !== undefined && !(typeof o.brightness === "number" && o.brightness >= 0 && o.brightness <= 100)) err("sleep.brightness must be a number 0-100 %");
    }
    const times = obj ? [(sl as Record<string, unknown>).from, (sl as Record<string, unknown>).to] : sl;
    if (!Array.isArray(times) || times.length !== 2 || times.some((t) => t === undefined)) err('sleep must be { from, to } or [from, to], e.g. ["22:30", "06:30"]');
    else for (const t of times) {
      const e = checkTimeSpec(t, !!cfg.location);
      if (e) err(`sleep: ${e}`);
    }
  }
}

const isPlaceholder = (v: unknown) => typeof v === "string" && /\{\{.+\}\}/.test(v);

/** entities.* and mqtt.discovery */
function checkEntities(cfg: Config, err: (m: string) => void) {
  const d = cfg.mqtt?.discovery as unknown;
  if (d !== undefined) {
    if (!isMapping(d)) err("mqtt.discovery must be a mapping like { prefix: homeassistant } (or {} for the defaults)");
    else {
      for (const f of ["prefix", "base", "node", "name"] as const) if (d[f] !== undefined && (typeof d[f] !== "string" || !(d[f] as string).trim() || /[+#\s]/.test(d[f] as string))) err(`mqtt.discovery.${f} must be text without spaces, + or #`);
    }
  }
  const ents = cfg.entities as unknown;
  if (ents === undefined) return;
  if (!isMapping(ents)) return err("entities must be a mapping of id -> entity, like { kitchen_light: { type: light, name: Kitchen light, command: 1/1/2 } }");
  if (!cfg.mqtt?.discovery) err('entities need "mqtt: { discovery: {} }" (Home Assistant MQTT discovery) to appear anywhere');
  if (!(cfg.knxInterfaces ?? []).length) err(`entities ${"need a KNX interface (top-level \"knxInterfaces\")"}`);
  const names = new Set((cfg.knxInterfaces ?? []).map((i) => i.name));
  const ga = (v: unknown, at: string, needDpt = true) => {
    if (typeof v !== "string" || !GROUP_ADDR.test(v)) return err(`${at} must be a group address like 1/1/2`);
    if (needDpt && !cfg.groupAddresses?.[v]) err(`${at}: ${v} must be listed in groupAddresses (with its dpt)`);
  };
  const pair = (v: unknown, at: string) => {
    if (!isMapping(v)) return err(`${at} must be a mapping like { command: 1/1/3, state: 1/1/13 }`);
    ga(v.command, `${at}.command`);
    if (v.state !== undefined) ga(v.state, `${at}.state`);
  };
  const seen = new Map<string, string>();
  for (const [id, e0] of Object.entries(ents)) {
    const at = `entities.${id}`;
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) err(`${at}: the id must be lower case letters, digits, _ and - (it becomes part of topics and HA's entity id)`);
    if (!isMapping(e0)) {
      err(`${at} must be a mapping with type and name`);
      continue;
    }
    const e = e0 as unknown as EntityConfig;
    if (!(ENTITY_TYPES as readonly string[]).includes(e.type)) {
      err(`${at}: type must be one of ${ENTITY_TYPES.join(", ")}`);
      continue;
    }
    if (typeof e.name !== "string" || !e.name.trim()) err(`${at} needs "name" (shown in HA and to the voice assistants)`);
    else if (seen.has(e.name.toLowerCase())) err(`${at}: the name "${e.name}" is already used by entities.${seen.get(e.name.toLowerCase())} (voice assistants need unique names)`);
    else seen.set(e.name.toLowerCase(), id);
    if (e.interface !== undefined && !names.has(e.interface)) err(`${at}: unknown interface "${e.interface}"`);
    const only = (...allowed: string[]) => {
      const extra = Object.keys(e).filter((k) => !["type", "name", "area", "interface", ...allowed].includes(k));
      if (extra.length) err(`${at}: ${extra.join(", ")} ${extra.length > 1 ? "don't" : "doesn't"} apply to a ${e.type}`);
    };
    switch (e.type) {
      case "light":
        only("command", "state", "brightness", "colorTemp");
        ga(e.command, `${at}.command`);
        if (e.state !== undefined) ga(e.state, `${at}.state`);
        if (e.brightness !== undefined) pair(e.brightness, `${at}.brightness`);
        if (e.colorTemp !== undefined) {
          pair(e.colorTemp, `${at}.colorTemp`);
          for (const f of ["min", "max"] as const) if (e.colorTemp[f] !== undefined && !(Number.isInteger(e.colorTemp[f]) && e.colorTemp[f]! >= 1000 && e.colorTemp[f]! <= 10000)) err(`${at}.colorTemp.${f} must be kelvin, 1000-10000`);
        }
        break;
      case "switch":
        only("command", "state");
        ga(e.command, `${at}.command`);
        if (e.state !== undefined) ga(e.state, `${at}.state`);
        break;
      case "cover":
        only("move", "stop", "position", "invert");
        if (e.move === undefined && e.position === undefined) err(`${at}: a cover needs "move" (up/down GA) and/or "position"`);
        if (e.move !== undefined) ga(e.move, `${at}.move`);
        if (e.stop !== undefined) ga(e.stop, `${at}.stop`);
        if (e.position !== undefined) pair(e.position, `${at}.position`);
        if (e.invert !== undefined && typeof e.invert !== "boolean") err(`${at}.invert must be true or false`);
        break;
      case "sensor":
        only("state", "unit", "class", "precision");
        ga(e.state, `${at}.state`);
        if (e.precision !== undefined && !(Number.isInteger(e.precision) && e.precision >= 0 && e.precision <= 6)) err(`${at}.precision must be an integer 0-6`);
        break;
      case "binary_sensor":
        only("state", "class", "invert");
        ga(e.state, `${at}.state`);
        break;
      case "scene":
        only("command", "value");
        ga(e.command, `${at}.command`);
        if (!(Number.isInteger(e.value) && e.value! >= 0)) err(`${at}: a scene needs "value", the number written to the scene GA (KNX scenes are 0-based: scene 1 = 0)`);
        break;
    }
  }
}

/** speech.* : the engine and the speakers. */
function checkSpeech(cfg: Config, err: (m: string) => void) {
  const sp = cfg.speech as unknown;
  if (!isMapping(sp)) return err("speech must be a mapping with speakers, like { speakers: { kitchen: { type: sonos, host: 192.168.1.60 } } }");
  const c = sp as unknown as SpeechConfig;
  const httpUrl = (v: unknown) => typeof v === "string" && /^https?:\/\/[^\s/]+/.test(v);
  const e = c.engine;
  if (e !== undefined) {
    if (!isMapping(e)) err("speech.engine must be a mapping like { url: http://tts:5000 }");
    else {
      if (e.type !== undefined && e.type !== "piper" && e.type !== "openai") err('speech.engine.type must be "piper" (default) or "openai"');
      if (!httpUrl(e.url)) err('speech.engine.url must be an http(s) URL, like http://tts:5000 (piper) or http://tts:8000/v1/audio/speech (openai)');
      if (e.speed !== undefined && !(typeof e.speed === "number" && e.speed >= 0.25 && e.speed <= 4)) err("speech.engine.speed must be a number 0.25-4 (1 = normal)");
      if (e.format !== undefined && e.format !== "mp3" && e.format !== "wav") err('speech.engine.format must be "mp3" or "wav"');
      if (e.timeout !== undefined && !parseDuration(e.timeout)) err('speech.engine.timeout must be a duration like "30s"');
      for (const f of ["voice", "model", "apiKey"] as const) if (e[f] !== undefined && typeof e[f] !== "string") err(`speech.engine.${f} must be text`);
    }
  }
  if (c.baseUrl !== undefined && !httpUrl(c.baseUrl)) err("speech.baseUrl must be an http(s) URL of this server as the speakers reach it, like http://192.168.1.5:8080");
  if (!isMapping(c.speakers) || !Object.keys(c.speakers).length) return err("speech.speakers needs at least one speaker, like { kitchen: { type: sonos, host: 192.168.1.60 } }");
  for (const [name, s] of Object.entries(c.speakers)) {
    const at = `speech.speakers.${name}`;
    if (!isMapping(s)) {
      err(`${at} must be a mapping with type: sonos | mqtt | http`);
      continue;
    }
    const sk = s as SpeakerConfig;
    if (sk.type === "sonos") {
      if (typeof sk.host !== "string" || !sk.host.trim() || /\s/.test(sk.host)) err(`${at}: sonos needs "host" (the speaker's IP, e.g. 192.168.1.60)`);
      if (sk.volume !== undefined && !(typeof sk.volume === "number" && sk.volume >= 0 && sk.volume <= 100)) err(`${at}: volume must be 0-100`);
      if (sk.resume !== undefined && typeof sk.resume !== "boolean") err(`${at}: resume must be true or false`);
      if (!c.engine) err(`${at}: a sonos speaker plays audio, so speech.engine is needed (Piper's HTTP server or an OpenAI-compatible one)`);
      if (!c.baseUrl) err(`${at}: a sonos speaker fetches the audio from this server, so speech.baseUrl is needed (e.g. http://192.168.1.5:8080)`);
    } else if (sk.type === "mqtt") {
      if (typeof sk.topic !== "string" || !sk.topic.trim()) err(`${at}: mqtt needs "topic"`);
      if (!cfg.mqtt) err(`${at}: an mqtt speaker needs the top-level "mqtt" section`);
    } else if (sk.type === "http") {
      if (typeof sk.url !== "string" || !sk.url.trim()) err(`${at}: http needs "url"`);
      if (sk.timeout !== undefined && !parseDuration(sk.timeout)) err(`${at}: timeout must be a duration like "10s"`);
      if (sk.headers !== undefined && !isMapping(sk.headers)) err(`${at}: headers must be a mapping`);
    } else err(`${at}: type must be sonos, mqtt or http`);
  }
}

function checkSay(a: SayAction, cfg: Config, err: (m: string) => void) {
  const speakers = isMapping(cfg.speech?.speakers) ? Object.keys(cfg.speech!.speakers) : [];
  if (!cfg.speech) err('say action needs the top-level "speech" section (speakers and, for Sonos, a TTS engine)');
  if (typeof a.text !== "string" || !a.text.trim()) err('say action needs "text"');
  else if (!isPlaceholder(a.text) && a.text.length > 600) err(`say text is ${a.text.length} characters, the limit is 600`);
  const names = Array.isArray(a.speaker) ? a.speaker : [a.speaker];
  if (!names.length || !names.every((n) => typeof n === "string" && n.trim())) err('say action needs "speaker", a name from speech.speakers or a list of them');
  else if (cfg.speech) for (const n of names) if (!speakers.includes(n)) err(`say: unknown speaker "${n}" (speech.speakers has: ${speakers.join(", ") || "none"})`);
  if (a.volume !== undefined && !isPlaceholder(a.volume) && !(typeof a.volume === "number" && a.volume >= 0 && a.volume <= 100)) err("say volume must be 0-100 (%)");
  if (a.voice !== undefined && typeof a.voice !== "string") err("say voice must be text");
}

function checkWled(a: WledAction, err: (m: string) => void) {
  if (typeof a.host !== "string" || !a.host.trim()) err('wled action needs "host" (e.g. "192.168.1.50")');
  else if (!isPlaceholder(a.host) && /\s/.test(a.host)) err(`wled host "${a.host}" must not contain spaces`);
  if (a.timeout !== undefined && !parseDuration(a.timeout)) err('wled timeout must be a duration like "5s"');
  const fields = ["on", "brightness", "preset", "color", "cct", "effect", "transition", "state"] as const;
  if (!fields.some((f) => a[f] !== undefined)) err(`wled action needs at least one of: ${fields.join(", ")}`);
  // literal values are checked now; {{placeholders}} are checked when the action runs
  const lit = (v: unknown) => v !== undefined && !isPlaceholder(v);
  if (lit(a.on) && ![true, false, "toggle"].includes(a.on as never)) err('wled on must be true, false or "toggle"');
  if (lit(a.brightness) && !(typeof a.brightness === "number" && a.brightness >= 0 && a.brightness <= 100))
    err("wled brightness must be 0-100 (%)");
  for (const f of ["preset", "effect", "segment"] as const)
    if (lit(a[f]) && !(Number.isInteger(a[f]) && (a[f] as number) >= 0)) err(`wled ${f} must be an integer >= 0`);
  if (lit(a.cct) && !(Number.isInteger(a.cct) && (a.cct as number) >= 0 && (a.cct as number) <= 255)) err("wled cct must be an integer 0-255 (warm to cold)");
  if (lit(a.color) && !(typeof a.color === "string" ? /^#?[0-9a-f]{6}$/i.test(a.color) : Array.isArray(a.color) && a.color.length === 3 && a.color.every((x) => Number.isInteger(x) && x >= 0 && x <= 255)))
    err('wled color must be "#rrggbb" or [r,g,b] with 0-255');
  if (lit(a.transition) && !(typeof a.transition === "number" ? a.transition >= 0 : parseDuration(a.transition as string) !== null))
    err('wled transition must be a duration like "2s" or seconds as a number (0.5)');
  if (a.state !== undefined && (typeof a.state !== "object" || Array.isArray(a.state))) err("wled state must be an object");
}

function checkHue(a: HueAction, err: (m: string) => void) {
  if (typeof a.bridge !== "string" || !a.bridge.trim()) err('hue action needs "bridge" (e.g. "192.168.1.20")');
  if (typeof a.key !== "string" || !a.key.trim()) err('hue action needs "key" (pair once: bun run hue pair <bridge>; then key: "${HUE_KEY}")');
  if (a.timeout !== undefined && !parseDuration(a.timeout)) err('hue timeout must be a duration like "5s"');
  const targets = (["light", "room", "zone"] as const).filter((f) => a[f] !== undefined);
  if (a.scene !== undefined) {
    if (a.light !== undefined) err("hue scene can't be combined with light (use room or zone to pick the scene)");
    if (a.room !== undefined && a.zone !== undefined) err("hue scene: give room or zone, not both");
    for (const f of ["on", "color", "kelvin"] as const) if (a[f] !== undefined) err(`hue ${f} can't be combined with scene`);
  } else {
    if (targets.length !== 1) err("hue action needs exactly one of: light, room, zone (or a scene)");
    const fields = ["on", "brightness", "color", "kelvin", "state"] as const;
    if (!fields.some((f) => a[f] !== undefined)) err(`hue action needs at least one of: ${fields.join(", ")}, or a scene`);
  }
  const lit = (v: unknown) => v !== undefined && !isPlaceholder(v);
  if (lit(a.on) && ![true, false, "toggle"].includes(a.on as never)) err('hue on must be true, false or "toggle"');
  if (lit(a.brightness) && !(typeof a.brightness === "number" && a.brightness >= 0 && a.brightness <= 100)) err("hue brightness must be 0-100 (%)");
  if (lit(a.kelvin) && !(typeof a.kelvin === "number" && a.kelvin >= 2000 && a.kelvin <= 6500)) err("hue kelvin must be 2000-6500");
  if (a.color !== undefined && a.kelvin !== undefined) err("hue: give color or kelvin, not both");
  if (lit(a.color) && !(typeof a.color === "string" ? /^#?[0-9a-f]{6}$/i.test(a.color) : Array.isArray(a.color) && a.color.length === 3 && a.color.every((x) => Number.isInteger(x) && x >= 0 && x <= 255)))
    err('hue color must be "#rrggbb" or [r,g,b] with 0-255');
  if (lit(a.transition) && !(typeof a.transition === "number" ? a.transition >= 0 : parseDuration(a.transition as string) !== null))
    err('hue transition must be a duration like "2s" or seconds as a number (0.5)');
  if (a.state !== undefined && (typeof a.state !== "object" || Array.isArray(a.state))) err("hue state must be an object");
}

const MODBUS_KINDS: ModbusKind[] = ["holding", "input", "coil", "discrete"];
const MODBUS_FORMATS: ModbusFormat[] = ["uint16", "int16", "uint32", "int32", "float32", "bool"];

function checkModbus(m: ModbusTarget, write: boolean, err: (m: string) => void) {
  if (typeof m.host !== "string" || !m.host.trim()) err('modbus needs "host" (e.g. "192.168.1.70" or "192.168.1.70:502")');
  else if (!isPlaceholder(m.host) && !/^[^\s:]+(:\d{1,5})?$/.test(m.host)) err(`modbus host "${m.host}" must be host or host:port`);
  if (m.unit !== undefined && !(Number.isInteger(m.unit) && m.unit >= 0 && m.unit <= 255)) err("modbus unit must be 0-255");
  if (!(Number.isInteger(m.register) && m.register >= 0 && m.register <= 65535)) err("modbus register must be an integer 0-65535");
  const kind = m.kind ?? "holding";
  if (!MODBUS_KINDS.includes(kind)) err(`modbus kind must be one of: ${MODBUS_KINDS.join(", ")}`);
  if (m.format !== undefined && !MODBUS_FORMATS.includes(m.format)) err(`modbus format must be one of: ${MODBUS_FORMATS.join(", ")}`);
  const bits = kind === "coil" || kind === "discrete";
  if (bits && m.format !== undefined && m.format !== "bool") err(`modbus ${kind} values are bool; drop format`);
  if (!bits && m.format === "bool") err('modbus format "bool" is only for kind coil or discrete');
  if (m.wordOrder !== undefined && m.wordOrder !== "big" && m.wordOrder !== "little") err('modbus wordOrder must be "big" or "little"');
  if (m.scale !== undefined && !(typeof m.scale === "number" && m.scale !== 0 && Number.isFinite(m.scale))) err("modbus scale must be a non-zero number");
  if (bits && m.scale !== undefined) err("modbus scale doesn't apply to coil/discrete");
  if (m.timeout !== undefined && !parseDuration(m.timeout)) err('modbus timeout must be a duration like "5s"');
  if (write && (kind === "input" || kind === "discrete")) err(`modbus ${kind} is read-only; write to holding or coil`);
}

/** above/below as used by poll triggers and state conditions. */
function checkMatch(t: { above?: unknown; below?: unknown }, what: string, err: (m: string) => void) {
  if (t.above !== undefined && typeof t.above !== "number") err(`${what} above must be a number`);
  if (t.below !== undefined && typeof t.below !== "number") err(`${what} below must be a number`);
}

/** A modbus read source: register fields, or sunspec without them. */
function checkModbusSource(w: ModbusSource, err: (m: string) => void) {
  if (w.sunspec === undefined) return checkModbus(w as ModbusTarget, false, err);
  // host/unit/timeout checks are shared; register 0 stands in for the one SunSpec finds
  checkModbus({ ...w, register: 0, kind: undefined, format: undefined, scale: undefined, wordOrder: undefined }, false, err);
  for (const f of ["register", "kind", "format", "wordOrder", "scale"] as const)
    if (w[f] !== undefined) err(`modbus ${f} can't be combined with sunspec (the device's SunSpec map says where the value is)`);
  if (!parsePoint(w.sunspec)) {
    const fam = typeof w.sunspec === "string" && w.sunspec.includes(".") ? w.sunspec.split(".")[0]!.toLowerCase() : "inverter";
    const f = FAMILIES[fam as keyof typeof FAMILIES];
    err(f ? `unknown sunspec point "${w.sunspec}"; ${f.name} points: ${pointNames(f)}` : `sunspec "${w.sunspec}": use a point like "W", "inverter.WH", "meter.TotWhImp" or "storage.ChaState"`);
  }
}

function checkIncrease(i: unknown, err: (m: string) => void) {
  if (typeof i === "number") {
    if (!(i > 0)) err("increase must be a number > 0, e.g. 100 (Wh), or { min, max }");
    return;
  }
  if (!i || typeof i !== "object" || Array.isArray(i)) return err("increase must be a number > 0, e.g. 100 (Wh), or { min, max }");
  const r = i as Record<string, unknown>;
  const extra = Object.keys(r).filter((k) => k !== "min" && k !== "max");
  if (extra.length) err(`increase: unknown field ${extra.join(", ")} (use min, max)`);
  if (!(typeof r.min === "number" && r.min > 0)) err("increase.min must be a number > 0, e.g. 500 (Wh)");
  if (r.max !== undefined && !(typeof r.max === "number" && typeof r.min === "number" && r.max > r.min)) err("increase.max must be a number above increase.min");
}

/** "3%" → { pct: 3 }, 2 → { abs: 2 }; undefined when invalid. */
export function rateAmount(v: unknown): { abs?: number; pct?: number } | undefined {
  if (typeof v === "number") return v > 0 ? { abs: v } : undefined;
  const m = typeof v === "string" ? /^\s*(\d+(?:\.\d+)?)\s*%\s*$/.exec(v) : null;
  return m && Number(m[1]) > 0 ? { pct: Number(m[1]) } : undefined;
}

function checkRate(t: Pick<Tracking, "rise" | "drop" | "within">, err: (m: string) => void) {
  for (const k of ["rise", "drop"] as const) if (t[k] !== undefined && !rateAmount(t[k])) err(`${k} must be a number > 0 (e.g. 2) or a percentage (e.g. "3%")`);
  if (!((parseDuration(t.within ?? "") ?? 0) >= 1000)) err('rise/drop need "within", a duration like "5m"');
}

function checkTracking(t: ValueTrigger, names: Set<string>, err: (m: string) => void) {
  const hasCond = t.value !== undefined || t.above !== undefined || t.below !== undefined;
  const tracked = t.increase !== undefined || t.for !== undefined || isRate(t);
  if (tracked && t.type === "telegram" && !t.ga) err("increase/for/rise/drop need a single source: set ga");
  if (tracked && t.type === "mqtt" && /[+#]/.test(t.topic ?? "")) err("increase/for/rise/drop need a single source: a topic without + or #");
  if (isRate(t)) {
    if (t.rise !== undefined && t.drop !== undefined) err("give rise or drop, not both (two rules for both directions)");
    checkRate(t, err);
    if (hasCond || t.increase !== undefined || t.for !== undefined) err("rise/drop can't be combined with value/above/below, increase or for");
    if (t.type === "weather" || t.type === "space") err(`${t.type} triggers don't support rise/drop`);
  } else if (t.within !== undefined) err("within only works together with rise or drop");
  if (t.increase !== undefined) {
    checkIncrease(t.increase, err);
    if (hasCond) err("increase can't be combined with value/above/below");
    if (t.for !== undefined) err("increase can't be combined with for");
  }
  if (t.since !== undefined) {
    if (t.increase === undefined) err("since only works together with increase");
    if (!t.since || typeof t.since.ga !== "string" || !GROUP_ADDR.test(t.since.ga)) err('since needs a group address, e.g. { ga: 7/4/1, value: true }');
    else if (t.since.interface && !names.has(t.since.interface)) err(`since: unknown interface "${t.since.interface}"`);
  }
  if ((t.type === "weather" || t.type === "space") && (t.increase !== undefined || t.since !== undefined)) err(`${t.type} triggers don't support increase/since`);
  if (t.for !== undefined) {
    if (!parseDuration(t.for)) err('for must be a duration like "3m"');
    if (!hasCond) err("for needs value, above or below (what has to hold that long)");
  }
}

/** A weather field name; today.pv / tomorrow.pv need weather.pv. */
function checkWeatherField(f: unknown, cfg: Config, err: (m: string) => void, kind: "weather" | "space" = "weather") {
  if (kind === "space") {
    if (typeof f !== "string" || !SPACE_FIELDS.includes(f)) err(`unknown space field "${f}"; fields: ${SPACE_FIELDS.join(", ")}`);
    return;
  }
  if (typeof f !== "string" || !WEATHER_FIELDS.includes(f)) return err(`unknown weather field "${f}"; fields: ${WEATHER_FIELDS.join(", ")}`);
  if (f.endsWith(".pv") && !cfg.weather?.pv) err(`weather field ${f} needs weather.pv: { kwp: <your peak power> }`);
  if (AIR_FIELDS.includes(f) && !cfg.weather?.air) err(`weather field ${f} needs weather.air: true`);
}

/** if.weather / if.space lists. */
function checkValueList(list: unknown, kind: "weather" | "space", cfg: Config, where: string, errs: string[]) {
  if (!cfg[kind]) errs.push(`${where}: if.${kind} needs the top-level "${kind}" config`);
  if (!Array.isArray(list)) return errs.push(`${where}: if.${kind} must be a list like [{ field: ${kind === "space" ? "kp" : "gusts"}, ${kind === "space" ? "above: 5" : "below: 40"} }]`);
  for (const c of list as WeatherCondition[]) {
    checkWeatherField(c?.field, cfg, (m) => errs.push(`${where}: if.${kind}: ${m}`), kind);
    if (c && c.value === undefined && c.above === undefined && c.below === undefined) errs.push(`${where}: if.${kind} ${c.field} needs value, above or below`);
    if (c) checkMatch(c, `if.${kind} ${c.field}`, (m) => errs.push(`${where}: ${m}`));
  }
}

/** Sun position spec (trigger and if.sun). */
function checkSun(s: { azimuth?: unknown; elevation?: { above?: unknown; below?: unknown } } | undefined, err: (m: string) => void) {
  if (!s || (s.azimuth === undefined && s.elevation === undefined)) return err("sun needs azimuth and/or elevation, like { azimuth: [90, 200], elevation: { above: 10 } }");
  if (s.azimuth !== undefined && !(Array.isArray(s.azimuth) && s.azimuth.length === 2 && s.azimuth.every((x) => typeof x === "number" && x >= 0 && x <= 360)))
    err("sun azimuth must be [from, to] in compass degrees 0-360 (clockwise, may wrap north like [300, 30])");
  if (s.elevation !== undefined) {
    const e = s.elevation;
    if (!e || typeof e !== "object" || (e.above === undefined && e.below === undefined)) err("sun elevation needs above and/or below (degrees), like { above: 10 }");
    else for (const k of ["above", "below"] as const) if (e[k] !== undefined && !(typeof e[k] === "number" && (e[k] as number) >= -90 && (e[k] as number) <= 90)) err(`sun elevation.${k} must be degrees -90..90`);
  }
}

const WARNING_SOURCES = ["nws", "dwd", "nina", "meteoalarm"];

/** Warning filter (trigger and if.warning). */
function checkWarningFilter(w: { severity?: unknown; match?: unknown; source?: unknown }, cfg: Config, err: (m: string) => void) {
  if (w.severity !== undefined && !(SEVERITIES as readonly string[]).includes(w.severity as string)) err(`warning severity must be one of: ${SEVERITIES.join(", ")}`);
  if (w.match !== undefined && !(typeof w.match === "string" && w.match.trim())) err('warning match must be text, like "thunderstorm"');
  if (w.source !== undefined && !cfg.warnings?.sources?.some((s) => s.source === w.source)) err(`warning source "${w.source}" is not in warnings.sources`);
}

const PRICE_SOURCES = ["energy-charts", "awattar", "tibber"];

const ROUTER_NEEDS: Record<RouterType, string> = {
  fritzbox: "password, and user (a FRITZ!Box user; every FRITZ!OS since 7.25 has one)",
  glinet: "password (of the web admin, user root)",
  unifi: "apiKey (UniFi Network Integrations) or user and password",
  openwrt: "password (of a LuCI user, root by default)",
  pfsense: "apiKey (pfREST package)",
  opnsense: "apiKey and apiSecret",
};

/** One entry of presence.routers. */
function checkRouter(where: string, r: RouterConfig | undefined, awayAfter: number | null, err: (m: string) => void) {
  if (!r || typeof r !== "object" || Array.isArray(r)) return err(`${where} must be a mapping like { type: fritzbox, host: 192.168.178.1, password: "\${FRITZ_PASSWORD}" }`);
  if (!ROUTER_TYPES.includes(r.type)) return err(`${where}.type must be one of ${ROUTER_TYPES.join(", ")}`);
  if (!(typeof r.host === "string" && (/^https?:\/\/[^\s/]+\/?$/.test(r.host) || /^(\[[0-9a-f:.]+\]|[^\s:/\[\]]+|[0-9a-f:]+)$/i.test(r.host))))
    err(`${where}.host must be an IP address or hostname, or a URL with port like "https://192.168.1.1:8443" (no path)`);
  for (const k of ["user", "password", "apiKey", "apiSecret", "site"] as const)
    if (r[k] !== undefined && !(typeof r[k] === "string" && r[k])) err(`${where}.${k} must be text${k === "user" || k === "site" ? "" : '; use "${VAR}"'}`);
  const has = (k: "user" | "password" | "apiKey" | "apiSecret") => typeof r[k] === "string" && !!r[k];
  const ok =
    r.type === "fritzbox" ? has("password") : r.type === "glinet" || r.type === "openwrt" ? has("password") : r.type === "unifi" ? has("apiKey") || (has("user") && has("password")) : r.type === "pfsense" ? has("apiKey") : has("apiKey") && has("apiSecret");
  if (!ok) err(`${where}: ${r.type} needs ${ROUTER_NEEDS[r.type]}`);
  const unused = (["apiKey", "apiSecret", "site"] as const).filter((k) => r[k] !== undefined && !(k === "apiKey" ? ["unifi", "pfsense", "opnsense"] : k === "apiSecret" ? ["opnsense"] : ["unifi"]).includes(r.type));
  if (unused.length) err(`${where}: ${unused.join(", ")} not used by ${r.type}`);
  const every = parseDuration(r.every ?? "30s");
  if (!(every !== null && every >= 10_000)) err(`${where}.every must be a duration of at least 10s, like "30s"`);
  else if (awayAfter !== null && awayAfter < 2 * every) err(`${where}.every: presence.awayAfter must be at least twice the router's every (one missed poll must not mean away)`);
  if (parseDuration(r.keepFor ?? "5m") === null) err(`${where}.keepFor must be a duration like "5m" (or "0s")`);
  if (r.onFail !== undefined && r.onFail !== "away" && r.onFail !== "home") err(`${where}.onFail must be away or home`);
  if (r.leases !== undefined && typeof r.leases !== "boolean") err(`${where}.leases must be true or false`);
  else if (r.leases !== undefined && r.type !== "openwrt") err(`${where}: leases not used by ${r.type}`);
}

/** presence.owntracks: users map to known people, a transport (MQTT or HTTP), zones with a center and radius. */
function checkOwnTracks(cfg: Config, people: Set<string>, err: (m: string) => void) {
  const o = cfg.presence!.owntracks!;
  const w = "presence.owntracks";
  if (!o || typeof o !== "object" || Array.isArray(o)) return err(`${w} must be a mapping like { users: { anna: anna } }`);
  if (!o.users || typeof o.users !== "object" || Array.isArray(o.users) || !Object.keys(o.users).length)
    err(`${w}.users needs at least one OwnTracks user, like { anna: anna } or { "anna/phone": anna } (user[/device] -> person)`);
  else
    for (const [u, person] of Object.entries(o.users)) {
      if (!/^[^/\s+#]+(\/[^/\s+#]+)?$/.test(u)) err(`${w}.users: "${u}" must be an OwnTracks user or user/device, like anna or anna/phone`);
      if (typeof person !== "string" || !people.has(person)) err(`${w}.users.${u}: unknown person "${String(person)}" (not in presence.people)`);
    }
  if (o.topic !== undefined && !(typeof o.topic === "string" && /^[^+#\s]+$/.test(o.topic) && !o.topic.endsWith("/")))
    err(`${w}.topic must be an MQTT topic without wildcards, like "owntracks"`);
  if (o.http !== undefined) {
    if (!o.http || typeof o.http !== "object" || Array.isArray(o.http) || !Object.keys(o.http).length)
      err(`${w}.http must map OwnTracks users to passwords, like { anna: "\${OWNTRACKS_ANNA}" }`);
    else
      for (const [u, pw] of Object.entries(o.http)) {
        if (typeof pw !== "string" || pw.length < 12) err(`${w}.http.${u}: the password must be text of at least 12 characters; use "\${VAR}"`);
        if (u.includes(":") || u.includes("/")) err(`${w}.http: "${u}" must be a plain user name (no ":" or "/")`);
      }
  }
  if (o.http === undefined && !cfg.mqtt) err(`${w} needs the top-level "mqtt" (the app publishes to owntracks/<user>/<device>) or http (POST /owntracks)`);
  if (o.maxAccuracy !== undefined && !(typeof o.maxAccuracy === "number" && o.maxAccuracy > 0)) err(`${w}.maxAccuracy must be a number of meters, like 200`);
  if (o.keepFor !== undefined && !((parseDuration(o.keepFor) ?? 0) >= 60_000)) err(`${w}.keepFor must be a duration of at least 1m, like "1d"`);
  if (o.coordinates !== undefined && typeof o.coordinates !== "boolean") err(`${w}.coordinates must be true or false`);
  if (o.distance !== undefined && typeof o.distance !== "boolean") err(`${w}.distance must be true or false`);
  if (o.zones !== undefined && (!o.zones || typeof o.zones !== "object" || Array.isArray(o.zones))) return err(`${w}.zones must map names to { latitude, longitude, radius }`);
  for (const [name, z] of Object.entries<OwnTracksZone>({ home: {}, ...o.zones })) {
    const where = `${w}.zones.${name}`;
    if (!z || typeof z !== "object" || Array.isArray(z)) {
      err(`${where} must be a mapping like { latitude: 52.52, longitude: 13.405, radius: 150 }`);
      continue;
    }
    const home = name === "home" && z.latitude === undefined && z.longitude === undefined;
    if (home && !cfg.location) err(`${w}: the home zone needs location: { latitude, longitude } (or zones.home with latitude and longitude)`);
    if (!home) {
      if (typeof z.latitude !== "number" || z.latitude < -90 || z.latitude > 90) err(`${where}.latitude must be a number between -90 and 90`);
      if (typeof z.longitude !== "number" || z.longitude < -180 || z.longitude > 180) err(`${where}.longitude must be a number between -180 and 180`);
    }
    if (z.radius !== undefined && !(typeof z.radius === "number" && z.radius >= 10 && z.radius <= 100_000)) err(`${where}.radius must be meters between 10 and 100000`);
  }
}

/** A phone number filter of a call trigger: text (quoted: leading zeros), "anonymous" or a prefix with "*". */
function checkNumbers(v: unknown): boolean {
  const list = Array.isArray(v) ? v : [v];
  return list.length > 0 && list.every((n) => typeof n === "string" && (n === "anonymous" || /^\+?[0-9#*][0-9 ()/#-]*\*?$/.test(n.trim())));
}

export function validate(cfg: Config): Config {
  const errs: string[] = unknownFields(cfg);
  if ((cfg as unknown as Record<string, unknown>).interfaces !== undefined) errs.push('"interfaces" was renamed to "knxInterfaces": rename the top-level key');
  if (cfg.dryRun !== undefined && typeof cfg.dryRun !== "boolean") errs.push("dryRun must be true or false");
  if (cfg.timezone !== undefined) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: cfg.timezone });
    } catch {
      errs.push(`timezone: unknown IANA zone "${cfg.timezone}"`);
    }
  }
  if (cfg.location) {
    const { latitude: lat, longitude: lng } = cfg.location;
    if (typeof lat !== "number" || lat < -90 || lat > 90) errs.push("location.latitude must be a number between -90 and 90");
    if (typeof lng !== "number" || lng < -180 || lng > 180) errs.push("location.longitude must be a number between -180 and 180");
  }
  if (cfg.circadian !== undefined) checkCircadian(cfg, (m) => errs.push(`circadian: ${m}`));
  else if (!cfg.location && (cfg.rules ?? []).some((r) => usesCircadian(r?.then)))
    errs.push("{{circadian.*}} placeholders need location: { latitude, longitude }");
  if (cfg.mcp !== undefined) {
    if (!cfg.mcp || typeof cfg.mcp !== "object" || Array.isArray(cfg.mcp)) errs.push("mcp must be a mapping with token");
    else {
      const extra = Object.keys(cfg.mcp).filter((k) => k !== "token");
      if (extra.length) errs.push(`mcp: unknown field(s) ${extra.join(", ")}`);
      if (typeof cfg.mcp.token !== "string" || cfg.mcp.token.length < 16) errs.push('mcp.token must be a string of at least 16 characters (e.g. token: "${MCP_TOKEN}", generate one with: openssl rand -hex 32)');
    }
  }
  if (cfg.knxInterfaces !== undefined && !Array.isArray(cfg.knxInterfaces)) errs.push("knxInterfaces must be a list (leave it out to run without KNX)");
  // without interfaces knx-actions runs as a plain rule engine (MQTT, HTTP, Modbus, schedules, ...)
  const knx = Array.isArray(cfg.knxInterfaces) && cfg.knxInterfaces.length > 0;
  const needsKnx = (what: string) => `${what} needs a KNX interface (top-level "knxInterfaces")`;
  const names = new Set<string>();
  for (const i of Array.isArray(cfg.knxInterfaces) ? cfg.knxInterfaces : []) {
    if (!i.name || !i.host) errs.push(`interface ${JSON.stringify(i)}: name and host required`);
    if (names.has(i.name)) errs.push(`interface "${i.name}": duplicate name`);
    names.add(i.name);
    if (i.port !== undefined && !(Number.isInteger(i.port) && i.port > 0 && i.port < 65536))
      errs.push(`interface "${i.name}": port must be 1-65535`);
    if (i.localAddress !== undefined && isIP(i.localAddress) !== 4)
      errs.push(`interface "${i.name}": localAddress must be an IPv4 address`);
    if (i.protocol === "Multicast" && !i.physAddr) errs.push(`interface "${i.name}": physAddr required for Multicast`);
    if (i.secure) checkSecure(i, (m) => errs.push(`interface "${i.name}": ${m}`));
  }
  if (cfg.mqtt && !/^(mqtts?|wss?):\/\/./.test(cfg.mqtt.url ?? ""))
    errs.push("mqtt.url must start with mqtt://, mqtts://, ws:// or wss://");

  const people = new Set<string>();
  if (cfg.presence !== undefined) {
    const p = cfg.presence;
    const every = parseDuration(p?.every ?? "15s");
    const awayAfter = parseDuration(p?.awayAfter ?? "10m");
    if (!(every !== null && every >= 5000)) errs.push('presence.every must be a duration of at least 5s, like "15s"');
    if (awayAfter === null) errs.push('presence.awayAfter must be a duration like "10m"');
    else if (every !== null && awayAfter < 2 * every) errs.push("presence.awayAfter must be at least twice presence.every (one missed probe must not mean away)");
    if (!p?.people || typeof p.people !== "object" || Array.isArray(p.people) || !Object.keys(p.people).length)
      errs.push('presence.people needs at least one person, like { anna: ["aa:bb:cc:dd:ee:01"] }');
    else
      for (const [name, macs] of Object.entries(p.people)) {
        people.add(name);
        if (!Array.isArray(macs) || (!macs.length && !p.owntracks))
          errs.push(`presence.people.${name} must be a list of MAC addresses or hostnames, like ["aa:bb:cc:dd:ee:01", "annas-iphone"]${p.owntracks ? " ([] for OwnTracks only)" : ""}`);
        else
          for (const m of macs) {
            if (typeof m !== "string" || !(isMac(m) || /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(m)))
              errs.push(`presence.people.${name}: "${m}" is neither a MAC address like aa:bb:cc:dd:ee:ff nor a hostname like annas-iphone`);
          }
      }
    if (p?.arp !== undefined && typeof p.arp !== "boolean") errs.push("presence.arp must be true or false");
    if (p?.routers !== undefined) {
      if (!p.routers || typeof p.routers !== "object" || Array.isArray(p.routers) || !Object.keys(p.routers).length)
        errs.push('presence.routers needs at least one router, like { fritz: { type: fritzbox, host: 192.168.178.1, user: knx, password: "${FRITZ_PASSWORD}" } }');
      else for (const [name, r] of Object.entries(p.routers)) checkRouter(`presence.routers.${name}`, r, awayAfter, (m) => errs.push(m));
    } else if (p?.arp === false && !p.owntracks) errs.push("presence.arp: false needs presence.routers or presence.owntracks (otherwise nothing sees the devices)");
    if (p?.owntracks !== undefined) checkOwnTracks(cfg, people, (m) => errs.push(m));
  }

  if (cfg.grid !== undefined) {
    const g = cfg.grid;
    const dur = (v: string | undefined, def: string) => parseDuration(v ?? def);
    if (!((dur(g?.every, "2s") ?? 0) >= 1000)) errs.push('grid.every must be a duration of at least 1s, like "2s"');
    if (dur(g?.downAfter, "5s") === null) errs.push('grid.downAfter must be a duration like "5s" (or "0s")');
    if (dur(g?.upAfter, "1m") === null) errs.push('grid.upAfter must be a duration like "1m"');
    if (g?.unreachable !== undefined && g.unreachable !== "down" && g.unreachable !== "ignore") errs.push("grid.unreachable must be down or ignore");
    if (dur(g?.unstableAfter, "10s") === null) errs.push('grid.unstableAfter must be a duration like "10s"');
    if (g?.region !== undefined && !regionNames.includes(g.region)) errs.push(`grid.region must be one of: ${regionNames.join(", ")}`);
    if (g?.limits !== undefined) {
      const l = g.limits;
      if (!l || typeof l !== "object" || Array.isArray(l)) errs.push("grid.limits must be a mapping, like { frequency: [49.8, 50.2] }");
      else {
        for (const k of Object.keys(l)) if (!["voltage", "frequency", "outage"].includes(k)) errs.push(`grid.limits: unknown field "${k}" (voltage, frequency, outage)`);
        for (const k of ["voltage", "frequency"] as const) {
          const r = l[k];
          if (r !== undefined && !(Array.isArray(r) && r.length === 2 && r.every((x) => typeof x === "number") && r[0] < r[1]))
            errs.push(`grid.limits.${k} must be [low, high] with low < high, like [207, 253]`);
        }
        if (l.outage !== undefined && !(typeof l.outage === "number" && l.outage >= 0)) errs.push("grid.limits.outage must be a number >= 0 (V)");
      }
    }
    if (!Array.isArray(g?.checks) || !g.checks.length) errs.push("grid.checks needs at least one check, like { modbus: { host: 192.168.1.70, unit: 240, sunspec: meter.PhVphA }, above: 195 }");
    else
      g.checks.forEach((c, i) => {
        const where = `grid.checks[${i}]${c?.name ? ` (${c.name})` : ""}`;
        if (!c || (c.modbus === undefined) === (c.ga === undefined)) return errs.push(`${where}: give exactly one source: modbus or ga`);
        if (c.modbus) checkModbusSource(c.modbus, (m) => errs.push(`${where}: ${m}`));
        if (c.ga !== undefined) {
          if (!knx) errs.push(`${where}: ${needsKnx("a ga check")}`);
          if (typeof c.ga !== "string" || !GROUP_ADDR.test(c.ga)) errs.push(`${where}: ga must be a group address like 0/7/1`);
          else if (!cfg.groupAddresses?.[c.ga]) errs.push(`${where}: ${c.ga} must be listed in groupAddresses (its DPT decodes the value)`);
          if (c.interface && !names.has(c.interface)) errs.push(`${where}: unknown interface "${c.interface}"`);
        }
        if (c.maxAge !== undefined) {
          if (c.ga === undefined) errs.push(`${where}: maxAge only works with ga (modbus checks are read every time)`);
          if (!((parseDuration(c.maxAge) ?? 0) >= 2000)) errs.push(`${where}: maxAge must be a duration of at least 2s, like "3m"`);
        }
        const own = c.value !== undefined || c.above !== undefined || c.below !== undefined;
        if (c.measure !== undefined) {
          if (c.measure !== "voltage" && c.measure !== "frequency") errs.push(`${where}: measure must be voltage or frequency`);
          if (own) errs.push(`${where}: measure takes its ranges from grid.region / grid.limits; drop value/above/below`);
        } else if (!own) errs.push(`${where}: needs value, above or below (what "grid OK" looks like), or measure: voltage | frequency`);
        checkMatch(c, where, (m) => errs.push(m));
      });
  }

  if (cfg.prices !== undefined) {
    const p = cfg.prices;
    if (!p || !PRICE_SOURCES.includes(p.source)) errs.push(`prices.source must be one of: ${PRICE_SOURCES.join(", ")}`);
    else {
      if (p.source === "energy-charts" && !(typeof p.zone === "string" && /^[A-Z0-9-]+$/i.test(p.zone)))
        errs.push('prices.zone is required for energy-charts: a bidding zone like "DE-LU", "AT", "FR", "NL", "BE", "CH", "DK1"');
      if (p.source === "awattar" && p.zone !== undefined && !["de", "at"].includes(String(p.zone).toLowerCase())) errs.push("prices.zone for awattar must be de or at");
      if (p.source === "tibber" && !(typeof p.token === "string" && p.token.trim())) errs.push('prices.token is required for tibber: token: "${TIBBER_TOKEN}"');
    }
    if (!((parseDuration(p?.every ?? "1h") ?? 0) >= 5 * 60_000)) errs.push('prices.every must be a duration of at least 5m, like "1h"');
  }
  if (cfg.weather !== undefined) {
    const w = cfg.weather;
    if (!cfg.location) errs.push("weather needs location: { latitude, longitude }");
    if (!w || typeof w !== "object") errs.push("weather must be a mapping, like { every: 15m }");
    else {
      if (!((parseDuration(w.every ?? "15m") ?? 0) >= 5 * 60_000)) errs.push('weather.every must be a duration of at least 5m, like "15m"');
      if (w.url !== undefined && !/^https?:\/\//.test(w.url)) errs.push("weather.url must start with http:// or https://");
      if (w.pv !== undefined) {
        if (!(typeof w.pv?.kwp === "number" && w.pv.kwp > 0)) errs.push("weather.pv.kwp must be a number > 0 (peak power in kW)");
        if (w.pv?.factor !== undefined && !(typeof w.pv.factor === "number" && w.pv.factor > 0 && w.pv.factor <= 1.5))
          errs.push("weather.pv.factor must be a number between 0 and 1.5 (default 0.8)");
      }
      if (w.air !== undefined && typeof w.air !== "boolean") errs.push("weather.air must be true or false");
    }
  }
  if (cfg.renewables !== undefined) {
    const r = cfg.renewables;
    if (!(typeof r?.country === "string" && /^[a-z]{2}$/i.test(r.country))) errs.push('renewables.country must be a two-letter country code, like "de"');
    if (!((parseDuration(r?.every ?? "15m") ?? 0) >= 5 * 60_000)) errs.push('renewables.every must be a duration of at least 5m, like "15m"');
  }
  if (cfg.space !== undefined) {
    if (!cfg.location) errs.push("space needs location: { latitude, longitude }");
    if (!((parseDuration(cfg.space?.every ?? "1m") ?? 0) >= 10_000)) errs.push('space.every must be a duration of at least 10s, like "1m"');
  }
  if (cfg.earthquakes !== undefined) {
    if (!cfg.location) errs.push("earthquakes needs location: { latitude, longitude }");
    if (!((parseDuration(cfg.earthquakes?.every ?? "1m") ?? 0) >= 30_000)) errs.push('earthquakes.every must be a duration of at least 30s, like "1m"');
  }
  if (cfg.warnings !== undefined) {
    const w = cfg.warnings;
    if (!Array.isArray(w?.sources) || !w.sources.length) errs.push("warnings.sources needs at least one source, like [{ source: dwd }]");
    else
      w.sources.forEach((s, i) => {
        const where = `warnings.sources[${i}]`;
        if (!s || !WARNING_SOURCES.includes(s.source)) return errs.push(`${where}: source must be one of: ${WARNING_SOURCES.join(", ")}`);
        if ((s.source === "nws" || s.source === "dwd") && !cfg.location) errs.push(`${where}: ${s.source} needs location: { latitude, longitude }`);
        if (s.source === "nina" && !(typeof s.region === "string" && /^\d{12}$/.test(s.region)))
          errs.push(`${where}: nina needs region, the 12-digit ARS of your district (last 7 digits 0), like "091620000000"`);
        if (s.source === "meteoalarm") {
          if (!(typeof s.country === "string" && /^[a-z-]+$/.test(s.country))) errs.push(`${where}: meteoalarm needs country, the feed name like "germany", "austria", "united-kingdom"`);
          if (!(typeof s.area === "string" && s.area.trim())) errs.push(`${where}: meteoalarm needs area, part of the area name as in the feed, like "Stadt Jena"`);
        }
      });
    if (!((parseDuration(w?.every ?? "5m") ?? 0) >= 60_000)) errs.push('warnings.every must be a duration of at least 1m, like "5m"');
  }

  const calendarNames = new Set<string>();
  if (cfg.calendars !== undefined) {
    if (!cfg.calendars || typeof cfg.calendars !== "object" || Array.isArray(cfg.calendars) || !Object.keys(cfg.calendars).length)
      errs.push('calendars needs at least one calendar, like { family: { url: "https://cloud.example.com/remote.php/dav/calendars/me/family?export" } }');
    else
      for (const [name, c] of Object.entries(cfg.calendars)) {
        calendarNames.add(name);
        const where = `calendars.${name}`;
        if (!c || typeof c.url !== "string" || !/^(https?|webcal):\/\//i.test(c.url)) errs.push(`${where}.url must be an https:// or webcal:// link to an .ics feed`);
        if (c?.headers !== undefined && (typeof c.headers !== "object" || Array.isArray(c.headers))) errs.push(`${where}.headers must be a mapping`);
        if (!((parseDuration(c?.every ?? "15m") ?? 0) >= 5 * 60_000)) errs.push(`${where}.every must be a duration of at least 5m, like "15m"`);
      }
  }
  if (cfg.holidays !== undefined) {
    const h = cfg.holidays;
    if (!(typeof h?.country === "string" && /^[a-z]{2}$/i.test(h.country))) errs.push('holidays.country must be a two-letter country code, like "DE"');
    if (h?.region !== undefined && !(typeof h.region === "string" && /^[a-z]{2}-[a-z0-9]{1,3}$/i.test(h.region))) errs.push('holidays.region must be a subdivision code like "DE-BY"');
    if (h?.school !== undefined && typeof h.school !== "boolean") errs.push("holidays.school must be true or false");
    if (!((parseDuration(h?.every ?? "1d") ?? 0) >= 3_600_000)) errs.push('holidays.every must be a duration of at least 1h, like "1d"');
  }

  const upsNames = new Set<string>();
  if (cfg.ups !== undefined) {
    if (!cfg.ups || typeof cfg.ups !== "object" || Array.isArray(cfg.ups) || !Object.keys(cfg.ups).length)
      errs.push('ups needs at least one UPS, like { main: { host: "192.168.1.5", ups: "ups" } }');
    else
      for (const [name, u] of Object.entries(cfg.ups)) {
        upsNames.add(name);
        const where = `ups.${name}`;
        if (!u || typeof u.host !== "string" || !/^[^\s:]+(:\d{1,5})?$/.test(u.host)) errs.push(`${where}.host must be the NUT server, host or host:port (default port 3493)`);
        if (u?.ups !== undefined && !(typeof u.ups === "string" && /^[\w.-]+$/.test(u.ups))) errs.push(`${where}.ups must be the UPS name in NUT, like "ups" (upsc -l lists them)`);
        if (!((parseDuration(u?.every ?? "5s") ?? 0) >= 1000)) errs.push(`${where}.every must be a duration of at least 1s, like "5s"`);
      }
  }

  const gaugeNames = new Set<string>();
  if (cfg.water !== undefined) {
    const w = cfg.water;
    if (!w?.gauges || typeof w.gauges !== "object" || Array.isArray(w.gauges) || !Object.keys(w.gauges).length)
      errs.push('water.gauges needs at least one gauge, like { rhine: { source: pegelonline, station: "KÖLN" } }');
    else
      for (const [name, g] of Object.entries(w.gauges)) {
        gaugeNames.add(name);
        if (!g || !["pegelonline", "ea", "usgs"].includes(g.source)) errs.push(`water.gauges.${name}.source must be pegelonline, ea or usgs`);
        if (!g || !(typeof g.station === "string" && g.station.trim())) errs.push(`water.gauges.${name}.station must be the station (PEGELONLINE name or UUID, EA station id, USGS site number)`);
      }
    if (!((parseDuration(w?.every ?? "15m") ?? 0) >= 5 * 60_000)) errs.push('water.every must be a duration of at least 5m, like "15m"');
  }

  const stockNames = new Set<string>();
  if (cfg.stocks !== undefined) {
    const st = cfg.stocks;
    if (!st?.symbols || typeof st.symbols !== "object" || Array.isArray(st.symbols) || !Object.keys(st.symbols).length)
      errs.push('stocks.symbols needs at least one symbol, like { dax: "^GDAXI", apple: AAPL }');
    else
      for (const [name, sym] of Object.entries(st.symbols)) {
        stockNames.add(name);
        if (!(typeof sym === "string" && sym.trim())) errs.push(`stocks.symbols.${name} must be a Yahoo Finance symbol like AAPL, SAP.DE, "^GDAXI" or BTC-EUR`);
      }
    if (!((parseDuration(st?.every ?? "5m") ?? 0) >= 60_000)) errs.push('stocks.every must be a duration of at least 1m, like "5m"');
  }

  const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  const isUrl = (v: unknown) => typeof v === "string" && /^https?:\/\/[^\s/]+/.test(v);
  if (cfg.updates !== undefined) {
    const u = cfg.updates;
    if (!isMap(cfg.updates)) errs.push("updates must be a mapping like { check: false }");
    else {
      if (u.check !== undefined && typeof u.check !== "boolean") errs.push("updates.check must be true or false");
      if (u.every !== undefined && !((parseDuration(u.every) ?? 0) >= 3_600_000)) errs.push('updates.every must be a duration of at least 1h, like "24h"');
    }
  }

  const onvifNames = new Set<string>();
  if (cfg.onvif !== undefined) {
    if (!isMap(cfg.onvif) || !Object.keys(cfg.onvif).length) errs.push('onvif needs at least one device, like { frontdoor: { host: 192.168.1.50, user: admin, password: "${CAM_PASSWORD}" } }');
    else
      for (const [name, d] of Object.entries(cfg.onvif)) {
        onvifNames.add(name);
        const where = `onvif.${name}`;
        if (!(typeof d?.host === "string" && /^(\[[0-9a-f:.]+\]|[^\s:/\[\]]+|[0-9a-f:]+)$/i.test(d.host))) errs.push(`${where}.host must be an IP address or hostname (port separately: port: 8000)`);
        if (d?.port !== undefined && !(Number.isInteger(d.port) && d.port >= 1 && d.port <= 65535)) errs.push(`${where}.port must be a port number like 80 or 8000`);
        if (d?.user !== undefined && typeof d.user !== "string") errs.push(`${where}.user must be text`);
        if (d?.password !== undefined && typeof d.password !== "string") errs.push(`${where}.password must be text; use "\${VAR}"`);
        if (d?.password !== undefined && d.user === undefined) errs.push(`${where}: password without user`);
        if (d?.path !== undefined && !(typeof d.path === "string" && d.path.startsWith("/"))) errs.push(`${where}.path must start with /, like "/onvif/device_service"`);
      }
  }

  const mailWith = (kind: "smtp" | "imap") => Object.entries(isMap(cfg.mail) ? cfg.mail : {}).filter(([, a]) => isMap(a) && isMap(a[kind])).map(([n]) => n);
  if (cfg.mail !== undefined) {
    if (!isMap(cfg.mail) || !Object.keys(cfg.mail).length)
      errs.push('mail needs at least one account, like { home: { user: alerts@example.com, password: "${MAIL_PASSWORD}", smtp: { host: smtp.example.com } } }');
    else
      for (const [name, a] of Object.entries(cfg.mail)) {
        const where = `mail.${name}`;
        if (!isMap(a)) {
          errs.push(`${where} must be a mapping with smtp and/or imap`);
          continue;
        }
        if (a.ca !== undefined) {
          const e = caFileError(a.ca);
          if (e) errs.push(`${where}.ca ${e}`);
        }
        if (!isMap(a.smtp) && !isMap(a.imap)) errs.push(`${where} needs smtp (for the email action) and/or imap (for mail triggers), like smtp: { host: smtp.example.com }`);
        if (a.user !== undefined && typeof a.user !== "string") errs.push(`${where}.user must be text`);
        if (a.password !== undefined && typeof a.password !== "string") errs.push(`${where}.password must be text; use "\${VAR}"`);
        if (a.from !== undefined && !(typeof a.from === "string" && parseAddress(a.from))) errs.push(`${where}.from must be an address like "KNX <alerts@example.com>"`);
        if (isMap(a.smtp) && a.from === undefined && !(typeof a.user === "string" && parseAddress(a.user)))
          errs.push(`${where}: smtp needs a sender: from, or a user that is an email address`);
        for (const kind of ["smtp", "imap"] as const) {
          if (a[kind] === undefined) continue;
          const at = `${where}.${kind}`;
          if (!isMap(a[kind])) {
            errs.push(`${at} must be a mapping like { host: ${kind}.example.com }`);
            continue;
          }
          const sv = a[kind] as unknown as ImapServerConfig;
          if (!(typeof sv.host === "string" && /^(\[[0-9a-f:.]+\]|[^\s:/\[\]]+|[0-9a-f:]+)$/i.test(sv.host))) errs.push(`${at}.host must be an IP address or hostname (port separately)`);
          if (sv.port !== undefined && !(Number.isInteger(sv.port) && sv.port >= 1 && sv.port <= 65535)) errs.push(`${at}.port must be a port number like ${kind === "smtp" ? "465 or 587" : "993"}`);
          if (sv.tls !== undefined && !["implicit", "starttls", "none"].includes(sv.tls)) errs.push(`${at}.tls must be implicit, starttls or none`);
          if (sv.user !== undefined && typeof sv.user !== "string") errs.push(`${at}.user must be text`);
          if (sv.password !== undefined && typeof sv.password !== "string") errs.push(`${at}.password must be text; use "\${VAR}"`);
          if (sv.timeout !== undefined && !((parseDuration(sv.timeout) ?? 0) >= 1000)) errs.push(`${at}.timeout must be a duration like "30s"`);
          if (sv.ca !== undefined) {
            const e = caFileError(sv.ca);
            if (e) errs.push(`${at}.ca ${e}`);
          }
          const password = sv.password ?? a.password;
          const user = sv.user ?? a.user;
          if (password !== undefined && user === undefined) errs.push(`${at}: password without user`);
          if (kind === "imap" && user === undefined) errs.push(`${at} needs a login: user and password`);
          if (sv.tls === "none" && password !== undefined) errs.push(`${at}: tls none would send the password unencrypted; use implicit or starttls`);
          if (kind === "imap") {
            const im = sv;
            if (im.idle !== undefined && typeof im.idle !== "boolean") errs.push(`${at}.idle must be true or false`);
            if (im.every !== undefined && !((parseDuration(im.every) ?? 0) >= 10_000)) errs.push(`${at}.every must be a duration of at least 10s, like "1m"`);
          }
        }
      }
  }
  /** The account a mail trigger / email action uses: its own, else the only one with that server. */
  const mailAccount = (account: unknown, kind: "smtp" | "imap", what: string, where: string) => {
    if (!cfg.mail) return void errs.push(`${where}: ${what} needs the top-level "mail" config`);
    const ok = mailWith(kind);
    if (account !== undefined) {
      if (typeof account !== "string" || !(account in (cfg.mail as object))) errs.push(`${where}: unknown mail account "${account}" (not in mail)`);
      else if (!ok.includes(account)) errs.push(`${where}: mail account "${account}" has no ${kind} section`);
    } else if (ok.length !== 1) errs.push(`${where}: ${what} needs "account": ${ok.length ? `one of ${ok.join(", ")}` : `no mail account has ${kind}`}`);
  };
  if (cfg.speech !== undefined) checkSpeech(cfg, (m) => errs.push(m));
  if (cfg.entities !== undefined || cfg.mqtt?.discovery !== undefined) checkEntities(cfg, (m) => errs.push(m));
  if (cfg.callMonitor !== undefined) {
    const c = cfg.callMonitor;
    if (!isMap(c)) errs.push("callMonitor must be a mapping like { host: 192.168.178.1 }");
    else {
      if (!(typeof c.host === "string" && /^(\[[0-9a-f:.]+\]|[^\s:/\[\]]+|[0-9a-f:]+)$/i.test(c.host))) errs.push("callMonitor.host must be an IP address or hostname (port separately: port: 1012)");
      if (c.port !== undefined && !(Number.isInteger(c.port) && c.port >= 1 && c.port <= 65535)) errs.push("callMonitor.port must be a port number like 1012");
    }
  }

  const hookNames = new Set<string>();
  if (cfg.webhooks !== undefined) {
    if (!isMap(cfg.webhooks)) errs.push('webhooks must be a mapping like { doorbell: { token: "${DOORBELL_TOKEN}" } }');
    else
      for (const [name, h] of Object.entries(cfg.webhooks)) {
        hookNames.add(name);
        if (!/^[A-Za-z0-9_-]+$/.test(name)) errs.push(`webhooks.${name}: the name is part of the URL (/hooks/${name}): letters, digits, - and _ only`);
        if (!(typeof h?.token === "string" && h.token.length >= 16)) errs.push(`webhooks.${name}.token must be at least 16 characters (openssl rand -hex 32); use "\${VAR}"`);
        if (h?.get !== undefined && typeof h.get !== "boolean") errs.push(`webhooks.${name}.get must be true or false`);
      }
  }

  const targetKinds = new Map<string, string>(); // notify target -> provider
  if (cfg.notify !== undefined) {
    const n = cfg.notify;
    if (!isMap(n)) errs.push('notify must be a mapping like { targets: { phone: { ntfy: { topic: "${NTFY_TOPIC}" } } } }');
    else {
      if (n.ackUrl !== undefined && !isUrl(n.ackUrl)) errs.push("notify.ackUrl must be the public http(s) base URL of this server, like https://knx.example.org");
      if (n.timeout !== undefined && !parseDuration(n.timeout)) errs.push('notify.timeout must be a duration like "10s"');
      if (!isMap(n.targets) || !Object.keys(n.targets).length) errs.push("notify.targets needs at least one target, like { phone: { ntfy: { topic: ... } } }");
      else
        for (const [name, t] of Object.entries(n.targets)) {
          const where = `notify.targets.${name}`;
          const kinds = isMap(t) ? NOTIFY_PROVIDERS.filter((k) => t[k] !== undefined) : [];
          if (kinds.length !== 1) {
            errs.push(`${where} needs exactly one provider: ${NOTIFY_PROVIDERS.join(", ")}`);
            continue;
          }
          targetKinds.set(name, kinds[0]!);
          checkNotifyTarget(t, (m) => errs.push(`${where}.${kinds[0]}: ${m}`));
        }
    }
  }
  // rules whose notify actions wait for an ack (ack action and notify trigger refer to them)
  const ackRules = new Set((cfg.rules ?? []).filter((r) => Array.isArray(r.then) && r.then.some(hasAck)).map((r) => r.name));

  const feedNames = new Set<string>();
  if (cfg.rss !== undefined) {
    if (!isMap(cfg.rss)) errs.push("rss must be a mapping like { news: { url: https://example.org/feed.xml } }");
    else
      for (const [name, f] of Object.entries(cfg.rss)) {
        feedNames.add(name);
        if (!isUrl(f?.url)) errs.push(`rss.${name}.url must be an http(s) URL of an RSS or Atom feed`);
        if (!((parseDuration(f?.every ?? "15m") ?? 0) >= 5 * 60_000)) errs.push(`rss.${name}.every must be a duration of at least 5m, like "15m"`);
      }
  }

  const watchNames = new Set<string>();
  if (cfg.departures !== undefined) {
    const d = cfg.departures;
    if (d?.provider !== undefined && d.provider !== "motis" && d.provider !== "hafas") errs.push("departures.provider must be motis or hafas");
    if (d?.provider === "hafas" && d.url === undefined) errs.push("departures.url is required for provider hafas, e.g. https://v6.vbb.transport.rest");
    if (d?.url !== undefined && !isUrl(d.url)) errs.push("departures.url must be an http(s) URL");
    if (!((parseDuration(d?.every ?? "2m") ?? 0) >= 60_000)) errs.push('departures.every must be a duration of at least 1m, like "2m"');
    if (!isMap(d?.stops) || !Object.keys(d.stops).length) errs.push("departures.stops needs at least one stop: { name: { stop: <stop id> } }");
    else
      for (const [name, s] of Object.entries(d.stops)) {
        watchNames.add(name);
        if (!(typeof s?.stop === "string" && s.stop.trim())) errs.push(`departures.stops.${name}.stop must be the provider's stop id`);
        for (const k of ["line", "direction"] as const) if (s?.[k] !== undefined && !(typeof s[k] === "string" && s[k].trim())) errs.push(`departures.stops.${name}.${k} must be text`);
        if (s?.walk !== undefined && parseDuration(s.walk) === null) errs.push(`departures.stops.${name}.walk must be a duration like "5m"`);
      }
  }

  const vars = (cfg.variables && typeof cfg.variables === "object" && !Array.isArray(cfg.variables) ? cfg.variables : {}) as Record<string, VariableConfig>;
  const scalar = (v: unknown) => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
  if (cfg.variables !== undefined) {
    if (!Object.keys(vars).length) errs.push("variables needs at least one variable, like { mode: { values: [home, away, vacation], default: home } }");
    for (const [name, d] of Object.entries(vars)) {
      const where = `variables.${name}`;
      if (!/^[\w-]+$/.test(name)) errs.push(`${where}: name may only use letters, digits, _ and -`);
      if (d === null || d === undefined) continue; // { guests: } = any value, no default
      if (typeof d !== "object" || Array.isArray(d)) {
        errs.push(`${where} must be a mapping like { values: [home, away], default: home } (or empty)`);
        continue;
      }
      if (d.values !== undefined && !(Array.isArray(d.values) && d.values.length && d.values.every(scalar))) errs.push(`${where}.values must be a list of text, numbers or true/false`);
      if (d.default !== undefined && !scalar(d.default)) errs.push(`${where}.default must be text, a number or true/false`);
      else if (d.default !== undefined && Array.isArray(d.values) && !d.values.includes(d.default)) errs.push(`${where}.default must be one of values`);
    }
  }
  /** A literal value for a variable (placeholders are checked when the action runs). */
  const checkVarValue = (name: string, v: unknown, where: string) => {
    if (isPlaceholder(v)) return;
    if (!scalar(v)) return errs.push(`${where}: variable ${name} value must be text, a number or true/false`);
    const allowed = vars[name]?.values;
    if (allowed && !allowed.includes(v as string)) errs.push(`${where}: ${JSON.stringify(v)} is not one of variables.${name}.values (${allowed.join(", ")})`);
  };

  if (cfg.powerLimit !== undefined) {
    const p = cfg.powerLimit;
    if (!p || (p.ga === undefined) === (p.mqtt === undefined)) errs.push("powerLimit needs ga (the control box's relay contact on a binary input) or mqtt (a bridge's topic), one of them");
    else if (p.ga !== undefined) {
      if (!knx) errs.push(`powerLimit: ${needsKnx("a ga")}`);
      if (typeof p.ga !== "string" || !GROUP_ADDR.test(p.ga)) errs.push("powerLimit.ga must be a group address like 0/7/5");
      else if (!cfg.groupAddresses?.[p.ga]) errs.push(`powerLimit.ga ${p.ga} must be listed in groupAddresses (its DPT decodes the value)`);
      if (p.interface && !names.has(p.interface)) errs.push(`powerLimit: unknown interface "${p.interface}"`);
    } else {
      if (!cfg.mqtt) errs.push('powerLimit.mqtt needs the top-level "mqtt" config');
      if (!p.mqtt || typeof p.mqtt.topic !== "string" || !p.mqtt.topic || /[+#]/.test(p.mqtt.topic)) errs.push("powerLimit.mqtt.topic must be a topic without wildcards");
      for (const k of ["path", "limitPath"] as const)
        if (p.mqtt?.[k] !== undefined && !(typeof p.mqtt[k] === "string" && /^[\w-]+(\.[\w-]+)*$/.test(p.mqtt[k]!))) errs.push(`powerLimit.mqtt.${k} must be a field or dotted path like "active"`);
    }
    if (p?.invert !== undefined && typeof p.invert !== "boolean") errs.push("powerLimit.invert must be true or false");
    for (const k of ["limit", "failsafe"] as const) if (p?.[k] !== undefined && !(typeof p[k] === "number" && p[k]! >= 0)) errs.push(`powerLimit.${k} must be a number of watts, like 4200`);
    if (p?.timeout !== undefined && !((parseDuration(p.timeout) ?? 0) >= 10_000)) errs.push('powerLimit.timeout must be a duration of at least 10s, like "2m"');
  }

  const chargerNames = new Set<string>();
  if (cfg.ocpp !== undefined) {
    const o = cfg.ocpp;
    if (!isMap(o)) errs.push('ocpp must be a mapping like { port: 9000, chargers: { garage: { password: "${OCPP_PASSWORD}" } } }');
    else {
      if (o.port !== undefined && !(Number.isInteger(o.port) && o.port >= 1 && o.port <= 65535)) errs.push("ocpp.port must be a port number like 9000");
      if (o.port !== undefined && o.port === (cfg.http?.port ?? 8080)) errs.push("ocpp.port must differ from the http port");
      if (o.heartbeat !== undefined && !((parseDuration(o.heartbeat) ?? 0) >= 10_000)) errs.push('ocpp.heartbeat must be a duration of at least 10s, like "5m"');
      if (o.timeout !== undefined && !((parseDuration(o.timeout) ?? 0) >= 1000)) errs.push('ocpp.timeout must be a duration of at least 1s, like "15s"');
      if (o.idTags !== undefined && !(Array.isArray(o.idTags) && o.idTags.every((t) => typeof t === "string" && t.length >= 1 && t.length <= 20)))
        errs.push("ocpp.idTags must be a list of idTags (RFID card ids, up to 20 characters; quote them)");
      if (!isMap(o.chargers) || !Object.keys(o.chargers).length) errs.push('ocpp.chargers needs at least one charger, like { garage: { password: "${OCPP_PASSWORD}" } }');
      else {
        const ids = new Set<string>();
        for (const [name, c] of Object.entries(o.chargers)) {
          chargerNames.add(name);
          const where = `ocpp.chargers.${name}`;
          if (!isMap(c) && c !== null) {
            errs.push(`${where} must be a mapping like { id: CP001, password: "\${OCPP_PASSWORD}" }`);
            continue;
          }
          const id = c?.id ?? name;
          if (!(typeof id === "string" && /^[^\s/?#]{1,48}$/.test(id))) errs.push(`${where}.id must be the charge point id (up to 48 characters, no spaces or /)`);
          else if (ids.has(id)) errs.push(`${where}: charge point id "${id}" is used twice`);
          else ids.add(id);
          if (c?.password !== undefined && !(typeof c.password === "string" && c.password.length >= 8)) errs.push(`${where}.password must be at least 8 characters; use "\${VAR}"`);
          if (c?.idTag !== undefined && !(typeof c.idTag === "string" && c.idTag.length >= 1 && c.idTag.length <= 20)) errs.push(`${where}.idTag must be text of up to 20 characters`);
        }
      }
    }
  }
  /** A history source (history.record entry, if.history): exactly one of ga ... poll, and it must exist. */
  const SOURCE_KINDS = ["ga", "weather", "space", "ups", "water", "stock", "poll"] as const;
  const checkHistorySource = (s: HistorySource, err: (m: string) => void) => {
    const kinds = SOURCE_KINDS.filter((k) => s[k] !== undefined);
    if (kinds.length !== 1) return err(`needs exactly one of ${SOURCE_KINDS.join(", ")} (got ${kinds.join(", ") || "none"})`);
    const kind = kinds[0]!;
    const name = s[kind];
    if (typeof name !== "string" || !name.trim()) return err(`${kind} must be text`);
    if (s.field !== undefined && !["ups", "water", "stock"].includes(kind)) err(`field only goes with ups, water or stock`);
    if (kind === "ga") {
      if (!knx) err(needsKnx("a ga"));
      const ga = resolveGa(name, cfg.groupAddresses);
      if (!ga) err(`ga "${name}" is neither a group address nor a name in groupAddresses`);
      else if (!cfg.groupAddresses?.[ga]) err(`${ga} must be listed in groupAddresses (its DPT decodes the value)`);
    } else if (kind === "weather" || kind === "space") {
      if (!cfg[kind]) err(`${kind} needs the top-level "${kind}" config`);
      else checkWeatherField(name, cfg, err, kind);
    } else if (kind === "ups") {
      if (!upsNames.has(name)) err(`unknown ups "${name}" (not in ups)`);
      if (!(typeof s.field === "string" && s.field)) err('ups needs "field", like battery.charge');
    } else if (kind === "water") {
      if (!gaugeNames.has(name)) err(`unknown gauge "${name}" (not in water.gauges)`);
      if (s.field !== undefined && s.field !== "level" && s.field !== "trend") err("water field must be level or trend");
    } else if (kind === "stock") {
      if (!stockNames.has(name)) err(`unknown symbol "${name}" (not in stocks.symbols)`);
      if (s.field !== undefined && s.field !== "price" && s.field !== "change") err("stock field must be price or change");
    } else {
      const r = (cfg.rules ?? []).find((x) => x?.name === name);
      if (!r || (r.when?.type !== "http" && r.when?.type !== "modbus")) err(`poll: "${name}" must be the name of a rule with an http or modbus trigger`);
    }
  };
  const historyKeys = new Set<string>();
  if (cfg.history !== undefined) {
    const h = cfg.history;
    if (!h || typeof h !== "object" || Array.isArray(h)) errs.push("history must be a mapping like { record: [{ ga: 1/2/3 }], retention: 30d }");
    else {
      if (!Array.isArray(h.record) || !h.record.length) errs.push("history.record must be a list of values to record, like [{ ga: 1/2/3 }, { weather: temperature }]");
      else
        h.record.forEach((s, i) => {
          if (!s || typeof s !== "object") return errs.push(`history.record[${i}] must be a mapping like { ga: 1/2/3 }`);
          const before = errs.length;
          checkHistorySource(s, (m) => errs.push(`history.record[${i}]: ${m}`));
          const key = historyKey(s, cfg.groupAddresses);
          if (errs.length > before || !key) return;
          if (historyKeys.has(key)) errs.push(`history.record[${i}]: ${key} is recorded twice`);
          historyKeys.add(key);
        });
      const dur = (k: "retention" | "raw" | "bucket", min: number, minText: string) => {
        const v = h[k];
        if (v === undefined) return undefined;
        const ms = typeof v === "string" ? parseDuration(v) : null;
        if (ms === null || ms < min) errs.push(`history.${k} must be a duration of at least ${minText}, like "${k === "bucket" ? "5m" : k === "raw" ? "7d" : "30d"}"`);
        return ms ?? undefined;
      };
      if (h.token !== undefined && !(typeof h.token === "string" && h.token.length >= 16)) errs.push('history.token must be a string of at least 16 characters (e.g. token: "${HISTORY_TOKEN}", generate one with: openssl rand -hex 32)');
      const retention = dur("retention", 3_600_000, "1h") ?? parseDuration("30d")!;
      const raw = dur("raw", 60_000, "1m");
      const bucket = dur("bucket", 10_000, "10s") ?? parseDuration("5m")!;
      if (raw !== undefined && raw >= retention) errs.push("history.raw must be shorter than history.retention (older values are downsampled, then deleted)");
      if (h.bucket !== undefined && h.raw === undefined) errs.push("history.bucket needs history.raw (how long to keep every value before downsampling)");
      if (raw !== undefined && bucket > raw) errs.push("history.bucket must not be longer than history.raw");
    }
  }
  const historyRetention = (typeof cfg.history?.retention === "string" && parseDuration(cfg.history.retention)) || parseDuration("30d")!;

  /** An anomaly spec (trigger or if.anomaly entry): a recorded source and how unusual is unusual. */
  const checkAnomaly = (a: AnomalySpec, at: string) => {
    if (!cfg.history) errs.push(`${at} needs the top-level "history" config (it learns from the recorded values)`);
    const before = errs.length;
    checkHistorySource(a, (m) => errs.push(`${at}: ${m}`));
    const key = historyKey(a, cfg.groupAddresses);
    if (errs.length === before && key && cfg.history && !historyKeys.has(key)) errs.push(`${at}: ${key} is not recorded (add it to history.record)`);
    if (a.direction !== undefined && !ANOMALY_DIRECTIONS.includes(a.direction)) errs.push(`${at}: direction must be one of: ${ANOMALY_DIRECTIONS.join(", ")}`);
    if (a.sigma !== undefined && !(typeof a.sigma === "number" && a.sigma > 0)) errs.push(`${at}: sigma must be a number above 0, like 3`);
    if (a.factor !== undefined && !(typeof a.factor === "number" && a.factor > 1)) errs.push(`${at}: factor must be a number above 1, like 2`);
    if (a.min !== undefined && !(typeof a.min === "number" && a.min >= 0)) errs.push(`${at}: min must be a number of at least 0 (in the value's unit)`);
    if (a.weekend !== undefined && typeof a.weekend !== "boolean") errs.push(`${at}: weekend must be true or false`);
    const window = typeof (a.window ?? ANOMALY_DEFAULTS.window) === "string" ? parseDuration(a.window ?? ANOMALY_DEFAULTS.window) : null;
    if (!(window !== null && window >= 60_000 && window <= 86_400_000)) errs.push(`${at}: window must be a duration from 1m to 24h, like "15m"`);
    const learn = typeof (a.learn ?? ANOMALY_DEFAULTS.learn) === "string" ? parseDuration(a.learn ?? ANOMALY_DEFAULTS.learn) : null;
    if (!(learn !== null && learn >= 86_400_000)) return errs.push(`${at}: learn must be a duration of at least 1d, like "14d"`);
    if (cfg.history && learn > historyRetention) errs.push(`${at}: learn (${a.learn ?? ANOMALY_DEFAULTS.learn}) is longer than history.retention: older values are deleted`);
    const days = Math.round(learn / 86_400_000);
    const most = a.weekend ? Math.floor((days * 2) / 7) : days; // weekend: true learns each day type from its own days only
    const samples = anomalySamples(a);
    if (!(Number.isInteger(samples) && samples >= 1)) errs.push(`${at}: samples must be a whole number of at least 1, like 7`);
    else if (samples > most)
      errs.push(`${at}: samples ${samples} can't be reached: learn ${a.learn ?? ANOMALY_DEFAULTS.learn} has ${most}${a.weekend ? " weekend" : ""} days (learn longer or lower samples)`);
  };

  const applianceNames = new Set<string>();
  if (cfg.appliances !== undefined) {
    if (!isMap(cfg.appliances) || !Object.keys(cfg.appliances).length)
      errs.push("appliances needs at least one appliance, like { washer: { ga: 4/1/10, start: 10, finish: 5 } }");
    else
      for (const [name, a] of Object.entries(cfg.appliances)) {
        applianceNames.add(name);
        const where = `appliances.${name}`;
        if (!/^[\w-]+$/.test(name)) errs.push(`${where}: name may only use letters, digits, _ and -`);
        if (!isMap(a)) {
          errs.push(`${where} must be a mapping like { ga: 4/1/10, start: 10, finish: 5 }`);
          continue;
        }
        const sources = (["ga", "mqtt", "modbus", "http"] as const).filter((k) => a[k] !== undefined);
        if (sources.length !== 1) errs.push(`${where}: give exactly one power source: ga, mqtt, modbus or http`);
        const checkGa = (ga: unknown, iface: unknown, what: string) => {
          if (!knx) errs.push(`${where}: ${needsKnx(what)}`);
          if (typeof ga !== "string" || !GROUP_ADDR.test(ga)) errs.push(`${where}: ${what} must be a group address like 4/1/10`);
          else if (!cfg.groupAddresses?.[ga]) errs.push(`${where}: ${ga} must be listed in groupAddresses (its DPT decodes the value)`);
          if (iface !== undefined && !names.has(iface as string)) errs.push(`${where}: unknown interface "${iface}"`);
        };
        const dotted = (v: unknown) => typeof v === "string" && /^[\w-]+(\.[\w-]+)*$/.test(v);
        if (a.ga !== undefined) checkGa(a.ga, a.interface, "ga");
        else if (a.interface !== undefined) errs.push(`${where}: interface only goes with ga`);
        if (a.mqtt !== undefined) {
          if (!cfg.mqtt) errs.push(`${where}.mqtt needs the top-level "mqtt" config`);
          if (!isMap(a.mqtt) || typeof a.mqtt.topic !== "string" || !a.mqtt.topic || /[+#]/.test(a.mqtt.topic)) errs.push(`${where}.mqtt.topic must be a topic without wildcards`);
          if (isMap(a.mqtt) && a.mqtt.path !== undefined && !dotted(a.mqtt.path)) errs.push(`${where}.mqtt.path must be a field or dotted path like "ENERGY.Power"`);
        }
        if (a.modbus !== undefined) {
          if (!isMap(a.modbus)) errs.push(`${where}.modbus must be a mapping like { host: 192.168.1.70, register: 30775, kind: input, format: int32 }`);
          else checkModbusSource(a.modbus as ModbusSource, (m) => errs.push(`${where}: ${m}`));
        }
        if (a.http !== undefined) {
          const h = a.http;
          if (!isMap(h) || !isUrl(h.url)) errs.push(`${where}.http.url must be an http(s) URL`);
          if (isMap(h) && h.path !== undefined && !dotted(h.path)) errs.push(`${where}.http.path must be a field or dotted path like "apower"`);
          if (isMap(h) && h.headers !== undefined && !(isMap(h.headers) && Object.values(h.headers).every((v) => typeof v === "string"))) errs.push(`${where}.http.headers must be a mapping of text values`);
          if (isMap(h) && h.timeout !== undefined && !((parseDuration(h.timeout) ?? 0) >= 100)) errs.push(`${where}.http.timeout must be a duration like "5s"`);
        }
        if (a.every !== undefined) {
          if (a.modbus === undefined && a.http === undefined) errs.push(`${where}: every is for modbus/http sources (ga and mqtt deliver on their own)`);
          if (!((parseDuration(a.every) ?? 0) >= 1000)) errs.push(`${where}.every must be a duration of at least 1s, like "10s"`);
        }
        const watt = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
        if (!(watt(a.start) && a.start > 0)) errs.push(`${where}.start must be a number of watts > 0, like 10 (running above it)`);
        if (a.finish !== undefined && !(watt(a.finish) && a.finish > 0)) errs.push(`${where}.finish must be a number of watts > 0, like 5 (done below it)`);
        else if (a.finish !== undefined && watt(a.start) && a.finish > a.start) errs.push(`${where}.finish must not be above start`);
        if (a.standby !== undefined && !watt(a.standby)) errs.push(`${where}.standby must be a number of watts, like 0.5`);
        else if (a.standby !== undefined && watt(a.start) && a.standby >= (a.finish ?? a.start)) errs.push(`${where}.standby must be below finish (the draw of a finished but switched-on appliance is between them)`);
        for (const k of ["startAfter", "finishAfter"] as const) if (a[k] !== undefined && parseDuration(a[k]) === null) errs.push(`${where}.${k} must be a duration like "${k === "startAfter" ? "1m" : "5m"}" (or "0s")`);
        if (a.reset !== undefined) {
          const r = a.reset;
          if (!isMap(r) || (r.ga === undefined && r.after === undefined)) errs.push(`${where}.reset needs ga (door contact, button) and/or after, like { after: "2h" }`);
          else {
            if (r.ga !== undefined) checkGa(r.ga, r.interface, "reset.ga");
            else if (r.interface !== undefined || r.value !== undefined) errs.push(`${where}.reset: interface and value only go with ga`);
            if (r.after !== undefined && !((parseDuration(r.after) ?? 0) >= 1000)) errs.push(`${where}.reset.after must be a duration like "2h"`);
          }
        }
      }
  }

  const monitorNames = new Set<string>();
  if (cfg.monitors !== undefined) {
    if (!cfg.monitors || typeof cfg.monitors !== "object" || Array.isArray(cfg.monitors) || !Object.keys(cfg.monitors).length)
      errs.push('monitors needs at least one monitor, like { internet: { targets: ["1.1.1.1:443", "8.8.8.8:53"] } }');
    else
      for (const [name, m] of Object.entries(cfg.monitors)) {
        monitorNames.add(name);
        const where = `monitors.${name}`;
        if (!/^[\w-]+$/.test(name)) errs.push(`${where}: name may only use letters, digits, _ and -`);
        if (!m || !Array.isArray(m.targets) || !m.targets.length) {
          errs.push(`${where}.targets needs at least one target, like ["1.1.1.1:443"] or ["https://nas.local:5001"]`);
          continue;
        }
        for (const t of m.targets)
          if (!parseTarget(t)) errs.push(`${where}.targets: "${t}" must be host:port (TCP, e.g. 1.1.1.1:443) or an http(s):// URL (ICMP ping isn't supported)`);
        const every = parseDuration(m.every ?? "30s");
        if (!(every !== null && every >= 5000)) errs.push(`${where}.every must be a duration of at least 5s, like "30s"`);
        if (m.timeout !== undefined) {
          const timeout = parseDuration(m.timeout);
          if (!(timeout !== null && timeout >= 100)) errs.push(`${where}.timeout must be a duration like "5s"`);
          else if (every !== null && timeout >= every) errs.push(`${where}.timeout must be shorter than every`);
        }
        if (parseDuration(m.downAfter ?? "1m") === null) errs.push(`${where}.downAfter must be a duration like "1m" (or "0s")`);
        if (parseDuration(m.upAfter ?? "30s") === null) errs.push(`${where}.upAfter must be a duration like "30s" (or "0s")`);
      }
  }

  if (cfg.aircraft !== undefined) {
    const a = cfg.aircraft;
    if (!a || typeof a.url !== "string" || !/^https?:\/\//.test(a.url)) errs.push("aircraft.url must be an http(s):// URL (e.g. your receiver's tar1090/data/aircraft.json)");
    if (!((parseDuration(a?.every ?? "2s") ?? 0) >= 1000)) errs.push('aircraft.every must be a duration of at least 1s, like "2s"');
    if (!((parseDuration(a?.lostAfter ?? "30s") ?? 0) >= 1000)) errs.push('aircraft.lostAfter must be a duration of at least 1s, like "30s"');
    if (a?.center !== undefined) {
      const { latitude: lat, longitude: lng } = a.center ?? ({} as Location);
      if (!(typeof lat === "number" && lat >= -90 && lat <= 90 && typeof lng === "number" && lng >= -180 && lng <= 180))
        errs.push("aircraft.center needs latitude (-90..90) and longitude (-180..180)");
    } else if (!cfg.location) errs.push("aircraft needs a center: aircraft.center or location { latitude, longitude }");
  }

  const checkAction = (a: Action, where: string) => {
    if (!knx && (a.action === "write" || a.action === "read")) errs.push(`${where}: ${needsKnx(`${a.action} action`)}`);
    if ((a.action === "write" || a.action === "read") && a.interface && !names.has(a.interface))
      errs.push(`${where}: unknown interface "${a.interface}"`);
    if (a.action === "write" && !a.dpt && !cfg.groupAddresses?.[a.ga])
      errs.push(`${where}: write to ${a.ga} needs a dpt (inline or in groupAddresses)`);
    if (a.action === "write" && a.verify) {
      const v = a.verify;
      if (!cfg.groupAddresses?.[v.ga]) errs.push(`${where}: verify status GA ${v.ga} must be listed in groupAddresses`);
      if (v.interface && !names.has(v.interface)) errs.push(`${where}: unknown verify interface "${v.interface}"`);
      if (v.timeout !== undefined && !parseDuration(v.timeout)) errs.push(`${where}: verify.timeout must be a duration like "5s"`);
      if (v.retries !== undefined && !(Number.isInteger(v.retries) && v.retries >= 0))
        errs.push(`${where}: verify.retries must be an integer >= 0`);
    }
    if (a.action === "write" && a.verify?.onFail) {
      if (!Array.isArray(a.verify.onFail)) errs.push(`${where}: verify.onFail must be a list of actions`);
      else for (const f of a.verify.onFail) checkAction(f, `${where} onFail`);
    }
    if (a.action === "webhook") {
      if (!/^https?:\/\//.test(a.url ?? "")) errs.push(`${where}: webhook url must start with http:// or https://`);
      if (a.timeout !== undefined && !parseDuration(a.timeout)) errs.push(`${where}: webhook timeout must be a duration like "10s"`);
    }
    if (a.action === "notify") {
      const err = (m: string) => errs.push(`${where}: notify ${m}`);
      const checkTo = (to: unknown, at: string) => {
        const list = Array.isArray(to) ? to : [to];
        if (!list.length || list.some((x) => typeof x !== "string" || !x)) return err(`${at} must be a target name or a list of them`);
        if (!cfg.notify) return err('needs the top-level "notify" config');
        for (const x of list as string[]) if (!targetKinds.has(x)) err(`${at}: unknown target "${x}" (not in notify.targets)`);
      };
      checkTo(a.to, "to");
      if (!(typeof a.message === "string" && a.message.trim())) err('needs "message"');
      if (a.title !== undefined && typeof a.title !== "string") err("title must be text");
      if (a.priority !== undefined && !NOTIFY_PRIORITIES.includes(a.priority)) err(`priority must be one of: ${NOTIFY_PRIORITIES.join(", ")}`);
      if (a.click !== undefined && !(typeof a.click === "string" && (isPlaceholder(a.click) || isUrl(a.click)))) err("click must be an http(s) URL");
      if (a.tags !== undefined && !(Array.isArray(a.tags) && a.tags.every((x) => typeof x === "string"))) err("tags must be a list of text");
      if (a.ack !== undefined) {
        const k = a.ack;
        if (!isMap(k)) err('ack must be { within: "5m", escalate?: [...] }');
        else {
          if (!((parseDuration(k.within ?? "") ?? 0) >= 10_000)) err('ack.within must be a duration of at least 10s, like "5m"');
          const targets = [a.to].flat();
          if (k.escalate !== undefined) {
            if (!Array.isArray(k.escalate)) err("ack.escalate must be a list of steps: { to: partner } or { then: [actions] }");
            else
              k.escalate.forEach((st: NotifyEscalation, i) => {
                const at = `ack.escalate[${i}]`;
                if (!st || typeof st !== "object" || (st.to === undefined) === (st.then === undefined)) return err(`${at} needs to (targets) or then (actions), one of them`);
                if (st.after !== undefined && !((parseDuration(String(st.after)) ?? 0) >= 10_000)) err(`${at}.after must be a duration of at least 10s, like "5m"`);
                if (st.to !== undefined) {
                  checkTo(st.to, `${at}.to`);
                  targets.push(...[st.to].flat());
                }
                if (st.then !== undefined) {
                  if (!Array.isArray(st.then) || !st.then.length) err(`${at}.then must be a list of actions`);
                  else
                    for (const x of st.then) {
                      if (hasAck(x)) err(`${at}.then: a notify inside an escalation can't wait for an ack itself`);
                      checkAction(x, `${where} escalate`);
                    }
                }
              });
          }
          const linked = targets.filter((t) => typeof t === "string" && ["ntfy", "telegram", "gotify"].includes(targetKinds.get(t) ?? ""));
          if (linked.length && !cfg.notify?.ackUrl)
            err(`ack with ${[...new Set(linked)].join(", ")} needs notify.ackUrl (the public URL of this server for the acknowledge link)`);
        }
      }
    }
    if (a.action === "ack") {
      if (!ruleNames.has(a.rule)) errs.push(`${where}: ack action: unknown rule "${a.rule}"`);
      else if (!ackRules.has(a.rule)) errs.push(`${where}: ack action: rule "${a.rule}" has no notify action with ack`);
    }
    if (a.action === "email") {
      mailAccount(a.account, "smtp", "email action", where);
      const to = Array.isArray(a.to) ? a.to : [a.to];
      if (!to.length || !to.every((t) => typeof t === "string" && t.trim())) errs.push(`${where}: email needs "to", an address or a list of them`);
      else
        for (const t of to)
          if (!isPlaceholder(t))
            try {
              recipients(t);
            } catch {
              errs.push(`${where}: email to "${t}" is not an address like a@example.com or "Name <a@example.com>"`);
            }
      if (typeof a.subject !== "string" || !a.subject.trim()) errs.push(`${where}: email needs "subject"`);
      if (a.body !== undefined && typeof a.body !== "string") errs.push(`${where}: email body must be text (use | for several lines)`);
    }
    if (a.action === "say") checkSay(a, cfg, (m) => errs.push(`${where}: ${m}`));
    if (a.action === "wled") checkWled(a, (m) => errs.push(`${where}: ${m}`));
    if (a.action === "hue") checkHue(a, (m) => errs.push(`${where}: ${m}`));
    if (a.action === "wol") {
      if (!isPlaceholder(a.mac) && !isMac(a.mac)) errs.push(`${where}: wol needs "mac", like "aa:bb:cc:dd:ee:ff"`);
      if (a.address !== undefined && isIP(a.address) !== 4)
        errs.push(`${where}: wol address must be an IPv4 broadcast address, e.g. "192.168.1.255" (hostnames don't broadcast)`);
      if (a.port !== undefined && !(Number.isInteger(a.port) && a.port > 0 && a.port < 65536)) errs.push(`${where}: wol port must be 1-65535`);
    }
    if (a.action === "repeat") {
      if (!(Number.isInteger(a.times) && a.times >= 1 && a.times <= 100)) errs.push(`${where}: repeat times must be an integer 1-100`);
      if (a.every !== undefined && parseDuration(a.every) === null) errs.push(`${where}: repeat every must be a duration like "500ms"`);
      if (!Array.isArray(a.then) || !a.then.length) errs.push(`${where}: repeat needs "then", a list of actions`);
      else for (const x of a.then) checkAction(x, `${where} repeat`);
    }
    if (a.action === "set") {
      if (!cfg.variables) errs.push(`${where}: set action needs the top-level "variables" config`);
      else if (!(a.variable in vars)) errs.push(`${where}: set: unknown variable "${a.variable}" (not in variables)`);
      else checkVarValue(a.variable, a.value, where);
      if (a.value === undefined) errs.push(`${where}: set action needs "value"`);
    }
    if (a.action === "rule") {
      if (!ruleNames.has(a.rule)) errs.push(`${where}: rule action: unknown rule "${a.rule}"`);
      if (!(typeof a.enabled === "boolean" || (typeof a.enabled === "string" && isPlaceholder(a.enabled))))
        errs.push(`${where}: rule action needs enabled: true or false (or a "{{placeholder}}")`);
    }
    if (a.action === "delay" && !parseDuration(a.for)) errs.push(`${where}: delay needs "for", a duration like "5m" or "500ms"`);
    if (a.action === "modbus") {
      const err = (m: string) => errs.push(`${where}: ${m}`);
      if (a.sunspec === undefined) checkModbus(a as ModbusTarget, true, err);
      else {
        checkModbusSource(a, err);
        const p = parsePoint(a.sunspec);
        if (p && !isWritable(p.family, p.point)) err(`sunspec point "${a.sunspec}" is read-only; writable: ${writableNames(p.family) || "none in this model"}`);
      }
      if (a.value === undefined) err(`modbus action needs "value"`);
      const v = a.verify;
      if (v !== undefined && typeof v !== "boolean") {
        if (!v || typeof v !== "object" || Array.isArray(v)) err("modbus verify must be true or { after?, tolerance?, onFail? }");
        else {
          if (v.after !== undefined && parseDuration(v.after) === null) err(`modbus verify.after must be a duration like "1s"`);
          if (v.tolerance !== undefined && !(typeof v.tolerance === "number" && v.tolerance >= 0)) err("modbus verify.tolerance must be a number >= 0");
          if (v.onFail !== undefined) {
            if (!Array.isArray(v.onFail)) err("modbus verify.onFail must be a list of actions");
            else for (const fa of v.onFail) checkAction(fa, `${where} onFail`);
          }
        }
      }
    }
    if (a.action === "ocpp") {
      const err = (m: string) => errs.push(`${where}: ocpp action ${m}`);
      const lit = (v: unknown) => v !== undefined && !isPlaceholder(v);
      if (!cfg.ocpp) err('needs the top-level "ocpp" config');
      else if (!chargerNames.has(a.charger)) err(`charger "${a.charger}" is not in ocpp.chargers`);
      if (!OCPP_COMMANDS.includes(a.command)) err(`command must be one of ${OCPP_COMMANDS.join(", ")}`);
      if (a.connector !== undefined && !(Number.isInteger(a.connector) && a.connector >= 0)) err("connector must be an integer >= 0");
      if (a.command === "unlock" && a.connector === 0) err("unlock needs a connector >= 1");
      const only = (f: keyof OcppCommand, cmds: string[]) => {
        if (a[f] !== undefined && !cmds.includes(a.command)) err(`${f} only goes with command ${cmds.join(" / ")}`);
      };
      for (const f of ["limit", "gridPower", "reserve", "min", "max", "unit", "phases", "profile", "stackLevel"] as const) only(f, ["limit"]);
      only("idTag", ["start"]);
      only("hard", ["reset"]);
      if (a.command === "limit") {
        if ((a.limit === undefined) === (a.gridPower === undefined)) err("limit needs limit (A or W) or gridPower (W, + import / - export), one of them");
        if (lit(a.limit) && !(typeof a.limit === "number" && a.limit >= 0)) err("limit must be a number >= 0 (0 = pause) or a {{placeholder}}");
        if (lit(a.gridPower) && typeof a.gridPower !== "number") err("gridPower must be a number of watts or a {{placeholder}}");
        for (const f of ["reserve", "min", "max"] as const) {
          if (a[f] !== undefined && a.gridPower === undefined) err(`${f} only goes with gridPower`);
          if (a[f] !== undefined && !(typeof a[f] === "number" && a[f]! >= 0)) err(`${f} must be a number >= 0`);
        }
        if (a.unit !== undefined && a.unit !== "A" && a.unit !== "W") err("unit must be A or W");
        if (a.phases !== undefined && a.phases !== 1 && a.phases !== 3) err("phases must be 1 or 3");
        if (a.profile !== undefined && a.profile !== "default" && a.profile !== "tx") err("profile must be default (TxDefaultProfile) or tx (TxProfile)");
        if (a.stackLevel !== undefined && !(Number.isInteger(a.stackLevel) && a.stackLevel >= 0)) err("stackLevel must be an integer >= 0");
      }
      if (a.idTag !== undefined && !(typeof a.idTag === "string" && a.idTag.length >= 1 && a.idTag.length <= 20)) err("idTag must be text of up to 20 characters");
      if (a.hard !== undefined && typeof a.hard !== "boolean") err("hard must be true or false");
      if (a.timeout !== undefined && !((parseDuration(a.timeout) ?? 0) >= 1000)) err('timeout must be a duration of at least 1s, like "15s"');
    }
    if (a.action === "mqtt") {
      if (!cfg.mqtt) errs.push(`${where}: mqtt action needs the top-level "mqtt" config`);
      if (!a.topic || /[+#]/.test(a.topic)) errs.push(`${where}: mqtt action needs a topic without wildcards`);
    }
  };

  /** One `if` block; any / not nest more of them. */
  const ruleNames = new Set((cfg.rules ?? []).map((r) => r.name));
  /** Aggregate spec (trigger or if.aggregate entry). */
  const checkAggregate = (a: AggregateSpec, at: string, condition: boolean) => {
    if (!knx) errs.push(`${at}: ${needsKnx("an aggregate")}`);
    if (!Array.isArray(a.gas) || a.gas.length < 2) errs.push(`${at}: aggregate needs "gas", a list of at least two group addresses`);
    else
      for (const ga of a.gas) {
        if (typeof ga !== "string" || !GROUP_ADDR.test(ga)) errs.push(`${at}: "${ga}" is not a group address`);
        else if (!cfg.groupAddresses?.[ga]) errs.push(`${at}: ${ga} must be listed in groupAddresses (its DPT decodes the value)`);
      }
    if (a.interface && !names.has(a.interface)) errs.push(`${at}: unknown interface "${a.interface}"`);
    if (!AGGREGATE_FNS.includes(a.fn)) errs.push(`${at}: aggregate fn must be one of: ${AGGREGATE_FNS.join(", ")}`);
    if (a.match !== undefined && a.fn !== "count") errs.push(`${at}: match only works with fn: count`);
    checkMatch(a, at, (m) => errs.push(m));
    if (condition && a.value === undefined && a.above === undefined && a.below === undefined) errs.push(`${at}: if.aggregate needs value, above or below`);
  };
  const checkIf = (cond: Conditions | undefined, where: string): void => {
    if (cond === undefined) return;
    if (!cond || typeof cond !== "object" || Array.isArray(cond)) return void errs.push(`${where}: if must be a mapping of conditions`);
    const timeErr = (t: string) => checkTimeSpec(t, !!cfg.location);
    if (cond.any !== undefined) {
      if (!Array.isArray(cond.any) || cond.any.length < 2) errs.push(`${where}: if.any needs a list of at least two condition blocks, like [{ home: [anna] }, { days: [sat, sun] }]`);
      else cond.any.forEach((x, i) => checkIf(x, `${where} if.any[${i}]`));
    }
    if (cond.not !== undefined) checkIf(cond.not, `${where} if.not`);
    if (cond.aggregate !== undefined) {
      if (!Array.isArray(cond.aggregate) || !cond.aggregate.length) errs.push(`${where}: if.aggregate must be a list like [{ gas: [2/1/1, 2/1/2], fn: min, below: 18 }]`);
      else cond.aggregate.forEach((a, i) => checkAggregate(a ?? ({} as AggregateSpec), `${where}: if.aggregate[${i}]`, true));
    }
    if (cond.fired !== undefined) {
      const f = cond.fired;
      if (!f || typeof f !== "object" || !ruleNames.has(f.rule)) errs.push(`${where}: if.fired needs "rule", the name of a rule, like { rule: Doorbell, within: 10m }`);
      if (!f || !((parseDuration(f.within) ?? 0) > 0)) errs.push(`${where}: if.fired needs "within", a duration like "2h"`);
    }
    if (cond.seen !== undefined) {
      if (!Array.isArray(cond.seen) || !cond.seen.length) errs.push(`${where}: if.seen must be a list like [{ ga: 8/1/1, value: true, within: 10m }]`);
      else
        cond.seen.forEach((s, i) => {
          const at = `${where}: if.seen[${i}]`;
          if (!s || (s.ga === undefined) === (s.topic === undefined)) return errs.push(`${at}: give ga or topic (one of them)`);
          if (s.ga !== undefined) {
            if (!knx) errs.push(`${at}: ${needsKnx("a ga")}`);
            if (typeof s.ga !== "string" || !GROUP_ADDR.test(s.ga)) errs.push(`${at}: ga must be a group address like 8/1/1`);
            else if (s.value !== undefined && !cfg.groupAddresses?.[s.ga]) errs.push(`${at}: ${s.ga} must be listed in groupAddresses to compare its value`);
            if (s.interface && !names.has(s.interface)) errs.push(`${at}: unknown interface "${s.interface}"`);
            if (s.path !== undefined) errs.push(`${at}: path is for topic entries`);
          } else {
            if (!cfg.mqtt) errs.push(`${at}: topic entries need the top-level "mqtt" config`);
            if (s.path !== undefined && !(typeof s.path === "string" && /^[\w-]+(\.[\w-]+)*$/.test(s.path))) errs.push(`${at}: path must be a field or dotted path like "occupancy"`);
          }
          if (!((parseDuration(s.within) ?? 0) > 0)) errs.push(`${at}: needs "within", a duration like "10m"`);
        });
    }
    if (cond.months !== undefined) {
      if (!Array.isArray(cond.months) || !cond.months.length) errs.push(`${where}: if.months must be a list like [dec, jan] or [nov..mar]`);
      else for (const m of cond.months) if (!parseMonths(m)) errs.push(`${where}: if.months: "${m}" is not a month (jan..dec) or a range like nov..mar`);
    }
    if (cond.date !== undefined && !(Array.isArray(cond.date) && cond.date.length === 2 && cond.date.every((d) => parseMonthDay(d) !== null)))
      errs.push(`${where}: if.date must be two month-days, like ["12-01", "01-06"] (quote them)`);
    if (cond.seasons !== undefined && !(Array.isArray(cond.seasons) && cond.seasons.length && cond.seasons.every((s) => SEASONS.includes(s))))
      errs.push(`${where}: if.seasons must be a list of ${SEASONS.join(", ")}`);
    if (cond.ocpp !== undefined) {
      if (!cfg.ocpp) errs.push(`${where}: if.ocpp needs the top-level "ocpp" config`);
      else if (!isMap(cond.ocpp) || !Object.keys(cond.ocpp).length) errs.push(`${where}: if.ocpp must be a mapping like { garage: Charging }`);
      else
        for (const [name, st] of Object.entries(cond.ocpp)) {
          if (!chargerNames.has(name)) errs.push(`${where}: if.ocpp: unknown charger "${name}" (not in ocpp.chargers)`);
          const list = Array.isArray(st) ? st : [st];
          if (!list.length || !list.every((x) => (OCPP_STATUSES as readonly unknown[]).includes(x))) errs.push(`${where}: if.ocpp ${name} must be one of ${OCPP_STATUSES.join(", ")} or a list of them`);
        }
    }
    if (cond.appliance !== undefined) {
      if (!cfg.appliances) errs.push(`${where}: if.appliance needs the top-level "appliances" config`);
      else if (!isMap(cond.appliance) || !Object.keys(cond.appliance).length) errs.push(`${where}: if.appliance must be a mapping like { washer: running }`);
      else
        for (const [name, st] of Object.entries(cond.appliance)) {
          if (!applianceNames.has(name)) errs.push(`${where}: if.appliance: unknown appliance "${name}" (not in appliances)`);
          const list = Array.isArray(st) ? st : [st];
          if (!list.length || !list.every((x) => (APPLIANCE_STATES as readonly unknown[]).includes(x))) errs.push(`${where}: if.appliance ${name} must be ${APPLIANCE_STATES.join(", ")} or a list of them`);
        }
    }
    if (cond.limited !== undefined) {
      if (typeof cond.limited !== "boolean") errs.push(`${where}: if.limited must be true or false`);
      if (!cfg.powerLimit) errs.push(`${where}: if.limited needs the top-level "powerLimit" config`);
    }
    if (cond.variable !== undefined) {
      if (!cfg.variables) errs.push(`${where}: if.variable needs the top-level "variables" config`);
      else if (!cond.variable || typeof cond.variable !== "object" || Array.isArray(cond.variable)) errs.push(`${where}: if.variable must be a mapping like { mode: away }`);
      else
        for (const [name, v] of Object.entries(cond.variable)) {
          if (!(name in vars)) errs.push(`${where}: if.variable: unknown variable "${name}" (not in variables)`);
          else if (v && typeof v === "object") {
            if (v.above === undefined && v.below === undefined) errs.push(`${where}: if.variable ${name} needs a value or { above, below }`);
            else checkMatch(v, `if.variable ${name}`, (m) => errs.push(`${where}: ${m}`));
          } else checkVarValue(name, v, `${where}: if.variable`);
        }
    }
    if (cond.anomaly !== undefined) {
      if (!Array.isArray(cond.anomaly) || !cond.anomaly.length) errs.push(`${where}: if.anomaly must be a list like [{ ga: 4/1/1, sigma: 3 }]`);
      else
        cond.anomaly.forEach((a, i) => {
          if (!a || typeof a !== "object") return errs.push(`${where}: if.anomaly[${i}] must be a mapping like { ga: 4/1/1, sigma: 3 }`);
          checkAnomaly(a, `${where}: if.anomaly[${i}]`);
        });
    }
    if (cond.history !== undefined) {
      if (!cfg.history) errs.push(`${where}: if.history needs the top-level "history" config`);
      if (!Array.isArray(cond.history)) errs.push(`${where}: if.history must be a list like [{ ga: 1/2/3, window: 24h, stat: avg, above: 21 }]`);
      else
        cond.history.forEach((c, i) => {
          const at = `${where}: if.history[${i}]`;
          if (!c || typeof c !== "object") return errs.push(`${at} must be a mapping like { ga: 1/2/3, window: 24h, stat: avg, above: 21 }`);
          const before = errs.length;
          checkHistorySource(c, (m) => errs.push(`${at}: ${m}`));
          const key = historyKey(c, cfg.groupAddresses);
          if (errs.length === before && key && cfg.history && !historyKeys.has(key)) errs.push(`${at}: ${key} is not recorded (add it to history.record)`);
          for (const k of ["window", "ago"] as const)
            if (c[k] !== undefined && !(typeof c[k] === "string" && (parseDuration(c[k]) ?? 0) >= 1000)) errs.push(`${at}: ${k} must be a duration like "24h"`);
          if (c.stat !== undefined && !(HISTORY_STATS as readonly string[]).includes(c.stat)) errs.push(`${at}: stat must be one of: ${HISTORY_STATS.join(", ")}`);
          if (c.stat !== undefined && c.window === undefined) errs.push(`${at}: stat needs a window, like window: 24h`);
          if (c.change !== undefined && typeof c.change !== "boolean") errs.push(`${at}: change must be true or false`);
          if (c.change && c.ago === undefined) errs.push(`${at}: change needs ago (compare with that long ago), like ago: 24h`);
          if (c.above === undefined && c.below === undefined) errs.push(`${at}: needs above or below`);
          checkMatch(c, "if.history", (m) => errs.push(`${at}: ${m}`));
        });
    }
    if (cond.state?.length && !knx) errs.push(`${where}: ${needsKnx("if.state")}`);
    if (cond.sun !== undefined) {
      if (!cfg.location) errs.push(`${where}: if.sun needs location: { latitude, longitude }`);
      checkSun(cond.sun, (m) => errs.push(`${where}: if.${m}`));
    }
    if (cond.renewable !== undefined) {
      const c = cond.renewable;
      if (!cfg.renewables) errs.push(`${where}: if.renewable needs the top-level "renewables" config`);
      if (!c || (c.below === undefined && c.above === undefined)) errs.push(`${where}: if.renewable needs below or above, like { above: 60 }`);
      else checkMatch(c, "if.renewable", (m) => errs.push(`${where}: ${m}`));
    }
    if (cond.warning !== undefined) {
      if (!cfg.warnings) errs.push(`${where}: if.warning needs the top-level "warnings" config`);
      if (!cond.warning || typeof cond.warning !== "object") errs.push(`${where}: if.warning must be a mapping like { severity: severe }`);
      else checkWarningFilter(cond.warning, cfg, (m) => errs.push(`${where}: if.${m}`));
    }
    if (cond.space !== undefined) checkValueList(cond.space, "space", cfg, where, errs);
    if (cond.water !== undefined) {
      if (!cfg.water) errs.push(`${where}: if.water needs the top-level "water" config`);
      if (!Array.isArray(cond.water)) errs.push(`${where}: if.water must be a list like [{ gauge: rhine, above: 700 }]`);
      else
        for (const c of cond.water) {
          if (!c || !gaugeNames.has(c.gauge)) errs.push(`${where}: if.water: unknown gauge "${c?.gauge}"`);
          else if (c.value === undefined && c.above === undefined && c.below === undefined) errs.push(`${where}: if.water ${c.gauge} needs value, above or below`);
          if (c) checkMatch(c, `if.water ${c.gauge}`, (m) => errs.push(`${where}: ${m}`));
        }
    }
    if (cond.stock !== undefined) {
      if (!cfg.stocks) errs.push(`${where}: if.stock needs the top-level "stocks" config`);
      if (!Array.isArray(cond.stock)) errs.push(`${where}: if.stock must be a list like [{ symbol: dax, field: change, below: -2 }]`);
      else
        for (const c of cond.stock) {
          if (!c || !stockNames.has(c.symbol)) errs.push(`${where}: if.stock: unknown symbol "${c?.symbol}"`);
          else if (c.value === undefined && c.above === undefined && c.below === undefined) errs.push(`${where}: if.stock ${c.symbol} needs value, above or below`);
          if (c?.field !== undefined && c.field !== "price" && c.field !== "change") errs.push(`${where}: if.stock field must be price or change`);
          if (c) checkMatch(c, `if.stock ${c.symbol}`, (m) => errs.push(`${where}: ${m}`));
        }
    }
    if (cond.ups !== undefined) {
      if (!cfg.ups) errs.push(`${where}: if.ups needs the top-level "ups" config`);
      if (!Array.isArray(cond.ups)) errs.push(`${where}: if.ups must be a list like [{ ups: main, field: onBattery, value: true }]`);
      else
        for (const c of cond.ups) {
          if (!c || !upsNames.has(c.ups)) errs.push(`${where}: if.ups: unknown ups "${c?.ups}" (not in ups)`);
          if (!c || !(typeof c.field === "string" && c.field)) errs.push(`${where}: if.ups needs "field"`);
          else if (c.value === undefined && c.above === undefined && c.below === undefined) errs.push(`${where}: if.ups ${c.field} needs value, above or below`);
          if (c) checkMatch(c, `if.ups ${c.field}`, (m) => errs.push(`${where}: ${m}`));
        }
    }
    if (cond.calendar !== undefined) {
      const c = cond.calendar;
      if (!cfg.calendars) errs.push(`${where}: if.calendar needs the top-level "calendars" config`);
      else if (!c || !calendarNames.has(c.calendar)) errs.push(`${where}: if.calendar needs a calendar from calendars, like { calendar: family, match: vacation }`);
    }
    for (const k of ["holiday", "schoolHoliday"] as const) {
      if (cond[k] === undefined) continue;
      if (typeof cond[k] !== "boolean") errs.push(`${where}: if.${k} must be true or false`);
      if (!cfg.holidays) errs.push(`${where}: if.${k} needs the top-level "holidays" config`);
      else if (k === "schoolHoliday" && !cfg.holidays.school) errs.push(`${where}: if.schoolHoliday needs holidays.school: true`);
    }
    if (cond.moon !== undefined) {
      const m = cond.moon;
      if (!m || typeof m !== "object" || (m.illumination === undefined && m.waxing === undefined)) errs.push(`${where}: if.moon needs illumination and/or waxing, like { illumination: { above: 90 } }`);
      else {
        if (m.waxing !== undefined && typeof m.waxing !== "boolean") errs.push(`${where}: if.moon waxing must be true or false`);
        const il = m.illumination;
        if (il !== undefined && (!il || typeof il !== "object" || (il.above === undefined && il.below === undefined))) errs.push(`${where}: if.moon illumination needs above and/or below (%)`);
        else if (il) for (const k of ["above", "below"] as const) if (il[k] !== undefined && !(typeof il[k] === "number" && il[k]! >= 0 && il[k]! <= 100)) errs.push(`${where}: if.moon illumination.${k} must be 0-100 (%)`);
      }
    }
    for (const k of ["reachable", "unreachable"] as const) {
      const list = cond[k];
      if (list === undefined) continue;
      if (!cfg.monitors) errs.push(`${where}: if.${k} needs the top-level "monitors" config`);
      else if (!Array.isArray(list) || !list.length) errs.push(`${where}: if.${k} must be a list of monitors, like [internet]`);
      else for (const n of list) if (!monitorNames.has(n)) errs.push(`${where}: if.${k}: unknown monitor "${n}" (not in monitors)`);
    }
    if (cond.price !== undefined) {
      const c = cond.price;
      if (!cfg.prices) errs.push(`${where}: if.price needs the top-level "prices" config`);
      if (!c || (c.below === undefined && c.above === undefined)) errs.push(`${where}: if.price needs below or above, like { below: 0.15 }`);
      else checkMatch(c, "if.price", (m) => errs.push(`${where}: ${m}`));
    }
    if (cond.weather !== undefined) checkValueList(cond.weather, "weather", cfg, where, errs);
    if (cond.grid !== undefined) {
      if (!cfg.grid) errs.push(`${where}: if.grid needs the top-level "grid" config`);
      if (!["up", "unstable", "down"].includes(cond.grid)) errs.push(`${where}: if.grid must be up, unstable or down`);
    }
    if (cond.state !== undefined && !Array.isArray(cond.state)) errs.push(`${where}: if.state must be a list like [{ ga: 2/1/1, value: true }]`);
    else
      for (const c of cond.state ?? []) {
        if (!c || typeof c.ga !== "string" || !GROUP_ADDR.test(c.ga)) {
          errs.push(`${where}: if.state needs a group address in "ga"`);
          continue;
        }
        if (!cfg.groupAddresses?.[c.ga]) errs.push(`${where}: if.state ${c.ga} must be listed in groupAddresses (its DPT decodes the value)`);
        if (c.interface && !names.has(c.interface)) errs.push(`${where}: if.state ${c.ga}: unknown interface "${c.interface}"`);
        if (c.value === undefined && c.above === undefined && c.below === undefined)
          errs.push(`${where}: if.state ${c.ga} needs value, above or below`);
        checkMatch(c, `if.state ${c.ga}`, (m) => errs.push(`${where}: ${m}`));
      }
    for (const k of ["home", "away"] as const) {
      const list = cond[k];
      if (list === undefined) continue;
      if (!cfg.presence) errs.push(`${where}: if.${k} needs the top-level "presence" config`);
      else if (!Array.isArray(list) || !list.length) errs.push(`${where}: if.${k} must be a list of people, like [anna, ben]`);
      else for (const n of list) if (!people.has(n)) errs.push(`${where}: if.${k}: unknown person "${n}" (not in presence.people)`);
    }
    for (const k of ["zone", "distance"] as const) {
      const m = cond[k];
      if (m === undefined) continue;
      if (!cfg.presence?.owntracks) errs.push(`${where}: if.${k} needs presence.owntracks`);
      if (!m || typeof m !== "object" || Array.isArray(m) || !Object.keys(m).length) {
        errs.push(`${where}: if.${k} must map people to ${k === "zone" ? "a zone, like { anna: home }" : "a range in meters, like { anna: { below: 2000 } }"}`);
        continue;
      }
      for (const [n, v] of Object.entries(m)) {
        if (cfg.presence?.owntracks && !people.has(n)) errs.push(`${where}: if.${k}: unknown person "${n}" (not in presence.people)`);
        if (k === "zone") {
          const list = Array.isArray(v) ? v : [v];
          if (!list.length || !list.every((z) => typeof z === "string" && z.trim())) errs.push(`${where}: if.zone.${n} must be a zone name or a list of them`);
        } else if (!v || typeof v !== "object" || Array.isArray(v) || ((v as { above?: number }).above === undefined && (v as { below?: number }).below === undefined))
          errs.push(`${where}: if.distance.${n} needs above or below (meters)`);
        else checkMatch(v as { above?: number; below?: number }, `if.distance.${n}`, (msg) => errs.push(`${where}: ${msg}`));
      }
    }
    if (cond.between && !(Array.isArray(cond.between) && cond.between.length === 2))
      errs.push(`${where}: between needs exactly two times`);
    for (const t of cond.between ?? []) {
      const e = timeErr(t);
      if (e) errs.push(`${where}: between ${e}`);
    }
  };

  for (const r of cfg.rules ?? []) {
    const where = `rule "${r.name}"`;
    if (!r.when || !Array.isArray(r.then)) errs.push(`${where}: needs "when" and "then"`);
    const timeErr = (t: string) => checkTimeSpec(t, !!cfg.location);
    if (r.when?.type === "schedule") {
      const { at, every } = r.when;
      if (at === undefined && every === undefined) errs.push(`${where}: schedule needs at (once a day: at: "07:00", at: sunset-30m) or every (every: 15m)`);
      else if (at !== undefined && every !== undefined) errs.push(`${where}: schedule takes at or every, not both`);
      else if (at !== undefined) {
        const e = timeErr(at);
        if (e) errs.push(`${where}: schedule.at ${e}`);
      } else {
        const ms = parseDuration(every!);
        if (ms === null || ms < 60_000 || ms % 60_000 !== 0 || ms > 86_400_000) errs.push(`${where}: schedule.every must be whole minutes from 1m to 24h, like "15m" or "2h"`);
      }
    }
    if (r.when?.type === "telegram" && !knx) errs.push(`${where}: ${needsKnx("telegram trigger")}`);
    if (r.when && isValueTrigger(r.when) && r.when.since !== undefined && !knx) errs.push(`${where}: ${needsKnx("since")}`);
    if (r.when?.type === "telegram" && r.when.interface && !names.has(r.when.interface))
      errs.push(`${where}: unknown interface "${r.when.interface}"`);
    if (r.when?.type === "mqtt") {
      if (!cfg.mqtt) errs.push(`${where}: mqtt trigger needs the top-level "mqtt" config`);
      if (!r.when.topic) errs.push(`${where}: mqtt trigger needs a topic`);
      if (r.when.path !== undefined && !(typeof r.when.path === "string" && /^[\w-]+(\.[\w-]+)*$/.test(r.when.path)))
        errs.push(`${where}: mqtt path must be a field name or dotted path like "action" or "state.temperature"`);
    }
    if (r.when?.type === "http") {
      const w = r.when;
      if (!/^https?:\/\//.test(w.url ?? "")) errs.push(`${where}: http trigger url must start with http:// or https://`);
      if (w.timeout !== undefined && !parseDuration(w.timeout)) errs.push(`${where}: http timeout must be a duration like "10s"`);
      if (w.path !== undefined && !(typeof w.path === "string" && /^[\w-]+(\.[\w-]+)*$/.test(w.path)))
        errs.push(`${where}: http path must be a field name or dotted path like "current.temperature_2m"`);
      checkMatch(w, "http", (m) => errs.push(`${where}: ${m}`));
    }
    if (r.when?.type === "modbus") {
      checkModbusSource(r.when, (m) => errs.push(`${where}: ${m}`));
      checkMatch(r.when, "modbus", (m) => errs.push(`${where}: ${m}`));
    }
    if (r.when && isPollTrigger(r.when) && !((parseDuration(r.when.every) ?? 0) >= 1000))
      errs.push(`${where}: ${r.when.type} trigger needs "every", a duration of at least 1s like "30s" or "10m"`);
    if (r.when && isValueTrigger(r.when)) checkTracking(r.when, names, (m) => errs.push(`${where}: ${m}`));
    if (r.when?.type === "grid") {
      if (!cfg.grid) errs.push(`${where}: grid trigger needs the top-level "grid" config`);
      if (!["down", "up", "unstable"].includes(r.when.event)) errs.push(`${where}: grid trigger needs event: down, up or unstable`);
      if (r.when.from !== undefined) {
        if (r.when.event !== "up") errs.push(`${where}: grid from only works with event: up`);
        if (r.when.from !== "down" && r.when.from !== "unstable") errs.push(`${where}: grid from must be down or unstable`);
      }
      if (r.when.for !== undefined && !parseDuration(r.when.for)) errs.push(`${where}: grid for must be a duration like "15m"`);
    }
    if (r.when?.type === "price") {
      const w = r.when;
      if (!cfg.prices) errs.push(`${where}: price trigger needs the top-level "prices" config`);
      const blocks = (["cheapest", "expensive"] as const).filter((k) => w[k] !== undefined);
      const range = w.below !== undefined || w.above !== undefined;
      if (blocks.length + (range ? 1 : 0) !== 1) errs.push(`${where}: price trigger needs one of: cheapest, expensive (a duration) or below/above (a price)`);
      for (const k of blocks) {
        const d = parseDuration(w[k]!);
        if (!(d !== null && d >= 15 * 60_000 && d <= 24 * 3_600_000)) errs.push(`${where}: price ${k} must be a duration from 15m to 24h, like "3h"`);
      }
      checkMatch(w, "price", (m) => errs.push(`${where}: ${m}`));
      if (w.within !== undefined) {
        if (!blocks.length) errs.push(`${where}: price within only works with cheapest/expensive`);
        if (!(Array.isArray(w.within) && w.within.length === 2)) errs.push(`${where}: price within needs exactly two times, like ["18:00", "07:00"]`);
        else
          for (const t of w.within) {
            const e = timeErr(t);
            if (e) errs.push(`${where}: price within ${e}`);
          }
      }
      if (w.event !== undefined && w.event !== "start" && w.event !== "end") errs.push(`${where}: price event must be start or end`);
    }
    if (r.when?.type === "weather" || r.when?.type === "space") {
      const kind = r.when.type;
      if (!cfg[kind]) errs.push(`${where}: ${kind} trigger needs the top-level "${kind}" config`);
      checkWeatherField(r.when.field, cfg, (m) => errs.push(`${where}: ${m}`), kind);
      checkMatch(r.when, kind, (m) => errs.push(`${where}: ${m}`));
    }
    if (r.when?.type === "sun") {
      if (!cfg.location) errs.push(`${where}: sun trigger needs location: { latitude, longitude }`);
      checkSun(r.when, (m) => errs.push(`${where}: ${m}`));
      if (r.when.event !== undefined && r.when.event !== "enter" && r.when.event !== "leave") errs.push(`${where}: sun event must be enter or leave`);
    }
    if (r.when?.type === "renewable") {
      const w = r.when;
      if (!cfg.renewables) errs.push(`${where}: renewable trigger needs the top-level "renewables" config`);
      const range = w.below !== undefined || w.above !== undefined;
      if ((w.greenest !== undefined ? 1 : 0) + (range ? 1 : 0) !== 1) errs.push(`${where}: renewable trigger needs greenest (a duration) or below/above (% renewable)`);
      if (w.greenest !== undefined) {
        const d = parseDuration(w.greenest);
        if (!(d !== null && d >= 15 * 60_000 && d <= 24 * 3_600_000)) errs.push(`${where}: renewable greenest must be a duration from 15m to 24h, like "3h"`);
      }
      checkMatch(w, "renewable", (m) => errs.push(`${where}: ${m}`));
      if (w.within !== undefined) {
        if (w.greenest === undefined) errs.push(`${where}: renewable within only works with greenest`);
        if (!(Array.isArray(w.within) && w.within.length === 2)) errs.push(`${where}: renewable within needs exactly two times, like ["10:00", "16:00"]`);
        else for (const t of w.within) { const e = timeErr(t); if (e) errs.push(`${where}: renewable within ${e}`); }
      }
      if (w.event !== undefined && w.event !== "start" && w.event !== "end") errs.push(`${where}: renewable event must be start or end`);
    }
    if (r.when?.type === "earthquake") {
      const w = r.when;
      if (!cfg.earthquakes) errs.push(`${where}: earthquake trigger needs the top-level "earthquakes" config`);
      if (w.magnitude !== undefined && !(typeof w.magnitude === "number" && w.magnitude >= 0 && w.magnitude <= 10)) errs.push(`${where}: earthquake magnitude must be a number 0-10`);
      if (w.within !== undefined && !((parseDistance(w.within) ?? 0) > 0)) errs.push(`${where}: earthquake within must be a distance like "300km"`);
    }
    if (r.when?.type === "warning") {
      if (!cfg.warnings) errs.push(`${where}: warning trigger needs the top-level "warnings" config`);
      checkWarningFilter(r.when, cfg, (m) => errs.push(`${where}: ${m}`));
      if (r.when.event !== undefined && r.when.event !== "start" && r.when.event !== "end") errs.push(`${where}: warning event must be start or end`);
    }
    if (r.when?.type === "aircraft") {
      const w = r.when;
      if (!cfg.aircraft) errs.push(`${where}: aircraft trigger needs the top-level "aircraft" config`);
      const within = parseDistance(w.within);
      if (!(within !== null && within > 0 && within <= 500_000)) errs.push(`${where}: aircraft within must be a distance like "100m" or "2km" (up to 500km)`);
      if (w.below !== undefined && parseDistance(w.below) === null) errs.push(`${where}: aircraft below must be an altitude like "500m"`);
      if (w.hex !== undefined && !(typeof w.hex === "string" && /^~?[0-9a-f]{6}$/i.test(w.hex))) errs.push(`${where}: aircraft hex must be 6 hex digits (ICAO address), like "3c6444"`);
      if (w.callsign !== undefined && !(typeof w.callsign === "string" && w.callsign.trim())) errs.push(`${where}: aircraft callsign must be a string, like "DLH4AB"`);
      if (w.event !== undefined && w.event !== "enter" && w.event !== "leave") errs.push(`${where}: aircraft event must be enter or leave`);
    }
    if (r.when?.type === "aggregate") {
      checkAggregate(r.when, `${where}: aggregate trigger`, false);
      if (r.when.for !== undefined) {
        if (!parseDuration(r.when.for)) errs.push(`${where}: for must be a duration like "10m"`);
        if (r.when.value === undefined && r.when.above === undefined && r.when.below === undefined) errs.push(`${where}: for needs value, above or below`);
      }
    }
    if (r.when?.type === "ocpp") {
      const w = r.when;
      const err = (m: string) => errs.push(`${where}: ocpp trigger ${m}`);
      if (!cfg.ocpp) err('needs the top-level "ocpp" config');
      else if (!chargerNames.has(w.charger)) err(`charger "${w.charger}" is not in ocpp.chargers`);
      if (!OCPP_EVENTS.includes(w.event)) err(`needs event: ${OCPP_EVENTS.join(", ")}`);
      if (w.connector !== undefined && !(Number.isInteger(w.connector) && w.connector >= 0)) err("connector must be an integer >= 0");
      for (const k of ["status", "from"] as const) {
        if (w[k] === undefined) continue;
        if (w.event !== "status") err(`${k} only goes with event: status`);
        const list = Array.isArray(w[k]) ? w[k] : [w[k]];
        if (!list.length || !list.every((x) => (OCPP_STATUSES as readonly unknown[]).includes(x))) err(`${k} must be one of ${OCPP_STATUSES.join(", ")} or a list of them`);
      }
      if (w.idTag !== undefined && w.event !== "start" && w.event !== "stop") err("idTag only goes with event: start or stop");
      if (w.field !== undefined) {
        if (w.event !== "meter") err("field only goes with event: meter");
        if (!OCPP_FIELDS.includes(w.field)) err(`field must be one of ${OCPP_FIELDS.join(", ")}`);
      } else if (w.value !== undefined || w.above !== undefined || w.below !== undefined || w.for !== undefined) err("value, above, below and for need a field (event: meter)");
      checkMatch(w, `${where}: ocpp trigger`, (m) => errs.push(m));
      if (w.for !== undefined) {
        if (!parseDuration(w.for)) err('for must be a duration like "10m"');
        if (w.value === undefined && w.above === undefined && w.below === undefined) err("for needs value, above or below");
      }
    }
    if (r.when?.type === "appliance") {
      if (!cfg.appliances) errs.push(`${where}: appliance trigger needs the top-level "appliances" config`);
      else if (!applianceNames.has(r.when.appliance)) errs.push(`${where}: unknown appliance "${r.when.appliance}" (not in appliances)`);
      if (r.when.event !== undefined && !["start", "done", "reset"].includes(r.when.event)) errs.push(`${where}: appliance event must be start, done or reset`);
    }
    if (r.when?.type === "limit") {
      if (!cfg.powerLimit) errs.push(`${where}: limit trigger needs the top-level "powerLimit" config`);
      if (r.when.event !== undefined && !["start", "end", "change"].includes(r.when.event)) errs.push(`${where}: limit event must be start, end or change`);
    }
    if (r.when?.type === "variable") {
      if (!cfg.variables) errs.push(`${where}: variable trigger needs the top-level "variables" config`);
      else if (!(r.when.name in vars)) errs.push(`${where}: unknown variable "${r.when.name}" (not in variables)`);
      else if (r.when.value !== undefined) checkVarValue(r.when.name, r.when.value, where);
    }
    if (r.when?.type === "stock") {
      const w = r.when;
      if (!cfg.stocks) errs.push(`${where}: stock trigger needs the top-level "stocks" config`);
      else if (!stockNames.has(w.symbol)) errs.push(`${where}: unknown symbol "${w.symbol}" (not in stocks.symbols)`);
      if (w.field !== undefined && w.field !== "price" && w.field !== "change") errs.push(`${where}: stock field must be price or change`);
      checkMatch(w, "stock", (m) => errs.push(`${where}: ${m}`));
      const hasCond = w.value !== undefined || w.above !== undefined || w.below !== undefined;
      if (isRate(w)) {
        if (w.rise !== undefined && w.drop !== undefined) errs.push(`${where}: give rise or drop, not both (two rules for both directions)`);
        checkRate(w, (m) => errs.push(`${where}: ${m}`));
        if (hasCond || w.for !== undefined) errs.push(`${where}: rise/drop can't be combined with value/above/below or for`);
      } else {
        if (w.within !== undefined) errs.push(`${where}: within only works together with rise or drop`);
        if (!hasCond) errs.push(`${where}: stock trigger needs value, above, below, rise or drop`);
      }
      if (w.for !== undefined && !parseDuration(w.for)) errs.push(`${where}: for must be a duration like "1h"`);
    }
    if (r.when?.type === "webhook") {
      const w = r.when;
      if (!cfg.webhooks) errs.push(`${where}: webhook trigger needs the top-level "webhooks" config`);
      else if (!hookNames.has(w.hook)) errs.push(`${where}: unknown hook "${w.hook}" (not in webhooks)`);
      if (w.path !== undefined && !(typeof w.path === "string" && w.path.trim())) errs.push(`${where}: webhook path must be a field name like "state" or "data.temp"`);
      if (w.query !== undefined && !(typeof w.query === "string" && w.query.trim() && w.query !== "token")) errs.push(`${where}: webhook query must be a URL parameter name like "event"`);
      if (w.path !== undefined && w.query !== undefined) errs.push(`${where}: webhook trigger takes path (body field) or query (URL parameter), not both`);
      checkMatch(w, "webhook", (m) => errs.push(`${where}: ${m}`));
    }
    if (r.when?.type === "notify") {
      const w = r.when;
      if (!cfg.notify) errs.push(`${where}: notify trigger needs the top-level "notify" config`);
      if (w.rule !== undefined && !ackRules.has(w.rule)) errs.push(`${where}: notify trigger: rule "${w.rule}" has no notify action with ack`);
      if (w.event !== undefined && !["ack", "escalate", "timeout"].includes(w.event)) errs.push(`${where}: notify event must be ack, escalate or timeout`);
    }
    if (r.when?.type === "zone") {
      const w = r.when;
      if (!cfg.presence?.owntracks) errs.push(`${where}: zone trigger needs presence.owntracks`);
      else if (w.person !== undefined && !people.has(w.person)) errs.push(`${where}: unknown person "${w.person}" (not in presence.people)`);
      if ((w.zone === undefined) === (w.distance === undefined)) errs.push(`${where}: zone trigger needs zone (+ event) or distance, not both`);
      if (w.zone !== undefined && !(typeof w.zone === "string" && w.zone.trim())) errs.push(`${where}: zone must be a zone name, like home`);
      if (w.event !== undefined && w.event !== "enter" && w.event !== "leave") errs.push(`${where}: zone event must be enter or leave`);
      if (w.distance !== undefined) {
        if (w.event !== undefined) errs.push(`${where}: event only works with zone (distance fires on entering its range)`);
        if (!w.distance || typeof w.distance !== "object" || (w.distance.above === undefined && w.distance.below === undefined))
          errs.push(`${where}: distance needs above or below (meters from home), like { below: 10000 }`);
        else checkMatch(w.distance, "distance", (m) => errs.push(`${where}: ${m}`));
      }
    }
    if (r.when?.type === "call") {
      const w = r.when;
      if (!cfg.callMonitor) errs.push(`${where}: call trigger needs the top-level "callMonitor" config`);
      if (w.event !== undefined && !CALL_EVENTS.includes(w.event)) errs.push(`${where}: call event must be one of ${CALL_EVENTS.join(", ")}`);
      for (const k of ["from", "to"] as const)
        if (w[k] !== undefined && !checkNumbers(w[k])) errs.push(`${where}: call ${k} must be a phone number or a list of them, quoted ("0301234567", "0171*" for a prefix, "anonymous")`);
      if (w.answered !== undefined && typeof w.answered !== "boolean") errs.push(`${where}: call answered must be true or false`);
      if (w.answered !== undefined && (w.event ?? "ring") !== "disconnect") errs.push(`${where}: call answered only works with event: disconnect`);
    }
    if (r.when?.type === "anomaly") {
      const w = r.when;
      checkAnomaly(w, `${where}: anomaly trigger`);
      if (w.for !== undefined && !((parseDuration(w.for) ?? 0) >= 60_000)) errs.push(`${where}: anomaly for must be a duration of at least 1m, like "15m" (checked each minute)`);
      if (w.event !== undefined && w.event !== "start" && w.event !== "end") errs.push(`${where}: anomaly event must be start or end`);
      if (w.immediate !== undefined && typeof w.immediate !== "boolean") errs.push(`${where}: anomaly immediate must be true or false`);
    }
    if (r.when?.type === "onvif") {
      const w = r.when;
      if (!cfg.onvif) errs.push(`${where}: onvif trigger needs the top-level "onvif" config`);
      else if (!onvifNames.has(w.camera)) errs.push(`${where}: unknown onvif device "${w.camera}" (not in onvif)`);
      if (w.detect !== undefined && !ONVIF_DETECTS.includes(w.detect)) errs.push(`${where}: onvif detect must be one of ${ONVIF_DETECTS.join(", ")}`);
      if (w.topic !== undefined && !(typeof w.topic === "string" && w.topic.trim())) errs.push(`${where}: onvif topic must be text in the topic, like "PeopleDetect"`);
      if (w.source !== undefined && !(typeof w.source === "string" || typeof w.source === "number")) errs.push(`${where}: onvif source must be a source value, like "000"; quote it`);
      if (w.event !== undefined && w.event !== "start" && w.event !== "end") errs.push(`${where}: onvif event must be start or end`);
    }
    if (r.when?.type === "mail") {
      const w = r.when;
      mailAccount(w.account, "imap", "mail trigger", where);
      if (w.mailbox !== undefined && !(typeof w.mailbox === "string" && w.mailbox.trim())) errs.push(`${where}: mail mailbox must be a folder name like INBOX`);
      for (const k of ["from", "subject", "body"] as const) {
        const e = w[k] === undefined ? undefined : patternError(w[k]);
        if (e) errs.push(`${where}: mail ${k} ${e}`);
      }
      if (w.markSeen !== undefined && typeof w.markSeen !== "boolean") errs.push(`${where}: mail markSeen must be true or false`);
      if (w.moveTo !== undefined && !(typeof w.moveTo === "string" && w.moveTo.trim())) errs.push(`${where}: mail moveTo must be a folder name like "Archive"`);
      if (w.moveTo !== undefined && w.moveTo === (w.mailbox ?? "INBOX")) errs.push(`${where}: mail moveTo is the watched mailbox itself`);
    }
    if (r.when?.type === "rss") {
      const w = r.when;
      if (!cfg.rss) errs.push(`${where}: rss trigger needs the top-level "rss" config`);
      else if (!feedNames.has(w.feed)) errs.push(`${where}: unknown feed "${w.feed}" (not in rss)`);
      if (w.match !== undefined && !(typeof w.match === "string" && w.match.trim())) errs.push(`${where}: rss match must be text`);
    }
    if (r.when?.type === "departure") {
      const w = r.when;
      if (!cfg.departures) errs.push(`${where}: departure trigger needs the top-level "departures" config`);
      else if (!watchNames.has(w.stop)) errs.push(`${where}: unknown stop "${w.stop}" (not in departures.stops)`);
      if (w.field !== undefined && !["delay", "cancelled", "in"].includes(w.field)) errs.push(`${where}: departure field must be delay, cancelled, in`);
      checkMatch(w, "departure", (m) => errs.push(`${where}: ${m}`));
      if (w.for !== undefined && !parseDuration(w.for)) errs.push(`${where}: for must be a duration like "10m"`);
      if (w.for !== undefined && w.value === undefined && w.above === undefined && w.below === undefined) errs.push(`${where}: for needs value, above or below`);
    }
    if (r.when?.type === "water") {
      const w = r.when;
      if (!cfg.water) errs.push(`${where}: water trigger needs the top-level "water" config`);
      else if (!gaugeNames.has(w.gauge)) errs.push(`${where}: unknown gauge "${w.gauge}" (not in water.gauges)`);
      if (w.field !== undefined && w.field !== "level" && w.field !== "trend") errs.push(`${where}: water field must be level or trend`);
      checkMatch(w, "water", (m) => errs.push(`${where}: ${m}`));
      if (w.for !== undefined) {
        if (!parseDuration(w.for)) errs.push(`${where}: for must be a duration like "1h"`);
        if (w.value === undefined && w.above === undefined && w.below === undefined) errs.push(`${where}: for needs value, above or below`);
      }
    }
    if (r.when?.type === "ups") {
      const w = r.when;
      if (!cfg.ups) errs.push(`${where}: ups trigger needs the top-level "ups" config`);
      else if (!upsNames.has(w.ups)) errs.push(`${where}: unknown ups "${w.ups}" (not in ups)`);
      if (!(typeof w.field === "string" && w.field)) errs.push(`${where}: ups trigger needs "field", like onBattery or battery.charge`);
      checkMatch(w, "ups", (m) => errs.push(`${where}: ${m}`));
      if (w.for !== undefined) {
        if (!parseDuration(w.for)) errs.push(`${where}: for must be a duration like "30s"`);
        if (w.value === undefined && w.above === undefined && w.below === undefined) errs.push(`${where}: for needs value, above or below`);
      }
    }
    if (r.when?.type === "calendar") {
      const w = r.when;
      if (!cfg.calendars) errs.push(`${where}: calendar trigger needs the top-level "calendars" config`);
      else if (!calendarNames.has(w.calendar)) errs.push(`${where}: unknown calendar "${w.calendar}" (not in calendars)`);
      if (w.match !== undefined && !(typeof w.match === "string" && w.match.trim())) errs.push(`${where}: calendar match must be text, like "vacation"`);
      if (w.event !== undefined && w.event !== "start" && w.event !== "end") errs.push(`${where}: calendar event must be start or end`);
      if (w.offset !== undefined && parseOffset(w.offset) === null) errs.push(`${where}: calendar offset must look like "-12h" (before) or "+15m" (after)`);
    }
    if (r.when?.type === "moon" && !MOON_PHASES.includes(r.when.phase)) errs.push(`${where}: moon phase must be one of: ${MOON_PHASES.join(", ")}`);
    if (r.when?.type === "busload") {
      const w = r.when;
      if (!knx) errs.push(`${where}: ${needsKnx("busload trigger")}`);
      if (!(typeof w.above === "number" && w.above > 0)) errs.push(`${where}: busload needs "above", telegrams per second like 20`);
      if (w.interface && !names.has(w.interface)) errs.push(`${where}: unknown interface "${w.interface}"`);
      const d = parseDuration(w.window ?? "10s");
      if (!(d !== null && d >= 1000 && d <= 60_000)) errs.push(`${where}: busload window must be a duration from 1s to 60s, like "10s"`);
      if (w.event !== undefined && w.event !== "start" && w.event !== "end") errs.push(`${where}: busload event must be start or end`);
    }
    if (r.when?.type === "sequence") {
      const w = r.when;
      if (!Array.isArray(w.steps) || w.steps.length < 2) errs.push(`${where}: sequence needs "steps", a list of at least two, like [{ ga: 1/1/1, value: true }, { ga: 8/1/1, value: true }]`);
      else
        w.steps.forEach((s, i) => {
          const at = `${where}: sequence step ${i + 1}`;
          if (!s || (s.ga === undefined) === (s.topic === undefined)) return errs.push(`${at}: give ga or topic (one of them)`);
          if (s.ga !== undefined) {
            if (!knx) errs.push(`${at}: ${needsKnx("a ga step")}`);
            if (typeof s.ga !== "string" || !GROUP_ADDR.test(s.ga)) errs.push(`${at}: ga must be a group address like 1/2/3`);
            if (s.interface && !names.has(s.interface)) errs.push(`${at}: unknown interface "${s.interface}"`);
            if (s.path !== undefined) errs.push(`${at}: path is for topic steps`);
          } else {
            if (!cfg.mqtt) errs.push(`${at}: topic steps need the top-level "mqtt" config`);
            if (s.event !== undefined) errs.push(`${at}: event is for ga steps`);
          }
          checkMatch(s, at, (m) => errs.push(m));
        });
      const d = parseDuration(w.within ?? "");
      if (!(d !== null && d >= 100 && d <= 3_600_000)) errs.push(`${where}: sequence needs "within", a duration up to 1h like "10s" or "800ms"`);
    }
    if (r.when?.type === "silent") {
      const w = r.when;
      if ((w.ga === undefined) === (w.topic === undefined)) errs.push(`${where}: silent trigger needs ga or topic (one of them)`);
      if (w.ga !== undefined) {
        if (!knx) errs.push(`${where}: ${needsKnx("a silent ga")}`);
        if (typeof w.ga !== "string" || !GROUP_ADDR.test(w.ga)) errs.push(`${where}: silent ga must be a group address like 1/2/3`);
        if (w.interface && !names.has(w.interface)) errs.push(`${where}: unknown interface "${w.interface}"`);
      }
      if (w.topic !== undefined) {
        if (!cfg.mqtt) errs.push(`${where}: silent topic needs the top-level "mqtt" config`);
        if (typeof w.topic !== "string" || !w.topic) errs.push(`${where}: silent topic must be a topic like sensors/garden/temperature`);
      }
      if (!((parseDuration(w.after ?? "") ?? 0) >= 60_000)) errs.push(`${where}: silent trigger needs "after", a duration of at least 1m like "1h"`);
      if (w.event !== undefined && w.event !== "silent" && w.event !== "back") errs.push(`${where}: silent event must be silent or back`);
    }
    if (r.when?.type === "reachable") {
      if (!cfg.monitors) errs.push(`${where}: reachable trigger needs the top-level "monitors" config`);
      else if (!monitorNames.has(r.when.monitor)) errs.push(`${where}: unknown monitor "${r.when.monitor}" (not in monitors)`);
      if (r.when.event !== "down" && r.when.event !== "up") errs.push(`${where}: reachable trigger needs event: down or up`);
    }
    if (r.mode !== undefined && r.mode !== "restart" && r.mode !== "parallel") errs.push(`${where}: mode must be "restart" or "parallel"`);
    if (r.cooldown !== undefined && parseDuration(r.cooldown) === null)
      errs.push(`${where}: cooldown must look like "90s", "30m", "2h", "1h30m" or "1d"`);
    checkIf(r.if, where);
    for (const a of r.then ?? []) checkAction(a, where);
  }
  if (errs.length) throw new Error("Invalid config:\n  - " + errs.join("\n  - "));
  return cfg;
}

/**
 * Replace ${VAR} in every string of the config with the environment variable, so secrets
 * (passwords, tokens) can stay out of the file. "$${" escapes to a literal "${".
 */
export function substituteEnv<T>(v: T, env: Record<string, string | undefined>, missing: Set<string> = new Set()): T {
  if (typeof v === "string")
    return v.replace(/\$(\$)?\{(\w+)\}/g, (m, esc, name) => {
      if (esc) return m.slice(1);
      const val = env[name];
      if (val === undefined) missing.add(name);
      return val ?? "";
    }) as T;
  if (Array.isArray(v)) return v.map((x) => substituteEnv(x, env, missing)) as T;
  if (v && typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substituteEnv(x, env, missing)])) as T;
  return v;
}

/** Parse config text: YAML (.yaml/.yml, default) or JSON (.json). */
export function parseConfig(text: string, path = "config.yaml"): Config {
  let raw: unknown;
  try {
    raw = /\.json$/i.test(path) ? JSON.parse(text) : Bun.YAML.parse(text);
  } catch (e) {
    throw new Error(`Invalid config: cannot parse ${path}: ${(e as Error).message}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`Invalid config: ${path} must contain a mapping (key: value pairs)`);
  const unquoted = findUnquotedPlaceholders(raw);
  if (unquoted.length)
    throw new Error(
      `Invalid config: unquoted {{placeholder}} or \${VAR} at ${unquoted.join(", ")}. ` +
        `In YAML, quote values with braces: value: "{{value}}", host: "\${WLED_HOST}"`,
    );
  return raw as Config;
}

/** YAML reads an unquoted {{value}} as a nested map {"[object Object]": null}; find those spots. */
export function findUnquotedPlaceholders(v: unknown, path = ""): string[] {
  if (Array.isArray(v)) return v.flatMap((x, i) => findUnquotedPlaceholders(x, `${path}[${i}]`));
  if (!v || typeof v !== "object") return [];
  const out: string[] = [];
  for (const [k, x] of Object.entries(v)) {
    if (k === "[object Object]") out.push(path || "(top level)");
    else out.push(...findUnquotedPlaceholders(x, path ? `${path}.${k}` : k));
  }
  return out;
}

export async function loadConfig(path: string): Promise<Config> {
  const missing = new Set<string>();
  const cfg = substituteEnv(parseConfig(await Bun.file(path).text(), path), process.env, missing);
  if (missing.size) throw new Error(`Invalid config: environment variable(s) not set: ${[...missing].join(", ")}`);
  cfg.rules ??= [];
  cfg.knxInterfaces ??= []; // no KNX: everything else still runs
  validate(cfg);
  // Bun re-reads TZ at runtime, so all Date local-time getters follow the config from here on.
  if (cfg.timezone) process.env.TZ = cfg.timezone;
  return cfg;
}

/** Edit distance with swapped neighbors as one edit ("dtp" -> "dpt"), for "did you mean" (short strings only). */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i ? (j ? 0 : i) : j)));
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  return d[a.length]![b.length]!;
}

const isMapping = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const resolveKeys = (n: KeyNode): KeyNode => (n?.ref ? resolveKeys(DEFS[n.ref] ?? null) : n);

/**
 * Fields the config types don't have (config-keys.ts is generated from them): a typo or a field of another
 * trigger/action would otherwise be ignored without a word. Near misses get a "did you mean".
 */
export function unknownFields(cfg: unknown): string[] {
  const errs: string[] = [];
  // label: `rule "name"` inside a rule; path: the field path below it
  const walk = (value: unknown, node: KeyNode, label: string, path: string) => {
    const n = resolveKeys(node);
    if (!n) return;
    if (Array.isArray(value)) {
      const items = node?.items !== undefined ? node.items : n.items;
      value.forEach((v, i) => {
        if (label === "" && path === "rules" && isMapping(v) && typeof v.name === "string") walk(v, items ?? null, `rule "${v.name}"`, "");
        else walk(v, items ?? null, label, `${path}[${i}]`);
      });
      return;
    }
    if (!isMapping(value)) return;
    if (n.tag) {
      const tag = value[n.tag];
      const variant = typeof tag === "string" && Object.hasOwn(n.variants ?? {}, tag) ? n.variants![tag] : undefined;
      if (variant !== undefined) return walk(value, variant, label, path);
      const where = [label, path].filter(Boolean).join(": ") || "top level";
      const names = Object.keys(n.variants ?? {});
      if (tag === undefined) return void errs.push(`${where}: needs "${n.tag}" (${names.join(", ")})`);
      const near = names.filter((v) => distance(v, String(tag).toLowerCase()) <= Math.max(1, Math.min(2, Math.floor(v.length / 3))));
      errs.push(`${where}: unknown ${n.tag} "${String(tag)}" (${near.length ? `did you mean ${near.map((v) => `"${v}"`).join(" or ")}?` : `one of: ${names.join(", ")}`})`);
      return;
    }
    const sub = (k: string) => (path ? `${path}.${k}` : k);
    if (n.values) {
      for (const [k, v] of Object.entries(value)) walk(v, n.values, label, sub(k));
      return;
    }
    if (!n.keys) return;
    const allowed = Object.keys(n.keys);
    for (const [k, v] of Object.entries(value)) {
      if (Object.hasOwn(n.keys, k)) {
        walk(v, n.keys[k]!, label, sub(k));
        continue;
      }
      const key = k.toLowerCase();
      const near = allowed.filter((a) => {
        const name = a.toLowerCase();
        return distance(name, key) <= Math.max(1, Math.min(2, Math.floor(name.length / 3))) || (key.length >= 3 && name.startsWith(key));
      });
      const hint = near.length
        ? `did you mean ${near.map((a) => `"${a}"`).join(" or ")}?`
        : allowed.length <= 15
          ? `allowed here: ${allowed.join(", ")}`
          : "see docs/ for the fields";
      const where = [label, path].filter(Boolean).join(": ") || "top level";
      errs.push(`${where}: unknown field "${k}" (${hint})`);
    }
  };
  walk(cfg, ROOT, "", "");
  return errs;
}
