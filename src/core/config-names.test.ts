import { describe, expect, test } from "bun:test";
import { parseConfig, substituteEnv, validate, type Config } from "./config";
import { resolveNames } from "./config-names";

const GAS = {
  "1/1/1": { name: "Hallway button", dpt: "1.001" },
  "1/1/2": { name: "Garden light", dpt: "1.001" },
  "1/1/12": { name: "Garden light status", dpt: "1.001" },
  "2/1/1": { name: "Living room temperature", dpt: "9.001" },
  "2/1/5": { name: "Bedroom temperature", dpt: "9.001" },
  "3/1/1": { name: "Blinds", dpt: "1.008" },
  "3/1/2": { name: "Blinds stop", dpt: "1.007" },
  "7/5/3": { name: "Washer power", dpt: "14.056" },
  "8/0/1": { name: "Rain sensor", dpt: "1.005" },
  "9/9/1": { name: "Twin", dpt: "1.001" },
  "9/9/2": { name: "Twin", dpt: "1.001" },
};
const cfg = (extra: object): Config => ({ knxInterfaces: [{ name: "house", host: "10.0.0.2" }], groupAddresses: GAS, rules: [], ...extra }) as unknown as Config;
const rule = (o: object) => ({ name: "r", when: { type: "schedule", at: "10:00" }, then: [{ action: "log", message: "x" }], ...o });

