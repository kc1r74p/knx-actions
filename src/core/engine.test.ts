import { describe, expect, test } from "bun:test";
import { conditionsMet } from "../operators/conditions";
import { matchesTelegram } from "../operators/match";
import { RuleEngine } from "./engine";
import type { KnxTelegram } from "./events";
import { parseDuration, validate, type Rule } from "./config";

const tg = (p: Partial<KnxTelegram> = {}): KnxTelegram => ({
  interface: "house", ga: "1/1/1", src: "1.1.5", event: "write", value: true, ...p,
});
const at = (h: number, m = 0, day = 1 /* mon */) => new Date(2026, 10, 29 + day, h, m); // 2026-11-29 is a Sunday

describe("matchesTelegram", () => {
  test("ga + value", () => {
    expect(matchesTelegram({ type: "telegram", ga: "1/1/1", value: true }, tg())).toBe(true);
    expect(matchesTelegram({ type: "telegram", ga: "1/1/1", value: false }, tg())).toBe(false);
    expect(matchesTelegram({ type: "telegram", ga: "1/1/2" }, tg())).toBe(false);
  });
  test("defaults to write events only", () => {
    expect(matchesTelegram({ type: "telegram" }, tg({ event: "response" }))).toBe(false);
    expect(matchesTelegram({ type: "telegram", event: ["write", "response"] }, tg({ event: "response" }))).toBe(true);
  });
  test("numeric thresholds", () => {
    const t = { type: "telegram" as const, above: 25 };
    expect(matchesTelegram(t, tg({ value: 26.1 }))).toBe(true);
    expect(matchesTelegram(t, tg({ value: 24 }))).toBe(false);
  });
});

describe("conditionsMet", () => {
  test("between wraps midnight", () => {
    const c = { between: ["22:00", "06:00"] as [string, string] };
    expect(conditionsMet(c, at(23))).toBe(true);
    expect(conditionsMet(c, at(3))).toBe(true);
    expect(conditionsMet(c, at(12))).toBe(false);
  });
  test("days", () => {
    expect(conditionsMet({ days: ["sat", "sun"] }, at(12, 0, 0))).toBe(true);
    expect(conditionsMet({ days: ["sat", "sun"] }, at(12, 0, 1))).toBe(false);
  });
});

describe("RuleEngine", () => {
  test("telegram rule writes to target, schedule rule fires at HH:MM", async () => {
    const writes: unknown[][] = [];
    const ctx = { write: async (...a: unknown[]) => void writes.push(a), read: async () => {}, waitFor: async () => null, publish: async () => {}, defaultInterface: "house" };
    const rules: Rule[] = [
      { name: "mirror", when: { type: "telegram", ga: "1/1/1" }, then: [{ action: "write", ga: "1/1/2", value: true, dpt: "1.001" }] },
      { name: "night", when: { type: "schedule", at: "23:30" }, then: [{ action: "write", interface: "house", ga: "1/1/2", value: false, dpt: "1.001" }] },
      { name: "off", enabled: false, when: { type: "telegram" }, then: [{ action: "write", ga: "9/9/9", value: 1, dpt: "5.010" }] },
    ];
    const e = new RuleEngine(rules, ctx);
    await e.onTelegram(tg());
    await e.onTick(at(23, 30));
    await e.onTick(at(23, 31));
    expect(writes).toEqual([
      ["house", "1/1/2", true, "1.001"],
      ["house", "1/1/2", false, "1.001"],
    ]);
  });
});

describe("timezone config", () => {
  const base = { interfaces: [{ name: "a", host: "h" }], rules: [] };
  test("accepts IANA zone, rejects garbage", () => {
    expect(() => validate({ ...base, timezone: "America/New_York" })).not.toThrow();
    expect(() => validate({ ...base, timezone: "Mars/Olympus" })).toThrow(/unknown IANA zone/);
  });
});

