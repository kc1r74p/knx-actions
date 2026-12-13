import { describe, expect, test } from "bun:test";
import { Appliances, watts, type ApplianceEvent, type ApplianceIO } from "./appliance";
import { RuleEngine } from "../core/engine";
import { conditionFailure } from "../operators/conditions";
import type { KnxTelegram } from "../core/events";
import { buildRuntime, mqttTopics, readOnConnectFor, type Shared } from "../core/runtime";
import { validate, type ApplianceConfig, type Config } from "../core/config";
import type { ActionContext } from "../core/actions";
import { metrics } from "../core/metrics";

const MIN = 60_000;
const T0 = Date.parse("2026-06-01T08:00:00Z");
const at = (min: number) => T0 + min * MIN;
const tg = (ga: string, value: unknown, event: KnxTelegram["event"] = "write"): KnxTelegram => ({ interface: "house", ga, src: "1.1.9", event, value });
const fakeIO = (read: ApplianceIO["read"] = async () => 0): ApplianceIO => ({ read, now: () => T0 });

/** A monitor with one appliance "washer" and the events it emitted. */
function washer(cfg: Partial<ApplianceConfig> = {}, dpt?: string) {
  const evs: ApplianceEvent[] = [];
  const a = new Appliances({ washer: { ga: "4/1/10", start: 10, finish: 5, startAfter: "1m", finishAfter: "5m", ...cfg } }, (e) => evs.push(e), fakeIO(), () => dpt);
  /** Feed a power curve: [minute, W] pairs, a check every minute in between. */
  const curve = (points: [number, number][], until = points.at(-1)![0]) => {
    const byMin = new Map(points);
    for (let m = points[0]![0]; m <= until; m++) {
      if (byMin.has(m)) a.sample("washer", byMin.get(m)!, at(m));
      else a.check(at(m));
    }
  };
  return { a, evs, curve };
}

