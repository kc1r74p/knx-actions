import { describe, expect, test } from "bun:test";
import { handleOwnTracksHttp, OwnTracks, zonesOf } from "./owntracks";
import { Presence, type PresenceIO } from "../monitors/presence";
import { RuleEngine } from "../core/engine";
import { validate, type Config, type OwnTracksConfig, type Rule } from "../core/config";
import { conditionsMet } from "../operators/conditions";
import type { ActionContext } from "../core/actions";
import type { ZoneEvent } from "../core/events";
import { buildRuntime, mqttTopics, ownTracksTopics, type Shared } from "../core/runtime";

// a generic city-center point (the README's example location), offsets in meters to the north
const HOME = { latitude: 52.52, longitude: 13.405 };
const M = 1 / 111_195; // degrees of latitude per meter
const north = (m: number) => ({ lat: HOME.latitude + m * M, lon: HOME.longitude });
const loc = (m: number, tst: number, extra: object = {}) => ({ _type: "location", ...north(m), tst, acc: 10, vel: 50, batt: 80, tid: "an", ...extra });

const cfg: OwnTracksConfig = {
  users: { anna: "anna", "ben/phone": "ben" },
  zones: { home: { radius: 100 }, work: { latitude: 52.53, longitude: 13.405, radius: 200 } },
};

function setup(c: OwnTracksConfig = cfg) {
  const clock = { t: 1_000_000_000 }; // ms
  const events: ZoneEvent[] = [];
  const io: PresenceIO = { readArp: async () => "", probe: async () => {}, hosts: () => [], now: () => clock.t };
  const presence = new Presence({ awayAfter: "10m", people: { anna: [], ben: [] }, owntracks: c }, io);
  const ot = new OwnTracks(c, HOME, presence, (ev) => events.push(ev), () => clock.t);
  return { clock, events, presence, ot };
}
const s = (ms: number) => ms / 1000; // tst is in seconds

describe("zonesOf", () => {
  test("home defaults to location with radius 100", () => {
    expect(zonesOf({ users: {} }, HOME)).toEqual([{ name: "home", ...HOME, radius: 100 }]);
    expect(zonesOf(cfg, HOME).map((z) => [z.name, z.radius])).toEqual([["home", 100], ["work", 200]]);
  });
});

