// OwnTracks geofencing (presence.owntracks): the app sends the phone's location over MQTT (owntracks/<user>/<device>,
// region events on .../event) or HTTP (POST /owntracks, Basic auth). Per person: the latest fix (out-of-order and
// inaccurate ones dropped), which zones they are in, the distance from home.
//
// - Zones from the config are judged by distance with hysteresis: enter when the fix is within the radius, leave
//   only when the whole accuracy circle is outside it. The first fix after a start is the baseline (no events).
// - Regions defined in the app arrive as `transition` messages (enter/leave by name): zone events too. A
//   transition for a configured zone sets its state until the next fix.
// - Presence: inside home -> Presence.report(person) for keepFor; leaving home -> Presence.forget(person): away at
//   once, unless another source sees them again.
// Privacy: coordinates are never logged, never put into events (/trace, actions) and only shown on /status with
// `coordinates: true` (distance and fix details: `distance: true`).

import { distanceM } from "../feeds/aircraft";
import { parseDuration, type OwnTracksConfig, type OwnTracksZone } from "../core/config";
import type { Location } from "../operators/sun";
import type { MqttMessage, ZoneEvent } from "../core/events";
import type { Sighting } from "../monitors/presence";
import { fmtDuration } from "../operators/match";
import { sameToken } from "../core/hooks";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

const MAX_BODY = 64 * 1024;
const SOURCE = "owntracks";

export interface Zone extends Location {
  name: string;
  radius: number; // m
}

/** What became of a message (the metric's result label). */
export type OwnTracksResult = "accepted" | "inaccurate" | "stale" | "unknown" | "invalid" | "ignored";

/** The part of Presence OwnTracks feeds. */
export interface PresenceSink {
  report(source: string, sightings: Sighting[], now?: number, keep?: number): void;
  forget(person: string, source: string, now?: number): void;
}

interface PersonState {
  device: string;
  tst?: number; // ms: time of the last accepted fix (the phone's clock)
  latitude?: number;
  longitude?: number;
  accuracy?: number;
  speed?: number;
  battery?: number;
  distance?: number; // m from home
  inside: Map<string, boolean>; // zone -> inside now (configured zones from fixes, app regions from transitions)
  transitions: Map<string, number>; // zone -> tst of its last transition (ms)
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const round10 = (m: number) => Math.round(m / 10) * 10;

/** Zones of the config; home defaults to `location` with radius 100. */
export function zonesOf(cfg: OwnTracksConfig, location?: Location): Zone[] {
  const out: Zone[] = [];
  for (const [name, z] of Object.entries<OwnTracksZone>({ home: {}, ...cfg.zones })) {
    const lat = z.latitude ?? (name === "home" ? location?.latitude : undefined);
    const lon = z.longitude ?? (name === "home" ? location?.longitude : undefined);
    if (lat === undefined || lon === undefined) continue; // validate() refuses this
    out.push({ name, latitude: lat, longitude: lon, radius: z.radius ?? 100 });
  }
  return out;
}

export class OwnTracks {
  readonly zones: Zone[];
  private home?: Zone;
  private maxAccuracy: number;
  private keepFor: number;
  private people = new Map<string, PersonState>();
  private unknownSeen = new Set<string>(); // user/device without a mapping: warned once

  constructor(
    private cfg: OwnTracksConfig,
    location: Location | undefined,
    private presence: PresenceSink | undefined,
    private emit: (ev: ZoneEvent) => void,
    private now: () => number = Date.now,
  ) {
    this.zones = zonesOf(cfg, location);
    this.home = this.zones.find((z) => z.name === "home");
    this.maxAccuracy = cfg.maxAccuracy ?? 200;
    this.keepFor = parseDuration(cfg.keepFor ?? "1d")!;
  }

  // push only: nothing to start or stop (runtime parts have these)
  start() {}
  stop() {}

  /** The person of an OwnTracks user/device: "user/device" first, then "user". */
  personOf(user: string, device: string): string | undefined {
    const u = this.cfg.users;
    const key = `${user}/${device}`;
    return Object.hasOwn(u, key) ? u[key] : Object.hasOwn(u, user) ? u[user] : undefined;
  }

  /** MQTT base topic (subscribed as <topic>/#). */
  get topic() {
    return this.cfg.topic ?? "owntracks";
  }

