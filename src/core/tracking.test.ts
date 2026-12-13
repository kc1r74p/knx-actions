import { describe, expect, test } from "bun:test";
import { pollStep, type PollState } from "../operators/match";
import { RuleEngine } from "./engine";
import type { KnxTelegram } from "./events";
import { validate, type Config, type PollTrigger, type Rule } from "./config";
import type { ActionContext } from "./actions";

const tg = (ga: string, value: unknown): KnxTelegram => ({ interface: "house", ga, src: "1.1.5", event: "write", value });

function setup(rules: Rule[], state: Record<string, unknown> = {}) {
  const writes: unknown[] = [];
  const ctx: ActionContext = {
    defaultInterface: "house",
    write: async (_i, _ga, value) => void writes.push(value),
    read: async () => {},
    waitFor: async () => null,
    publish: async () => {},
    state: (iface, ga) => state[`${iface} ${ga}`],
  };
  return { engine: new RuleEngine(rules, ctx), writes };
}

/** A rule that writes {{increase}} (or the value) so the test sees when and with what it fired. */
const rule = (when: Rule["when"], extra: Partial<Rule> = {}): Rule => ({
  name: "r",
  when,
  then: [{ action: "write", ga: "0/0/1", value: "{{increase}}", dpt: "13.010" }],
  ...extra,
});

describe("increase", () => {
  test("fires every 100 Wh; first value is the starting point; {{increase}} and {{baseline}}", async () => {
    const r = rule({ type: "telegram", ga: "7/4/2", increase: 100 });
    r.then = [{ action: "write", ga: "0/0/1", value: "{{baseline}}+{{increase}}", dpt: "16.001" }];
    const { engine, writes } = setup([r]);
    for (const v of [1000, 1050, 1099, 1130, 1180, 1229, 1240]) await engine.onTelegram(tg("7/4/2", v));
    expect(writes).toEqual(["1000+130", "1130+110"]); // overshoot counts, the next 100 start from 1130
  });

  test("{ min, max }: fires from min on, a jump past max restarts counting instead of firing", async () => {
    const { engine, writes } = setup([rule({ type: "telegram", ga: "7/4/2", increase: { min: 500, max: 2000 } })]);
    // 1000 -> 1600 fires (+600); 1600 -> 9000 is a bogus jump (+7400): new start 9000; 9000 -> 9550 fires
    for (const v of [1000, 1400, 1600, 9000, 9300, 9550]) await engine.onTelegram(tg("7/4/2", v));
    expect(writes).toEqual([600, 550]);
  });

  test("{ min } alone behaves like a plain number", async () => {
    const { engine, writes } = setup([rule({ type: "telegram", ga: "7/4/2", increase: { min: 100 } })]);
    for (const v of [0, 50, 120, 99999]) await engine.onTelegram(tg("7/4/2", v));
    expect(writes).toEqual([120, 99879]);
  });

  test("a falling counter (meter reset) restarts counting instead of firing", async () => {
    const { engine, writes } = setup([rule({ type: "telegram", ga: "7/4/2", increase: 100 })]);
    for (const v of [5000, 5080, 3, 90, 103]) await engine.onTelegram(tg("7/4/2", v));
    expect(writes).toEqual([100]);
  });

  test("conditions failing don't move the starting point", async () => {
    const r = rule({ type: "telegram", ga: "7/4/2", increase: 100 }, { if: { state: [{ ga: "9/9/9", value: true }] } });
    const state: Record<string, unknown> = { "house 9/9/9": false };
    const { engine, writes } = setup([r], state);
    await engine.onTelegram(tg("7/4/2", 0));
    await engine.onTelegram(tg("7/4/2", 150)); // would fire, condition false
    state["house 9/9/9"] = true;
    await engine.onTelegram(tg("7/4/2", 160));
    expect(writes).toEqual([160]);
  });

  test("since: counting starts at the meter value when the channel switches on", async () => {
    const r = rule({ type: "telegram", ga: "7/4/2", increase: 100, since: { ga: "7/4/1", value: true } });
    // the hub already knows the meter reading (e.g. from a read at connect) before the rule saw any
    const { engine, writes } = setup([r], { "house 7/4/2": 4000 });
    await engine.onTelegram(tg("7/4/1", true)); // switched on: start = 4000
    await engine.onTelegram(tg("7/4/2", 4060));
    await engine.onTelegram(tg("7/4/2", 4100));
    expect(writes).toEqual([100]);
    await engine.onTelegram(tg("7/4/1", false)); // since.value doesn't match: no reset
    await engine.onTelegram(tg("7/4/2", 4150));
    await engine.onTelegram(tg("7/4/1", true)); // on again: start = 4150 (last seen)
    await engine.onTelegram(tg("7/4/2", 4200));
    await engine.onTelegram(tg("7/4/2", 4250));
    expect(writes).toEqual([100, 100]);
    expect(engine.tracking().r).toEqual({ baseline: 4250, last: 4250 });
  });

  test("mqtt payload field", async () => {
    const r = rule({ type: "mqtt", topic: "shellies/plug/status", path: "aenergy.total", increase: 50 });
    const { engine, writes } = setup([r]);
    for (const total of [10, 40, 61]) await engine.onMqtt({ topic: "shellies/plug/status", value: { aenergy: { total } }, payload: "" });
    expect(writes).toEqual([51]);
  });

  test("polls: every new value is counted by the engine", async () => {
    const t: PollTrigger = { type: "modbus", host: "h", register: 0, every: "1m", increase: 100 };
    const r = rule(t);
    const { engine, writes } = setup([r]);
    let state: PollState = { known: false, matched: false };
    for (const v of [500, 500, 560, 610]) {
      const step = pollStep(t, state, v);
      state = step.state;
      if (step.fire) await engine.onPoll(r, { host: "h", unit: 1, register: 0, value: v });
    }
    expect(writes).toEqual([110]);
  });
});

