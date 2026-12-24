// Constants and single-field checks shared by the config-validate-*.ts files.
import { existsSync } from "node:fs";
import { checkTimeSpec } from "../operators/sun";
import { CIRCADIAN_DEFAULTS } from "../operators/circadian";
import { exprNames,FUNCTIONS,parseExpr } from "../operators/expr";
import { parseHex,splitHostPort,MAX_SEND } from "../operators/netsend";
import { FAMILIES,parsePoint,pointNames } from "../integrations/sunspec";
import { AIR_FIELDS,WEATHER_FIELDS } from "../feeds/weather";
import { SPACE_FIELDS } from "../feeds/space";
import { SEVERITIES } from "../feeds/warnings";
import { type Action,type Config,ENTITY_TYPES,type EntityConfig,type HueAction,type InterfaceConfig,type ModbusFormat,type ModbusKind,type ModbusSource,type ModbusTarget,NOTIFY_PRIORITIES,type NotifyTargetConfig,type OwnTracksZone,ROUTER_TYPES,type RouterConfig,type RouterType,type SayAction,type SpeakerConfig,type SpeechConfig,type Tracking,type ValueTrigger,type WeatherCondition,type WledAction,isRate,parseDuration,BUILTIN_SOUNDS,SOUND_FILE_TYPES,type SoundAction,type DerivedConfig } from "./config-types";

export const INDIVIDUAL_ADDR = /^(1[0-5]|\d)\.(1[0-5]|\d)\.(25[0-5]|2[0-4]\d|1\d\d|\d\d?)$/;
export const GROUP_ADDR = /^\d{1,2}\/\d{1,2}\/\d{1,3}$/;

/** 16-byte key as 32 hex chars or base64. */
export function isGroupKey(k: unknown): boolean {
  if (typeof k !== "string") return false;
  if (/^[0-9a-fA-F]{32}$/.test(k)) return true;
  return /^[A-Za-z0-9+/]+={0,2}$/.test(k) && Buffer.from(k, "base64").length === 16;
}

