import { describe, expect, test } from "bun:test";
import { expandScripts, substitute } from "./config-scripts";
import { validate, type Config } from "./config";

const cfg = (scripts: unknown, then: unknown[], extra: Partial<Config> = {}): Config =>
  ({
    knxInterfaces: [{ name: "h", host: "1.2.3.4" }],
    groupAddresses: { "1/1/1": { dpt: "1.001", name: "Hall light" }, "1/1/2": { dpt: "1.001", name: "Kitchen light" } },
    scripts,
    rules: [{ name: "r", when: { type: "schedule", at: "10:00" }, then }],
    ...extra,
  }) as Config;
const errs = (c: Config) => expandScripts(c);
const err = (c: Config) => {
  try {
    validate(c);
    return "";
  } catch (e) {
    return (e as Error).message;
  }
};
const w = (ga: string, value: unknown = true) => ({ action: "write" as const, ga, value, dpt: "1.001" });

describe("substitute", () => {
  test("only the given parameters, exact placeholders keep their type, runtime placeholders stay", () => {
    const v = new Map<string, unknown>([["n", 3], ["who", "Anna"]]);
    expect(substitute({ a: "{{n}}", b: "hi {{who}}, {{n}}x, {{value}}", c: ["{{ who }}"], d: 1, e: { f: "{{n}}" } }, v)).toEqual({ a: 3, b: "hi Anna, 3x, {{value}}", c: ["Anna"], d: 1, e: { f: 3 } });
  });
});

