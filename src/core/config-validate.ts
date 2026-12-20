import { resolveNames } from "./config-names";
import { expandGroups } from "./config-groups";
import { expandScripts } from "./config-scripts";
import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { checkTimeSpec, MOON_PHASES, type Location } from "../operators/sun";
import { CIRCADIAN_DEFAULTS, usesCircadian } from "../operators/circadian";
import { parseMonthDay, parseMonths, SEASONS } from "../operators/dates";
import { AGGREGATE_FNS, type AggregateSpec } from "../operators/aggregate";
import { exprNames, FUNCTIONS, parseExpr } from "../operators/expr";
import { HISTORY_STATS, historyKey, resolveGa, type HistorySource } from "../operators/history";
import { ANOMALY_DEFAULTS, ANOMALY_DIRECTIONS, anomalySamples, type AnomalySpec } from "../operators/anomaly";
import { isMac } from "../integrations/wol";
import { obisOf, P1_FIELDS } from "../integrations/p1";
import { parseHex, splitHostPort, MAX_SEND } from "../operators/netsend";
import { parseAddress, recipients } from "../integrations/mail";
import { FAMILIES, isWritable, parsePoint, pointNames, writableNames } from "../integrations/sunspec";
import { regionNames } from "../monitors/gridlimits";
import { AIR_FIELDS, WEATHER_FIELDS } from "../feeds/weather";
import { SPACE_FIELDS } from "../feeds/space";
import { SEVERITIES } from "../feeds/warnings";
import { parseTarget } from "../monitors/reachability";
import { parseDistance } from "../feeds/aircraft";
import { patternError } from "../operators/match";
import { DEFS, ROOT, type KeyNode } from "./config-keys";
import { APPLIANCE_STATES, type Action, CALL_EVENTS, type Conditions, type Config, ENTITY_TYPES, type EntityConfig, type HueAction, type ImapServerConfig, type InterfaceConfig, type ModbusFormat, type ModbusKind, type ModbusSource, type ModbusTarget, NOTIFY_PRIORITIES, type NotifyEscalation, type NotifyTargetConfig, OCPP_COMMANDS, OCPP_EVENTS, OCPP_FIELDS, OCPP_STATUSES, ONVIF_DETECTS, type OcppCommand, type OwnTracksZone, ROUTER_TYPES, type RouterConfig, type RouterType, type SayAction, type SpeakerConfig, type SpeechConfig, type Tracking, type ValueTrigger, type VariableConfig, type WeatherCondition, type WledAction, caFileError, isPollTrigger, isRate, isValueTrigger, parseDuration, parseOffset, BUILTIN_SOUNDS, SOUND_FILE_TYPES, type SoundAction, type TariffWindow, CLIMATE_FIELDS, conditionBlocks, type DerivedConfig } from "./config-types";

// Config validation: validate() (every startup error comes from here), its checkers, and unknownFields().
// Types and helpers: config-types.ts. Re-exported by config.ts.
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
  !!a && ((a.action === "notify" && a.ack !== undefined) || (a.action === "repeat" && Array.isArray(a.then) && a.then.some(hasAck)) || (a.action === "escalate" && Array.isArray(a.steps) && a.steps.some((s) => Array.isArray(s?.then) && s.then.some(hasAck))));

/** notify.targets.<name>.quiet */
function checkQuiet(q: unknown, hasLocation: boolean, err: (m: string) => void) {
  if (!isMapping(q)) return err("must be a mapping like { from: \"22:30\", to: \"07:00\" }");
  for (const k of ["from", "to"] as const) {
    if (typeof q[k] !== "string") err(`needs "${k}", a time like "22:30" or "sunset"`);
    else {
      const bad = checkTimeSpec(q[k] as string, hasLocation);
      if (bad) err(`${k}: ${bad}`);
    }
  }
  if (q.from !== undefined && q.from === q.to) err("from and to must differ");
  if (q.allow !== undefined && !(NOTIFY_PRIORITIES as readonly string[]).includes(q.allow as string)) err(`allow must be one of: ${NOTIFY_PRIORITIES.join(", ")}`);
  if (q.drop !== undefined && typeof q.drop !== "boolean") err("drop must be true or false");
}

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
      case "climate": {
        only("setpoint", "temperature", "enable", "preset", "active", "kind", "min", "max", "step");
        pair(e.setpoint, `${at}.setpoint`);
        if (e.temperature !== undefined) ga(e.temperature, `${at}.temperature`);
        if (e.enable !== undefined) pair(e.enable, `${at}.enable`);
        if (e.preset !== undefined) pair(e.preset, `${at}.preset`);
        if (e.active !== undefined) ga(e.active, `${at}.active`);
        if (e.kind !== undefined && e.kind !== "heat" && e.kind !== "cool") err(`${at}.kind must be "heat" or "cool"`);
        for (const f of ["min", "max"] as const) if (e[f] !== undefined && !(typeof e[f] === "number" && e[f]! >= -20 && e[f]! <= 60)) err(`${at}.${f} must be a temperature in °C`);
        if ((e.min ?? 10) >= (e.max ?? 30)) err(`${at}: min must be below max`);
        if (e.step !== undefined && !(typeof e.step === "number" && e.step >= 0.1 && e.step <= 5)) err(`${at}.step must be 0.1-5`);
        break;
      }
      case "scene":
        only("command", "value");
        ga(e.command, `${at}.command`);
        if (!(Number.isInteger(e.value) && e.value! >= 0)) err(`${at}: a scene needs "value", the number written to the scene GA (KNX scenes are 0-based: scene 1 = 0)`);
        break;
    }
  }
}

