// ONVIF events from IP cameras, NVRs and door intercoms (top-level `onvif`): a PullPoint subscription per device,
// long-polled with PullMessages, renewed every minute. The camera never connects back to us, so it works without
// host networking and without HTTPS on our side. Hand-written SOAP (no XML lib): WS-UsernameToken digest with the
// device's clock (GetSystemDateAndTime first), HTTP Digest as fallback on a 401.
// Events become edges per topic + source: a state item (IsMotion, State, LogicalState, ...) going true = start,
// false = end; events without one (line crossed, counters) are a start each time. The state the device reports
// when the subscription starts (PropertyOperation "Initialized") is the baseline after the first connect.

import { createHash, randomBytes } from "node:crypto";
import type { OnvifConfig, OnvifDetect } from "../core/config";
import type { OnvifEvent } from "../core/events";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

export interface OnvifMessage {
  topic: string; // namespace prefixes removed: "RuleEngine/CellMotionDetector/Motion"
  operation: string; // Initialized | Changed | Deleted (Changed when the device leaves it out)
  time?: string; // UtcTime of the message
  source: Record<string, string>; // VideoSourceConfigurationToken, Source, InputToken, ...
  data: Record<string, string>; // IsMotion, State, LogicalState, ...
}

/** Friendly names for common topics (Reolink, Hikvision, Dahua, Axis, Akuvox and the ONVIF profile topics). */
export const DETECTS: Record<Exclude<OnvifDetect, "any">, RegExp> = {
  motion: /motion|vmd/i,
  person: /people|person|human|pedestrian/i,
  vehicle: /vehicle/i,
  animal: /dogcat|animal|\bpet/i,
  face: /face/i,
  package: /package|parcel/i,
  visitor: /visitor|doorbell|callbutton/i,
  line: /linedetector|linecross|crossed/i,
  intrusion: /fielddetector|intrusion|objectsinside/i,
  tamper: /tamper|globalscenechange/i,
  input: /digitalinput/i,
};

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s: string) => s.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => ENTITIES[e]!);
const escape = (s: string) => s.replace(/[<>&"']/g, (c) => `&${Object.entries(ENTITIES).find(([, v]) => v === c)![0]};`);

/** Inner XML of the first element with this local name (any prefix; the closing tag has the same prefix). */
export function inner(xml: string, local: string): string | undefined {
  return new RegExp(`<((?:[\\w.-]+:)?)${local}(?:\\s[^>]*)?>([\\s\\S]*?)</\\1${local}\\s*>`).exec(xml)?.[2];
}

/** All attributes of a start tag as name -> value (prefixes removed). */
function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]!.replace(/^[\w.-]+:/, "")] = decode(m[2] ?? m[3] ?? "");
  return out;
}

function simpleItems(xml: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of (xml ?? "").matchAll(/<(?:[\w.-]+:)?SimpleItem\b([^>]*?)\/?>/g)) {
    const a = attrs(m[1]!);
    if (a.Name !== undefined) out[a.Name] = a.Value ?? "";
  }
  return out;
}

/** "tns1:RuleEngine/tnsaxis:VMD3/vmd3_video_1" -> "RuleEngine/VMD3/vmd3_video_1". */
export const cleanTopic = (t: string) =>
  decode(t)
    .trim()
    .split("/")
    .map((p) => p.replace(/^[\w.-]+:/, ""))
    .join("/");

/** Notification messages of a PullMessages response (or a Notify body). */
export function parseNotifications(xml: string): OnvifMessage[] {
  const out: OnvifMessage[] = [];
  for (const m of xml.matchAll(/<((?:[\w.-]+:)?)NotificationMessage\b[^>]*>([\s\S]*?)<\/\1NotificationMessage\s*>/g)) {
    const block = m[2]!;
    const topic = cleanTopic(inner(block, "Topic") ?? "");
    // the payload is <wsnt:Message><tt:Message UtcTime=".." PropertyOperation=".."> with Source and Data inside
    const head = /<(?:[\w.-]+:)?Message\b([^>]*\bUtcTime[^>]*)>/.exec(block)?.[1] ?? /<(?:[\w.-]+:)?Message\b([^>]*\bPropertyOperation[^>]*)>/.exec(block)?.[1] ?? "";
    const a = attrs(head);
    out.push({ topic, operation: a.PropertyOperation ?? "Changed", ...(a.UtcTime && { time: a.UtcTime }), source: simpleItems(inner(block, "Source")), data: simpleItems(inner(block, "Data")) });
  }
  return out;
}

