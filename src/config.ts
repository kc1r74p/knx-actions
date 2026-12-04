import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { checkTimeSpec, type Location } from "./sun";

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

export interface GroupAddressConfig {
  name?: string;
  dpt: string; // e.g. "1.001", "9.001" — DPT is not discoverable from the bus
}

export type TelegramEvent = "write" | "response" | "read";

/** Fires when a matching telegram arrives. All fields optional = match everything. */
export interface TelegramTrigger {
  type: "telegram";
  interface?: string;
  ga?: string;
  event?: TelegramEvent | TelegramEvent[]; // default: write
  value?: unknown; // exact match (deep for objects)
  above?: number;
  below?: number;
}

/** Fires once a day at HH:MM (local time of the container, set TZ). */
export interface ScheduleTrigger {
  type: "schedule";
  at: string; // "HH:MM", "sunrise", "sunset", "dawn", "dusk", optional offset: "sunset-30m"
}

/** Fires on an MQTT message. Payload is JSON-parsed when possible ("true" -> true, "21.5" -> 21.5). */
export interface MqttTrigger {
  type: "mqtt";
  topic: string; // filter, + and # wildcards allowed
  /** Match one field of a JSON payload instead of the whole payload, e.g. "action" or "state.temperature". */
  path?: string;
  value?: unknown;
  above?: number;
  below?: number;
}

export type Trigger = TelegramTrigger | ScheduleTrigger | MqttTrigger;

/** Extra conditions checked after the trigger matched. */
export interface Conditions {
  between?: [string, string]; // ["22:00", "06:00"] or ["sunset", "sunrise"] — wraps over midnight
  days?: Day[];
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
  | WledAction
  | HueAction;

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
  effect?: number | string; // fx id
  segment?: number | string; // segment id, default: WLED's main segment
  transition?: string | number; // "2s" or seconds (0.5) -> tt
  state?: Record<string, unknown>; // raw /json/state fields
}

export interface MqttConfig {
  url: string; // mqtt://, mqtts://, ws://, wss://
  username?: string;
  password?: string;
  clientId?: string;
  /** Mirror bus telegrams to <prefix>/<interface>/<ga> as JSON {value, src, event, name, ts}. */
  publishTelegrams?: { prefix?: string; retain?: boolean };
}

export interface Rule {
  name: string;
  enabled?: boolean; // default true
  when: Trigger;
  if?: Conditions;
  then: Action[];
  /** Lock time after firing, e.g. "90s", "30m", "2h", "1h30m", "1d". Triggers during the lock are ignored. */
  cooldown?: string;
}

const DURATION = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/;

/** "1h30m" -> milliseconds. Returns null if malformed. */
export function parseDuration(s: string): number | null {
  const m = DURATION.exec(s.trim());
  if (!m || !s.trim()) return null;
  const [d, h, min, sec] = m.slice(1).map((x) => Number(x ?? 0)) as [number, number, number, number];
  return (((d * 24 + h) * 60 + min) * 60 + sec) * 1000;
}