  /** A message from the MQTT bridge: handled when it is on <topic>/<user>/<device>[/event]. */
  onMqtt(m: MqttMessage): boolean {
    const base = `${this.topic}/`;
    if (!m.topic.startsWith(base)) return false;
    const parts = m.topic.slice(base.length).split("/");
    // cmd, info (cards), waypoints, status: not location data
    if (parts.length === 2 || (parts.length === 3 && parts[2] === "event")) this.handle(parts[0]!, parts[1]!, m.value);
    return true;
  }

  /** One OwnTracks message (location or transition) of user/device. Other _types are ignored. */
  handle(user: string, device: string, msg: unknown): OwnTracksResult {
    const r = this.process(user, device, msg);
    if (r !== "ignored") metrics.owntracksMessages.inc({ result: r });
    return r;
  }

  private process(user: string, device: string, msg: unknown): OwnTracksResult {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return "invalid";
    const m = msg as Record<string, unknown>;
    if (m._type !== "location" && m._type !== "transition") return "ignored";
    const person = this.personOf(user, device);
    if (!person) {
      const id = `${user}/${device}`;
      if (!this.unknownSeen.has(id)) log.warn(`owntracks: ${id} is not in presence.owntracks.users, its messages are ignored`);
      this.unknownSeen.add(id);
      return "unknown";
    }
    const tst = num(m.tst);
    if (tst === undefined || tst <= 0) return "invalid";
    let st = this.people.get(person);
    if (!st) this.people.set(person, (st = { device, inside: new Map(), transitions: new Map() }));
    return m._type === "location" ? this.location(person, device, st, m, tst * 1000) : this.transition(person, device, st, m, tst * 1000);
  }