const STATE_NAMES = ["IsMotion", "State", "LogicalState", "IsInside", "IsTamper", "Active", "Value"];

/** The boolean state of a message (IsMotion, State, ...), or undefined for a stateless event. */
export function messageState(data: Record<string, string>): boolean | undefined {
  const asBool = (v: string | undefined) => (v === undefined ? undefined : /^(true|1)$/i.test(v.trim()) ? true : /^(false|0)$/i.test(v.trim()) ? false : undefined);
  for (const n of STATE_NAMES) {
    const b = asBool(data[n]);
    if (b !== undefined) return b;
  }
  for (const v of Object.values(data)) {
    const b = asBool(v);
    if (b !== undefined) return b;
  }
  return undefined;
}

/** Does an event match a trigger's detect/topic/source filters? */
export function onvifMatches(ev: Pick<OnvifEvent, "topic" | "source">, t: { detect?: string; topic?: string; source?: string }): boolean {
  if (t.detect && t.detect !== "any" && !DETECTS[t.detect as keyof typeof DETECTS]?.test(ev.topic)) return false;
  if (t.topic && !ev.topic.toLowerCase().includes(t.topic.toLowerCase())) return false;
  if (t.source !== undefined && !Object.values(ev.source).includes(String(t.source))) return false;
  return true;
}

/** UTC time of a GetSystemDateAndTime response, epoch ms (undefined when the device leaves it out). */
export function deviceTime(xml: string): number | undefined {
  const utc = inner(xml, "UTCDateTime");
  if (!utc) return undefined;
  const n = (block: string | undefined, tag: string) => Number(inner(block ?? "", tag));
  const d = inner(utc, "Date");
  const t = inner(utc, "Time");
  const ms = Date.UTC(n(d, "Year"), n(d, "Month") - 1, n(d, "Day"), n(t, "Hour"), n(t, "Minute"), n(t, "Second"));
  return Number.isFinite(ms) ? ms : undefined;
}

/** WS-Security UsernameToken with PasswordDigest = base64(sha1(nonce + created + password)). */
export function usernameToken(user: string, password: string, now: Date, nonce = randomBytes(16)): string {
  const created = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  const digest = createHash("sha1").update(Buffer.concat([nonce, Buffer.from(created + password, "utf8")])).digest("base64");
  return (
    '<wsse:Security s:mustUnderstand="1" xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">' +
    `<wsse:UsernameToken><wsse:Username>${escape(user)}</wsse:Username>` +
    `<wsse:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</wsse:Password>` +
    `<wsse:Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonce.toString("base64")}</wsse:Nonce>` +
    `<wsu:Created>${created}</wsu:Created></wsse:UsernameToken></wsse:Security>`
  );
}

/** Authorization header for an HTTP Digest challenge (MD5 or SHA-256, qop auth or none). */
export function digestAuth(challenge: string, user: string, password: string, method: string, uri: string, cnonce = randomBytes(8).toString("hex")): string | undefined {
  if (!/^\s*Digest\s/i.test(challenge)) return undefined;
  const p: Record<string, string> = {};
  for (const m of challenge.matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)) p[m[1]!.toLowerCase()] = m[2] ?? m[3]!;
  const alg = (p.algorithm ?? "MD5").toUpperCase();
  if (alg !== "MD5" && alg !== "SHA-256") return undefined;
  const h = (s: string) => createHash(alg === "MD5" ? "md5" : "sha256").update(s).digest("hex");
  const ha1 = h(`${user}:${p.realm ?? ""}:${password}`);
  const ha2 = h(`${method}:${uri}`);
  const qop = p.qop?.split(",").map((q) => q.trim()).includes("auth") ? "auth" : undefined;
  const nc = "00000001";
  const response = qop ? h(`${ha1}:${p.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : h(`${ha1}:${p.nonce}:${ha2}`);
  return (
    `Digest username="${user}", realm="${p.realm ?? ""}", nonce="${p.nonce ?? ""}", uri="${uri}", algorithm=${alg}, response="${response}"` +
    (qop ? `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"` : "") +
    (p.opaque !== undefined ? `, opaque="${p.opaque}"` : "")
  );
}

