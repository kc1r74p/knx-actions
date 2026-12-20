import { describe, expect, test } from "bun:test";
import { Derived, asNumber } from "./derived";
import { Pollers } from "../integrations/poll";
import { RuleEngine } from "./engine";
import { conditionFailure } from "../operators/conditions";
import { validate, type Config, type DerivedConfig, type Rule } from "./config";
import type { ActionContext } from "./actions";

const src = (state: Record<string, unknown>, weather: Record<string, number> = {}, variables: Record<string, unknown> = {}) => ({
  defaultInterface: "h",
  state: (_i: string, ga: string) => state[ga],
  weather: (f: string) => weather[f],
  variable: (n: string) => variables[n],
});

describe("Derived", () => {
  const cfg: Record<string, DerivedConfig> = {
    net: { expr: "import - export", inputs: { import: "7/5/1", export: { ga: "7/5/2" } } },
    cop: { expr: "heat / power", inputs: { heat: "7/6/1", power: "7/6/2" }, round: 2 },
    feels: { expr: "net / 1000 + t + boost", inputs: { net: { derived: "net" }, t: { weather: "temperature" }, boost: { variable: "boost" } } },
  };
  test("reads group addresses, weather fields, variables and other derived values", () => {
    const d = new Derived(cfg, src({ "7/5/1": 1200, "7/5/2": 300, "7/6/1": 7300, "7/6/2": 2000 }, { temperature: 10 }, { boost: true }));
    expect(d.value("net")).toBe(900);
    expect(d.value("cop")).toBe(3.65);
    expect(d.value("feels")).toBe(0.9 + 10 + 1);
    expect(d.values()).toEqual({ net: 900, cop: 3.65, feels: 11.9 });
  });
  test("unknown inputs and impossible results are unknown, not zero", () => {
    const d = new Derived(cfg, src({ "7/5/1": 1200, "7/6/1": 1, "7/6/2": 0 }));
    expect(d.value("net")).toBeUndefined(); // no export value yet
    expect(d.value("cop")).toBeUndefined(); // divided by zero
    expect(d.value("feels")).toBeUndefined();
    expect(d.value("nothing")).toBeUndefined();
    expect(d.values()).toEqual({});
  });
  test("asNumber", () => {
    expect([asNumber(3), asNumber(true), asNumber(false), asNumber("4.5"), asNumber(""), asNumber("x"), asNumber(NaN), asNumber(null)]).toEqual([3, 1, 0, 4.5, undefined, undefined, undefined, undefined]);
  });
});

describe("derived trigger and if.derived", () => {
  const cfg: Record<string, DerivedConfig> = { net: { expr: "import - export", inputs: { import: "7/5/1", export: "7/5/2" } } };
  const rule: Rule = { name: "exporting", when: { type: "derived", derived: "net", every: "1s", below: -500 }, then: [{ action: "log", message: "{{value}}" }] };

  test("fires when the value enters the range (the first value is the baseline)", async () => {
    const state: Record<string, unknown> = { "7/5/1": 100, "7/5/2": 100 };
    const d = new Derived(cfg, src(state));
    const fired: unknown[] = [];
    const p = new Pollers([rule], (_r, ev) => void fired.push(ev), (t) => Promise.resolve({ derived: (t as { derived: string }).derived, value: d.value("net") }));
    p.start();
    try {
      await new Promise((r) => setTimeout(r, 100));
      expect(p.status.get("exporting")).toMatchObject({ value: 0 });
      state["7/5/2"] = 900; // net -800
      await new Promise((r) => setTimeout(r, 1200));
      expect(fired).toEqual([{ derived: "net", value: -800 }]);
    } finally {
      p.stop();
    }
  });

  test("the engine fires the rule with {{value}}", async () => {
    const out: string[] = [];
    const ctx: ActionContext = { defaultInterface: "h", write: async (_i, _g, v) => void out.push(String(v)), read: async () => {}, waitFor: async () => null, publish: async () => {} };
    const r: Rule = { ...rule, then: [{ action: "write", ga: "1/1/1", value: "{{value}}", dpt: "9.001" }] };
    await new RuleEngine([r], ctx).onPoll(r, { derived: "net", value: -800 });
    expect(out).toEqual(["-800"]);
  });

  test("if.derived compares the value; unknown never matches", () => {
    const f = { derived: (n: string) => (n === "net" ? 900 : undefined) };
    const c = (x: object) => conditionFailure({ derived: [x as never] }, new Date(), undefined, undefined, undefined, undefined, f);
    expect(c({ name: "net", above: 500 })).toBeNull();
    expect(c({ name: "net", below: 500 })).toBe("derived net is 900 (want < 500)");
    expect(c({ name: "cop", above: 1 })).toBe("derived cop unknown");
  });
});