/** One derived definition (a `derived` entry or an if.compare entry): the formula, its inputs and where they come from. Returns the derived values it uses. */
function checkDerivedDef(cfg: Config, knx: boolean, at: string, raw: unknown, names: string[], self: string | undefined, err: (m: string) => void, extra: string[] = []): string[] {
  const vars = cfg.variables ?? {};
  const used: string[] = [];
  if (!isMapping(raw)) {
    err(`${at} must be a mapping with expr and inputs`);
    return used;
  }
  const d = raw as unknown as DerivedConfig;
  for (const k of Object.keys(d)) if (!["expr", "inputs", "round", ...extra].includes(k)) err(`${at}: unknown field "${k}" (${["expr", "inputs", "round", ...extra].join(", ")})`);
  if (d.round !== undefined && !(Number.isInteger(d.round) && d.round >= 0 && d.round <= 10)) err(`${at}: round must be a whole number of digits 0-10`);
  const inputs = isMapping(d.inputs) ? d.inputs : {};
  if (!isMapping(d.inputs) || !Object.keys(inputs).length) err(`${at}: needs "inputs", a mapping like { import: 7/5/1, outdoor: { weather: temperature } }`);
  for (const [k, i] of Object.entries(inputs)) {
    const ia = `${at}.inputs.${k}`;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) err(`${ia}: the input name must be letters, digits or _, not starting with a digit`);
    else if (k in FUNCTIONS) err(`${ia}: "${k}" is a function name; pick another input name`);
    if (typeof i === "string") {
      if (!knx) err(`${ia}: a group address input needs a KNX interface (top-level "knxInterfaces")`);
      else if (!GROUP_ADDR.test(i)) err(`${ia}: "${i}" is not a group address (or a name from groupAddresses)`);
      else if (!cfg.groupAddresses?.[i]) err(`${ia}: ${i} must be listed in groupAddresses (its DPT decodes the value)`);
    } else if (isMapping(i)) {
      const m = i as unknown as Record<string, any>;
      const kind = (["ga", "weather", "variable", "derived"] as const).filter((x) => m[x] !== undefined);
      if (kind.length !== 1) err(`${ia}: give exactly one of ga, weather, variable, derived`);
      else if (kind[0] === "ga") {
        if (!knx) err(`${ia}: a group address input needs a KNX interface (top-level "knxInterfaces")`);
        else if (typeof m.ga !== "string" || !GROUP_ADDR.test(m.ga) || !cfg.groupAddresses?.[m.ga]) err(`${ia}: ga must be a group address listed in groupAddresses`);
        if (m.interface !== undefined && !(cfg.knxInterfaces ?? []).some((x) => x.name === m.interface)) err(`${ia}: unknown interface "${String(m.interface)}"`);
      } else if (kind[0] === "weather") {
        if (!cfg.weather) err(`${ia}: weather needs the top-level "weather" config`);
        else if (typeof m.weather !== "string" || !WEATHER_FIELDS.includes(m.weather)) err(`${ia}: unknown weather field "${String(m.weather)}"`);
      } else if (kind[0] === "variable") {
        if (typeof m.variable !== "string" || !(m.variable in vars)) err(`${ia}: unknown variable "${String(m.variable)}" (not in variables)`);
      } else {
        if (typeof m.derived !== "string" || !names.includes(m.derived)) err(`${ia}: unknown derived value "${String(m.derived)}"`);
        else if (m.derived === self) err(`${ia}: a derived value can't use itself`);
        else used.push(m.derived);
      }
    } else err(`${ia}: must be a group address or { weather: field } | { variable: name } | { derived: name } | { ga, interface }`);
  }
  try {
    const tree = parseExpr(d.expr);
    for (const v of exprNames(tree)) if (!(v in inputs)) err(`${at}: the formula uses "${v}", which is not in inputs (${Object.keys(inputs).join(", ") || "none"})`);
  } catch (e) {
    err(`${at}: expr: ${(e as Error).message}`);
  }
  return used;
}