describe("group address names", () => {
  test("a trigger, a condition and an action by name end up as addresses", () => {
    const c = cfg({
      rules: [
        rule({
          when: { type: "telegram", ga: "Hallway button", value: true },
          if: { state: [{ ga: "Garden light status", value: false }], not: { seen: [{ ga: "Rain sensor", value: true, within: "10m" }] } },
          then: [{ action: "write", ga: "Garden light", value: true, verify: { ga: "Garden light status", onFail: [{ action: "write", ga: "Garden light", value: false }] } }],
        }),
      ],
    });
    expect(() => validate(c)).not.toThrow();
    const r = c.rules[0]!;
    expect((r.when as { ga: string }).ga).toBe("1/1/1");
    expect(r.if?.state?.[0]!.ga).toBe("1/1/12");
    expect(r.if?.not?.seen?.[0]!.ga).toBe("8/0/1");
    const w = r.then[0] as { ga: string; verify: { ga: string; onFail: { ga: string }[] } };
    expect([w.ga, w.verify.ga, w.verify.onFail[0]!.ga]).toEqual(["1/1/2", "1/1/12", "1/1/2"]);
  });

  test("lists, sequences, since, repeat, silent, aggregates and history", () => {
    const c = cfg({
      history: { record: [{ ga: "Living room temperature" }] },
      rules: [
        rule({ when: { type: "aggregate", gas: ["Living room temperature", "Bedroom temperature"], fn: "min", above: 26 } }),
        rule({ name: "s", when: { type: "sequence", within: "800ms", steps: [{ ga: "Hallway button", value: true }, { ga: "Hallway button", value: true }] } }),
        rule({ name: "q", when: { type: "silent", ga: "Living room temperature", after: "1h" } }),
        rule({ name: "t", when: { type: "telegram", ga: "Washer power", increase: 500, since: { ga: "Garden light", value: true } } }),
        rule({ name: "a", if: { aggregate: [{ gas: ["Living room temperature", "Bedroom temperature"], fn: "max", above: 20 }], history: [{ ga: "Living room temperature", window: "24h", stat: "avg", above: 20 }] } }),
        rule({ name: "p", then: [{ action: "repeat", times: 2, then: [{ action: "write", ga: "Garden light", value: true }] }] }),
      ],
    });
    expect(() => validate(c)).not.toThrow();
    expect((c.rules[0]!.when as { gas: string[] }).gas).toEqual(["2/1/1", "2/1/5"]);
    expect((c.rules[1]!.when as { steps: { ga: string }[] }).steps.map((s) => s.ga)).toEqual(["1/1/1", "1/1/1"]);
    expect((c.rules[2]!.when as { ga: string }).ga).toBe("2/1/1");
    expect((c.rules[3]!.when as { since: { ga: string } }).since.ga).toBe("1/1/2");
    expect(c.rules[4]!.if?.aggregate?.[0]!.gas).toEqual(["2/1/1", "2/1/5"]);
    expect(c.rules[4]!.if?.history?.[0]!.ga).toBe("2/1/1");
    expect(((c.rules[5]!.then[0] as { then: { ga: string }[] }).then[0])!.ga).toBe("1/1/2");
    expect(c.history!.record[0]).toEqual({ ga: "2/1/1" });
  });

  test("appliances, grid checks, power limit and entities", () => {
    const c = cfg({
      mqtt: { url: "mqtt://b", discovery: {} },
      appliances: { washer: { ga: "Washer power", start: 10, reset: { ga: "Hallway button" } } },
      grid: { region: "eu", checks: [{ name: "relay", ga: "Rain sensor", value: true }] },
      powerLimit: { ga: "Rain sensor" },
      entities: {
        garden: { type: "light", name: "Garden", command: "Garden light", state: "Garden light status" },
        blinds: { type: "cover", name: "Blinds", move: "Blinds", stop: "Blinds stop", position: { command: "Blinds", state: "Blinds" } },
      },
    });
    const errs = resolveNames(c);
    expect(errs).toEqual([]);
    expect(c.appliances!.washer!.ga).toBe("7/5/3");
    expect(c.appliances!.washer!.reset!.ga).toBe("1/1/1");
    expect(c.grid!.checks![0]!.ga).toBe("8/0/1");
    expect(c.powerLimit!.ga).toBe("8/0/1");
    expect(c.entities!.garden).toMatchObject({ command: "1/1/2", state: "1/1/12" });
    expect(c.entities!.blinds).toMatchObject({ move: "3/1/1", stop: "3/1/2", position: { command: "3/1/1", state: "3/1/1" } });
  });

  test("matching ignores case and extra spaces; addresses and placeholders are left alone", () => {
    const c = cfg({ rules: [rule({ when: { type: "telegram", ga: "  garden   LIGHT " } }), rule({ name: "a", when: { type: "telegram", ga: "1/1/1" } }), rule({ name: "w", then: [{ action: "write", ga: "{{ga}}", value: 1 }] })] });
    expect(resolveNames(c)).toEqual([]);
    expect([(c.rules[0]!.when as { ga: string }).ga, (c.rules[1]!.when as { ga: string }).ga, (c.rules[2]!.then[0] as { ga: string }).ga]).toEqual(["1/1/2", "1/1/1", "{{ga}}"]);
  });

  test("free-form payloads are never touched", () => {
    const body = { ga: "Garden light", note: "Hallway button" };
    const c = cfg({ rules: [rule({ then: [{ action: "webhook", url: "https://x.example", body }, { action: "mqtt", topic: "a/b", payload: { ga: "Garden light" } }] })] });
    resolveNames(c);
    expect((c.rules[0]!.then[0] as { body: unknown }).body).toEqual({ ga: "Garden light", note: "Hallway button" });
    expect((c.rules[0]!.then[1] as { payload: unknown }).payload).toEqual({ ga: "Garden light" });
  });

  test("an unknown name says so and suggests the closest; a name shared by two addresses asks for the address", () => {
    const c = cfg({ rules: [rule({ when: { type: "telegram", ga: "Garden lite" } }), rule({ name: "b", when: { type: "telegram", ga: "Twin" } }), rule({ name: "c", when: { type: "telegram", ga: "Nothing like it at all" } })] });
    const errs = resolveNames(c);
    expect(errs[0]).toBe('rule "r": when.ga: "Garden lite" is not a group address like 1/1/2 and no groupAddresses entry has that name, did you mean "Garden light"?');
    expect(errs[1]).toBe('rule "b": when.ga: "Twin" is the name of 2 group addresses (9/9/1, 9/9/2): use the address');
    expect(errs[2]).not.toContain("did you mean");
    expect(() => validate(cfg({ rules: [rule({ when: { type: "telegram", ga: "Garden lite" } })] }))).toThrow(/did you mean "Garden light"/);
  });

  test("a config without groupAddresses, odd shapes and nothing to do don't throw", () => {
    expect(resolveNames({ rules: [rule({ when: { type: "telegram", ga: "Garden light" } })] } as unknown as Config)).toHaveLength(1);
    expect(resolveNames({ rules: [null, 3, { then: "x" }, { when: [] }], appliances: [], grid: 5 } as unknown as Config)).toEqual([]);
    expect(resolveNames({} as Config)).toEqual([]);
  });

  test("from YAML: names in a whole config validate and a runtime config has addresses only", () => {
    const yaml = `
knxInterfaces: [{ name: house, host: 10.0.0.2 }]
groupAddresses:
  1/1/1: { name: Hallway button, dpt: "1.001" }
  1/1/2: { name: Garden light, dpt: "1.001" }
rules:
  - name: Hallway button switches the garden light
    when: { type: telegram, ga: Hallway button, value: true }
    then:
      - { action: write, ga: Garden light, value: true }
`;
    const c = substituteEnv(parseConfig(yaml), {});
    expect(() => validate(c)).not.toThrow();
    expect(JSON.stringify(c.rules)).toContain('"ga":"1/1/1"');
    expect(JSON.stringify(c.rules)).toContain('"ga":"1/1/2"');
    expect(JSON.stringify(c.rules)).not.toContain("Garden light");
  });
});