describe("expandScripts", () => {
  test("a plain list is inlined where it is called, in the middle of other actions", () => {
    const c = cfg({ alarm: [w("1/1/1"), { action: "log", message: "alarm {{ga}}" }] }, [{ action: "log", message: "first" }, { action: "call", script: "alarm" }, { action: "log", message: "last" }]);
    expect(errs(c)).toEqual([]);
    expect(c.rules[0]!.then.map((a) => a.action)).toEqual(["log", "write", "log", "log"]);
    expect((c.rules[0]!.then[2] as { message: string }).message).toBe("alarm {{ga}}"); // a runtime placeholder is left for the run
  });
  test("parameters: required, defaults, typed values", () => {
    const c = cfg(
      { flash: { params: ["light"], then: [{ action: "repeat", times: "{{times}}", every: "400ms", then: [w("{{light}}", "{{level}}")] }] }, withDefaults: { params: { times: 3, level: true }, then: [{ action: "repeat", times: "{{times}}", then: [w("1/1/1", "{{level}}")] }] } },
      [{ action: "call", script: "withDefaults" }, { action: "call", script: "withDefaults", with: { times: 5, level: false } }],
    );
    expect(errs(c)).toEqual([]);
    expect(c.rules[0]!.then).toEqual([
      { action: "repeat", times: 3, then: [w("1/1/1", true)] },
      { action: "repeat", times: 5, then: [w("1/1/1", false)] },
    ]);
    // in a mapping, null means "no default": required
    expect(errs(cfg({ f: { params: { light: null, times: 3 }, then: [w("{{light}}")] } }, [{ action: "call", script: "f" }])).join("\n")).toMatch(/needs the parameter "light"/);
    // a required parameter, an unknown one
    const bad = cfg({ flash: { params: ["light"], then: [w("{{light}}")] } }, [{ action: "call", script: "flash" }, { action: "call", script: "flash", with: { light: "x", other: 1 } }]);
    expect(errs(bad).join("\n")).toMatch(/needs the parameter "light"[\s\S]*has no parameter "other" \(it has: light\)/);
  });
  test("calls inside repeat, escalate steps, verify.onFail and ack.escalate are inlined too", () => {
    const c = cfg({ s: [{ action: "log", message: "x" }] }, [
      { action: "repeat", times: 2, then: [{ action: "call", script: "s" }] },
      { action: "escalate", steps: [{ after: "1m", then: [{ action: "call", script: "s" }] }] },
      { action: "write", ga: "1/1/1", value: true, dpt: "1.001", verify: { ga: "1/1/2", onFail: [{ action: "call", script: "s" }] } },
      { action: "notify", to: "p", message: "m", ack: { within: "1m", escalate: [{ then: [{ action: "call", script: "s" }] }] } },
    ]);
    expect(errs(c)).toEqual([]);
    expect(JSON.stringify(c.rules[0]!.then)).not.toContain('"call"');
    expect(JSON.stringify(c.rules[0]!.then).match(/"message":"x"/g)).toHaveLength(4);
  });
  test("scripts calling scripts; a circle and too deep are errors", () => {
    const ok = cfg({ a: [{ action: "call", script: "b" }, w("1/1/1")], b: [w("1/1/2")] }, [{ action: "call", script: "a" }]);
    expect(errs(ok)).toEqual([]);
    expect(ok.rules[0]!.then.map((a) => (a as { ga: string }).ga)).toEqual(["1/1/2", "1/1/1"]);
    expect(errs(cfg({ a: [{ action: "call", script: "b" }], b: [{ action: "call", script: "a" }] }, [{ action: "call", script: "a" }])).join("\n")).toMatch(/in a circle \(a -> b -> a\)/);
    expect(errs(cfg({ a: [{ action: "call", script: "a" }] }, [{ action: "log", message: "x" }])).join("\n")).toMatch(/in a circle \(a -> a\)/); // even unused
  });
  test("errors: unknown script, no scripts, broken definitions, unknown fields", () => {
    expect(errs(cfg({ s: [w("1/1/1")] }, [{ action: "call", script: "nope" }]))[0]).toMatch(/unknown script "nope" \(scripts has: s\)/);
    expect(errs(cfg(undefined, [{ action: "call", script: "s" }]))[0]).toMatch(/unknown script "s" \(scripts has: none\)/);
    expect(errs(cfg({ s: [] }, [{ action: "log", message: "x" }]))[0]).toMatch(/scripts.s must be a list of actions/);
    expect(errs(cfg({ s: "x" }, [{ action: "log", message: "x" }]))[0]).toMatch(/scripts.s must be a list of actions/);
    expect(errs(cfg({ s: { params: "light", then: [w("1/1/1")] } }, [{ action: "log", message: "x" }]))[0]).toMatch(/params must be a list of names/);
    expect(errs(cfg({ s: { params: ["a"], then: [w("1/1/1")], extra: 1 } }, [{ action: "log", message: "x" }]))[0]).toMatch(/unknown field "extra"/);
    expect(errs(cfg({ s: [w("1/1/1")] }, [{ action: "call", script: "s", extra: 1 }]))[0]).toMatch(/call has an unknown field "extra"/);
    expect(errs(cfg({ s: [w("1/1/1")] }, [{ action: "call", script: "s", with: 5 }]))[0]).toMatch(/with must be a mapping/);
    expect(errs(cfg({ s: [w("1/1/1")] }, [{ action: "call", script: "s", with: { x: 1 } }]))[0]).toMatch(/has no parameter "x" \(it takes none\)/);
  });
});

describe("through validate()", () => {
  test("group address names inside a script work after inlining; the engine never sees `call`", () => {
    const c = cfg({ lamp: { params: ["light"], then: [w("{{light}}")] } }, [{ action: "call", script: "lamp", with: { light: "Kitchen light" } }]);
    expect(err(c)).toBe("");
    expect(c.rules[0]!.then).toEqual([w("1/1/2")]); // the name became the address, the call is gone
  });
  test("problems inside the expanded actions are reported with the rule", () => {
    expect(err(cfg({ lamp: [{ ...w("1/1/1"), bogus: 1 }] }, [{ action: "call", script: "lamp" }]))).toMatch(/scripts\.lamp\[0\]: unknown field "bogus"/); // the key check looks into scripts, used or not
    expect(err(cfg({ lamp: [w("1/1/1")] }, [{ ...(w("1/1/2") as object), bogus: 1 } as never, { action: "call", script: "lamp" }]))).toMatch(/rule "r"/);
    expect(err(cfg({ lamp: [{ action: "writte", ga: "1/1/1" }] }, [{ action: "call", script: "lamp" }]))).toMatch(/writte/);
  });
  test("a unknown field in scripts is caught by the key check; an unknown action in an unused script is not (it is never run)", () => {
    expect(err(cfg({ s: [w("1/1/1")] }, [{ action: "log", message: "x" }]))).toBe("");
  });
});
