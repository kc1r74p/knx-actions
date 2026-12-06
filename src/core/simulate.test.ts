import { describe, expect, test } from "bun:test";
import { RuleEngine } from "./engine";
import type { ActionContext } from "./actions";
import type { Rule } from "./config";
import { simulate } from "./simulate";
import { metrics } from "./metrics";

function setup(rules: Rule[], values: Record<string, unknown> = {}) {
  const sent: string[] = [];
  const ctx: ActionContext = {
    defaultInterface: "house",
    write: async (_i, ga, v) => void sent.push(`write ${ga} ${v}`),
    read: async (_i, ga) => void sent.push(`read ${ga}`),
    waitFor: async () => null,
    publish: async (t) => void sent.push(`mqtt ${t}`),
    state: (_i, ga) => values[ga],
  };
  return { engine: new RuleEngine(rules, ctx), sent };
}
const press = { interface: "house", ga: "1/1/1", src: "1.1.5", event: "write" as const, value: true };

describe("simulate on a dry-run copy", () => {
  const rules: Rule[] = [
    {
      name: "hall",
      cooldown: "1h",
      when: { type: "telegram", ga: "1/1/1", value: true },
      if: { state: [{ ga: "1/1/12", value: false }] },
      then: [{ action: "read", ga: "1/1/12" }, { action: "write", ga: "1/1/2", value: true }],
    },
  ];

  test("nothing sent (reads neither), live engine untouched, live values used", async () => {
    const { engine, sent } = setup(rules, { "1/1/12": false });
    const before = metrics.ruleFired.get({ rule: "hall" });
    const r = await simulate({ ga: "1/1/1", value: true }, { engine, defaultInterface: "house" });
    expect("trace" in r && r.trace.hall!.map((t) => t.result)).toEqual(["fired", "dry run: write house 1/1/2 = true"]);
    expect(sent).toEqual([]);
    expect(engine.trace.list()).toEqual({});
    expect(engine.locks()).toEqual({});
    expect(engine.lastFired()).toEqual({});
    expect(metrics.ruleFired.get({ rule: "hall" })).toBe(before);
  });

  test("the copy sees the live cooldown", async () => {
    const { engine, sent } = setup(rules, { "1/1/12": false });
    await engine.onTelegram(press);
    expect(sent).toEqual(["read 1/1/12", "write 1/1/2 true"]);
    const r = await simulate({ ga: "1/1/1", value: true }, { engine, defaultInterface: "house" });
    expect("trace" in r && r.trace.hall![0]!.result).toMatch(/^skipped: cooldown/);
  });

  test("draft rules replace same-named ones", async () => {
    const { engine } = setup(rules, { "1/1/12": true });
    const draft: Rule[] = [{ name: "hall", when: { type: "telegram", ga: "1/1/1" }, then: [{ action: "write", ga: "1/1/3", value: 1 }] }];
    const r = await simulate({ ga: "1/1/1", value: true }, { engine, defaultInterface: "house" }, draft);
    expect("trace" in r && r.trace.hall!.map((t) => t.result)).toEqual(["fired", "dry run: write house 1/1/3 = 1"]);
  });

  test("a delay still waiting is canceled when the simulation ends", async () => {
    const { engine, sent } = setup([{ name: "late", when: { type: "telegram", ga: "1/1/1" }, then: [{ action: "delay", for: "100ms" }, { action: "write", ga: "1/1/2", value: true }] }]);
    const r = await simulate({ ga: "1/1/1", value: true }, { engine, defaultInterface: "house", waitMs: 10 });
    expect("trace" in r && r.trace.late?.[0]?.result).toBe("fired");
    await Bun.sleep(150);
    expect(engine.runs()).toEqual({});
    expect(sent).toEqual([]);
  });

  test("unknown event: help text", async () => {
    const { engine } = setup(rules);
    expect(await simulate({ nope: 1 }, { engine, defaultInterface: "house" })).toMatchObject({ error: expect.stringContaining('"ga"') });
  });
});
