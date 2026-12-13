// silent (watchdog), sequence (A then B, multi-tap) and busload triggers.
import { describe, expect, test } from "bun:test";
import { RuleEngine } from "./engine";
import { fmtDuration } from "../operators/match";
import type { KnxTelegram } from "./events";
import { validate, type Config, type Rule } from "./config";
import { mqttTopics } from "./runtime";
import type { ActionContext } from "./actions";

const tg = (ga: string, value: unknown, event: KnxTelegram["event"] = "write"): KnxTelegram => ({ interface: "house", ga, src: "1.1.5", event, value });
const at = (min: number, sec = 0) => new Date(Date.UTC(2026, 0, 1, 12, min, sec));

function setup(rules: Rule[]) {
  const out: unknown[] = [];
  const ctx: ActionContext = {
    defaultInterface: "house",
    write: async (_i, _ga, value) => void out.push(value),
    read: async () => {},
    waitFor: async () => null,
    publish: async () => {},
  };
  return { engine: new RuleEngine(rules, ctx), out };
}
const say = (text: string) => [{ action: "write" as const, ga: "0/0/1", value: text, dpt: "16.001" }];
const knx = (rules: unknown[], extra: object = {}): Config => ({ knxInterfaces: [{ name: "house", host: "1.2.3.4" }], rules, ...extra }) as Config;

describe("silent", () => {
  test("fires once after the source went quiet, back fires on the next telegram", async () => {
    const { engine, out } = setup([
      { name: "dead", when: { type: "silent", ga: "2/1/1", after: "30m" }, then: say("{{source}} silent {{silentFor}}") },
      { name: "back", when: { type: "silent", ga: "2/1/1", after: "30m", event: "back" }, then: say("back after {{silentFor}}") },
    ]);
    await engine.onTick(at(0)); // watching starts
    await engine.onTelegram(tg("2/1/1", 21), at(10));
    await engine.onTelegram(tg("2/1/2", 21), at(20)); // other GA: doesn't count
    await engine.onTick(at(39));
    expect(out).toEqual([]);
    await engine.onTick(at(40));
    await engine.onTick(at(50)); // still silent: no second alert
    expect(out).toEqual(["2/1/1 silent 30m"]);
    await engine.onTelegram(tg("2/1/1", 21.5, "response"), at(55));
    expect(out).toEqual(["2/1/1 silent 30m", "back after 45m"]);
  });

  test("a source that never sends counts from the first tick; mqtt topics", async () => {
    const { engine, out } = setup([{ name: "z", when: { type: "silent", topic: "zigbee2mqtt/+/availability", after: "1h" }, then: say("{{since}}") }]);
    await engine.onTick(at(0));
    await engine.onMqtt({ topic: "zigbee2mqtt/door/availability", payload: "online", value: "online" }, at(5));
    await engine.onTick(at(64));
    expect(out).toEqual([]);
    await engine.onTick(at(65));
    expect(out).toEqual([at(5).toISOString()]);
  });

  test("fmtDuration", () => {
    expect([fmtDuration(42_000), fmtDuration(60_000), fmtDuration(3_900_000), fmtDuration(90_000_000), fmtDuration(86_400_000)]).toEqual(["42s", "1m", "1h5m", "1d1h", "1d"]);
  });

  test("validation and mqtt subscriptions", () => {
    expect(() => validate(knx([{ name: "r", when: { type: "silent", ga: "2/1/1", after: "1h" }, then: [] }]))).not.toThrow();
    expect(() => validate(knx([{ name: "r", when: { type: "silent", after: "1h" }, then: [] }]))).toThrow(/needs ga or topic/);
    expect(() => validate(knx([{ name: "r", when: { type: "silent", ga: "2/1/1", after: "30s" }, then: [] }]))).toThrow(/at least 1m/);
    expect(() => validate(knx([{ name: "r", when: { type: "silent", topic: "a/b", after: "1h" }, then: [] }]))).toThrow(/needs the top-level "mqtt"/);
    expect(() => validate({ knxInterfaces: [], rules: [{ name: "r", when: { type: "silent", ga: "2/1/1", after: "1h" }, then: [] }] } as unknown as Config)).toThrow(/needs a KNX interface/);
    const cfg = knx([{ name: "r", when: { type: "silent", topic: "a/b", after: "1h" }, then: [] }], { mqtt: { url: "mqtt://b" } });
    expect(mqttTopics(cfg)).toEqual(["a/b"]);
  });
});