export interface OnvifIO {
  post(url: string, body: string, headers: Record<string, string>, signal: AbortSignal): Promise<{ status: number; text: string; challenge?: string }>;
}

const defaultIO: OnvifIO = {
  async post(url, body, headers, signal) {
    const res = await fetch(url, { method: "POST", body, headers, signal });
    return { status: res.status, text: await res.text(), challenge: res.headers.get("www-authenticate") ?? undefined };
  },
};

const NS = {
  device: "http://www.onvif.org/ver10/device/wsdl",
  events: "http://www.onvif.org/ver10/events/wsdl",
  wsn: "http://docs.oasis-open.org/wsn/b-2",
};
const ACTION = {
  time: `${NS.device}/GetSystemDateAndTime`,
  caps: `${NS.device}/GetCapabilities`,
  subscribe: `${NS.events}/EventPortType/CreatePullPointSubscriptionRequest`,
  pull: `${NS.events}/PullPointSubscription/PullMessagesRequest`,
  renew: "http://docs.oasis-open.org/wsn/bw-2/SubscriptionManager/RenewRequest",
  unsubscribe: "http://docs.oasis-open.org/wsn/bw-2/SubscriptionManager/UnsubscribeRequest",
};

export interface OnvifOptions {
  pullSeconds?: number; // PullMessages timeout, default 20
  renewMs?: number; // default 60 s (subscriptions last 120 s)
  retryMs?: number; // first wait after a failure, doubles up to 60 s; default 5 s
}

interface Session {
  address: string; // subscription manager URL
  refParams: string; // ReferenceParameters to echo as headers (some devices identify the subscription by them)
  renewAt: number;
}

/** One device: connect, subscribe, pull, renew; reconnect with backoff on any failure. */
class OnvifDevice {
  connected = false;
  error?: string;
  lastEvent?: string;
  /** Recently seen topics with their source and data: what to put in a trigger's topic / source. */
  readonly topics = new Map<string, { source: Record<string, string>; data: Record<string, string>; at: string }>();
  private states = new Map<string, boolean>();
  private offset = 0; // device clock - our clock, ms
  private digest?: string; // last HTTP Digest challenge: reused once the device asked for it
  private abort = new AbortController();
  private sub?: Session;
  private renewOk = true; // some devices only extend the subscription through PullMessages
  private stopped = false;
  private known = false; // a subscription has delivered its initial state before: later "Initialized" values are compared

  constructor(
    readonly name: string,
    private cfg: OnvifConfig,
    private onEvent: (ev: OnvifEvent) => void,
    private io: OnvifIO,
    private opts: Required<OnvifOptions>,
  ) {}

  private base(): string {
    const host = this.cfg.host.includes(":") && !this.cfg.host.startsWith("[") ? `[${this.cfg.host}]` : this.cfg.host;
    return `http://${host}${this.cfg.port && this.cfg.port !== 80 ? `:${this.cfg.port}` : ""}`;
  }

  /** Devices often report their own idea of their address (an internal IP, port 80 behind a port forward): keep
   * path and query, use the configured host. */
  private local(url: string): string {
    try {
      const u = new URL(url);
      return this.base() + u.pathname + u.search;
    } catch {
      return this.base() + (url.startsWith("/") ? url : `/${url}`);
    }
  }

  private envelope(action: string, to: string, body: string, extraHeader = "", auth = true): string {
    const sec = auth && this.cfg.user ? usernameToken(this.cfg.user, this.cfg.password ?? "", new Date(Date.now() + this.offset)) : "";
    return (
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:a="http://www.w3.org/2005/08/addressing">' +
      `<s:Header><a:Action s:mustUnderstand="1">${action}</a:Action><a:MessageID>urn:uuid:${crypto.randomUUID()}</a:MessageID>` +
      `<a:To s:mustUnderstand="1">${escape(to)}</a:To>${extraHeader}${sec}</s:Header><s:Body>${body}</s:Body></s:Envelope>`
    );
  }

