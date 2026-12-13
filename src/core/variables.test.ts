import { describe, expect, test } from "bun:test";
import { Variables, type StateIO } from "./variables";
import { RuleEngine } from "./engine";
import { conditionFailure } from "../operators/conditions";
import { runAction, type ActionContext } from "./actions";
import { validate, type Config } from "./config";

const memIO = (files: Record<string, string> = {}): StateIO & { files: Record<string, string> } => ({
  files,
  read: (p) => files[p],
  write: (p, t) => void (files[p] = t),
});
const defs = { mode: { values: ["home", "away", "vacation"], default: "home" }, guests: {} };

describe("variables", () => {
  test("defaults, set, allowed values, saved and loaded again", () => {
    const io = memIO();
    const changes: unknown[] = [];
    const v = new Variables("/data/state.json", (...a) => void changes.push(a), io);
    v.configure(defs);
    expect([v.get("mode"), v.get("guests")]).toEqual(["home", undefined]);
    expect(v.set("mode", "away")).toBe(true);
    expect(v.set("mode", "away")).toBe(false); // no change, no event
    expect(() => v.set("mode", "party")).toThrow(/"party" is not one of "home", "away", "vacation"/);
    expect(() => v.set("nope", 1)).toThrow(/unknown variable/);
    v.set("guests", true);
    expect(changes).toEqual([["mode", "away", "home"], ["guests", true, undefined]]);
    const again = new Variables("/data/state.json", undefined, io);
    again.configure(defs);
    expect(again.status()).toEqual({ mode: "away", guests: true });
    again.configure({ mode: { values: ["home", "party"], default: "home" } }); // "away" no longer allowed
    expect(again.get("mode")).toBe("home");
    expect(again.get("guests")).toBeUndefined(); // no longer defined
  });

  test("a failing save keeps the value in memory", () => {
    const v = new Variables("/ro/state.json", undefined, { read: () => undefined, write: () => { throw new Error("read-only file system"); } });
    v.configure(defs);
    v.set("mode", "vacation");
    expect(v.get("mode")).toBe("vacation");
  });

  test("set action -> variable trigger; if.variable; dry run doesn't set", async () => {
    const out: unknown[] = [];
    let engine: RuleEngine;
    const vars = new Variables(undefined, (n, val, prev) => void engine.onVariable(n, val, prev));
    vars.configure(defs);
    const ctx: ActionContext = {
      defaultInterface: "h", write: async (_i, _g, val) => void out.push(val), read: async () => {}, waitFor: async () => null, publish: async () => {},
      variable: (n) => vars.get(n), setVariable: (n, val) => void vars.set(n, val),
    };
    engine = new RuleEngine([
      { name: "leave", when: { type: "variable", name: "mode", value: "vacation" }, then: [{ action: "write", ga: "0/0/1", value: "{{name}} {{previous}} -> {{value}}", dpt: "16.001" }] },
    ], ctx);
    await runAction({ action: "set", variable: "mode", value: "{{value}}" }, ctx, { topic: "t", payload: "vacation", value: "vacation" });
    await Bun.sleep(1);
    expect(out).toEqual(["mode home -> vacation"]);
    const feeds = { variable: (n: string) => vars.get(n) };
    expect(conditionFailure({ variable: { mode: "vacation" } }, new Date(), undefined, undefined, undefined, undefined, feeds)).toBeNull();
    expect(conditionFailure({ variable: { mode: "home" } }, new Date(), undefined, undefined, undefined, undefined, feeds)).toBe('variable mode is "vacation" (want = "home")');
    expect(conditionFailure({ variable: { guests: true } }, new Date(), undefined, undefined, undefined, undefined, feeds)).toBe("variable guests unknown");
    expect(await runAction({ action: "set", variable: "mode", value: "home" }, { ...ctx, dryRun: true })).toBe('dry run: set mode = "home"');
    expect(vars.get("mode")).toBe("vacation");
  });

  test("validation", () => {
    const cfg = (rule: object, variables: unknown = defs) => ({ knxInterfaces: [], variables, rules: [{ name: "r", when: { type: "schedule", at: "07:00" }, then: [], ...rule }] }) as unknown as Config;
    expect(() => validate(cfg({ when: { type: "variable", name: "mode", value: "away" }, if: { variable: { mode: "home", guests: true } }, then: [{ action: "set", variable: "mode", value: "away" }] }))).not.toThrow();
    expect(() => validate(cfg({ then: [{ action: "set", variable: "mode", value: "party" }] }))).toThrow(/"party" is not one of variables.mode.values/);
    expect(() => validate(cfg({ then: [{ action: "set", variable: "x", value: 1 }] }))).toThrow(/unknown variable "x"/);
    expect(() => validate(cfg({ then: [{ action: "set", variable: "mode", value: "{{value}}" }] }))).not.toThrow();
    expect(() => validate(cfg({ if: { variable: { mode: { above: 3 } } } }))).not.toThrow();
    expect(() => validate(cfg({}, { mode: { values: ["a"], default: "b" } }))).toThrow(/default must be one of values/);
    const { variables: _, ...none } = cfg({ then: [{ action: "set", variable: "mode", value: "away" }] });
    expect(() => validate(none as Config)).toThrow(/needs the top-level "variables"/);
  });
});