export function checkSecure(i: InterfaceConfig, err: (m: string) => void) {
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
export const NTFY_PRIORITIES = ["min", "low", "default", "high", "max", "urgent"];

/** A notify action with ack (escalation steps can't wait for one themselves). */
export const hasAck = (a: Action): boolean =>
  !!a && ((a.action === "notify" && a.ack !== undefined) || (a.action === "repeat" && Array.isArray(a.then) && a.then.some(hasAck)) || (a.action === "escalate" && Array.isArray(a.steps) && a.steps.some((s) => Array.isArray(s?.then) && s.then.some(hasAck))));

/** notify.targets.<name>.quiet */
export function checkQuiet(q: unknown, hasLocation: boolean, err: (m: string) => void) {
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

export function checkNotifyTarget(t: NotifyTargetConfig, err: (m: string) => void) {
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

export function checkCircadian(cfg: Config, err: (m: string) => void) {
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

export const isPlaceholder = (v: unknown) => typeof v === "string" && /\{\{.+\}\}/.test(v);

/** entities.* and mqtt.discovery */
export function checkEntities(cfg: Config, err: (m: string) => void) {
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
export function checkDerivedDef(cfg: Config, knx: boolean, at: string, raw: unknown, names: string[], self: string | undefined, err: (m: string) => void, extra: string[] = []): string[] {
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
export function checkDerived(cfg: Config, knx: boolean, err: (m: string) => void) {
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
export function checkSpeech(cfg: Config, err: (m: string) => void) {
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

export function checkSay(a: SayAction, cfg: Config, err: (m: string) => void) {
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

export function checkSocket(a: Extract<Action, { action: "tcp" | "udp" }>, err: (m: string) => void) {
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

export function checkSound(a: SoundAction, cfg: Config, err: (m: string) => void) {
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
export function checkFade(a: Extract<Action, { action: "fade" }>, cfg: Config, err: (m: string) => void) {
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

export function checkWled(a: WledAction, err: (m: string) => void) {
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

export function checkHue(a: HueAction, err: (m: string) => void) {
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

export const MODBUS_KINDS: ModbusKind[] = ["holding", "input", "coil", "discrete"];
export const MODBUS_FORMATS: ModbusFormat[] = ["uint16", "int16", "uint32", "int32", "float32", "bool"];

export function checkModbus(m: ModbusTarget, write: boolean, err: (m: string) => void) {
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
export function checkMatch(t: { above?: unknown; below?: unknown }, what: string, err: (m: string) => void) {
  if (t.above !== undefined && typeof t.above !== "number") err(`${what} above must be a number`);
  if (t.below !== undefined && typeof t.below !== "number") err(`${what} below must be a number`);
}

/** A modbus read source: register fields, or sunspec without them. */
export function checkModbusSource(w: ModbusSource, err: (m: string) => void) {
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

export function checkIncrease(i: unknown, err: (m: string) => void) {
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

export function checkRate(t: Pick<Tracking, "rise" | "drop" | "within">, err: (m: string) => void) {
  for (const k of ["rise", "drop"] as const) if (t[k] !== undefined && !rateAmount(t[k])) err(`${k} must be a number > 0 (e.g. 2) or a percentage (e.g. "3%")`);
  if (!((parseDuration(t.within ?? "") ?? 0) >= 1000)) err('rise/drop need "within", a duration like "5m"');
}

export function checkTracking(t: ValueTrigger, names: Set<string>, err: (m: string) => void) {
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
export function checkWeatherField(f: unknown, cfg: Config, err: (m: string) => void, kind: "weather" | "space" = "weather") {
  if (kind === "space") {
    if (typeof f !== "string" || !SPACE_FIELDS.includes(f)) err(`unknown space field "${f}"; fields: ${SPACE_FIELDS.join(", ")}`);
    return;
  }
  if (typeof f !== "string" || !WEATHER_FIELDS.includes(f)) return err(`unknown weather field "${f}"; fields: ${WEATHER_FIELDS.join(", ")}`);
  if (f.endsWith(".pv") && !cfg.weather?.pv) err(`weather field ${f} needs weather.pv: { kwp: <your peak power> }`);
  if (AIR_FIELDS.includes(f) && !cfg.weather?.air) err(`weather field ${f} needs weather.air: true`);
}

/** if.weather / if.space lists. */
export function checkValueList(list: unknown, kind: "weather" | "space", cfg: Config, where: string, errs: string[]) {
  if (!cfg[kind]) errs.push(`${where}: if.${kind} needs the top-level "${kind}" config`);
  if (!Array.isArray(list)) return errs.push(`${where}: if.${kind} must be a list like [{ field: ${kind === "space" ? "kp" : "gusts"}, ${kind === "space" ? "above: 5" : "below: 40"} }]`);
  for (const c of list as WeatherCondition[]) {
    checkWeatherField(c?.field, cfg, (m) => errs.push(`${where}: if.${kind}: ${m}`), kind);
    if (c && c.value === undefined && c.above === undefined && c.below === undefined) errs.push(`${where}: if.${kind} ${c.field} needs value, above or below`);
    if (c) checkMatch(c, `if.${kind} ${c.field}`, (m) => errs.push(`${where}: ${m}`));
  }
}

/** Sun position spec (trigger and if.sun). */
export function checkSun(s: { azimuth?: unknown; elevation?: { above?: unknown; below?: unknown } } | undefined, err: (m: string) => void) {
  if (!s || (s.azimuth === undefined && s.elevation === undefined)) return err("sun needs azimuth and/or elevation, like { azimuth: [90, 200], elevation: { above: 10 } }");
  if (s.azimuth !== undefined && !(Array.isArray(s.azimuth) && s.azimuth.length === 2 && s.azimuth.every((x) => typeof x === "number" && x >= 0 && x <= 360)))
    err("sun azimuth must be [from, to] in compass degrees 0-360 (clockwise, may wrap north like [300, 30])");
  if (s.elevation !== undefined) {
    const e = s.elevation;
    if (!e || typeof e !== "object" || (e.above === undefined && e.below === undefined)) err("sun elevation needs above and/or below (degrees), like { above: 10 }");
    else for (const k of ["above", "below"] as const) if (e[k] !== undefined && !(typeof e[k] === "number" && (e[k] as number) >= -90 && (e[k] as number) <= 90)) err(`sun elevation.${k} must be degrees -90..90`);
  }
}

export const WARNING_SOURCES = ["nws", "dwd", "nina", "meteoalarm"];

/** Warning filter (trigger and if.warning). */
export function checkWarningFilter(w: { severity?: unknown; match?: unknown; source?: unknown }, cfg: Config, err: (m: string) => void) {
  if (w.severity !== undefined && !(SEVERITIES as readonly string[]).includes(w.severity as string)) err(`warning severity must be one of: ${SEVERITIES.join(", ")}`);
  if (w.match !== undefined && !(typeof w.match === "string" && w.match.trim())) err('warning match must be text, like "thunderstorm"');
  if (w.source !== undefined && !cfg.warnings?.sources?.some((s) => s.source === w.source)) err(`warning source "${w.source}" is not in warnings.sources`);
}

export const PRICE_SOURCES = ["energy-charts", "awattar", "tibber", "nordpool", "octopus"];

export const ROUTER_NEEDS: Record<RouterType, string> = {
  fritzbox: "password, and user (a FRITZ!Box user; every FRITZ!OS since 7.25 has one)",
  glinet: "password (of the web admin, user root)",
  unifi: "apiKey (UniFi Network Integrations) or user and password",
  openwrt: "password (of a LuCI user, root by default)",
  pfsense: "apiKey (pfREST package)",
  opnsense: "apiKey and apiSecret",
};

/** One entry of presence.routers. */
export function checkRouter(where: string, r: RouterConfig | undefined, awayAfter: number | null, err: (m: string) => void) {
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
export function checkOwnTracks(cfg: Config, people: Set<string>, err: (m: string) => void) {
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
export function checkNumbers(v: unknown): boolean {
  const list = Array.isArray(v) ? v : [v];
  return list.length > 0 && list.every((n) => typeof n === "string" && (n === "anonymous" || /^\+?[0-9#*][0-9 ()/#-]*\*?$/.test(n.trim())));
}

export const isMapping = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const isUrl = (v: unknown) => typeof v === "string" && /^https?:\/\/[^\s/]+/.test(v);
export const scalar = (v: unknown) => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