  private async call(url: string, action: string, body: string, opts: { extraHeader?: string; auth?: boolean; timeoutMs?: number } = {}): Promise<string> {
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(opts.timeoutMs ?? 10_000)]);
    const send = (digest?: string) => {
      const headers: Record<string, string> = { "content-type": `application/soap+xml; charset=utf-8; action="${action}"` };
      if (digest && this.cfg.user) {
        const u = new URL(url);
        const h = digestAuth(digest, this.cfg.user, this.cfg.password ?? "", "POST", u.pathname + u.search);
        if (h) headers.authorization = h;
      }
      return this.io.post(url, this.envelope(action, url, body, opts.extraHeader, opts.auth !== false), headers, signal);
    };
    let res = await send(this.digest);
    if (res.status === 401 && res.challenge && /digest/i.test(res.challenge) && this.cfg.user) {
      this.digest = res.challenge; // fresh nonce
      res = await send(this.digest);
    }
    if (res.status === 401) throw new Error("unauthorized (check user and password; the user needs ONVIF rights)");
    const fault = /<((?:[\w.-]+:)?)Fault\b/.test(res.text);
    if (res.status >= 300 || fault) {
      const reason = (inner(res.text, "Text") ?? inner(res.text, "faultstring") ?? inner(res.text, "Value") ?? "").replace(/<[^>]*>/g, "").trim();
      const sub = cleanTopic(inner(inner(res.text, "Subcode") ?? "", "Value") ?? "");
      throw new Error(`HTTP ${res.status}${reason ? `: ${decode(reason)}` : ""}${sub ? ` (${sub})` : ""}`);
    }
    return res.text;
  }

  private async connect(): Promise<Session> {
    const device = this.base() + (this.cfg.path ?? "/onvif/device_service");
    // the digest in WS-Security covers a timestamp: use the device's clock, not ours
    try {
      const t = deviceTime(await this.call(device, ACTION.time, `<GetSystemDateAndTime xmlns="${NS.device}"/>`, { auth: false }));
      if (t !== undefined) this.offset = t - Date.now();
    } catch {
      // some devices want a login for this too: then our clock it is (keep it in sync, NTP)
    }
    const caps = await this.call(device, ACTION.caps, `<GetCapabilities xmlns="${NS.device}"><Category>Events</Category></GetCapabilities>`);
    const xaddr = decode(inner(inner(caps, "Events") ?? "", "XAddr")?.trim() ?? "");
    if (!xaddr) throw new Error("the device has no ONVIF event service");
    const events = this.local(xaddr);
    const sub = await this.call(events, ACTION.subscribe, `<CreatePullPointSubscription xmlns="${NS.events}"><InitialTerminationTime>PT120S</InitialTerminationTime></CreatePullPointSubscription>`);
    const ref = inner(sub, "SubscriptionReference") ?? "";
    const address = decode(inner(ref, "Address")?.trim() ?? "");
    if (!address) throw new Error("CreatePullPointSubscription: no subscription address");
    // ReferenceParameters (usually one element) may use prefixes declared on the response's root: copy those
    // declarations onto it, except ones it declares itself
    const params = inner(ref, "ReferenceParameters")?.trim() ?? "";
    const rootNs = [...(/<(?:[\w.-]+:)?Envelope\b([^>]*)>/.exec(sub)?.[1] ?? "").matchAll(/\s(xmlns(?::[\w.-]+)?)="[^"]*"/g)];
    const refParams = params.replace(/^<[\w.:-]+[^>]*?(?=\/?>)/, (tag) => tag + rootNs.filter((m) => !tag.includes(`${m[1]}=`)).map((m) => m[0]).join(""));
    return { address: this.local(address), refParams, renewAt: Date.now() + this.opts.renewMs };
  }

  private handle(msgs: OnvifMessage[]) {
    for (const m of msgs) {
      if (!m.topic || m.operation === "Deleted") continue;
      const at = new Date().toISOString();
      this.topics.delete(m.topic); // newest last, at most 20
      this.topics.set(m.topic, { source: m.source, data: m.data, at });
      if (this.topics.size > 20) this.topics.delete(this.topics.keys().next().value!);
      const key = `${m.topic}|${Object.entries(m.source).sort().map(([k, v]) => `${k}=${v}`).join(",")}`;
      const state = messageState(m.data);
      const base = { kind: "onvif" as const, camera: this.name, topic: m.topic, source: m.source, data: m.data };
      if (state === undefined) {
        // stateless (line crossed, a counter): every Changed message is an event of its own
        if (m.operation === "Initialized") continue;
        this.lastEvent = at;
        this.onEvent({ ...base, event: "start", value: Object.values(m.data)[0] ?? "" });
        continue;
      }
      const prev = this.states.get(key);
      this.states.set(key, state);
      if (m.operation === "Initialized" && (!this.known || prev === undefined)) continue; // baseline
      if (prev === state || (prev === undefined && !state)) continue;
      this.lastEvent = at;
      this.onEvent({ ...base, event: state ? "start" : "end", value: state });
    }
  }

  private async session() {
    const s = (this.sub = await this.connect());
    const headers = () => s.refParams;
    this.connected = true;
    if (this.error) log.info(`onvif ${this.name}: connected again`);
    else log.info(`onvif ${this.name}: subscribed to events`);
    this.error = undefined;
    let first = true;
    while (!this.stopped) {
      if (this.renewOk && Date.now() >= s.renewAt) {
        try {
          await this.call(s.address, ACTION.renew, `<Renew xmlns="${NS.wsn}"><TerminationTime>PT120S</TerminationTime></Renew>`, { extraHeader: headers() });
        } catch (e) {
          if (this.abort.signal.aborted || !/^HTTP /.test((e as Error).message)) throw e;
          // a SOAP fault: the device keeps the subscription alive through PullMessages; if not, the next pull fails
          this.renewOk = false;
          log.info(`onvif ${this.name}: Renew refused (${(e as Error).message}); relying on PullMessages`);
        }
        s.renewAt = Date.now() + this.opts.renewMs;
      }
      const res = await this.call(s.address, ACTION.pull, `<PullMessages xmlns="${NS.events}"><Timeout>PT${this.opts.pullSeconds}S</Timeout><MessageLimit>100</MessageLimit></PullMessages>`, {
        extraHeader: headers(),
        timeoutMs: (this.opts.pullSeconds + 10) * 1000,
      });
      metrics.onvifPulls.inc({ camera: this.name, result: "ok" });
      this.handle(parseNotifications(res));
      if (first) {
        first = false;
        this.known = true; // the first pull carries the initial state: from now on it is known
      }
    }
  }

  async run() {
    let wait = this.opts.retryMs;
    while (!this.stopped) {
      try {
        await this.session();
      } catch (e) {
        if (this.stopped) break;
        const msg = (e as Error).name === "TimeoutError" ? "no answer (timeout)" : (e as Error).message;
        metrics.onvifPulls.inc({ camera: this.name, result: "error" });
        if (this.error !== msg) log.warn(`onvif ${this.name}: ${msg}; retrying`);
        if (this.connected) wait = this.opts.retryMs; // it worked for a while: start the backoff over
        this.error = msg;
        this.connected = false;
        this.sub = undefined;
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, wait);
          this.abort.signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
        });
        wait = Math.min(wait * 2, 60_000);
      }
    }
  }

  stop() {
    this.stopped = true;
    const s = this.sub;
    this.abort.abort();
    if (s) {
      // best effort: free the device's subscription slot now instead of after it expires
      this.abort = new AbortController();
      void this.call(s.address, ACTION.unsubscribe, `<Unsubscribe xmlns="${NS.wsn}"/>`, { extraHeader: s.refParams, timeoutMs: 2000 }).catch(() => {});
    }
    this.connected = false;
  }
}

/** All configured devices; hands edges to `onEvent` (RuleEngine.onOnvif). */
export class OnvifFeed {
  private devices: OnvifDevice[];

  constructor(cfg: Record<string, OnvifConfig>, onEvent: (ev: OnvifEvent) => void, io: OnvifIO = defaultIO, opts: OnvifOptions = {}) {
    const o = { pullSeconds: opts.pullSeconds ?? 20, renewMs: opts.renewMs ?? 60_000, retryMs: opts.retryMs ?? 5000 };
    this.devices = Object.entries(cfg).map(([name, c]) => new OnvifDevice(name, c, onEvent, io, o));
  }

  start() {
    for (const d of this.devices) void d.run();
  }

  stop() {
    for (const d of this.devices) d.stop();
  }

  connected(): [string, boolean][] {
    return this.devices.map((d) => [d.name, d.connected]);
  }

  status() {
    return Object.fromEntries(
      this.devices.map((d) => [
        d.name,
        {
          connected: d.connected,
          ...(d.error && { error: d.error }),
          ...(d.lastEvent && { lastEvent: d.lastEvent }),
          topics: Object.fromEntries([...d.topics].reverse()),
        },
      ]),
    );
  }
}
