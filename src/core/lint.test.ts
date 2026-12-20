import { describe, expect, test } from "bun:test";
import { lintConfig } from "./lint";
import type { Config, Rule } from "./config";

const cfg = (rules: Rule[], extra: Partial<Config> = {}): Config => ({ knxInterfaces: [{ name: "a", type: "Tunnel", ipAddr: "1.2.3.4" }] as never, rules, ...extra }) as Config;
const tg = (ga: string, extra: object = {}) => ({ type: "telegram" as const, ga, ...extra });
const wr = (ga: string, value: unknown) => [{ action: "write" as const, ga, value, dpt: "1.001" }];
const codes = (c: Config) => lintConfig(c).map((f) => f.code);

describe("lintConfig", () => {
  test("identical rules", () => {
    const r = (name: string): Rule => ({ name, when: tg("1/1/1"), then: wr("1/1/2", true) });
    expect(lintConfig(cfg([r("a"), r("b")]))[0]).toMatchObject({ code: "duplicate", level: "warn" });
  });

  test("same start, same condition, different value for one address", () => {
    const rules: Rule[] = [
      { name: "on", when: tg("1/1/1"), then: wr("1/1/2", true) },
      { name: "off", when: tg("1/1/1"), then: wr("1/1/2", false) },
    ];
    expect(lintConfig(cfg(rules))[0]!.message).toMatch(/write 1\/1\/2 differently \(true vs false\)/);
    // other conditions, other addresses, placeholders: no conflict
    expect(codes(cfg([rules[0]!, { ...rules[1]!, if: { days: ["sat"] } }]))).toEqual([]);
    expect(codes(cfg([rules[0]!, { ...rules[1]!, then: wr("1/1/3", false) }]))).toEqual([]);
    expect(codes(cfg([rules[0]!, { ...rules[1]!, then: wr("1/1/2", "{{value}}") }]))).toEqual([]);
  });

  test("two rules that start each other; a cooldown or a value filter stops the warning", () => {
    const a: Rule = { name: "a", when: tg("1/1/1"), then: wr("1/1/2", true) };
    const b: Rule = { name: "b", when: tg("1/1/2"), then: wr("1/1/1", true) };
    expect(lintConfig(cfg([a, b]))[0]).toMatchObject({ code: "loop" });
    expect(codes(cfg([{ ...a, cooldown: "5s" }, b]))).toEqual([]);
    expect(codes(cfg([{ ...a, when: tg("1/1/1", { value: true }) }, b]))).toEqual([]);
  });

  test("a rule that writes its own trigger: only with more than one interface", () => {
    const r: Rule = { name: "r", when: tg("1/1/1"), then: wr("1/1/1", true) };
    expect(codes(cfg([r]))).toEqual([]);
    const two = cfg([r], { knxInterfaces: [{ name: "a" }, { name: "b" }] as never });
    expect(lintConfig(two)[0]).toMatchObject({ code: "loop", rule: "r" });
  });

  test("unused addresses, disabled rules (info)", () => {
    const c = cfg([{ name: "r", when: tg("1/1/1"), then: wr("1/1/2", true) }, { name: "off", enabled: false, when: tg("9/9/9"), then: [] }], {
      groupAddresses: { "1/1/1": { dpt: "1.001" }, "1/1/2": { dpt: "1.001" }, "1/1/3": { dpt: "1.001", name: "Spare" } } as never,
    });
    const f = lintConfig(c);
    expect(f.map((x) => x.code)).toEqual(["unused-ga", "disabled"]);
    expect(f[0]!.message).toContain("1/1/3");
    expect(f.every((x) => x.level === "info")).toBe(true);
  });
});
