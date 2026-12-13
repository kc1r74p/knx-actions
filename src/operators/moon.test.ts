import { describe, expect, test } from "bun:test";
import { moonNow, moonPassed } from "./sun";
import { RuleEngine } from "../core/engine";
import { conditionFailure } from "./conditions";
import { validate, type Config } from "../core/config";
import type { ActionContext } from "../core/actions";

describe("moon", () => {
  test("moonPassed, also across the wrap at new moon", () => {
    expect(moonPassed("full", 0.49, 0.51)).toBe(true);
    expect(moonPassed("full", 0.51, 0.52)).toBe(false);
    expect(moonPassed("new", 0.99, 0.01)).toBe(true);
    expect(moonPassed("first-quarter", 0.99, 0.01)).toBe(false);
    expect(moonPassed("new", 0.5, 0.6)).toBe(false);
  });

  test("full moon on 3 Jan 2026 (about 10:03 UTC): fires once, if.moon", async () => {
    const out: unknown[] = [];
    const ctx: ActionContext = { defaultInterface: "h", write: async (_i, _g, v) => void out.push(v), read: async () => {}, waitFor: async () => null, publish: async () => {} };
    const e = new RuleEngine([{ name: "full", when: { type: "moon", phase: "full" }, then: [{ action: "write", ga: "0/0/1", value: "{{phase}}", dpt: "16.001" }] }], ctx);
    for (let h = 0; h < 48; h++) await e.onTick(new Date(Date.UTC(2026, 0, 2, h)));
    expect(out).toEqual(["full"]);
    const full = new Date(Date.UTC(2026, 0, 3, 10));
    expect(moonNow(full).illumination).toBeGreaterThan(99);
    expect(conditionFailure({ moon: { illumination: { above: 90 } } }, full)).toBeNull();
    expect(conditionFailure({ moon: { illumination: { below: 10 } } }, full)).toMatch(/^moon 99\.\d % lit/);
  });

  test("validation", () => {
    const cfg = (rule: object) => ({ knxInterfaces: [], rules: [{ name: "r", then: [], ...rule }] }) as unknown as Config;
    expect(() => validate(cfg({ when: { type: "moon", phase: "full" }, if: { moon: { waxing: true } } }))).not.toThrow();
    expect(() => validate(cfg({ when: { type: "moon", phase: "blue" } }))).toThrow(/moon phase must be one of/);
    expect(() => validate(cfg({ when: { type: "moon", phase: "new" }, if: { moon: { illumination: { above: 120 } } } }))).toThrow(/0-100/);
    expect(() => validate(cfg({ when: { type: "moon", phase: "new" }, if: { moon: {} } }))).toThrow(/needs illumination and\/or waxing/);
  });
});