describe("OwnTracks", () => {
  test("first fix is the baseline, then enter/leave events; move events carry distance, speed, battery", () => {
    const { clock, events, ot } = setup();
    expect(ot.handle("anna", "phone", loc(5000, s(clock.t)))).toBe("accepted");
    expect(events.map((e) => e.event)).toEqual(["move"]); // no leave on the first fix
    expect(events[0]).toMatchObject({ person: "anna", distance: 5000, speed: 50, battery: 80, zone: "", device: "phone" });
    expect(JSON.stringify(events[0])).not.toContain("52.5"); // no coordinates in events
    clock.t += 60_000;
    ot.handle("anna", "phone", loc(30, s(clock.t)));
    expect(events.slice(1).map((e) => [e.event, e.zone])).toEqual([["enter", "home"], ["move", "home"]]);
    expect(ot.zonesFor("anna")).toEqual(["home"]);
    expect(ot.distanceFor("anna")).toBe(30);
    clock.t += 60_000;
    ot.handle("anna", "phone", loc(2000, s(clock.t)));
    expect(events.at(-2)).toMatchObject({ event: "leave", zone: "home", via: "location" });
  });

  test("hysteresis: leaving needs the whole accuracy circle outside the zone", () => {
    const { clock, events, ot } = setup();
    ot.handle("anna", "phone", loc(50, s(clock.t)));
    clock.t += 1000;
    ot.handle("anna", "phone", loc(130, s(clock.t), { acc: 50 })); // 130 - 50 = 80 <= 100: still inside
    expect(ot.zonesFor("anna")).toEqual(["home"]);
    clock.t += 1000;
    ot.handle("anna", "phone", loc(160, s(clock.t), { acc: 50 }));
    expect(ot.zonesFor("anna")).toEqual([]);
    expect(events.filter((e) => e.event === "leave")).toHaveLength(1);
  });

  test("inaccurate, out-of-order, invalid and unknown messages are dropped", () => {
    const { clock, ot } = setup();
    expect(ot.handle("anna", "phone", loc(5000, s(clock.t)))).toBe("accepted");
    expect(ot.handle("anna", "phone", loc(10, s(clock.t) + 10, { acc: 1500 }))).toBe("inaccurate");
    expect(ot.handle("anna", "phone", loc(10, s(clock.t) - 60))).toBe("stale"); // queued older fix
    expect(ot.handle("anna", "phone", loc(10, s(clock.t)))).toBe("stale"); // duplicate (QoS 1 redelivery)
    expect(ot.distanceFor("anna")).toBe(5000);
    expect(ot.handle("anna", "phone", { _type: "location", tst: 1 })).toBe("invalid");
    expect(ot.handle("anna", "phone", "nope")).toBe("invalid");
    expect(ot.handle("anna", "phone", { _type: "card", name: "Anna" })).toBe("ignored");
    expect(ot.handle("carl", "phone", loc(0, s(clock.t)))).toBe("unknown");
    expect(ot.handle("ben", "tablet", loc(0, s(clock.t)))).toBe("unknown"); // only ben/phone is mapped
    expect(ot.handle("ben", "phone", loc(0, s(clock.t)))).toBe("accepted");
  });

  test("presence: inside home = home (for keepFor), leaving ends only its own report", () => {
    const { clock, presence, ot } = setup({ ...cfg, keepFor: "2h" });
    ot.handle("anna", "phone", loc(20, s(clock.t)));
    clock.t += 90 * 60_000; // no message for 1.5 h: still home (awayAfter is 10m)
    expect(presence.isHome("anna")).toBe(true);
    ot.handle("anna", "phone", loc(400, s(clock.t)));
    expect(presence.isHome("anna")).toBe(false); // no other source: away at once
    clock.t += 60_000;
    ot.handle("anna", "phone", loc(10, s(clock.t)));
    expect(presence.isHome("anna")).toBe(true);
    clock.t += 2 * 60 * 60_000 + 1;
    expect(presence.isHome("anna")).toBe(false); // keepFor ran out without news
  });

  test("a first fix outside home makes the person away (no grace after a start)", () => {
    const { clock, presence, ot } = setup();
    expect(presence.isHome("ben")).toBe(true);
    ot.handle("ben", "phone", loc(3000, s(clock.t)));
    expect(presence.isHome("ben")).toBe(false);
  });

  test("app regions: transition messages are zone events (deduplicated, out-of-order dropped)", () => {
    const { clock, events, presence, ot } = setup();
    const tr = (event: string, desc: string, tst: number) => ({ _type: "transition", event, desc, tst, t: "c", acc: 15 });
    expect(ot.handle("anna", "phone", tr("enter", "School", s(clock.t)))).toBe("accepted");
    expect(events).toMatchObject([{ event: "enter", zone: "School", via: "transition" }]); // explicit: no baseline
    expect(ot.handle("anna", "phone", tr("leave", "School", s(clock.t) - 5))).toBe("stale");
    expect(ot.zonesFor("anna")).toEqual(["School"]);
    clock.t += 1000;
    ot.handle("anna", "phone", tr("leave", "School", s(clock.t)));
    expect(events.at(-1)).toMatchObject({ event: "leave", zone: "School" });
    // a configured zone by the app's name (case-insensitive) feeds presence too
    clock.t += 1000;
    ot.handle("anna", "phone", tr("enter", "Home", s(clock.t)));
    expect(events.at(-1)).toMatchObject({ event: "enter", zone: "home" });
    expect(presence.isHome("anna")).toBe(true);
    clock.t += 1000;
    ot.handle("anna", "phone", tr("enter", "home", s(clock.t)));
    expect(events.filter((e) => e.zone === "home")).toHaveLength(1);
  });

  test("MQTT: <topic>/<user>/<device> and .../event; other topics are not location data", () => {
    const { clock, events, ot } = setup();
    const msg = (topic: string, value: unknown) => ({ topic, value, payload: JSON.stringify(value) });
    expect(ot.onMqtt(msg("owntracks/anna/phone", loc(5000, s(clock.t))))).toBe(true);
    expect(ot.onMqtt(msg("owntracks/anna/phone/event", { _type: "transition", event: "enter", desc: "Gym", tst: s(clock.t) + 1 }))).toBe(true);
    expect(ot.onMqtt(msg("owntracks/anna/phone/cmd", loc(0, s(clock.t) + 2)))).toBe(true);
    expect(ot.onMqtt(msg("home/anna/phone", loc(0, s(clock.t) + 3)))).toBe(false);
    expect(events.map((e) => e.event + ":" + e.zone)).toEqual(["move:", "enter:Gym"]);
  });

  test("status: zones only; distance and fix details, coordinates only when opted in", () => {
    const { clock, ot } = setup();
    ot.handle("anna", "phone", loc(5000, s(clock.t)));
    clock.t += 5 * 60_000;
    const st = ot.status();
    expect(st.anna).toEqual({ zones: [] });
    expect(st.ben).toEqual({ zones: [] });
    const dist = setup({ ...cfg, distance: true });
    dist.ot.handle("anna", "phone", loc(5000, s(dist.clock.t)));
    dist.clock.t += 5 * 60_000;
    expect(dist.ot.status().anna).toMatchObject({ zones: [], distance: 5000, age: "5m", battery: 80, accuracy: 10, device: "phone" });
    expect(JSON.stringify(dist.ot.status())).not.toContain("latitude");
    const open = setup({ ...cfg, coordinates: true });
    open.ot.handle("anna", "phone", loc(0, s(open.clock.t)));
    expect(open.ot.status().anna).toMatchObject({ latitude: HOME.latitude, longitude: HOME.longitude });
    expect(open.ot.status().anna).not.toHaveProperty("distance");
  });
});