/** derived.*: formulas over group addresses, weather fields, variables and other derived values. */
function checkDerived(cfg: Config, knx: boolean, err: (m: string) => void) {
  const all = cfg.derived as unknown;
  if (!isMapping(all) || !Object.keys(all).length) return err("derived must be a mapping of names to { expr, inputs }, like { net_power: { expr: \"import - export\", inputs: { import: 7/5/1, export: 7/5/2 } } }");
  const names = Object.keys(all);
  const deps = new Map<string, string[]>();
  for (const [name, raw] of Object.entries(all)) {
    const at = `derived.${name}`;
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) err(`${at}: the name must be letters, digits, _ or -`);
    deps.set(name, checkDerivedDef(cfg, knx, at, raw, names, name, err));
  }
  // no cycles: a -> b -> a
  const visit = (n: string, path: string[]): string[] | undefined => {
    if (path.includes(n)) return [...path.slice(path.indexOf(n)), n];
    for (const d of deps.get(n) ?? []) {
      const c = visit(d, [...path, n]);
      if (c) return c;
    }
    return undefined;
  };
  for (const n of names) {
    const c = visit(n, []);
    if (c) {
      err(`derived: values use each other in a circle (${c.join(" -> ")})`);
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
      err(`${at} must be a mapping with type: sonos | upnp | mqtt | http`);
      continue;
    }
    const sk = s as SpeakerConfig;
    if (sk.type === "sonos") {
      if (typeof sk.host !== "string" || !sk.host.trim() || /\s/.test(sk.host)) err(`${at}: sonos needs "host" (the speaker's IP, e.g. 192.168.1.60)`);
      if (sk.volume !== undefined && !(typeof sk.volume === "number" && sk.volume >= 0 && sk.volume <= 100)) err(`${at}: volume must be 0-100`);
      if (sk.resume !== undefined && typeof sk.resume !== "boolean") err(`${at}: resume must be true or false`);
      if (!c.baseUrl) err(`${at}: a sonos speaker fetches the audio from this server, so speech.baseUrl is needed (e.g. http://192.168.1.5:8080)`);
    } else if (sk.type === "upnp") {
      if (typeof sk.url !== "string" || !/^https?:\/\/[^\s/]+/.test(sk.url)) err(`${at}: upnp needs "url", the renderer's device description, like http://192.168.1.70:49152/description.xml`);
      if (sk.volume !== undefined && !(typeof sk.volume === "number" && sk.volume >= 0 && sk.volume <= 100)) err(`${at}: volume must be 0-100`);
      if (sk.resume !== undefined && typeof sk.resume !== "boolean") err(`${at}: resume must be true or false`);
      if (!c.baseUrl) err(`${at}: an upnp speaker fetches the audio from this server, so speech.baseUrl is needed (e.g. http://192.168.1.5:8080)`);
    } else if (sk.type === "mqtt") {
      if (typeof sk.topic !== "string" || !sk.topic.trim()) err(`${at}: mqtt needs "topic"`);
      if (!cfg.mqtt) err(`${at}: an mqtt speaker needs the top-level "mqtt" section`);
    } else if (sk.type === "http") {
      if (typeof sk.url !== "string" || !sk.url.trim()) err(`${at}: http needs "url"`);
      if (sk.timeout !== undefined && !parseDuration(sk.timeout)) err(`${at}: timeout must be a duration like "10s"`);
      if (sk.headers !== undefined && !isMapping(sk.headers)) err(`${at}: headers must be a mapping`);
    } else err(`${at}: type must be sonos, upnp, mqtt or http`);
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
  // a sonos / upnp speaker gets audio made by the engine
  if (cfg.speech && !cfg.speech.engine && isMapping(cfg.speech.speakers) && names.some((n) => typeof n === "string" && ["sonos", "upnp"].includes((cfg.speech!.speakers as Record<string, { type?: string }>)[n]?.type ?? "")))
    err("say on a sonos or upnp speaker needs speech.engine (Piper's HTTP server or an OpenAI-compatible one)");
}

function checkSocket(a: Extract<Action, { action: "tcp" | "udp" }>, err: (m: string) => void) {
  const kind = a.action;
  if (isPlaceholder(a.host)) err(`${kind} host can't be a {{placeholder}}: an incoming message must not pick where to send`);
  else if (!splitHostPort(a.host)) err(`${kind} needs "host" as host:port, like "192.168.1.40:23"`);
  if ((a.send === undefined) === (a.hex === undefined)) err(`${kind} needs exactly one of "send" (text) or "hex" (bytes)`);
  if (a.send !== undefined) {
    if (typeof a.send !== "string" || !a.send) err(`${kind} send must be non-empty text`);
    else if (!isPlaceholder(a.send) && Buffer.byteLength(a.send) > MAX_SEND) err(`${kind} send is more than ${MAX_SEND} bytes`);
  }
  if (a.hex !== undefined) {
    if (typeof a.hex !== "string") err(`${kind} hex must be text like "50 57 4F 4E 0D"`);
    else if (!isPlaceholder(a.hex))
      try {
        if (parseHex(a.hex).length > MAX_SEND) err(`${kind} hex is more than ${MAX_SEND} bytes`);
      } catch (e) {
        err(`${kind} ${(e as Error).message}`);
      }
  }
  if (kind === "tcp" && a.expect !== undefined && !(typeof a.expect === "string" && a.expect)) err("tcp expect must be non-empty text");
  if (a.timeout !== undefined && !parseDuration(a.timeout)) err(`${kind} timeout must be a duration like "3s"`);
}

function checkSound(a: SoundAction, cfg: Config, err: (m: string) => void) {
  if (!cfg.speech) err('sound action needs the top-level "speech" section (a sonos speaker and speech.baseUrl)');
  const names = Array.isArray(a.speaker) ? a.speaker : [a.speaker];
  if (!names.length || !names.every((n) => typeof n === "string" && n.trim())) err('sound action needs "speaker", a name from speech.speakers or a list of them');
  else if (isMapping(cfg.speech?.speakers))
    for (const n of names) {
      const sp = (cfg.speech!.speakers as Record<string, { type?: string }>)[n];
      if (!sp) err(`sound: unknown speaker "${n}" (speech.speakers has: ${Object.keys(cfg.speech!.speakers).join(", ")})`);
      else if (sp.type !== "sonos" && sp.type !== "upnp") err(`sound: speaker "${n}" is of type ${sp.type}: only sonos and upnp speakers play sounds`);
    }
  const given = (["sound", "file", "url"] as const).filter((f) => a[f] !== undefined);
  if (given.length !== 1) err(`sound action needs exactly one of: sound (${BUILTIN_SOUNDS.join(", ")}), file, url${given.length ? ` (got ${given.join(", ")})` : ""}`);
  if (a.sound !== undefined && !isPlaceholder(a.sound) && !(BUILTIN_SOUNDS as readonly string[]).includes(a.sound)) err(`sound "${a.sound}" is not one of: ${BUILTIN_SOUNDS.join(", ")}`);
  if (a.file !== undefined) {
    if (typeof a.file !== "string" || isPlaceholder(a.file)) err("sound file must be a fixed path (placeholders would let an incoming message pick any file)");
    else if (!/^(\/|[a-z]:[\\/])/i.test(a.file)) err(`sound file "${a.file}" must be an absolute path, like /config/sounds/doorbell.mp3`);
    else if (!new RegExp(`\\.(${SOUND_FILE_TYPES.join("|")})$`, "i").test(a.file)) err(`sound file must be one of: ${SOUND_FILE_TYPES.join(", ")}`);
  }
  if (a.url !== undefined && !(typeof a.url === "string" && /^https?:\/\/[^\s/]+/.test(a.url))) err("sound url must be an http(s) URL");
  if (a.volume !== undefined && !isPlaceholder(a.volume) && !(typeof a.volume === "number" && a.volume >= 0 && a.volume <= 100)) err("sound volume must be 0-100 (%)");
}