  private location(person: string, device: string, st: PersonState, m: Record<string, unknown>, t: number): OwnTracksResult {
    const latitude = num(m.lat);
    const longitude = num(m.lon);
    if (latitude === undefined || longitude === undefined || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return "invalid";
    if (st.tst !== undefined && t <= st.tst) return "stale"; // older than what we have (queued messages, two devices)
    const acc = num(m.acc);
    if (acc !== undefined && acc > this.maxAccuracy) return "inaccurate";
    Object.assign(st, { device, tst: t, latitude, longitude, accuracy: acc, speed: num(m.vel), battery: num(m.batt) });
    const fix = { latitude, longitude };
    st.distance = this.home && round10(distanceM(this.home, fix));
    const changes: { zone: string; inside: boolean }[] = [];
    for (const z of this.zones) {
      const d = distanceM(z, fix);
      const was = st.inside.get(z.name);
      // hysteresis: in when the fix is inside, out only when the whole accuracy circle is outside
      const inside = was ? d - (acc ?? 0) <= z.radius : d <= z.radius;
      st.inside.set(z.name, inside);
      if (z.name === "home") this.feedPresence(person, inside, was, t);
      if (was !== undefined && was !== inside) changes.push({ zone: z.name, inside });
    }
    for (const c of changes) this.zoneEvent(person, st, c.zone, c.inside, "location");
    this.emit({ ...this.base(person, st), event: "move", zone: this.zonesNow(st).join(","), via: "location" });
    return "accepted";
  }

  private transition(person: string, device: string, st: PersonState, m: Record<string, unknown>, t: number): OwnTracksResult {
    const desc = typeof m.desc === "string" ? m.desc.trim() : "";
    if (!desc || (m.event !== "enter" && m.event !== "leave")) return "invalid";
    const zone = this.zones.find((z) => z.name.toLowerCase() === desc.toLowerCase())?.name ?? desc;
    const configured = this.zones.some((z) => z.name === zone);
    // older than this region's last event, or than a fix that already decided a configured zone
    if (t <= (st.transitions.get(zone) ?? -Infinity) || (configured && st.tst !== undefined && t < st.tst)) return "stale";
    st.transitions.set(zone, t);
    st.device = device;
    const inside = m.event === "enter";
    const was = st.inside.get(zone);
    st.inside.set(zone, inside);
    if (zone === "home") this.feedPresence(person, inside, was, t);
    if (was !== inside) this.zoneEvent(person, st, zone, inside, "transition"); // an explicit event: fires without a baseline
    return "accepted";
  }

  /** Inside home: seen (for keepFor, refreshed by every fix). Leaving it (or a first fix outside): away now. */
  private feedPresence(person: string, inside: boolean, was: boolean | undefined, t: number) {
    if (!this.presence) return;
    const at = Math.min(t, this.now()); // a phone clock ahead of ours must not extend the stay
    if (inside) this.presence.report(SOURCE, [{ person }], at, this.keepFor);
    else if (was !== false) this.presence.forget(person, SOURCE, at);
  }

  private zoneEvent(person: string, st: PersonState, zone: string, inside: boolean, via: ZoneEvent["via"]) {
    log.info(`owntracks: ${person} ${inside ? "entered" : "left"} ${zone}${via === "transition" ? " (app region event)" : ""}`);
    this.emit({ ...this.base(person, st), event: inside ? "enter" : "leave", zone, via });
  }

  private base(person: string, st: PersonState) {
    return {
      kind: "zone" as const,
      person,
      device: st.device,
      ...(st.distance !== undefined && { distance: st.distance }),
      ...(st.speed !== undefined && { speed: st.speed }),
      ...(st.battery !== undefined && { battery: st.battery }),
      ...(st.accuracy !== undefined && { accuracy: st.accuracy }),
    };
  }

  private zonesNow(st: PersonState) {
    return [...st.inside].filter(([, v]) => v).map(([z]) => z);
  }

  /** Zones the person is in now (if.zone); undefined before anything was heard of them. */
  zonesFor(person: string): string[] | undefined {
    const st = this.people.get(person);
    return st && st.inside.size ? this.zonesNow(st) : undefined;
  }

  /** Distance from home in m (if.distance); undefined before the first fix. */
  distanceFor(person: string): number | undefined {
    return this.people.get(person)?.distance;
  }

  /** For /status: per person the zones; distance, age, battery, accuracy only with `distance: true`, coordinates only with `coordinates: true`. */
  status() {
    const now = this.now();
    const people = [...new Set(Object.values(this.cfg.users))];
    return Object.fromEntries(
      people.map((p) => {
        const st = this.people.get(p);
        if (!st) return [p, { zones: [] }];
        const details = this.cfg.distance === true;
        return [
          p,
          {
            zones: this.zonesNow(st),
            ...(details && st.device !== undefined && { device: st.device }),
            ...(details && st.distance !== undefined && { distance: st.distance }),
            ...(details && st.tst !== undefined && { lastFix: new Date(st.tst).toISOString(), age: fmtDuration(Math.max(0, now - st.tst)) }),
            ...(details && st.accuracy !== undefined && { accuracy: st.accuracy }),
            ...(details && st.battery !== undefined && { battery: st.battery }),
            ...(this.cfg.coordinates === true && st.latitude !== undefined && { latitude: st.latitude, longitude: st.longitude }),
          },
        ];
      }),
    );
  }
}

/**
 * HTTP mode: the app POSTs its messages to /owntracks with Basic auth (user + password from presence.owntracks.http)
 * and the device name in X-Limit-D. The reply must be a JSON array (messages for the app): always [] here, also
 * for dropped fixes, so the app doesn't resend them.
 */
export async function handleOwnTracksHttp(req: Request, ot: OwnTracks | undefined, cfg: OwnTracksConfig | undefined): Promise<Response> {
  if (!ot || !cfg?.http) return new Response("not found", { status: 404 });
  const deny = () => {
    metrics.owntracksMessages.inc({ result: "unauthorized" });
    return Response.json({ error: "unauthorized" }, { status: 401, headers: { "www-authenticate": 'Basic realm="knx-actions"' } });
  };
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) return deny();
  const pair = Buffer.from(m[1]!, "base64").toString("utf8");
  const colon = pair.indexOf(":");
  const user = colon < 0 ? "" : pair.slice(0, colon);
  const want = Object.hasOwn(cfg.http, user) ? cfg.http[user] : undefined;
  if (!want || !sameToken(pair.slice(colon + 1), want)) return deny();
  if (req.method !== "POST") return Response.json({ error: "POST only" }, { status: 405, headers: { allow: "POST" } });
  const tooLarge = Number(req.headers.get("content-length") ?? 0) > MAX_BODY;
  const raw = tooLarge ? "" : await req.text();
  if (tooLarge || raw.length > MAX_BODY) return Response.json({ error: "body too large (64 KB max)" }, { status: 413 });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    metrics.owntracksMessages.inc({ result: "invalid" });
    return Response.json({ error: "body must be JSON" }, { status: 400 });
  }
  const device = req.headers.get("x-limit-d")?.trim() ?? "";
  for (const msg of Array.isArray(body) ? body : [body]) ot.handle(user, device, msg);
  return Response.json([]);
}