describe("derived validation", () => {
  const base = (derived: unknown, extra: Partial<Config> = {}, rule?: Partial<Rule>): Config =>
    ({
      knxInterfaces: [{ name: "h", host: "1.2.3.4" }],
      groupAddresses: { "7/5/1": { dpt: "14.056", name: "House power" }, "7/5/2": { dpt: "14.056" } },
      weather: {},
      location: { latitude: 50, longitude: 8 },
      variables: { boost: { values: [0, 1], default: 0 } },
      derived,
      rules: [{ name: "r", when: { type: "schedule", at: "10:00" }, then: [{ action: "log", message: "x" }], ...rule }],
      ...extra,
    }) as Config;
  const err = (c: Config) => {
    try {
      validate(c);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  const net = { net: { expr: "import - export", inputs: { import: "House power", export: "7/5/2" } } };

  test("valid, group address names resolved", () => {
    const c = base(net);
    expect(err(c)).toBe("");
    expect((c.derived!.net!.inputs.import as string)).toBe("7/5/1");
    expect(err(base({ ...net, f: { expr: "net + t + boost", inputs: { net: { derived: "net" }, t: { weather: "temperature" }, boost: { variable: "boost" } } } }))).toBe("");
  });
  test("section errors", () => {
    expect(err(base({}))).toMatch(/derived must be a mapping/);
    expect(err(base({ n: { inputs: { a: "7/5/1" } } }))).toMatch(/expr: the formula is empty/);
    expect(err(base({ n: { expr: "a + b", inputs: { a: "7/5/1" } } }))).toMatch(/uses "b", which is not in inputs \(a\)/);
    expect(err(base({ n: { expr: "a +", inputs: { a: "7/5/1" } } }))).toMatch(/expr: the formula ends too early/);
    expect(err(base({ n: { expr: "a", inputs: {} } }))).toMatch(/needs "inputs"/);
    expect(err(base({ n: { expr: "a", inputs: { a: "9/9/9" } } }))).toMatch(/9\/9\/9 must be listed in groupAddresses/);
    expect(err(base({ n: { expr: "max", inputs: { max: "7/5/1" } } }))).toMatch(/"max" is a function name/);
    expect(err(base({ n: { expr: "a", inputs: { a: { weather: "sunshine" } } } }))).toMatch(/unknown weather field "sunshine"/);
    expect(err(base({ n: { expr: "a", inputs: { a: { variable: "mood" } } } }))).toMatch(/unknown variable "mood"/);
    expect(err(base({ n: { expr: "a", inputs: { a: { derived: "zzz" } } } }))).toMatch(/unknown derived value "zzz"/);
    expect(err(base({ n: { expr: "a", inputs: { a: { ga: "7/5/1", weather: "x" } } } }))).toMatch(/exactly one of/);
    expect(err(base({ n: { expr: "a", inputs: { a: "7/5/1" }, round: 20 } }))).toMatch(/round must be/);
    expect(err(base({ n: { expr: "a", inputs: { a: "7/5/1" }, extra: 1 } }))).toMatch(/unknown field "extra"/);
  });
  test("values may not use each other in a circle", () => {
    const loop = { a: { expr: "x", inputs: { x: { derived: "b" } } }, b: { expr: "y", inputs: { y: { derived: "a" } } } };
    expect(err(base(loop))).toMatch(/in a circle \(a -> b -> a\)/);
    expect(err(base({ a: { expr: "x", inputs: { x: { derived: "a" } } } }))).toMatch(/can't use itself/);
  });
  test("trigger and condition", () => {
    expect(err(base(net, {}, { when: { type: "derived", derived: "net", every: "30s", above: 5 } as never }))).toBe("");
    expect(err(base(net, {}, { when: { type: "derived", derived: "nope", every: "30s", above: 5 } as never }))).toMatch(/unknown derived value "nope"/);
    expect(err(base(net, {}, { when: { type: "derived", derived: "net", every: "100ms" } as never }))).toMatch(/needs "every"/);
    expect(err(base(net, {}, { if: { derived: [{ name: "net", above: 1 }] } }))).toBe("");
    expect(err(base(net, {}, { if: { derived: [{ name: "net" }] } }))).toMatch(/needs value, above or below/);
    expect(err(base(net, {}, { if: { derived: [{ name: "x", above: 1 }] } }))).toMatch(/unknown derived value "x"/);
    expect(err({ ...base(undefined), derived: undefined, rules: [{ name: "r", when: { type: "schedule", at: "10:00" }, if: { derived: [{ name: "net", above: 1 }] }, then: [{ action: "log", message: "x" }] }] } as Config)).toMatch(/needs the top-level "derived"/);
  });
});

describe("if.compare: a formula compared on the spot", () => {
  const sources = (state: Record<string, unknown>, weather: Record<string, number> = {}) => ({ defaultInterface: "h", state: (_i: string, ga: string) => state[ga], weather: (f: string) => weather[f], variable: () => undefined });
  const x = { expr: "inside - outside", inputs: { inside: "2/1/1", outside: { weather: "temperature" } as never } };

  test("Derived.evaluate: the same inputs as a derived value, no name needed", () => {
    const d = new Derived({}, sources({ "2/1/1": 24.5 }, { temperature: 21 }));
    expect(d.evaluate(x)).toBe(3.5);
    expect(d.evaluate({ ...x, expr: "round(inside / outside, 2)" })).toBe(1.17);
    expect(d.evaluate({ ...x, expr: "inside +" })).toBeUndefined(); // a broken formula is refused at validation; never throws here
    expect(new Derived({}, sources({})).evaluate(x)).toBeUndefined();
  });

  test("the condition: above / below / unknown", () => {
    const d = new Derived({}, sources({ "2/1/1": 24.5 }, { temperature: 21 }));
    const f = { compute: (c: DerivedConfig) => d.evaluate(c) };
    const cond = (extra: object) => conditionFailure({ compare: [{ ...x, ...extra }] }, new Date(), undefined, undefined, undefined, undefined, f);
    expect(cond({ above: 1 })).toBeNull();
    expect(cond({ above: 5 })).toBe('compare "inside - outside" is 3.5 (want > 5)');
    expect(conditionFailure({ compare: [{ ...x, above: 1 }] }, new Date(), undefined, undefined, undefined, undefined, { compute: () => undefined })).toBe('compare "inside - outside" unknown');
  });

  const base = (compare: unknown, extra: Partial<Config> = {}): Config =>
    ({
      knxInterfaces: [{ name: "h", host: "1.2.3.4" }],
      groupAddresses: { "2/1/1": { dpt: "9.001", name: "Living temp" } },
      weather: {},
      location: { latitude: 50, longitude: 8 },
      rules: [{ name: "r", when: { type: "schedule", at: "10:00" }, if: { compare }, then: [{ action: "log", message: "x" }] }],
      ...extra,
    }) as Config;
  const err = (c: Config) => {
    try {
      validate(c);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  test("validation reuses the derived checks; names resolve", () => {
    const c = base([{ expr: "t - outside", inputs: { t: "Living temp", outside: { weather: "temperature" } }, above: 1 }]);
    expect(err(c)).toBe("");
    expect((c.rules[0]!.if!.compare![0]!.inputs.t as string)).toBe("2/1/1");
    expect(err(base([{ expr: "t", inputs: { t: "2/1/1" }, above: 1, round: 2 }]))).toBe("");
    expect(err(base([]))).toMatch(/if\.compare must be a list/);
    expect(err(base([{ expr: "t", inputs: { t: "2/1/1" } }]))).toMatch(/needs value, above or below/);
    expect(err(base([{ expr: "t + u", inputs: { t: "2/1/1" }, above: 1 }]))).toMatch(/uses "u", which is not in inputs/);
    expect(err(base([{ expr: "t", inputs: { t: "9/9/9" }, above: 1 }]))).toMatch(/9\/9\/9 must be listed in groupAddresses/);
    expect(err(base([{ expr: "t", inputs: { t: { derived: "nope" } }, above: 1 }]))).toMatch(/unknown derived value "nope"/);
    expect(err(base([{ expr: "t", inputs: { t: "2/1/1" }, above: 1, extra: 1 }]))).toMatch(/unknown field "extra" \(expr, inputs, round, value, above, below\)/);
    expect(err(base([{ expr: "t", inputs: { t: "2/1/1" }, above: "x" }]))).toMatch(/above/);
  });
});
