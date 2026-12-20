// "What would happen if": feed a made-up event to a dry-run copy of the engine (POST /simulate and the MCP
// simulate tool). The copy has the live state (cooldowns, starting points) but sends nothing.

import type { RuleEngine } from "./engine";
import type { TraceEntry } from "./trace";
import { parsePayload } from "../operators/match";
import type { AircraftFeed } from "../feeds/aircraft";
import type { Rule } from "./config";

export const SIMULATE_HELP =
  'body: { "ga": "1/1/1", "value": true }, { "topic": "a/b", "payload": "on" }, { "weather": { "gusts": 70 } }, { "monitor": "internet", "event": "down" }, { "space": { "kp": 7 } }, { "ups": "main", "values": { "onBattery": true } }, { "gauge": "rhine", "level": 800 }, { "stock": "dax", "values": { "price": 25000, "change": -2.5 } }, { "departure": "work", "values": { "delay": 7, "line": "S5" } }, { "webhook": "doorbell", "body": { "state": "on" } }, { "call": "ring", "caller": "0301234567", "callee": "0309876543" }, { "network": "fritzbox", "mac": "aa:bb:cc:dd:ee:ff", "name": "unknown-phone" }, { "zone": "home", "person": "anna", "event": "enter" }, { "person": "anna", "distance": 8000 }, { "onvif": "frontdoor", "topic": "RuleEngine/MyRuleDetector/PeopleDetect", "event": "start" }, { "rss": "news", "items": [{ "title": "Outage tonight" }] }, { "mail": "home", "from": "Parcel <noreply@example.com>", "subject": "Out for delivery", "text": "..." }, { "variable": "mode", "value": "party" }, { "notify": "Water leak", "event": "ack" }, { "limit": true, "watts": 4200 }, { "appliance": "washer", "event": "done" }, { "ocpp": "garage", "event": "status", "status": "Finishing", "previous": "Charging" }, { "ocpp": "garage", "event": "meter", "power": 7400 }, { "warnings": [{ "event": "Thunderstorm", "severity": "severe" }] }, { "earthquakes": [{ "magnitude": 6, "distance": 80 }] } or { "aircraft": [{ "hex": "3c6444", "lat": 52.52, "lon": 13.4 }] } (needs aircraft config)';

export interface SimulateDeps {
  engine: RuleEngine; // the live engine; it is copied, never changed
  defaultInterface: string;
  variable?: (name: string) => unknown;
  aircraft?: Pick<AircraftFeed, "parse">;
  /** Wait this long for the rules (delays keep the copy busy); default 2 s. */
  waitMs?: number;
}

