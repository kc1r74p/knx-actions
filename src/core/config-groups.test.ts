import { describe, expect, test } from "bun:test";
import { matchesTelegram } from "../operators/match";
import { parseConfig, substituteEnv, validate, type Config } from "./config";
import { RuleEngine } from "./engine";
import type { KnxTelegram } from "./events";

const GAS = {
  "1/1/2": { name: "Kitchen light", dpt: "1.001" },
  "1/4/2": { name: "Living room light", dpt: "1.001" },
  "1/5/1": { name: "Bedroom light", dpt: "1.001" },
  "1/1/12": { name: "Kitchen light status", dpt: "1.001" },
  "1/4/12": { name: "Living room light status", dpt: "1.001" },
  "2/1/1": { name: "Living room temperature", dpt: "9.001" },
  "2/1/5": { name: "Bedroom temperature", dpt: "9.001" },
  "2/1/6": { name: "Hall temperature", dpt: "9.001" },
  "8/0/1": { name: "Button", dpt: "1.001" },
};
const GROUPS = { "all-lights": ["Kitchen light", "Living room light", "1/5/1"], temps: ["Living room temperature", "Bedroom temperature", "Hall temperature"], statuses: ["1/1/12", "1/4/12"] };
const cfg = (rules: object[], groups: unknown = GROUPS): Config => ({ knxInterfaces: [{ name: "house", host: "10.0.0.2" }], groupAddresses: GAS, groups, rules }) as unknown as Config;
const rule = (o: object) => ({ name: "r", when: { type: "telegram", ga: "Button", value: true }, then: [{ action: "log", message: "x" }], ...o });
const errs = (c: Config) => {
  try {
    validate(c);
    return "";
  } catch (e) {
    return (e as Error).message;
  }
};
const tg = (ga: string, value: unknown = true): KnxTelegram => ({ interface: "house", ga, src: "1.1.5", event: "write", value }) as KnxTelegram;

