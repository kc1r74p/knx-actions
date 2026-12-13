import { describe, expect, test } from "bun:test";
import { RuleEngine } from "./engine";
import { dryRunText, runAction, type ActionContext } from "./actions";
import { validate, type Config, type Rule } from "./config";
import { nextRun } from "../operators/sun";

const at = (h: number, m = 0, day = 1) => new Date(2026, 10, 29 + day, h, m); // 2026-11-30 is a Monday
const BERLIN = { latitude: 52.52, longitude: 13.405 };

function setup(rules: Rule[], paused = new Set<string>()) {
  const out: string[] = [];
  const ctx: ActionContext = {
    defaultInterface: "h",
    write: async (_i, _g, v) => void out.push(String(v)),
    read: async () => {},
    waitFor: async () => null,
    publish: async () => {},
    paused,
    setRuleEnabled: (name, enabled) => void (enabled ? paused.delete(name) : paused.add(name)),
  };
  return { out, ctx, e: new RuleEngine(rules, ctx), paused };
}
const say = (text: string) => [{ action: "write" as const, ga: "0/0/1", value: text, dpt: "16.001" }];

describe("schedule every", () => {
  test("fires on every multiple of the interval, counted from midnight", async () => {
    const { out, e } = setup([
      { name: "15m", when: { type: "schedule", every: "15m" }, then: say("q") },
      { name: "2h", when: { type: "schedule", every: "2h" }, then: say("h") },
    ]);
    for (const [h, m] of [[0, 0], [0, 7], [0, 15], [0, 30], [1, 0], [2, 0], [2, 1]] as const) await e.onTick(at(h, m));
    expect(out).toEqual(["q", "h", "q", "q", "q", "q", "h"]);
  });

  test("validation: at or every, whole minutes from 1m to 24h", () => {
    const cfg = (when: object) => ({ knxInterfaces: [], rules: [{ name: "r", when: { type: "schedule", ...when }, then: [] }] }) as unknown as Config;
    expect(() => validate(cfg({ every: "15m" }))).not.toThrow();
    expect(() => validate(cfg({ every: "1h30m" }))).not.toThrow();
    expect(() => validate(cfg({}))).toThrow(/needs at .* or every/);
    expect(() => validate(cfg({ at: "07:00", every: "1h" }))).toThrow(/at or every, not both/);
    expect(() => validate(cfg({ every: "30s" }))).toThrow(/whole minutes from 1m to 24h/);
    expect(() => validate(cfg({ every: "90s" }))).toThrow(/whole minutes/);
    expect(() => validate(cfg({ every: "2d" }))).toThrow(/whole minutes/);
  });
});

describe("nextRun", () => {
  test("at: later today, else tomorrow", () => {
    expect(nextRun({ at: "07:30" }, at(6, 0))).toEqual(at(7, 30));
    expect(nextRun({ at: "07:30" }, at(7, 30))).toEqual(at(7, 30, 2)); // the current minute counts as done
    expect(nextRun({ at: "07:30" }, at(22, 0))).toEqual(at(7, 30, 2));
  });

  test("every: the next multiple, or midnight", () => {
    expect(nextRun({ every: "15m" }, at(10, 7))).toEqual(at(10, 15));
    expect(nextRun({ every: "15m" }, at(10, 15))).toEqual(at(10, 30));
    expect(nextRun({ every: "7h" }, at(22, 0))).toEqual(at(0, 0, 2)); // 0, 7, 14, 21 -> midnight
  });

  test("sun times need a location; tomorrow uses tomorrow's sunset", () => {
    expect(nextRun({ at: "sunset" }, at(12, 0))).toBeNull();
    const today = nextRun({ at: "sunset" }, at(12, 0), BERLIN)!;
    expect(today.getDate()).toBe(30);
    expect(today > at(12, 0) && today < at(18, 0)).toBe(true); // afternoon in late November (any test zone)
    const tomorrow = nextRun({ at: "sunset" }, at(20, 0), BERLIN)!;
    expect(tomorrow.getDate()).toBe(1);
  });
});

describe("rule action (pause / resume until restart)", () => {
  test("a paused rule doesn't fire; resumed it does again", async () => {
    const { out, e, ctx, paused } = setup([{ name: "tick", when: { type: "schedule", every: "1m" }, then: say("tick") }]);
    await e.onTick(at(10, 0));
    await runAction({ action: "rule", rule: "tick", enabled: false }, ctx);
    expect([...paused]).toEqual(["tick"]);
    await e.onTick(at(10, 1));
    await runAction({ action: "rule", rule: "tick", enabled: "{{value}}" }, ctx, { kind: "variable", name: "x", value: "on" });
    await e.onTick(at(10, 2));
    expect(out).toEqual(["tick", "tick"]);
  });

  test("resume doesn't switch on a rule disabled in the config", async () => {
    const { out, e, ctx } = setup([{ name: "off", enabled: false, when: { type: "schedule", every: "1m" }, then: say("x") }]);
    await runAction({ action: "rule", rule: "off", enabled: true }, ctx);
    await e.onTick(at(10, 0));
    expect(out).toEqual([]);
  });

  test("dry run text; validation", () => {
    expect(dryRunText({ action: "rule", rule: "tick", enabled: false }, {} as ActionContext)).toBe('rule "tick" pause');
    const cfg = (a: object) =>
      ({ knxInterfaces: [], rules: [{ name: "tick", when: { type: "schedule", every: "1m" }, then: [] }, { name: "r", when: { type: "schedule", at: "07:00" }, then: [{ action: "rule", ...a }] }] }) as unknown as Config;
    expect(() => validate(cfg({ rule: "tick", enabled: false }))).not.toThrow();
    expect(() => validate(cfg({ rule: "tick", enabled: "{{value}}" }))).not.toThrow();
    expect(() => validate(cfg({ rule: "nope", enabled: false }))).toThrow(/unknown rule "nope"/);
    expect(() => validate(cfg({ rule: "tick", enabled: "yes" }))).toThrow(/enabled: true or false/);
  });
});