describe("sequence", () => {
  const inOut: Rule[] = [
    { name: "in", when: { type: "sequence", within: "20s", steps: [{ ga: "1/5/1", value: true }, { ga: "8/1/1", value: true }] }, then: say("in {{took}}") },
    { name: "out", when: { type: "sequence", within: "20s", steps: [{ ga: "8/1/1", value: true }, { ga: "1/5/1", value: true }] }, then: say("out") },
  ];
  test("door then hall motion = coming in, the other way round = going out", async () => {
    const { engine, out } = setup(inOut);
    await engine.onTelegram(tg("1/5/1", true), at(0, 0)); // door opens
    await engine.onTelegram(tg("1/5/1", false), at(0, 2)); // other value: ignored
    await engine.onTelegram(tg("8/1/1", true), at(0, 5)); // motion in the hall
    expect(out).toEqual(["in 5.0s"]);
    await engine.onTelegram(tg("1/5/1", true), at(5, 0)); // door
    await engine.onTelegram(tg("8/1/1", true), at(5, 30)); // too late for "in" (30 s)
    expect(out).toEqual(["in 5.0s"]);
    await engine.onTelegram(tg("1/5/1", true), at(5, 40)); // motion at 5:30, then door at 5:40 = out
    expect(out).toEqual(["in 5.0s", "out"]);
  });

  test("double tap: the same step twice; a third tap starts a new sequence", async () => {
    const { engine, out } = setup([{ name: "dbl", when: { type: "sequence", within: "800ms", steps: [{ ga: "1/1/1", value: true }, { ga: "1/1/1", value: true }] }, then: say("double") }]);
    const ms = (n: number) => new Date(Date.UTC(2026, 0, 1, 12, 0, 0, n));
    await engine.onTelegram(tg("1/1/1", true), ms(0));
    await engine.onTelegram(tg("1/1/1", true), ms(900)); // too slow: this one is a new first tap
    await engine.onTelegram(tg("1/1/1", true), ms(1300));
    await engine.onTelegram(tg("1/1/1", true), ms(1500)); // first tap of the next sequence
    expect(out).toEqual(["double"]);
  });

  test("mqtt steps with path; validation; subscriptions", async () => {
    const r: Rule = { name: "z", when: { type: "sequence", within: "10s", steps: [{ topic: "z2m/btn", path: "action", value: "single" }, { ga: "8/1/1", value: true }] }, then: say("ok") };
    const { engine, out } = setup([r]);
    await engine.onMqtt({ topic: "z2m/btn", payload: "{}", value: { action: "single" } }, at(0, 0));
    await engine.onTelegram(tg("8/1/1", true), at(0, 3));
    expect(out).toEqual(["ok"]);
    const cfg = knx([r], { mqtt: { url: "mqtt://b" } });
    expect(() => validate(cfg)).not.toThrow();
    expect(mqttTopics(cfg)).toEqual(["z2m/btn"]);
    expect(() => validate(knx([{ ...r, when: { type: "sequence", within: "10s", steps: [{ ga: "1/1/1" }] } }]))).toThrow(/at least two/);
    expect(() => validate(knx([{ ...r, when: { type: "sequence", within: "2h", steps: [{ ga: "1/1/1" }, { ga: "1/1/2" }] } }]))).toThrow(/up to 1h/);
    expect(() => validate(knx([{ ...r, when: { type: "sequence", within: "1s", steps: [{ ga: "1/1/1", topic: "x" }, { ga: "1/1/2" }] } }]))).toThrow(/step 1: give ga or topic/);
  });
});

describe("busload", () => {
  test("start above the limit, end when it calmed down (checked on telegrams and ticks)", async () => {
    const { engine, out } = setup([
      { name: "storm", when: { type: "busload", above: 2, window: "10s" }, then: say("storm {{rate}}/s") },
      { name: "calm", when: { type: "busload", above: 2, window: "10s", event: "end" }, then: say("calm") },
    ]);
    // 5 telegrams per second: the 21st within 10 s makes 2.1/s
    for (let i = 0; i < 30; i++) await engine.onTelegram(tg("1/1/1", i % 2 === 0), new Date(Date.UTC(2026, 0, 1, 12, 0, 0, i * 200)));
    expect(out).toEqual(["storm 2.1/s"]);
    await engine.onTick(at(1));
    expect(out).toEqual(["storm 2.1/s", "calm"]);
  });

  test("validation", () => {
    expect(() => validate(knx([{ name: "r", when: { type: "busload", above: 20 }, then: [] }]))).not.toThrow();
    expect(() => validate(knx([{ name: "r", when: { type: "busload" }, then: [] }]))).toThrow(/needs "above"/);
    expect(() => validate(knx([{ name: "r", when: { type: "busload", above: 5, window: "5m" }, then: [] }]))).toThrow(/1s to 60s/);
    expect(() => validate(knx([{ name: "r", when: { type: "busload", above: 5, interface: "x" }, then: [] }]))).toThrow(/unknown interface/);
  });
});