describe("groups: write and read", () => {
  test("a write to a group is one write per member, in order, names resolved", () => {
    const c = cfg([rule({ then: [{ action: "log", message: "a" }, { action: "write", group: "all-lights", value: false }, { action: "log", message: "b" }] })]);
    expect(errs(c)).toBe("");
    const t = c.rules[0]!.then as { action: string; ga?: string; value?: unknown; group?: unknown }[];
    expect(t.map((a) => a.ga ?? a.action)).toEqual(["log", "1/1/2", "1/4/2", "1/5/1", "log"]);
    expect(t.slice(1, 4).every((a) => a.action === "write" && a.value === false && a.group === undefined)).toBe(true);
  });

  test("it works inside repeat, onFail and escalation, and for read", () => {
    const c = cfg([
      rule({
        then: [
          { action: "repeat", times: 2, then: [{ action: "write", group: "all-lights", value: true }] },
          { action: "write", ga: "Kitchen light", value: true, verify: { ga: "Kitchen light status", onFail: [{ action: "write", group: "all-lights", value: false }] } },
          { action: "read", group: "statuses" },
        ],
      }),
    ]);
    expect(errs(c)).toBe("");
    const t = c.rules[0]!.then as { action: string; ga?: string; then?: { ga: string }[]; verify?: { onFail: { ga: string }[] } }[];
    expect(t[0]!.then!.map((a) => a.ga)).toEqual(["1/1/2", "1/4/2", "1/5/1"]);
    expect(t[1]!.verify!.onFail.map((a) => a.ga)).toEqual(["1/1/2", "1/4/2", "1/5/1"]);
    expect(t.slice(2).map((a) => `${a.action} ${a.ga}`)).toEqual(["read 1/1/12", "read 1/4/12"]);
  });

  test("the engine runs the expanded writes", async () => {
    const writes: unknown[][] = [];
    const c = cfg([rule({ then: [{ action: "write", group: "all-lights", value: false }] })]);
    validate(c);
    const ctx = { write: async (...a: unknown[]) => void writes.push(a), read: async () => {}, waitFor: async () => null, publish: async () => {}, defaultInterface: "house" };
    await new RuleEngine(c.rules, ctx).onTelegram(tg("8/0/1"));
    expect(writes.map((w) => w[1])).toEqual(["1/1/2", "1/4/2", "1/5/1"]);
  });

  test("mistakes: unknown group, ga and group together, verify with a group", () => {
    expect(errs(cfg([rule({ then: [{ action: "write", group: "lights", value: 1 }] })]))).toMatch(/unknown group "lights" \(groups has: all-lights, temps, statuses\)/);
    expect(errs(cfg([rule({ then: [{ action: "write", group: "all-lights", ga: "1/1/2", value: 1 }] })]))).toMatch(/give ga or group, not both/);
    expect(errs(cfg([rule({ then: [{ action: "write", group: "all-lights", value: 1, verify: { ga: "1/1/12" } }] })]))).toMatch(/verify can't be used with a group/);
    expect(errs(cfg([rule({ then: [{ action: "log", group: "all-lights", message: "x" }] })]))).toMatch(/unknown field "group"/);
  });
});

describe("groups: telegram trigger", () => {
  test("group becomes gas, and a telegram of any member matches", () => {
    const c = cfg([rule({ when: { type: "telegram", group: "all-lights", value: true } })]);
    expect(errs(c)).toBe("");
    const w = c.rules[0]!.when as { gas: string[]; group?: string };
    expect(w.gas).toEqual(["1/1/2", "1/4/2", "1/5/1"]);
    expect(w.group).toBeUndefined();
    const t = c.rules[0]!.when as Parameters<typeof matchesTelegram>[0];
    expect(matchesTelegram(t, tg("1/4/2"))).toBe(true);
    expect(matchesTelegram(t, tg("1/5/1"))).toBe(true);
    expect(matchesTelegram(t, tg("1/1/12"))).toBe(false);
    expect(matchesTelegram(t, tg("1/4/2", false))).toBe(false);
  });

  test("gas can be written directly; one rule, one cooldown, for all members", async () => {
    const c = cfg([rule({ when: { type: "telegram", gas: ["Kitchen light", "Bedroom light"] }, cooldown: "10m", then: [{ action: "write", ga: "Button", value: true }] })]);
    expect(errs(c)).toBe("");
    const writes: unknown[][] = [];
    const ctx = { write: async (...a: unknown[]) => void writes.push(a), read: async () => {}, waitFor: async () => null, publish: async () => {}, defaultInterface: "house" };
    const e = new RuleEngine(c.rules, ctx);
    await e.onTelegram(tg("1/1/2"));
    await e.onTelegram(tg("1/5/1")); // the same rule, still locked
    expect(writes).toHaveLength(1);
  });

  test("mistakes: ga with group, tracking with a group, a short gas list", () => {
    expect(errs(cfg([rule({ when: { type: "telegram", ga: "Button", group: "all-lights" } })]))).toMatch(/give ga, gas or group, one of them/);
    expect(errs(cfg([rule({ when: { type: "telegram", group: "all-lights", for: "5m", value: true } })]))).toMatch(/need a single source/);
    expect(errs(cfg([rule({ when: { type: "telegram", gas: ["Button"] } })]))).toMatch(/gas must be a list of at least two group addresses/);
    expect(errs(cfg([rule({ when: { type: "telegram", ga: "Button", gas: ["1/1/2", "1/4/2"] } })]))).toMatch(/give ga or gas, not both/);
  });
});

describe("groups: aggregate and if.state", () => {
  test("aggregate trigger and if.aggregate take a group", () => {
    const c = cfg([rule({ when: { type: "aggregate", group: "temps", fn: "min", above: 26 } }), rule({ name: "b", if: { aggregate: [{ group: "temps", fn: "max", below: 18 }] } })]);
    expect(errs(c)).toBe("");
    expect((c.rules[0]!.when as { gas: string[] }).gas).toEqual(["2/1/1", "2/1/5", "2/1/6"]);
    expect(c.rules[1]!.if!.aggregate![0]!.gas).toEqual(["2/1/1", "2/1/5", "2/1/6"]);
    expect(errs(cfg([rule({ when: { type: "aggregate", group: "temps", gas: ["1/1/2", "1/4/2"], fn: "min", above: 1 } })]))).toMatch(/give gas or group, not both/);
  });

  test("if.state with a group: all members must hold (default), or any of them", () => {
    const all = cfg([rule({ if: { state: [{ group: "all-lights", value: false }, { ga: "Button", value: true }] } })]);
    expect(errs(all)).toBe("");
    expect(all.rules[0]!.if!.state!.map((s) => s.ga)).toEqual(["1/1/2", "1/4/2", "1/5/1", "8/0/1"]);
    const any = cfg([rule({ if: { state: [{ group: "all-lights", value: true, match: "any" }] } })]);
    expect(errs(any)).toBe("");
    expect(any.rules[0]!.if!.state).toBeUndefined();
    expect(any.rules[0]!.if!.any!.map((b) => b.state![0]!.ga)).toEqual(["1/1/2", "1/4/2", "1/5/1"]);
  });

  test("the engine: all lights off / any light on", async () => {
    const known: Record<string, unknown> = { "1/1/2": false, "1/4/2": false, "1/5/1": true };
    const rules = cfg([
      rule({ name: "allOff", if: { state: [{ group: "all-lights", value: false }] }, then: [{ action: "write", ga: "Kitchen light status", value: true }] }),
      rule({ name: "anyOn", if: { state: [{ group: "all-lights", value: true, match: "any" }] }, then: [{ action: "write", ga: "Living room light status", value: true }] }),
    ]);
    validate(rules);
    const run = async () => {
      const writes: string[] = [];
      const ctx = { write: async (_i: string, ga: string) => void writes.push(ga), read: async () => {}, waitFor: async () => null, publish: async () => {}, defaultInterface: "house", state: (_i: string, ga: string) => known[ga] };
      await new RuleEngine(rules.rules, ctx).onTelegram(tg("8/0/1"));
      return writes;
    };
    expect(await run()).toEqual(["1/4/12"]); // the bedroom light is on: only anyOn
    known["1/5/1"] = false;
    expect(await run()).toEqual(["1/1/12"]); // all off: only allOff
  });

  test("mistakes: match without group, bad match, any next to an existing any, group and ga together", () => {
    expect(errs(cfg([rule({ if: { state: [{ ga: "Button", value: true, match: "any" }] } })]))).toMatch(/match only works with group/);
    expect(errs(cfg([rule({ if: { state: [{ group: "all-lights", value: true, match: "some" }] } })]))).toMatch(/match must be all or any/);
    expect(errs(cfg([rule({ if: { any: [{ state: [{ ga: "Button", value: true }] }], state: [{ group: "all-lights", value: true, match: "any" }] } })]))).toMatch(/match: any needs its own if block/);
    expect(errs(cfg([rule({ if: { state: [{ group: "all-lights", ga: "Button", value: true }] } })]))).toMatch(/give ga or group, not both/);
  });
});

describe("groups section", () => {
  test("members are checked, names resolved, duplicates refused", () => {
    expect(errs(cfg([], { lights: [] }))).toMatch(/groups\.lights must be a list of at least one group address/);
    expect(errs(cfg([], { lights: ["Kitchen light", "nope"] }))).toMatch(/groups\[0\]|groups\.lights\[1\]: "nope" is not a group address/);
    expect(errs(cfg([], { lights: ["Kitchen light", "1/1/2"] }))).toMatch(/groups\.lights: 1\/1\/2 is listed twice/);
    expect(errs(cfg([], "x"))).toMatch(/groups must be a mapping/);
    expect(errs(cfg([], undefined))).toBe("");
  });

  test("from YAML", () => {
    const yaml = `
knxInterfaces: [{ name: house, host: 10.0.0.2 }]
groupAddresses:
  1/1/2: { name: Kitchen light, dpt: "1.001" }
  1/4/2: { name: Living room light, dpt: "1.001" }
groups:
  all-lights: [Kitchen light, Living room light]
rules:
  - name: Everything off
    when: { type: schedule, at: "23:30" }
    then:
      - { action: write, group: all-lights, value: false }
`;
    const c = substituteEnv(parseConfig(yaml), {});
    expect(() => validate(c)).not.toThrow();
    expect(c.rules[0]!.then).toHaveLength(2);
  });
});