describe("POST /owntracks", () => {
  const http = { ...cfg, http: { anna: "correct-horse-battery" } };
  const req = (auth: string | undefined, body: unknown, headers: Record<string, string> = {}) =>
    new Request("http://x/owntracks", {
      method: "POST",
      headers: { "content-type": "application/json", ...(auth && { authorization: `Basic ${btoa(auth)}` }), ...headers },
      body: JSON.stringify(body),
    });

  test("Basic auth per user, reply is a JSON array, device from X-Limit-D", async () => {
    const { clock, events, ot } = setup(http);
    expect((await handleOwnTracksHttp(req(undefined, {}), ot, http)).status).toBe(401);
    expect((await handleOwnTracksHttp(req("anna:wrong", {}), ot, http)).status).toBe(401);
    expect((await handleOwnTracksHttp(req("ben:correct-horse-battery", {}), ot, http)).status).toBe(401);
    const ok = await handleOwnTracksHttp(req("anna:correct-horse-battery", loc(5000, s(clock.t)), { "x-limit-d": "phone" }), ot, http);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual([]);
    expect(events[0]).toMatchObject({ person: "anna", device: "phone" });
    const bad = await handleOwnTracksHttp(new Request("http://x/owntracks", { method: "POST", headers: { authorization: `Basic ${btoa("anna:correct-horse-battery")}` }, body: "{" }), ot, http);
    expect(bad.status).toBe(400);
  });

  test("404 without http config", async () => {
    const { ot } = setup();
    expect((await handleOwnTracksHttp(req("anna:x", {}), ot, cfg)).status).toBe(404);
    expect((await handleOwnTracksHttp(req("anna:x", {}), undefined, undefined)).status).toBe(404);
  });
});