export interface Config {
  /** Free-form, ignored by the server: a place for YAML anchors (&name) to reuse values, e.g. WLED hosts. */
  vars?: unknown;
  /** IANA zone, e.g. "Europe/Berlin". Used by schedules and `between`. Falls back to TZ env / system. */
  timezone?: string;
  /** Needed for sunrise/sunset/dawn/dusk times. */
  location?: Location;
  http?: { port?: number };
  interfaces: InterfaceConfig[];
  groupAddresses?: Record<string, GroupAddressConfig>;
  mqtt?: MqttConfig;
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

const isPlaceholder = (v: unknown) => typeof v === "string" && /\{\{.+\}\}/.test(v);

function checkWled(a: WledAction, err: (m: string) => void) {
  if (typeof a.host !== "string" || !a.host.trim()) err('wled action needs "host" (e.g. "192.168.1.50")');
  else if (!isPlaceholder(a.host) && /\s/.test(a.host)) err(`wled host "${a.host}" must not contain spaces`);
  if (a.timeout !== undefined && !parseDuration(a.timeout)) err('wled timeout must be a duration like "5s"');
  const fields = ["on", "brightness", "preset", "color", "effect", "transition", "state"] as const;
  if (!fields.some((f) => a[f] !== undefined)) err(`wled action needs at least one of: ${fields.join(", ")}`);
  // literal values are checked now; {{placeholders}} are checked when the action runs
  const lit = (v: unknown) => v !== undefined && !isPlaceholder(v);
  if (lit(a.on) && ![true, false, "toggle"].includes(a.on as never)) err('wled on must be true, false or "toggle"');
  if (lit(a.brightness) && !(typeof a.brightness === "number" && a.brightness >= 0 && a.brightness <= 100))
    err("wled brightness must be 0-100 (%)");
  for (const f of ["preset", "effect", "segment"] as const)
    if (lit(a[f]) && !(Number.isInteger(a[f]) && (a[f] as number) >= 0)) err(`wled ${f} must be an integer >= 0`);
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

export function validate(cfg: Config): Config {
  const errs: string[] = [];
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
  if (!Array.isArray(cfg.interfaces) || cfg.interfaces.length === 0) errs.push("interfaces: at least one required");
  const names = new Set<string>();
  for (const i of cfg.interfaces ?? []) {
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

  const checkAction = (a: Action, where: string) => {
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
    if (a.action === "wled") checkWled(a, (m) => errs.push(`${where}: ${m}`));
    if (a.action === "hue") checkHue(a, (m) => errs.push(`${where}: ${m}`));
    if (a.action === "mqtt") {
      if (!cfg.mqtt) errs.push(`${where}: mqtt action needs the top-level "mqtt" config`);
      if (!a.topic || /[+#]/.test(a.topic)) errs.push(`${where}: mqtt action needs a topic without wildcards`);
    }
  };

  for (const r of cfg.rules ?? []) {
    const where = `rule "${r.name}"`;
    if (!r.when || !Array.isArray(r.then)) errs.push(`${where}: needs "when" and "then"`);
    const timeErr = (t: string) => checkTimeSpec(t, !!cfg.location);
    if (r.when?.type === "schedule") {
      const e = timeErr(r.when.at);
      if (e) errs.push(`${where}: schedule.at ${e}`);
    }
    if (r.when?.type === "telegram" && r.when.interface && !names.has(r.when.interface))
      errs.push(`${where}: unknown interface "${r.when.interface}"`);
    if (r.when?.type === "mqtt") {
      if (!cfg.mqtt) errs.push(`${where}: mqtt trigger needs the top-level "mqtt" config`);
      if (!r.when.topic) errs.push(`${where}: mqtt trigger needs a topic`);
      if (r.when.path !== undefined && !(typeof r.when.path === "string" && /^[\w-]+(\.[\w-]+)*$/.test(r.when.path)))
        errs.push(`${where}: mqtt path must be a field name or dotted path like "action" or "state.temperature"`);
    }
    if (r.cooldown !== undefined && parseDuration(r.cooldown) === null)
      errs.push(`${where}: cooldown must look like "90s", "30m", "2h", "1h30m" or "1d"`);
    if (r.if?.between && !(Array.isArray(r.if.between) && r.if.between.length === 2))
      errs.push(`${where}: between needs exactly two times`);
    for (const t of r.if?.between ?? []) {
      const e = timeErr(t);
      if (e) errs.push(`${where}: between ${e}`);
    }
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
function findUnquotedPlaceholders(v: unknown, path = ""): string[] {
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
  validate(cfg);
  // Bun re-reads TZ at runtime, so all Date local-time getters follow the config from here on.
  if (cfg.timezone) process.env.TZ = cfg.timezone;
  return cfg;
}