describe("for", () => {
  const washer = () => rule({ type: "telegram", ga: "7/5/3", below: 5, for: "80ms" }, { then: [{ action: "write", ga: "0/0/2", value: "{{value}}", dpt: "14.056" }] });

  test("fires once after the value stayed in range, with the latest value", async () => {
    const { engine, writes } = setup([washer()]);
    await engine.onTelegram(tg("7/5/3", 1800)); // washing
    await engine.onTelegram(tg("7/5/3", 3)); // drops: timer starts
    await Bun.sleep(30);
    await engine.onTelegram(tg("7/5/3", 1)); // still low: timer keeps running
    expect(engine.tracking().r).toEqual({ waitingFor: true });
    await Bun.sleep(80);
    expect(writes).toEqual([1]);
    await engine.onTelegram(tg("7/5/3", 0)); // still in range: no second alert
    await Bun.sleep(100);
    expect(writes).toEqual([1]);
  });

  test("leaving the range cancels; a new stretch can fire again", async () => {
    const { engine, writes } = setup([washer()]);
    await engine.onTelegram(tg("7/5/3", 400));
    await engine.onTelegram(tg("7/5/3", 2)); // pause in the program ...
    await Bun.sleep(30);
    await engine.onTelegram(tg("7/5/3", 900)); // ... spinning again: canceled
    await Bun.sleep(80);
    expect(writes).toEqual([]);
    await engine.onTelegram(tg("7/5/3", 2));
    await Bun.sleep(100);
    expect(writes).toEqual([2]);
  });

  test("already in range at the first value: no alert after a restart", async () => {
    const { engine, writes } = setup([washer()]);
    await engine.onTelegram(tg("7/5/3", 0));
    await Bun.sleep(100);
    expect(writes).toEqual([]);
  });

  test("stop() clears pending timers", async () => {
    const { engine, writes } = setup([washer()]);
    await engine.onTelegram(tg("7/5/3", 100));
    await engine.onTelegram(tg("7/5/3", 1));
    engine.stop();
    await Bun.sleep(100);
    expect(writes).toEqual([]);
  });

  test("polls: fires at the first poll after the range held long enough", () => {
    const t: PollTrigger = { type: "http", url: "http://x", every: "1m", path: "w", above: 40, for: "10m" };
    let state: PollState = { known: false, matched: false };
    const min = 60_000;
    const fired = ([[10, 0], [50, 1], [55, 6], [60, 11], [70, 12], [20, 13], [45, 14], [45, 25]] as const).map(([w, at]) => {
      const r = pollStep(t, state, { w }, at * min);
      state = r.state;
      return r.fire;
    });
    expect(fired).toEqual([false, false, false, true, false, false, false, true]);
  });
});