describe("zone trigger, if.zone, if.distance", () => {
  const rule = (name: string, when: object, extra: object = {}): Rule => ({ name, when: when as Rule["when"], then: [{ action: "log", message: "{{person}} {{zone}} {{distance}}" }], ...extra });

  test("enter/leave by zone and person; distance fires on entering the range (per person)", async () => {
    const rules = [
      rule("arrive", { type: "zone", person: "anna", zone: "home", event: "enter" }),
      rule("leave", { type: "zone", zone: "home", event: "leave" }),
      rule("near", { type: "zone", person: "anna", distance: { below: 10000 } }),
    ];
    const ctx = { defaultInterface: "x", write: async () => {}, read: async () => {}, waitFor: async () => null, publish: async () => {} } as ActionContext;
    const engine = new RuleEngine(rules, ctx);
    const clock = { t: 1_000_000_000 };
    const pending: Promise<void>[] = [];
    const ot = new OwnTracks(cfg, HOME, undefined, (ev) => void pending.push(engine.onZone(ev)), () => clock.t);
    const step = async (m: number, user = "anna") => {
      clock.t += 60_000;
      ot.handle(user, "phone", loc(m, s(clock.t)));
      await Promise.all(pending);
    };
    await step(20_000); // baseline
    expect(engine.trace.list("near")["near"]?.at(-1)?.result).toContain("baseline");
    await step(15_000);
    await step(9_000); // crosses below 10 km: approaching
    await step(8_000); // still inside the range: no second fire
    await step(50); // arrives
    await step(5000, "ben"); // ben's first fix: baseline, no leave
    await step(500); // anna leaves
    expect(Object.keys(engine.lastFired()).sort()).toEqual(["arrive", "leave", "near"]);
    expect(engine.trace.list("near")["near"]!.filter((e) => e.result === "fired")).toHaveLength(1);
    expect(engine.trace.list("arrive")["arrive"]!.filter((e) => e.result === "fired")).toHaveLength(1);
    expect(engine.trace.list("leave")["leave"]!.filter((e) => e.result === "fired")).toHaveLength(1);
  });

  test("conditions", () => {
    const feeds = { zones: (p: string) => (p === "anna" ? ["home"] : p === "ben" ? [] : undefined), distance: (p: string) => (p === "anna" ? 20 : p === "ben" ? 12000 : undefined) };
    const met = (c: object) => conditionsMet(c, new Date(), undefined, undefined, undefined, undefined, feeds);
    expect(met({ zone: { anna: "home" } })).toBe(true);
    expect(met({ zone: { anna: ["work", "Home"] } })).toBe(true);
    expect(met({ zone: { ben: "home" } })).toBe(false);
    expect(met({ zone: { carl: "home" } })).toBe(false); // unknown
    expect(met({ not: { zone: { carl: "home" } } })).toBe(false); // unknown isn't "not there"
    expect(met({ distance: { ben: { above: 10000 } } })).toBe(true);
    expect(met({ distance: { anna: { above: 10000 } } })).toBe(false);
  });
});