describe("appliance monitor", () => {
  test("power readings", () => {
    expect([12, "7.5", " 3 ", "", "on", null, true].map(watts)).toEqual([12, 7.5, 3, undefined, undefined, undefined, undefined]);
  });

  test("washer curve: start after startAfter, a soaking pause doesn't end the run, done with duration, energy and peak", () => {
    const { a, evs, curve } = washer();
    // heats at 2000 W, washes at 150 W, soaks at 2 W for 3 min (< finishAfter), spins at 400 W, then 1 W
    curve([[0, 0], [1, 2000], [16, 150], [46, 2], [49, 400], [59, 1]], 63);
    expect(evs.map((e) => e.event)).toEqual(["start"]);
    expect(evs[0]).toMatchObject({ kind: "appliance", appliance: "washer", power: 2000, since: new Date(at(1)).toISOString() });
    expect(a.state("washer")).toBe("running");
    const runs = metrics.applianceRuns.get({ appliance: "washer" });
    a.check(at(64)); // 5 min below finish since minute 59
    expect(a.state("washer")).toBe("done");
    // 2000 W * 15 min + 150 W * 30 min + 2 W * 3 min + 400 W * 10 min = 500 + 75 + 0.1 + 66.67 Wh
    expect(evs[1]).toEqual({ kind: "appliance", appliance: "washer", event: "done", power: 1, duration: "58m", minutes: 58, energy: 641.8, peak: 2000, since: new Date(at(64)).toISOString() });
    expect(metrics.applianceRuns.get({ appliance: "washer" })).toBe(runs + 1);
    expect(a.status().washer).toMatchObject({ state: "done", power: 1, lastRun: { duration: "58m", energy: 641.8, peak: 2000 } });
  });

  test("short spikes don't start a run; idle stays idle", () => {
    const { a, evs, curve } = washer();
    curve([[0, 0], [1, 300], [2, 3], [3, 50], [4, 0]], 10); // 300 W for a minute: the drop arrives as startAfter is reached
    expect(evs).toEqual([]);
    expect(a.state("washer")).toBe("idle");
  });

  test("reset by the door contact (KNX, value true); read requests and other values don't count", () => {
    const { a, evs, curve } = washer({ reset: { ga: "4/1/11" } });
    curve([[0, 0], [1, 500], [20, 1]], 25);
    expect(a.state("washer")).toBe("done");
    a.onTelegram(tg("4/1/11", true, "read"), at(30));
    a.onTelegram(tg("4/1/11", false), at(30));
    expect(a.state("washer")).toBe("done");
    a.onTelegram(tg("4/1/11", true), at(40));
    expect(a.state("washer")).toBe("idle");
    expect(evs.map((e) => e.event)).toEqual(["start", "done", "reset"]);
    expect(evs[2]).toMatchObject({ event: "reset", reason: "ga", waited: "15m", duration: "19m", since: new Date(at(40)).toISOString() });
  });

  test("reset after a time; a new run from done starts without a reset", () => {
    const { a, evs, curve } = washer({ reset: { after: "2h" } });
    curve([[0, 0], [1, 500], [20, 1]], 25);
    curve([[30, 800]], 32); // emptied, next load right away
    expect(evs.map((e) => e.event)).toEqual(["start", "done", "start"]);
    curve([[40, 1]], 45);
    a.check(at(45 + 120));
    expect(evs.map((e) => [e.event, e.reason])).toEqual([["start", undefined], ["done", undefined], ["start", undefined], ["done", undefined], ["reset", "after"]]);
    expect(a.state("washer")).toBe("idle");
  });

  test("standby: done -> idle once switched off (a drop after done; an auto-off before done keeps it done)", () => {
    const { a, evs, curve } = washer({ standby: 0.5 });
    curve([[0, 0], [1, 500], [20, 1.5]], 25); // done, display still on
    expect(a.state("washer")).toBe("done");
    curve([[30, 0]]);
    expect(evs.map((e) => [e.event, e.reason])).toEqual([["start", undefined], ["done", undefined], ["reset", "standby"]]);

    const b = washer({ standby: 0.5 });
    b.curve([[0, 0], [1, 500], [20, 0]], 30); // switched itself off during finishAfter: wait for the door
    expect(b.a.state("washer")).toBe("done");
  });

  test("dishwasher drying gap longer than finishAfter needs a longer finishAfter", () => {
    const gap: [number, number][] = [[0, 0], [1, 2000], [20, 80], [40, 0], [70, 2000], [80, 0]];
    const short = washer({ finishAfter: "10m" });
    short.curve(gap, 100);
    expect(short.evs.map((e) => e.event)).toEqual(["start", "done", "start", "done"]);
    const long = washer({ finishAfter: "45m" });
    long.curve(gap, 130);
    expect(long.evs.map((e) => e.event)).toEqual(["start", "done"]);
    expect(long.evs[1]).toMatchObject({ duration: "1h 19m", minutes: 79 });
  });

  test("already running at the first reading (restart mid-run): no start event, done still comes", () => {
    const { evs, curve } = washer();
    curve([[0, 1800], [30, 1]], 40);
    expect(evs.map((e) => e.event)).toEqual(["done"]);
    expect(evs[0]).toMatchObject({ duration: "30m", minutes: 30, energy: 900 });
  });

  test("KNX kW (DPT 9.024) is converted; MQTT path; unreadable values ignored", () => {
    const k = washer({}, "9.024");
    k.a.onTelegram(tg("4/1/10", 1.2), at(0));
    k.a.onTelegram(tg("4/1/10", 5, "read"), at(0));
    expect(k.a.status().washer).toMatchObject({ power: 1200 });
    const evs: ApplianceEvent[] = [];
    const m = new Appliances({ dryer: { mqtt: { topic: "tele/dryer/SENSOR", path: "ENERGY.Power" }, start: 20, startAfter: "0s" } }, (e) => evs.push(e), fakeIO());
    const msg = (value: unknown) => ({ topic: "tele/dryer/SENSOR", payload: JSON.stringify(value), value });
    m.onMqtt(msg({ ENERGY: { Power: "x" } }), at(0));
    m.onMqtt(msg({ ENERGY: { Power: 2 } }), at(0));
    m.onMqtt(msg({ ENERGY: { Power: 2400 } }), at(1));
    expect([m.state("dryer"), evs.map((e) => e.event)]).toEqual(["running", ["start"]]);
  });

  test("polled source (modbus/http): readings sampled, errors counted", async () => {
    const values: unknown[] = [12, new Error("timeout"), "no"];
    const a = new Appliances({ dw: { http: { url: "http://plug/rpc", path: "apower" }, every: "1h", start: 10 } }, () => {}, {
      read: async () => {
        const v = values.shift();
        if (v instanceof Error) throw v;
        return v;
      },
      now: () => T0,
    });
    const errors = metrics.appliancePolls.get({ appliance: "dw", result: "error" });
    a.start();
    await Bun.sleep(5);
    a.stop();
    expect(a.status().dw).toMatchObject({ power: 12 });
    expect(metrics.appliancePolls.get({ appliance: "dw", result: "ok" })).toBeGreaterThan(0);
    expect(metrics.appliancePolls.get({ appliance: "dw", result: "error" })).toBe(errors);
  });

  test("reload: unchanged appliances keep their state, changed ones start over", () => {
    const evs: ApplianceEvent[] = [];
    const cfg = { washer: { ga: "4/1/10", start: 10, startAfter: "0s" }, dryer: { ga: "4/1/20", start: 10, startAfter: "0s" } };
    const old = new Appliances(cfg, (e) => evs.push(e), fakeIO());
    old.sample("washer", 500, at(0));
    old.sample("dryer", 500, at(0));
    const next = new Appliances({ ...cfg, dryer: { ...cfg.dryer, start: 20 } }, (e) => evs.push(e), fakeIO());
    next.carryOver(old);
    expect([next.state("washer"), next.state("dryer")]).toEqual(["running", "idle"]);
  });
});