describe("validation", () => {
  const cfg = (when: unknown): Config => ({ knxInterfaces: [{ name: "house", host: "1.2.3.4" }], rules: [{ name: "r", when, then: [] }] }) as Config;
  test("increase / since / for", () => {
    expect(() => validate(cfg({ type: "telegram", ga: "7/4/2", increase: 100, since: { ga: "7/4/1", value: true } }))).not.toThrow();
    expect(() => validate(cfg({ type: "telegram", ga: "7/5/3", below: 5, for: "3m" }))).not.toThrow();
    expect(() => validate(cfg({ type: "mqtt", topic: "a/+/b", increase: 1 }))).toThrow(/single source/);
    expect(() => validate(cfg({ type: "telegram", increase: 1 }))).toThrow(/single source: set ga/);
    expect(() => validate(cfg({ type: "telegram", ga: "7/4/2", increase: 0 }))).toThrow(/increase must be a number > 0/);
    expect(() => validate(cfg({ type: "telegram", ga: "7/4/2", increase: { min: 500, max: 2000 } }))).not.toThrow();
    expect(() => validate(cfg({ type: "telegram", ga: "7/4/2", increase: { min: 500 } }))).not.toThrow();
    expect(() => validate(cfg({ type: "telegram", ga: "7/4/2", increase: { max: 500 } as never }))).toThrow(/increase.min must be/);
    expect(() => validate(cfg({ type: "telegram", ga: "7/4/2", increase: { min: 500, max: 400 } }))).toThrow(/increase.max must be a number above/);
    expect(() => validate(cfg({ type: "telegram", ga: "7/4/2", increase: { min: 5, step: 1 } as never }))).toThrow(/unknown field step/);
    expect(() => validate(cfg({ type: "telegram", ga: "7/4/2", increase: "100" as never }))).toThrow(/or { min, max }/);
    expect(() => validate(cfg({ type: "telegram", ga: "7/4/2", increase: 5, above: 1 }))).toThrow(/can't be combined with value/);
    expect(() => validate(cfg({ type: "telegram", ga: "7/4/2", since: { ga: "7/4/1" } }))).toThrow(/since only works together with increase/);
    expect(() => validate(cfg({ type: "telegram", ga: "7/4/2", increase: 5, since: { ga: "x" } }))).toThrow(/since needs a group address/);
    expect(() => validate(cfg({ type: "telegram", ga: "7/5/3", for: "3m" }))).toThrow(/for needs value, above or below/);
    expect(() => validate(cfg({ type: "telegram", ga: "7/5/3", below: 5, for: "soon" }))).toThrow(/for must be a duration/);
  });
});

describe("rise / drop", () => {
  const at = (min: number) => new Date(Date.UTC(2026, 0, 1, 12, min));
  test("drop: fires when the value fell enough within the window; {{change}} and {{fromValue}}", async () => {
    const r = rule({ type: "telegram", ga: "2/1/5", drop: 2, within: "5m" });
    r.then = [{ action: "write", ga: "0/0/1", value: "{{fromValue}}{{change}}", dpt: "16.001" }];
    const { engine, writes } = setup([r]);
    // 21.5 -> 20.0 in 6 min: too slow (21.5 left the window); 20.0 -> 17.8 in 3 min: fires
    for (const [m, v] of [[0, 21.5], [3, 20.8], [6, 20.0], [7, 19.5], [9, 17.8], [10, 17.0]] as const) await engine.onTelegram(tg("2/1/5", v), at(m));
    expect(writes).toEqual(["20-2.2"]); // highest within 5 min of min 9 is 20.0 (min 6); after firing it counts from 17.8
  });

  test("rise: a falling value never fires, the first value is the baseline", async () => {
    const r = rule({ type: "telegram", ga: "2/1/5", rise: 1, within: "10m" });
    r.then = [{ action: "write", ga: "0/0/1", value: "{{change}}", dpt: "14.000" }];
    const { engine, writes } = setup([r]);
    for (const [m, v] of [[0, 30], [1, 25], [2, 24], [3, 25.5], [4, 26]] as const) await engine.onTelegram(tg("2/1/5", v), at(m));
    expect(writes).toEqual([1.5]); // from 24 (lowest) to 25.5
  });

  test("polls hand every value on", async () => {
    const t: PollTrigger = { type: "modbus", host: "h", register: 0, every: "1m", rise: 100, within: "1h" };
    const r = rule(t, { then: [{ action: "write", ga: "0/0/1", value: "{{change}}", dpt: "14.000" }] });
    const { engine, writes } = setup([r]);
    for (const [m, v] of [[0, 1000], [1, 1050], [2, 1120]] as const) await engine.onPoll(r, { host: "h", unit: 1, register: 0, value: v }, at(m));
    expect(writes).toEqual([120]);
  });

  test("validation", () => {
    const cfg = (when: unknown): Config => ({ knxInterfaces: [{ name: "house", host: "1.2.3.4" }], rules: [{ name: "r", when, then: [] }] }) as Config;
    expect(() => validate(cfg({ type: "telegram", ga: "2/1/5", drop: 2, within: "5m" }))).not.toThrow();
    expect(() => validate(cfg({ type: "telegram", ga: "2/1/5", drop: 2 }))).toThrow(/need "within"/);
    expect(() => validate(cfg({ type: "telegram", ga: "2/1/5", drop: 2, rise: 1, within: "5m" }))).toThrow(/rise or drop, not both/);
    expect(() => validate(cfg({ type: "telegram", ga: "2/1/5", drop: -1, within: "5m" }))).toThrow(/drop must be a number > 0/);
    expect(() => validate(cfg({ type: "telegram", ga: "2/1/5", drop: 1, within: "5m", below: 3 }))).toThrow(/can't be combined/);
    expect(() => validate(cfg({ type: "telegram", ga: "2/1/5", within: "5m" }))).toThrow(/within only works together/);
    expect(() => validate(cfg({ type: "telegram", drop: 1, within: "5m" }))).toThrow(/single source/);
  });
});