/** Run the event on a dry-run copy (optionally with draft `rules`); the copy's trace says what happened. */
export async function simulate(body: any, deps: SimulateDeps, rules?: Rule[]): Promise<{ trace: Record<string, TraceEntry[]> } | { error: string }> {
  const e = deps.engine.dryRunCopy(rules);
  const b = body;
  let run: Promise<void>;
  if (typeof b?.ga === "string")
    run = e.onTelegram({ interface: b.interface ?? deps.defaultInterface, ga: b.ga, src: b.src ?? "0.0.0", event: b.event ?? "write", value: b.value });
  else if (typeof b?.topic === "string") {
    const payload = typeof b.payload === "string" ? b.payload : JSON.stringify(b.payload ?? "");
    run = e.onMqtt({ topic: b.topic, payload, value: parsePayload(payload) });
  } else if (b?.weather && typeof b.weather === "object") run = e.onWeather(b.weather);
  else if (typeof b?.monitor === "string" && (b.event === "down" || b.event === "up"))
    run = e.onMonitor({ monitor: b.monitor, event: b.event, reason: "simulated", downFor: b.event === "up" ? "0s" : undefined, since: new Date().toISOString() });
  else if (b?.space && typeof b.space === "object") run = e.onSpace(b.space);
  else if (typeof b?.ups === "string" && b.values && typeof b.values === "object") run = e.onSource("ups", b.ups, b.values);
  else if (typeof b?.limit === "boolean")
    run = e.onLimit({ kind: "limit", event: b.limit ? "start" : "end", ...(b.limit && { limit: typeof b.watts === "number" ? b.watts : 4200 }), failsafe: false });
  else if (typeof b?.ocpp === "string") {
    const event = ["connected", "disconnected", "status", "start", "stop", "meter"].includes(b.event) ? b.event : "status";
    const { ocpp: charger, event: _e, ...rest } = b;
    run = e.onOcpp({ kind: "ocpp", charger, event, ...(event !== "connected" && event !== "disconnected" && { connector: 1 }), ...(event === "status" && { status: "Charging", previous: "Preparing" }), ...rest });
  } else if (typeof b?.appliance === "string") {
    const event = b.event === "start" || b.event === "reset" ? b.event : "done";
    const last = event === "start" ? {} : { duration: "1h 30m", minutes: 90, energy: 850, peak: 2100 };
    run = e.onAppliance({ kind: "appliance", appliance: b.appliance, event, ...last, ...(event === "reset" && { waited: "20m", reason: "ga" as const }), since: new Date().toISOString() });
  } else if (typeof b?.variable === "string" && b.value !== undefined) run = e.onVariable(b.variable, b.value, deps.variable?.(b.variable));
  else if (typeof b?.gauge === "string" && typeof b.level === "number") run = e.onSource("water", b.gauge, { level: b.level });
  else if (typeof b?.stock === "string" && b.values && typeof b.values === "object") run = e.onSource("stock", b.stock, b.values);
  else if (typeof b?.departure === "string" && b.values && typeof b.values === "object") run = e.onSource("departure", b.departure, b.values);
  else if (typeof b?.onvif === "string")
    run = e.onOnvif({
      kind: "onvif",
      camera: b.onvif,
      topic: typeof b.topic === "string" ? b.topic : "RuleEngine/CellMotionDetector/Motion",
      event: b.event === "end" ? "end" : "start",
      value: b.event !== "end",
      source: b.source && typeof b.source === "object" ? b.source : {},
      data: b.data && typeof b.data === "object" ? b.data : {},
    });
  else if (typeof b?.notify === "string")
    run = e.onNotify({
      kind: "notify",
      event: b.event === "escalate" || b.event === "timeout" ? b.event : "ack",
      rule: b.notify,
      id: "simulated",
      message: typeof b.message === "string" ? b.message : "Simulated alert",
      ...(typeof b.by === "string" && { by: b.by }),
      step: typeof b.step === "number" ? b.step : 0,
    });
  else if (typeof b?.mail === "string") {
    const text = typeof b.text === "string" ? b.text : "";
    const from = typeof b.from === "string" ? b.from : "sender@example.com";
    run = e.onMail({
      account: b.mail,
      mailbox: typeof b.mailbox === "string" ? b.mailbox : "INBOX",
      uid: 0,
      from,
      address: /<([^>]+)>/.exec(from)?.[1] ?? from,
      subject: typeof b.subject === "string" ? b.subject : "",
      date: new Date().toISOString(),
      text: text.replace(/\s+/g, " ").trim().slice(0, 500),
      body: text,
    }).done;
  } else if (typeof b?.webhook === "string") run = e.onWebhook(b.webhook, b.body, b.query && typeof b.query === "object" ? b.query : {});
  else if (typeof b?.call === "string" && ["ring", "call", "connect", "disconnect"].includes(b.call))
    run = e.onCall({
      kind: "call",
      event: b.call,
      id: "0",
      time: new Date().toISOString(),
      direction: b.call === "call" || b.direction === "out" ? "out" : "in",
      caller: typeof b.caller === "string" ? b.caller : "",
      callee: typeof b.callee === "string" ? b.callee : "",
      ...(b.call === "disconnect" && { duration: typeof b.duration === "number" ? b.duration : 0, answered: b.answered === true }),
    });
  else if (typeof b?.network === "string")
    run = e.onNetwork({ kind: "network", event: "new", router: b.network, mac: typeof b.mac === "string" ? b.mac : "aa:bb:cc:dd:ee:ff", ...(typeof b.ip === "string" && { ip: b.ip }), ...(typeof b.name === "string" && { name: b.name }) });
  else if (typeof b?.person === "string" && (typeof b.zone === "string" || typeof b.distance === "number"))
    run = e.onZone({
      kind: "zone",
      person: b.person,
      event: typeof b.zone === "string" ? (b.event === "leave" ? "leave" : "enter") : "move",
      zone: typeof b.zone === "string" ? b.zone : "",
      ...(typeof b.distance === "number" && { distance: b.distance }),
      ...(typeof b.speed === "number" && { speed: b.speed }),
      ...(typeof b.battery === "number" && { battery: b.battery }),
      device: "simulated",
      via: "location",
    });
  else if (typeof b?.webhook === "string") run = e.onWebhook(b.webhook, b.body, b.query && typeof b.query === "object" ? b.query : {});
  else if (typeof b?.rss === "string" && Array.isArray(b.items))
    run = e.onRss(b.rss, b.items.map((i: any, n: number) => ({ id: `sim-${n}`, title: "Simulated item", ...i })));
  else if (Array.isArray(b?.warnings))
    run = e.onWarnings(b.warnings.map((w: any, i: number) => ({ id: `sim-${i}`, source: "nws", severity: "severe", event: "Simulated warning", headline: "Simulated warning", ...w })));
  else if (Array.isArray(b?.earthquakes))
    run = e.onQuakes(b.earthquakes.map((q: any, i: number) => ({ id: `sim-${Date.now()}-${i}`, magnitude: 5, distance: 100, time: new Date().toISOString(), ...q })));
  else if (Array.isArray(b?.aircraft) && deps.aircraft)
    run = e.onAircraft(deps.aircraft.parse({ aircraft: b.aircraft })); // readsb fields: hex, flight, lat, lon, alt_geom (ft)
  else {
    e.dispose();
    return { error: SIMULATE_HELP };
  }
  try {
    await Promise.race([run, Bun.sleep(deps.waitMs ?? 2000)]); // the trace shows what happened so far
    return { trace: e.trace.list() };
  } finally {
    e.dispose();
  }
}