/** fade: a ramp of one group address from `from` (or its last value) to `to` over `over`. */
function checkFade(a: Extract<Action, { action: "fade" }>, cfg: Config, err: (m: string) => void) {
  if (typeof a.ga !== "string" || !GROUP_ADDR.test(a.ga)) err("fade needs ga, a group address (or its name)");
  else if (!a.dpt && !cfg.groupAddresses?.[a.ga]) err(`fade of ${a.ga} needs a dpt (inline or in groupAddresses)`);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && isPlaceholder(v));
  if (!num(a.to)) err('fade needs "to", a number (or a {{placeholder}})');
  if (a.from !== undefined && !num(a.from)) err("fade from must be a number (or a {{placeholder}})");
  if (a.state !== undefined && (typeof a.state !== "string" || !GROUP_ADDR.test(a.state))) err("fade state must be a group address (the status object to read the start value from)");
  if (a.from !== undefined && a.state !== undefined) err("give fade from or state, not both");
  const over = typeof a.over === "string" ? parseDuration(a.over) : null;
  if (over === null || over < 1000 || over > 86_400_000) err('fade needs "over", a duration from 1s to 24h, like "15m"');
  if (a.every !== undefined) {
    const every = typeof a.every === "string" ? parseDuration(a.every) : null;
    if (every === null || every < 1000) err('fade every must be a duration of at least 1s, like "2s"');
  }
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
  if ("from" in t && t.from !== undefined) {
    if (tracked) err("from can't be combined with increase, for, rise or drop (it looks at one change)");
    if (t.type === "telegram" && !t.ga) err("from follows one address: set ga (not gas or group)");
    if (t.type === "mqtt" && /[+#]/.test(t.topic ?? "")) err("from follows one source: a topic without + or #");
    if (t.value !== undefined && Bun.deepEquals(t.from, t.value)) err("from and value are the same: that is never a change");
  }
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

const PRICE_SOURCES = ["energy-charts", "awattar", "tibber", "nordpool", "octopus"];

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
  errs.push(...expandScripts(cfg)); // `call` -> the script's actions, so everything below sees plain actions
  errs.push(...resolveNames(cfg)); // group address names -> addresses, everything below sees addresses
  errs.push(...expandGroups(cfg)); // groups -> single addresses (writes, state conditions) or gas lists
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
  if (cfg.listen !== undefined) {
    const l = cfg.listen;
    if (!l || typeof l !== "object" || Array.isArray(l)) errs.push("listen must be a mapping with token");
    else {
      if (typeof l.token !== "string" || l.token.length < 16) errs.push('listen.token must be a string of at least 16 characters (e.g. token: "${LISTEN_TOKEN}", generate one with: openssl rand -hex 32)');
      if (l.keep !== undefined && (!Number.isInteger(l.keep) || l.keep < 10 || l.keep > 1000)) errs.push("listen.keep must be a whole number from 10 to 1000");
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

  const derivedNames = new Set(isMapping(cfg.derived) ? Object.keys(cfg.derived) : []);
  if (cfg.derived !== undefined) checkDerived(cfg, knx, (m) => errs.push(m));
  if (cfg.snapshots !== undefined) {
    const sn = cfg.snapshots as unknown;
    if (!isMapping(sn) || !Object.keys(sn).length) errs.push('snapshots must be a mapping of names to { url }, like { door: { url: "http://frigate:5000/api/door/latest.jpg" } }');
    else
      for (const [name, s] of Object.entries(sn)) {
        const at = `snapshots.${name}`;
        if (!isMapping(s)) {
          errs.push(`${at} must be a mapping like { url: "http://camera/snapshot.jpg" }`);
          continue;
        }
        for (const k of Object.keys(s)) if (!["url", "headers", "timeout"].includes(k)) errs.push(`${at}: unknown field "${k}" (url, headers, timeout)`);
        if (typeof s.url !== "string" || !/^https?:\/\/[^\s/]+/i.test(s.url)) errs.push(`${at}: url must start with http:// or https:// (a URL that answers with a jpeg/png picture; {{placeholders}} of the trigger work)`);
        if (s.headers !== undefined && !isMapping(s.headers)) errs.push(`${at}: headers must be a mapping`);
        if (s.timeout !== undefined && !parseDuration(s.timeout as string)) errs.push(`${at}: timeout must be a duration like "10s"`);
      }
  }
  if (cfg.tariffs !== undefined) {
    if (!isMapping(cfg.tariffs) || !Object.keys(cfg.tariffs).length) errs.push('tariffs must be a mapping of names to windows, like { peak: { between: ["07:00", "20:00"], days: [mon, tue, wed, thu, fri] } }');
    else
      for (const [name, v] of Object.entries(cfg.tariffs)) {
        const list: unknown[] = Array.isArray(v) ? v : [v];
        if (!list.length) errs.push(`tariffs.${name}: needs at least one window`);
        list.forEach((w, i) => {
          const at = `tariffs.${name}${Array.isArray(v) ? `[${i}]` : ""}`;
          if (!isMapping(w)) return void errs.push(`${at} must be a mapping like { between: ["07:00", "20:00"], days: [mon, fri] }`);
          for (const k of Object.keys(w)) if (!["between", "days", "months"].includes(k)) errs.push(`${at}: unknown field "${k}" (between, days, months)`);
          const tw = w as TariffWindow;
          if (tw.between !== undefined) {
            if (!(Array.isArray(tw.between) && tw.between.length === 2)) errs.push(`${at}: between needs exactly two times`);
            else
              for (const t of tw.between) {
                const e = checkTimeSpec(t, !!cfg.location);
                if (e) errs.push(`${at}: between ${e}`);
              }
          }
          if (tw.days !== undefined && !(Array.isArray(tw.days) && tw.days.length && tw.days.every((d) => (["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as string[]).includes(d)))) errs.push(`${at}: days must be a list of sun..sat`);
          if (tw.months !== undefined) {
            if (!Array.isArray(tw.months) || !tw.months.length) errs.push(`${at}: months must be a list like [dec, jan] or [nov..mar]`);
            else for (const m of tw.months) if (!parseMonths(m)) errs.push(`${at}: months: "${m}" is not a month (jan..dec) or a range like nov..mar`);
          }
        });
      }
  }

  if (cfg.prices !== undefined) {
    const p = cfg.prices;
    if (!p || !PRICE_SOURCES.includes(p.source)) errs.push(`prices.source must be one of: ${PRICE_SOURCES.join(", ")}`);
    else {
      if (p.source === "energy-charts" && !(typeof p.zone === "string" && /^[A-Z0-9-]+$/i.test(p.zone)))
        errs.push('prices.zone is required for energy-charts: a bidding zone like "DE-LU", "AT", "FR", "NL", "BE", "CH", "DK1"');
      if (p.source === "awattar" && p.zone !== undefined && !["de", "at"].includes(String(p.zone).toLowerCase())) errs.push("prices.zone for awattar must be de or at");
      if (p.source === "tibber" && !(typeof p.token === "string" && p.token.trim())) errs.push('prices.token is required for tibber: token: "${TIBBER_TOKEN}"');
      if (p.source === "nordpool" && !(typeof p.zone === "string" && /^[A-Z0-9-]+$/i.test(p.zone)))
        errs.push('prices.zone is required for nordpool: a delivery area like "SE3", "NO1", "DK1", "FI", "EE", "DE-LU"');
      if (p.currency !== undefined && !(p.source === "nordpool" && typeof p.currency === "string" && /^[A-Z]{3}$/.test(p.currency)))
        errs.push('prices.currency only works with nordpool and is a code like "EUR", "SEK", "NOK", "DKK"');
      if (p.source === "octopus" && !(typeof p.zone === "string" && /^[A-HJ-NP-P]$/i.test(p.zone)))
        errs.push('prices.zone is required for octopus: your region letter, A-P without I and O (C = London; see the Octopus Agile page)');
      if (p.product !== undefined && !(p.source === "octopus" && typeof p.product === "string" && /^[A-Z0-9-]+$/i.test(p.product)))
        errs.push('prices.product only works with octopus and is a product code like "AGILE-24-10-01"');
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
  if (cfg.persist !== undefined) {
    const p = cfg.persist as unknown;
    if (!isMap(p)) errs.push("persist must be a mapping like { paused: false, maxAge: 7d } ({} for the defaults)");
    else {
      for (const k of Object.keys(p)) if (k !== "paused" && k !== "maxAge") errs.push(`persist has an unknown field "${k}" (paused, maxAge)`);
      if (p.paused !== undefined && typeof p.paused !== "boolean") errs.push("persist.paused must be true or false");
      if (p.maxAge !== undefined && !((parseDuration(p.maxAge as string) ?? 0) >= 60_000)) errs.push('persist.maxAge must be a duration of at least 1m, like "7d"');
    }
  }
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
          if (t.quiet !== undefined) checkQuiet(t.quiet, !!cfg.location, (m) => errs.push(`${where}.quiet: ${m}`));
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
      if (!r || !isPollTrigger(r.when)) err(`poll: "${name}" must be the name of a rule with an http, modbus, snmp or p1 trigger`);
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

  const maintenanceNames = new Set<string>();
  if (cfg.maintenance !== undefined) {
    if (!isMap(cfg.maintenance) || !Object.keys(cfg.maintenance).length)
      errs.push("maintenance needs at least one item, like { filter: { ga: Ventilation fan, runtime: 500h } }");
    else {
      if (!knx) errs.push(`maintenance: ${needsKnx("a maintenance counter")}`);
      for (const [id, m] of Object.entries(cfg.maintenance)) {
        maintenanceNames.add(id);
        const where = `maintenance.${id}`;
        if (!/^[\w-]+$/.test(id)) errs.push(`${where}: the id may only use letters, digits, _ and -`);
        if (!isMap(m)) {
          errs.push(`${where} must be a mapping like { ga: Ventilation fan, runtime: 500h }`);
          continue;
        }
        if (typeof m.ga !== "string" || !GROUP_ADDR.test(m.ga)) errs.push(`${where}.ga must be a group address (or its name)`);
        else if (!cfg.groupAddresses?.[m.ga]) errs.push(`${where}: ${m.ga} must be listed in groupAddresses (its DPT decodes the value)`);
        if (m.interface !== undefined && !names.has(m.interface)) errs.push(`${where}: unknown interface "${m.interface}"`);
        if (m.name !== undefined && !(typeof m.name === "string" && m.name.trim())) errs.push(`${where}.name must be text`);
        if (m.above !== undefined && !(typeof m.above === "number" && Number.isFinite(m.above))) errs.push(`${where}.above must be a number`);
        if (m.runtime === undefined && m.cycles === undefined) errs.push(`${where}: give runtime (like "500h"), cycles (like 200) or both`);
        if (m.runtime !== undefined && !(((typeof m.runtime === "string" ? parseDuration(m.runtime) : null) ?? 0) >= 60_000)) errs.push(`${where}.runtime must be a duration of at least 1m, like "500h"`);
        if (m.cycles !== undefined && !(Number.isInteger(m.cycles) && m.cycles >= 1)) errs.push(`${where}.cycles must be a whole number from 1`);
        if (m.remind !== undefined && !(((typeof m.remind === "string" ? parseDuration(m.remind) : null) ?? 0) >= 3_600_000)) errs.push(`${where}.remind must be a duration of at least 1h, like "7d"`);
      }
    }
  }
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
    if (!knx && (a.action === "write" || a.action === "read" || a.action === "fade")) errs.push(`${where}: ${needsKnx(`${a.action} action`)}`);
    if ((a.action === "write" || a.action === "read" || a.action === "fade") && a.interface && !names.has(a.interface))
      errs.push(`${where}: unknown interface "${a.interface}"`);
    if (a.action === "fade") checkFade(a, cfg, (m) => errs.push(`${where}: ${m}`));
    if (a.action === "serviced" && !maintenanceNames.has(a.item)) errs.push(`${where}: serviced: unknown maintenance item "${a.item}" (not in maintenance)`);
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
    if ((a.action === "notify" || a.action === "email") && a.attach !== undefined) {
      const names = isMapping(cfg.snapshots) ? Object.keys(cfg.snapshots) : [];
      if (!cfg.snapshots) errs.push(`${where}: ${a.action} attach needs the top-level "snapshots" config`);
      else if (typeof a.attach !== "string" || isPlaceholder(a.attach)) errs.push(`${where}: ${a.action} attach must be a name of snapshots (no placeholder), one of: ${names.join(", ")}`);
      else if (!names.includes(a.attach)) errs.push(`${where}: ${a.action} attach: unknown snapshot "${a.attach}" (snapshots has: ${names.join(", ")})`);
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
    if (a.action === "sound") checkSound(a, cfg, (m) => errs.push(`${where}: ${m}`));
    if (a.action === "tcp" || a.action === "udp") checkSocket(a, (m) => errs.push(`${where}: ${m}`));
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
    if (a.action === "escalate") {
      if (!Array.isArray(a.steps) || !a.steps.length) errs.push(`${where}: escalate needs "steps", a list like [{ after: 30s, then: [...] }, { after: 2m, then: [...] }]`);
      else {
        let prev = -1;
        a.steps.forEach((s, i) => {
          const at = `${where} escalate step ${i + 1}`;
          const d = isMapping(s) ? parseDuration(s.after) : null;
          if (!isMapping(s) || d === null) return void errs.push(`${at}: needs "after", a duration like "30s" or "10m" (0s: at once)`);
          if (d <= prev) errs.push(`${at}: "after" must be later than the step before it (steps run in rising order)`);
          prev = d;
          const known = Object.keys(s).filter((k) => k !== "after" && k !== "then");
          if (known.length) errs.push(`${at}: unknown field "${known[0]}" (after, then)`);
          if (!Array.isArray(s.then) || !s.then.length) errs.push(`${at}: needs "then", a list of actions`);
          else for (const x of s.then) checkAction(x, `${at}`);
        });
      }
      if (a.while !== undefined) {
        if (!isMapping(a.while)) errs.push(`${where}: escalate while must be a mapping of conditions, like { state: [{ ga: 2/3/1, value: true }] }`);
        else {
          for (const c of conditionBlocks(a.while)) if (c.seen !== undefined) errs.push(`${where}: escalate while can't use "seen" (it needs a watch from the rule start): use state or variable instead`);
          checkIf(a.while, `${where} escalate while`);
        }
      }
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
    if (cond.derived !== undefined) {
      if (!cfg.derived) errs.push(`${where}: if.derived needs the top-level "derived" config`);
      else if (!Array.isArray(cond.derived) || !cond.derived.length) errs.push(`${where}: if.derived must be a list like [{ name: net_power, above: 500 }]`);
      else
        cond.derived.forEach((d, i) => {
          const at = `${where}: if.derived[${i}]`;
          if (!isMapping(d)) return void errs.push(`${at} must be a mapping`);
          if (!derivedNames.has(d.name)) errs.push(`${at}: unknown derived value "${String(d.name)}" (derived has: ${[...derivedNames].join(", ")})`);
          if (d.value === undefined && d.above === undefined && d.below === undefined) errs.push(`${at}: needs value, above or below`);
          checkMatch(d, at, (m) => errs.push(m));
        });
    }
    if (cond.compare !== undefined) {
      if (!Array.isArray(cond.compare) || !cond.compare.length) errs.push(`${where}: if.compare must be a list like [{ expr: "inside - outside", inputs: { inside: 2/1/1, outside: { weather: temperature } }, above: 1 }]`);
      else
        cond.compare.forEach((c, i) => {
          const at = `${where}: if.compare[${i}]`;
          checkDerivedDef(cfg, knx, at, c, [...derivedNames], undefined, (m) => errs.push(m), ["value", "above", "below"]);
          if (isMapping(c)) {
            if (c.value === undefined && c.above === undefined && c.below === undefined) errs.push(`${at}: needs value, above or below`);
            checkMatch(c, at, (m) => errs.push(m));
          }
        });
    }
    if (cond.climate !== undefined) {
      if (!Array.isArray(cond.climate) || !cond.climate.length) errs.push(`${where}: if.climate must be a list like [{ temperature: 2/1/1, humidity: 2/1/2, field: dewPoint, above: 14 }]`);
      else
        cond.climate.forEach((q, i) => {
          const at = `${where}: if.climate[${i}]`;
          if (!isMapping(q)) return void errs.push(`${at} must be a mapping`);
          if (!knx) errs.push(`${at}: ${needsKnx("a climate condition")}`);
          for (const k of ["temperature", "humidity", "surface"] as const) {
            const ga = q[k];
            if (ga === undefined) {
              if (k !== "surface") errs.push(`${at}: needs "${k}", a group address`);
              continue;
            }
            if (typeof ga !== "string" || !GROUP_ADDR.test(ga)) errs.push(`${at}: ${k} "${ga}" is not a group address`);
            else if (!cfg.groupAddresses?.[ga]) errs.push(`${at}: ${ga} must be listed in groupAddresses (its DPT decodes the value)`);
          }
          if (q.interface && !names.has(q.interface)) errs.push(`${at}: unknown interface "${q.interface}"`);
          const f = q.field ?? "dewPoint";
          if (!(CLIMATE_FIELDS as readonly string[]).includes(f)) errs.push(`${at}: field must be one of: ${CLIMATE_FIELDS.join(", ")}`);
          if (f === "moldRisk" && q.surface === undefined) errs.push(`${at}: moldRisk needs "surface", the group address of the coldest wall's temperature`);
          if (f !== "moldRisk" && q.surface !== undefined) errs.push(`${at}: surface only works with field: moldRisk`);
          if (f === "airing" && !cfg.weather) errs.push(`${at}: airing needs the top-level "weather" config (the outdoor air)`);
          if (q.value === undefined && q.above === undefined && q.below === undefined) errs.push(`${at}: needs value, above or below`);
          checkMatch(q, at, (m) => errs.push(m));
        });
    }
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
      if (!c || (c.below === undefined && c.above === undefined && c.cheapest === undefined && c.expensive === undefined))
        errs.push(`${where}: if.price needs below, above, cheapest or expensive, like { below: 0.15 } or { cheapest: 30 }`);
      else {
        checkMatch(c, "if.price", (m) => errs.push(`${where}: ${m}`));
        for (const k of ["cheapest", "expensive"] as const)
          if (c[k] !== undefined && !(typeof c[k] === "number" && c[k]! > 0 && c[k]! <= 100)) errs.push(`${where}: if.price ${k} must be a share in % (above 0, up to 100), like 30`);
        if (c.cheapest !== undefined && c.expensive !== undefined) errs.push(`${where}: if.price takes cheapest or expensive, not both`);
        if (c.of !== undefined) {
          const d = parseDuration(c.of);
          if (c.cheapest === undefined && c.expensive === undefined) errs.push(`${where}: if.price "of" only works with cheapest/expensive`);
          if (!(d !== null && d >= 3_600_000 && d <= 48 * 3_600_000)) errs.push(`${where}: if.price of must be a duration from 1h to 48h, like "24h"`);
        }
      }
    }
    if (cond.tariff !== undefined) {
      const names = Array.isArray(cond.tariff) ? cond.tariff : [cond.tariff];
      if (!cfg.tariffs) errs.push(`${where}: if.tariff needs the top-level "tariffs" config`);
      else if (!names.length || !names.every((n) => typeof n === "string")) errs.push(`${where}: if.tariff must be a tariff name or a list of them`);
      else for (const n of names) if (!isMapping(cfg.tariffs) || !(n in cfg.tariffs)) errs.push(`${where}: if.tariff: unknown tariff "${n}" (tariffs has: ${Object.keys(cfg.tariffs).join(", ") || "none"})`);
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
    if (r.when?.type === "telegram" && r.when.gas !== undefined) {
      if (r.when.ga !== undefined) errs.push(`${where}: give ga or gas, not both`);
      if (!Array.isArray(r.when.gas) || r.when.gas.length < 2 || !r.when.gas.every((g) => typeof g === "string" && GROUP_ADDR.test(g))) errs.push(`${where}: gas must be a list of at least two group addresses`);
    }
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
    if (r.when?.type === "derived") {
      const w = r.when;
      if (!cfg.derived) errs.push(`${where}: derived trigger needs the top-level "derived" config`);
      else if (!derivedNames.has(w.derived)) errs.push(`${where}: unknown derived value "${String(w.derived)}" (derived has: ${[...derivedNames].join(", ")})`);
      checkMatch(w, "derived", (m) => errs.push(`${where}: ${m}`));
    }
    if (r.when?.type === "snmp") {
      const w = r.when;
      if (typeof w.host !== "string" || !w.host.trim() || /\s|\/\//.test(w.host)) errs.push(`${where}: snmp needs "host", an IP or name with an optional :port, like 192.168.1.30`);
      if (typeof w.oid !== "string" || !/^\.?\d+(\.\d+)+$/.test(w.oid)) errs.push(`${where}: snmp needs "oid", numeric like "1.3.6.1.2.1.1.3.0" (translate names with snmptranslate)`);
      if (w.community !== undefined && (typeof w.community !== "string" || !w.community)) errs.push(`${where}: snmp community must be text (default "public")`);
      if (w.version !== undefined && w.version !== "1" && w.version !== "2c") errs.push(`${where}: snmp version must be "1" or "2c" (SNMPv3 isn't supported); quote it`);
      if (w.timeout !== undefined && !parseDuration(w.timeout)) errs.push(`${where}: snmp timeout must be a duration like "5s"`);
      if (w.scale !== undefined && !(typeof w.scale === "number" && Number.isFinite(w.scale) && w.scale !== 0)) errs.push(`${where}: snmp scale must be a number other than 0, like 0.1`);
      checkMatch(w, "snmp", (m) => errs.push(`${where}: ${m}`));
    }
    if (r.when?.type === "p1") {
      const w = r.when;
      if (typeof w.host !== "string" || !w.host.trim() || /\s|\/\//.test(w.host) || !splitHostPort(/:\d+$/.test(w.host) ? w.host : `${w.host}:23`))
        errs.push(`${where}: p1 needs "host", the P1 reader's IP or name with an optional :port (default 23)`);
      if (typeof w.field !== "string" || !obisOf(w.field)) errs.push(`${where}: p1 needs "field": ${Object.keys(P1_FIELDS).join(", ")} or an OBIS code like "1-0:1.7.0"`);
      if (w.timeout !== undefined && !parseDuration(w.timeout)) errs.push(`${where}: p1 timeout must be a duration like "15s"`);
      if (w.scale !== undefined && !(typeof w.scale === "number" && Number.isFinite(w.scale) && w.scale !== 0)) errs.push(`${where}: p1 scale must be a number other than 0, like 1000`);
      checkMatch(w, "p1", (m) => errs.push(`${where}: ${m}`));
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
    if (r.when?.type === "maintenance") {
      if (!cfg.maintenance) errs.push(`${where}: maintenance trigger needs the top-level "maintenance" config`);
      else if (r.when.item !== undefined && !maintenanceNames.has(r.when.item)) errs.push(`${where}: unknown maintenance item "${r.when.item}" (not in maintenance)`);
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
      else {
        if (r.when.value !== undefined) checkVarValue(r.when.name, r.when.value, where);
        if (r.when.from !== undefined) {
          checkVarValue(r.when.name, r.when.from, where);
          if (r.when.from === r.when.value) errs.push(`${where}: from and value are the same: that is never a change`);
        }
      }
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
    if (r.when?.type === "network") {
      const w = r.when;
      const routers = cfg.presence?.routers;
      if (!isMapping(routers) || !Object.keys(routers).length) errs.push(`${where}: network trigger needs routers in presence.routers`);
      else if (w.router !== undefined && !(w.router in routers)) errs.push(`${where}: unknown router "${w.router}" (presence.routers has: ${Object.keys(routers).join(", ")})`);
      if (w.event !== undefined && w.event !== "new") errs.push(`${where}: network event must be new`);
      if (w.ignore !== undefined && !(Array.isArray(w.ignore) && w.ignore.every((m) => typeof m === "string" && /^[0-9a-f]{2}([:-]?[0-9a-f]{2}){2,5}$/i.test(m.trim())))) errs.push(`${where}: network ignore must be a list of MAC addresses or their first bytes, like ["a4:cf:12", "b8:27:eb:11:22:33"]`);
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
    if (r.maxFires !== undefined) {
      const m = r.maxFires;
      if (!isMapping(m)) errs.push(`${where}: maxFires must be a mapping like { count: 20, per: 1h }`);
      else {
        for (const k of Object.keys(m)) if (!["count", "per", "notify"].includes(k)) errs.push(`${where}: maxFires has an unknown field "${k}" (count, per, notify)`);
        if (!(Number.isInteger(m.count) && m.count >= 1 && m.count <= 100000)) errs.push(`${where}: maxFires count must be a whole number of runs, like 20`);
        if (!((parseDuration(m.per) ?? 0) >= 1000)) errs.push(`${where}: maxFires per must be a duration of at least 1s, like "1h"`);
        if (m.notify !== undefined) {
          const to = Array.isArray(m.notify) ? m.notify : [m.notify];
          const targets = isMapping(cfg.notify?.targets) ? Object.keys(cfg.notify!.targets!) : [];
          if (!cfg.notify) errs.push(`${where}: maxFires notify needs the top-level "notify" config`);
          else if (!to.length || !to.every((n) => typeof n === "string" && targets.includes(n))) errs.push(`${where}: maxFires notify must name targets of notify.targets (${targets.join(", ") || "none"})`);
        }
      }
    }
    if (r.cooldown !== undefined && parseDuration(r.cooldown) === null)
      errs.push(`${where}: cooldown must look like "90s", "30m", "2h", "1h30m" or "1d"`);
    checkIf(r.if, where);
    for (const a of r.then ?? []) checkAction(a, where);
  }
  if (errs.length) throw new Error("Invalid config:\n  - " + errs.join("\n  - "));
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