describe("cooldown", () => {
  test("parseDuration", () => {
    expect(parseDuration("90s")).toBe(90_000);
    expect(parseDuration("1h30m")).toBe(5_400_000);
    expect(parseDuration("1d")).toBe(86_400_000);
    expect(parseDuration("2 hours")).toBeNull();
    expect(parseDuration("")).toBeNull();
  });
  test("rule fires once, then is locked until cooldown expires", async () => {
    let n = 0;
    const ctx = { write: async () => void n++, read: async () => {}, waitFor: async () => null, publish: async () => {}, defaultInterface: "house" };
    const e = new RuleEngine(
      [{ name: "hot", cooldown: "2h", when: { type: "telegram", above: 26 }, then: [{ action: "write", ga: "3/1/1", value: true, dpt: "1.001" }] }],
      ctx,
    );
    await e.onTelegram(tg({ value: 27 }), at(12, 0));
    await e.onTelegram(tg({ value: 28 }), at(12, 30));
    await e.onTelegram(tg({ value: 28 }), at(13, 59));
    expect(n).toBe(1);
    await e.onTelegram(tg({ value: 28 }), at(14, 0));
    expect(n).toBe(2);
  });
  test("invalid cooldown rejected by validate", () => {
    const cfg = { interfaces: [{ name: "a", host: "h" }], rules: [{ name: "r", cooldown: "soon", when: { type: "schedule" as const, at: "10:00" }, then: [] }] };
    expect(() => validate(cfg)).toThrow(/cooldown/);
  });
});

describe("toggle a KNX light with two rules", () => {
  // the README pattern: one rule per direction, decided by the actuator's status object
  const press = { type: "telegram" as const, ga: "1/1/1", value: true };
  const rules: Rule[] = [
    { name: "on", when: press, if: { state: [{ ga: "1/1/12", value: false }] }, then: [{ action: "write", ga: "1/1/2", value: true }] },
    { name: "off", when: press, if: { state: [{ ga: "1/1/12", value: true }] }, then: [{ action: "write", ga: "1/1/2", value: false }] },
  ];
  const setup = (status: Record<string, unknown>) => {
    const writes: unknown[] = [];
    const engine = new RuleEngine(rules, {
      defaultInterface: "house",
      // like KnxHub: the written value is remembered only after the send went out
      write: async (_i, ga, value) => {
        await Bun.sleep(1);
        writes.push(value);
        status[ga] = value;
      },
      read: async () => {},
      waitFor: async () => null,
      publish: async () => {},
      state: (_i, ga) => status[ga],
    });
    return { engine, writes };
  };

  test("each press writes the opposite of the status, exactly once", async () => {
    const status: Record<string, unknown> = { "1/1/12": false };
    const { engine, writes } = setup(status);
    await engine.onTelegram(tg());
    status["1/1/12"] = true; // the actuator reports its new state
    await engine.onTelegram(tg());
    expect(writes).toEqual([true, false]);
  });

  test("also safe when the switching GA itself is the state (no status object)", async () => {
    const status: Record<string, unknown> = { "1/1/2": false };
    const own: Rule[] = rules.map((r) => ({ ...r, if: { state: [{ ga: "1/1/2", value: r.name === "off" }] } }));
    const writes: unknown[] = [];
    const engine = new RuleEngine(own, {
      defaultInterface: "house",
      write: async (_i, ga, value) => {
        await Bun.sleep(1);
        writes.push(value);
        status[ga] = value;
      },
      read: async () => {},
      waitFor: async () => null,
      publish: async () => {},
      state: (_i, ga) => status[ga],
    });
    await engine.onTelegram(tg());
    await engine.onTelegram(tg());
    await engine.onTelegram(tg());
    expect(writes).toEqual([true, false, true]);
  });

  test("unknown status: nothing happens", async () => {
    const { engine, writes } = setup({});
    await engine.onTelegram(tg());
    expect(writes).toEqual([]);
  });
});