describe("appliance rules", () => {
  const ev = (event: ApplianceEvent["event"], extra: Partial<ApplianceEvent> = {}): ApplianceEvent => ({ kind: "appliance", appliance: "washer", event, since: new Date().toISOString(), ...extra });

  test("done fires with placeholders; reset cancels the pending reminder; if.appliance", async () => {
    const out: unknown[] = [];
    let state: string | undefined = "done";
    const ctx: ActionContext = {
      defaultInterface: "house", write: async (_i, _g, v) => void out.push(v), read: async () => {}, waitFor: async () => null, publish: async () => {},
      appliance: () => state,
    };
    const e = new RuleEngine([
      {
        name: "done",
        when: { type: "appliance", appliance: "washer" },
        then: [
          { action: "write", ga: "0/0/1", value: "done in {{duration}}, {{energy}} Wh", dpt: "16.001" },
          { action: "delay", for: "30m" },
          { action: "write", ga: "0/0/1", value: "still full", dpt: "16.001" },
        ],
      },
      { name: "other", when: { type: "appliance", appliance: "dryer", event: "reset" }, then: [{ action: "write", ga: "0/0/1", value: "dryer", dpt: "16.001" }] },
    ], ctx);
    void e.onAppliance(ev("done", { duration: "58m", energy: 641.8 }));
    await Bun.sleep(5);
    await e.onAppliance(ev("reset", { reason: "ga" }));
    expect(out).toEqual(["done in 58m, 641.8 Wh"]);
    expect(e.runs()).toEqual({});
    const feeds = { appliance: () => state };
    const why = (c: object) => conditionFailure(c, new Date(), undefined, undefined, undefined, undefined, feeds);
    expect(why({ appliance: { washer: "done" } })).toBeNull();
    expect(why({ appliance: { washer: ["running", "idle"] } })).toBe("appliance washer is done (want running or idle)");
    state = undefined;
    expect(why({ appliance: { washer: "done" } })).toBe("appliance washer unknown");
  });

  test("validation, subscription, read on connect, runtime", () => {
    const base = { knxInterfaces: [{ name: "house", host: "1.2.3.4" }], groupAddresses: { "4/1/10": { dpt: "14.056" }, "4/1/11": { dpt: "1.019" } }, mqtt: { url: "mqtt://b" } };
    const cfg = (appliances: unknown, rule: object = {}) =>
      ({ ...base, appliances, rules: [{ name: "r", when: { type: "appliance", appliance: "washer" }, then: [], ...rule }] }) as unknown as Config;
    const ok = { ga: "4/1/10", start: 10, finish: 5, standby: 0.5, reset: { ga: "4/1/11", after: "3h" } };
    expect(() => validate(cfg({ washer: ok }, { if: { appliance: { washer: ["running", "done"] } } }))).not.toThrow();
    expect(() => validate(cfg({ washer: { modbus: { host: "10.0.0.5", register: 30775, kind: "input", format: "int32" }, every: "5s", start: 10 } }))).not.toThrow();
    expect(() => validate(cfg({ washer: { http: { url: "http://10.0.0.6/rpc/Switch.GetStatus?id=0", path: "apower" }, start: 10 } }))).not.toThrow();
    expect(readOnConnectFor(cfg({ washer: ok }))).toEqual({ house: ["4/1/10"] });
    expect(mqttTopics(cfg({ washer: { mqtt: { topic: "tele/washer/SENSOR", path: "ENERGY.Power" }, start: 10 } }))).toEqual(["tele/washer/SENSOR"]);
    const bad = (a: object, re: RegExp, rule?: object) => expect(() => validate(cfg({ washer: a }, rule))).toThrow(re);
    bad({ ga: "4/1/10", mqtt: { topic: "x" }, start: 10 }, /exactly one power source/);
    bad({ start: 10 }, /exactly one power source/);
    bad({ ga: "4/1/12", start: 10 }, /must be listed in groupAddresses/);
    bad({ mqtt: { topic: "a/#" }, start: 10 }, /without wildcards/);
    bad({ ga: "4/1/10", start: 0 }, /start must be a number of watts > 0/);
    bad({ ga: "4/1/10", start: 10, finish: 20 }, /finish must not be above start/);
    bad({ ga: "4/1/10", start: 10, finish: 5, standby: 5 }, /standby must be below finish/);
    bad({ ga: "4/1/10", start: 10, every: "10s" }, /every is for modbus\/http/);
    bad({ ga: "4/1/10", start: 10, finishAfter: "soon" }, /finishAfter must be a duration/);
    bad({ ga: "4/1/10", start: 10, reset: {} }, /reset needs ga .* and\/or after/);
    bad({ ga: "4/1/10", start: 10, color: "white" }, /color/);
    bad(ok, /unknown appliance "dryer"/, { when: { type: "appliance", appliance: "dryer" } });
    bad(ok, /appliance event must be start, done or reset/, { when: { type: "appliance", appliance: "washer", event: "finished" } });
    bad(ok, /if.appliance washer must be idle, running, done/, { if: { appliance: { washer: "spinning" } } });
    expect(() => validate(cfg(undefined))).toThrow(/appliance trigger needs the top-level "appliances"/);

    // reload: the runtime keeps a running appliance whose config didn't change
    const hub = { defaultInterface: "house", write: async () => {}, read: async () => {}, waitFor: async () => null, state: () => undefined, stateAt: () => undefined } as unknown as Shared["hub"];
    const shared: Shared = { hub, paused: new Set(), current: () => rt.engine };
    const c1 = validate(cfg({ washer: { ...ok, startAfter: "0s" }, dryer: { ga: "4/1/10", start: 10 } }));
    let rt = buildRuntime(c1, shared);
    rt.appliances!.sample("washer", 900);
    expect(rt.ctx.appliance?.("washer")).toBe("running");
    rt = buildRuntime({ ...c1, appliances: { ...c1.appliances!, dryer: { ga: "4/1/10", start: 20 } } }, shared, rt);
    expect(rt.ctx.appliance?.("washer")).toBe("running");
    rt.appliances!.stop();
    rt.engine.stop();
  });
});
