// if.fired / if.seen: what happened recently
import { describe, expect, test } from "bun:test";
import { RuleEngine } from "./engine";
import type { KnxTelegram } from "./events";
import { validate, type Config, type Rule } from "./config";
import { mqttTopics } from "./runtime";
import type { ActionContext } from "./actions";

const tg = (ga: string, value: unknown): KnxTelegram => ({ interface: "house", ga, src: "1.1.5", event: "write", value });
const at = (min: number) => new Date(Date.UTC(2026, 0, 1, 12, min));
const say = (t: string) => [{ action: "write" as const, ga: "0/0/1", value: t, dpt: "16.001" }];

function setup(rules: Rule[]) {
  const out: unknown[] = [];
  const ctx: ActionContext = { defaultInterface: "house", write: async (_i, _g, v) => void out.push(v), read: async () => {}, waitFor: async () => null, publish: async () => {} };
  return { engine: new RuleEngine(rules, ctx), out };
}

describe("if.seen", () => {
  test("motion within 10 minutes: only the matching value counts, and it ages out", async () => {
    const { engine, out } = setup([
      { name: "door", when: { type: "telegram", ga: "1/5/1", value: true }, if: { seen: [{ ga: "8/1/1", value: true, within: "10m" }] }, then: say("someone is in") },
    ]);
    await engine.onTelegram(tg("1/5/1", true), at(0)); // never seen: no
    await engine.onTelegram(tg("8/1/1", false), at(1)); // wrong value
    await engine.onTelegram(tg("1/5/1", true), at(2));
    await engine.onTelegram(tg("8/1/1", true), at(3));
    await engine.onTelegram(tg("1/5/1", true), at(12)); // 9 min later: yes
    await engine.onTelegram(tg("1/5/1", true), at(14)); // 11 min: no
    expect(out).toEqual(["someone is in"]);
  });

  test("mqtt topic with path; the triggering message itself counts", async () => {
    const { engine, out } = setup([
      { name: "occ", when: { type: "mqtt", topic: "z2m/hall" }, if: { seen: [{ topic: "z2m/hall", path: "occupancy", value: true, within: "1m" }] }, then: say("occupied") },
    ]);
    await engine.onMqtt({ topic: "z2m/hall", payload: "", value: { occupancy: false } }, at(0));
    await engine.onMqtt({ topic: "z2m/hall", payload: "", value: { occupancy: true } }, at(1));
    expect(out).toEqual(["occupied"]);
  });
});

describe("if.fired", () => {
  test("another rule fired recently; not: this rule didn't run in the last 2 hours", async () => {
    const { engine, out } = setup([
      { name: "Doorbell", when: { type: "telegram", ga: "1/3/1", value: true }, then: say("ding") },
      { name: "motion", when: { type: "telegram", ga: "8/1/1", value: true }, if: { fired: { rule: "Doorbell", within: "5m" } }, then: say("visitor at the door") },
      { name: "hello", when: { type: "telegram", ga: "8/1/2", value: true }, if: { not: { fired: { rule: "hello", within: "2h" } } }, then: say("hello") },
    ]);
    await engine.onTelegram(tg("8/1/1", true), at(0)); // no ring yet
    await engine.onTelegram(tg("1/3/1", true), at(1));
    await engine.onTelegram(tg("8/1/1", true), at(4));
    await engine.onTelegram(tg("8/1/1", true), at(7)); // 6 min after the ring
    for (const m of [10, 50, 131]) await engine.onTelegram(tg("8/1/2", true), at(m));
    expect(out).toEqual(["ding", "visitor at the door", "hello", "hello"]);
  });

  test("validation; seen topics are subscribed", () => {
    const base = { knxInterfaces: [{ name: "house", host: "1.2.3.4" }], groupAddresses: { "8/1/1": { dpt: "1.001" } }, mqtt: { url: "mqtt://b" } };
    const cfg = (cond: unknown) => ({ ...base, rules: [{ name: "r", when: { type: "schedule", at: "07:00" }, if: cond, then: [] }] }) as unknown as Config;
    expect(() => validate(cfg({ fired: { rule: "r", within: "2h" }, seen: [{ ga: "8/1/1", value: true, within: "10m" }, { topic: "a/b", within: "1m" }] }))).not.toThrow();
    expect(mqttTopics(cfg({ any: [{ seen: [{ topic: "a/b", within: "1m" }] }, { days: ["sat"] }] }))).toEqual(["a/b"]);
    expect(() => validate(cfg({ fired: { rule: "nope", within: "2h" } }))).toThrow(/if.fired needs "rule"/);
    expect(() => validate(cfg({ seen: [{ ga: "8/1/9", value: true, within: "10m" }] }))).toThrow(/must be listed in groupAddresses to compare/);
    expect(() => validate(cfg({ seen: [{ ga: "8/1/1" }] }))).toThrow(/needs "within"/);
    expect(() => validate(cfg({ seen: [{ topic: "a", path: "x y", within: "1m" }] }))).toThrow(/path must be a field/);
  });
});