describe("validate presence.owntracks", () => {
  const base = (owntracks: unknown, extra: Partial<Config> = {}, rules: Rule[] = []): Config =>
    ({
      knxInterfaces: [],
      location: HOME,
      mqtt: { url: "mqtt://broker" },
      presence: { people: { anna: [], ben: ["aa:bb:cc:dd:ee:03"] }, owntracks },
      rules,
      ...extra,
    }) as Config;
  const r = (when: object, cond?: object): Rule[] => [{ name: "r", when: when as Rule["when"], ...(cond && { if: cond }), then: [{ action: "log", message: "x" }] }];

  test("ok", () => {
    expect(() => validate(base({ users: { anna: "anna", "ben/phone": "ben" } }))).not.toThrow();
    expect(() => validate(base({ users: { anna: "anna" }, http: { anna: "a-long-password" } }, { mqtt: undefined }))).not.toThrow();
    expect(() => validate(base({ users: { anna: "anna" } }, {}, r({ type: "zone", person: "anna", zone: "home" }, { zone: { anna: "work" }, distance: { ben: { below: 500 } } })))).not.toThrow();
    expect(() => validate(base({ users: { anna: "anna" } }, {}, r({ type: "zone", distance: { below: 10000 } })))).not.toThrow();
  });

  test("errors", () => {
    expect(() => validate(base({ users: {} }))).toThrow(/at least one OwnTracks user/);
    expect(() => validate(base({ users: { anna: "carl" } }))).toThrow(/unknown person "carl"/);
    expect(() => validate(base({ users: { "a/b/c": "anna" } }))).toThrow(/user or user\/device/);
    expect(() => validate(base({ users: { anna: "anna" } }, { mqtt: undefined }))).toThrow(/needs the top-level "mqtt"/);
    expect(() => validate(base({ users: { anna: "anna" }, http: { anna: "short" } }))).toThrow(/at least 12/);
    expect(() => validate(base({ users: { anna: "anna" } }, { location: undefined }))).toThrow(/home zone needs location/);
    expect(() => validate(base({ users: { anna: "anna" }, zones: { work: { latitude: 99, longitude: 0 } } }))).toThrow(/latitude must be/);
    expect(() => validate(base({ users: { anna: "anna" }, zones: { home: { radius: 5 } } }))).toThrow(/radius/);
    expect(() => validate(base({ users: { anna: "anna" }, maxAccuracy: "far" }))).toThrow(/maxAccuracy/);
    expect(() => validate(base({ users: { anna: "anna" }, keepFor: "10s" }))).toThrow(/keepFor/);
    expect(() => validate(base({ users: { anna: "anna" }, topic: "owntracks/#" }))).toThrow(/without wildcards/);
    expect(() => validate(base({ users: { anna: "anna" }, extra: 1 }))).toThrow(/unknown field "extra"/);
    const ot = { users: { anna: "anna" } };
    expect(() => validate(base(ot, {}, r({ type: "zone", person: "carl", zone: "home" })))).toThrow(/unknown person "carl"/);
    expect(() => validate(base(ot, {}, r({ type: "zone", zone: "home", distance: { below: 1 } })))).toThrow(/not both/);
    expect(() => validate(base(ot, {}, r({ type: "zone", distance: { below: 1 }, event: "enter" })))).toThrow(/event only works with zone/);
    expect(() => validate(base(ot, {}, r({ type: "zone", distance: {} })))).toThrow(/above or below/);
    expect(() => validate(base(ot, {}, r({ type: "zone", zone: "home", event: "arrive" })))).toThrow(/enter or leave/);
    expect(() => validate(base(ot, {}, r({ type: "schedule", at: "08:00" }, { zone: { carl: "home" } })))).toThrow(/unknown person "carl"/);
    expect(() => validate(base(ot, {}, r({ type: "schedule", at: "08:00" }, { distance: { anna: {} } })))).toThrow(/needs above or below/);
    // people without MACs only with owntracks; arp: false is fine with owntracks
    expect(() => validate(base(undefined as never))).toThrow(/must be a list of MAC/);
    expect(() => validate({ knxInterfaces: [], rules: r({ type: "zone", zone: "home" }) } as Config)).toThrow(/needs presence.owntracks/);
  });
});

describe("runtime", () => {
  const config = (owntracks: OwnTracksConfig, location = HOME): Config =>
    ({ knxInterfaces: [], location, mqtt: { url: "mqtt://broker" }, presence: { people: { anna: [] }, owntracks }, rules: [] }) as Config;
  const shared = { hub: { defaultInterface: "x" }, paused: new Set<string>(), current: () => undefined } as unknown as Shared;

  test("subscribes <topic>/# and keeps its payloads out of the log", () => {
    expect(mqttTopics(config({ users: { anna: "anna" } }))).toEqual(["owntracks/#"]);
    expect(ownTracksTopics(config({ users: { anna: "anna" }, topic: "phones/ot" }))).toEqual(["phones/ot/#"]);
  });

  test("reload: kept with presence and location, rebuilt otherwise", () => {
    const a = buildRuntime(config({ users: { anna: "anna" } }), shared);
    expect(a.owntracks).toBeDefined();
    const b = buildRuntime(config({ users: { anna: "anna" } }), shared, a);
    expect(b.owntracks).toBe(a.owntracks!);
    const c = buildRuntime(config({ users: { anna: "anna" } }, { latitude: 50, longitude: 10 }), shared, b);
    expect(c.owntracks).not.toBe(b.owntracks!);
    expect(c.presence).toBe(b.presence!);
    for (const r of [a, b, c]) r.engine.stop();
  });
});
