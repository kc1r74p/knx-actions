import { describe, expect, test } from "bun:test";
import { conditionsMet } from "../operators/conditions";
import { RuleEngine } from "./engine";
import type { KnxTelegram } from "./events";
import { parseDuration, validate, type Config, type Rule } from "./config";
import type { ActionContext } from "./actions";

const tg = (p: Partial<KnxTelegram> = {}): KnxTelegram => ({
  interface: "house", ga: "1/1/1", src: "1.1.5", event: "write", value: true, ...p,
});

function fakeCtx(state: Record<string, unknown> = {}) {
  const writes: unknown[][] = [];
  const ctx: ActionContext = {
    defaultInterface: "house",
    write: async (...a) => void writes.push(a),
    read: async () => {},
    waitFor: async () => null,
    publish: async () => {},
    state: (iface, ga) => state[`${iface} ${ga}`],
  };
  return { ctx, writes };
}

describe("parseDuration", () => {
  test("milliseconds", () => {
    expect(parseDuration("500ms")).toBe(500);
    expect(parseDuration("1m30s250ms")).toBe(90_250);
    expect(parseDuration("5m")).toBe(300_000); // still minutes, not "5" + "m"s
  });
});

describe("if.state", () => {
  const now = new Date(2026, 11, 7, 12);
  test("matches the last known value; unknown never matches", () => {
    const state = { "house 2/1/1": true, "house 4/2/1": 27.5 };
    const look = (c: { ga: string; interface?: string }) => state[`${c.interface ?? "house"} ${c.ga}` as keyof typeof state];
    expect(conditionsMet({ state: [{ ga: "2/1/1", value: true }] }, now, undefined, look)).toBe(true);
    expect(conditionsMet({ state: [{ ga: "2/1/1", value: false }] }, now, undefined, look)).toBe(false);
    expect(conditionsMet({ state: [{ ga: "4/2/1", above: 25 }, { ga: "2/1/1", value: true }] }, now, undefined, look)).toBe(true);
    expect(conditionsMet({ state: [{ ga: "4/2/1", below: 25 }] }, now, undefined, look)).toBe(false);
    expect(conditionsMet({ state: [{ ga: "9/9/9", value: true }] }, now, undefined, look)).toBe(false);
    expect(conditionsMet({ state: [{ ga: "2/1/1", value: true }] }, now)).toBe(false); // no lookup at all
  });

  test("engine asks ctx.state with the default interface", async () => {
    const { ctx, writes } = fakeCtx({ "house 2/1/1": true });
    const rules: Rule[] = [
      { name: "open", when: { type: "telegram", ga: "1/1/1" }, if: { state: [{ ga: "2/1/1", value: true }] }, then: [{ action: "write", ga: "1/1/2", value: 1, dpt: "5.010" }] },
      { name: "closed", when: { type: "telegram", ga: "1/1/1" }, if: { state: [{ ga: "2/1/1", value: false }] }, then: [{ action: "write", ga: "1/1/3", value: 1, dpt: "5.010" }] },
    ];
    await new RuleEngine(rules, ctx).onTelegram(tg());
    expect(writes).toEqual([["house", "1/1/2", 1, "5.010"]]);
  });

  test("validation", () => {
    const cfg = (state: unknown): Config =>
      ({
        knxInterfaces: [{ name: "house", host: "1.2.3.4" }],
        groupAddresses: { "2/1/1": { dpt: "1.019" } },
        rules: [{ name: "r", when: { type: "telegram" }, if: { state }, then: [] }],
      }) as Config;
    expect(() => validate(cfg([{ ga: "2/1/1", value: true }]))).not.toThrow();
    expect(() => validate(cfg([{ ga: "2/1/2", value: true }]))).toThrow(/must be listed in groupAddresses/);
    expect(() => validate(cfg([{ ga: "2/1/1" }]))).toThrow(/needs value, above or below/);
    expect(() => validate(cfg([{ ga: "2/1/1", value: true, interface: "x" }]))).toThrow(/unknown interface/);
    expect(() => validate(cfg({ ga: "2/1/1", value: true }))).toThrow(/must be a list/);
  });
});

describe("delay and mode", () => {
  const staircase = (mode?: "restart" | "parallel"): Rule => ({
    name: "staircase",
    mode,
    when: { type: "telegram", ga: "1/1/1" },
    then: [
      { action: "write", ga: "1/1/2", value: true, dpt: "1.001" },
      { action: "delay", for: "60ms" },
      { action: "write", ga: "1/1/2", value: false, dpt: "1.001" },
    ],
  });

  test("delay waits before the next action", async () => {
    const { ctx, writes } = fakeCtx();
    const t0 = Date.now();
    await new RuleEngine([staircase()], ctx).onTelegram(tg());
    expect(Date.now() - t0).toBeGreaterThanOrEqual(55);
    expect(writes.map((w) => w[2])).toEqual([true, false]);
  });

  test("restart (default): firing again cancels the waiting run, so the light stays on longer", async () => {
    const { ctx, writes } = fakeCtx();
    const e = new RuleEngine([staircase()], ctx);
    const first = e.onTelegram(tg());
    await Bun.sleep(30);
    expect(e.runs()).toEqual({ staircase: 1 });
    const second = e.onTelegram(tg());
    await Promise.all([first, second]);
    expect(writes.map((w) => w[2])).toEqual([true, true, false]); // one "off", from the second run
    expect(e.runs()).toEqual({});
  });

  test("parallel: both runs finish", async () => {
    const { ctx, writes } = fakeCtx();
    const e = new RuleEngine([staircase("parallel")], ctx);
    const first = e.onTelegram(tg());
    await Bun.sleep(30);
    await Promise.all([first, e.onTelegram(tg())]);
    expect(writes.map((w) => w[2])).toEqual([true, true, false, false]);
  });

  test("validation", () => {
    const cfg = (then: unknown, mode?: string): Config =>
      ({ knxInterfaces: [{ name: "house", host: "1.2.3.4" }], rules: [{ name: "r", mode, when: { type: "telegram" }, then }] }) as Config;
    expect(() => validate(cfg([{ action: "delay", for: "5m" }]))).not.toThrow();
    expect(() => validate(cfg([{ action: "delay" }]))).toThrow(/delay needs "for"/);
    expect(() => validate(cfg([{ action: "delay", for: "soon" }]))).toThrow(/delay needs "for"/);
    expect(() => validate(cfg([], "queued"))).toThrow(/mode must be/);
  });
});
