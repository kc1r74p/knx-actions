import { describe, expect, test } from "bun:test";
import { buildRuntime, mqttTopics, readOnConnectFor, restartNeeded, type Runtime, type Shared } from "./runtime";
import type { Config, Rule } from "./config";
import type { KnxTelegram } from "./events";

const tg = (p: Partial<KnxTelegram> = {}): KnxTelegram => ({ interface: "house", ga: "1/1/1", src: "1.1.5", event: "write", value: true, ...p });

function setup() {
  const writes: unknown[] = [];
  let rt: Runtime;
  const shared: Shared = {
    hub: {
      defaultInterface: "house",
      write: async (_i, ga, value) => void writes.push([ga, value]),
      read: async () => {},
      waitFor: async () => null,
      state: () => undefined,
      stateAt: () => undefined,
    },
    paused: new Set(),
    current: () => rt.engine,
  };
  const build = (cfg: Config) => (rt = buildRuntime(cfg, shared, rt));
  return { build, writes };
}

const rule = (name: string, value = true, extra: Partial<Rule> = {}): Rule => ({
  name,
  when: { type: "telegram", ga: "1/1/1" },
  cooldown: "1h",
  then: [{ action: "write", ga: "1/1/2", value, dpt: "1.001" }],
  ...extra,
});
const config = (rules: Rule[], extra: Partial<Config> = {}): Config => ({ knxInterfaces: [{ name: "house", host: "10.0.0.1" }], rules, ...extra });

describe("reload", () => {
  test("restartNeeded lists only knxInterfaces, mqtt, http", () => {
    const a = config([]);
    expect(restartNeeded(a, { ...a, rules: [rule("x")], dryRun: true })).toEqual([]);
    expect(restartNeeded(a, { ...a, knxInterfaces: [{ name: "house", host: "10.0.0.2" }], http: { port: 9 } })).toEqual(["knxInterfaces", "http"]);
  });

  test("unchanged rules keep their cooldown, changed ones start fresh", async () => {
    const { build, writes } = setup();
    let rt = build(config([rule("same"), rule("changed")]));
    await rt.engine.onTelegram(tg());
    expect(writes.length).toBe(2);
    rt = build(config([rule("same"), rule("changed", false)]));
    await rt.engine.onTelegram(tg());
    expect(writes).toEqual([["1/1/2", true], ["1/1/2", true], ["1/1/2", false]]); // "same" still locked
    expect(rt.engine.trace.list("same").same!.at(-1)!.result).toMatch(/^skipped: cooldown/); // trace carried over
  });

  test("presence and feeds are kept when their config didn't change, replaced when it did", () => {
    const { build } = setup();
    const people = { anna: ["aa:bb:cc:dd:ee:01"] };
    const a = build(config([], { presence: { people }, prices: { source: "awattar" } }));
    const b = build(config([rule("new")], { presence: { people }, prices: { source: "awattar" } }));
    expect(b.presence).toBe(a.presence!);
    expect(b.prices).toBe(a.prices!);
    expect(b.fresh).not.toContain(b.presence);
    const c = build(config([], { presence: { people: { ben: ["aa:bb:cc:dd:ee:02"] } } }));
    expect(c.presence).not.toBe(a.presence);
    expect(c.prices).toBeUndefined();
    expect(c.fresh).toContain(c.presence!);
  });

  test("dry run follows the config", async () => {
    const { build, writes } = setup();
    const rt = build(config([rule("r")], { dryRun: true }));
    await rt.engine.onTelegram(tg());
    expect(writes).toEqual([]);
    expect(rt.ctx.dryRun).toBe(true);
  });

  test("topics and reads at connect come from the enabled rules", () => {
    const cfg = config(
      [
        { name: "m", when: { type: "mqtt", topic: "a/+" }, then: [] },
        { name: "off", enabled: false, when: { type: "mqtt", topic: "b" }, then: [] },
        { name: "s", when: { type: "schedule", at: "10:00" }, if: { state: [{ ga: "2/1/1", value: true }] }, then: [] },
      ],
      { grid: { checks: [{ ga: "0/7/1", interface: "house", above: 200 }] } },
    );
    expect(mqttTopics(cfg)).toEqual(["a/+"]);
    expect(readOnConnectFor(cfg)).toEqual({ house: ["2/1/1", "0/7/1"] });
  });
});
