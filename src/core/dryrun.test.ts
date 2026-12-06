import { describe, expect, test } from "bun:test";
import { dryRunText, runAction, type ActionContext } from "./actions";
import { conditionFailure } from "../operators/conditions";
import { RuleEngine } from "./engine";
import type { KnxTelegram } from "./events";
import { describeEvent, Trace } from "./trace";
import type { Rule } from "./config";

const tg = (p: Partial<KnxTelegram> = {}): KnxTelegram => ({ interface: "house", ga: "1/1/1", src: "1.1.5", event: "write", value: true, ...p });

function ctx(dryRun: boolean) {
  const calls: string[] = [];
  const c: ActionContext = {
    defaultInterface: "house",
    write: async (_i, ga) => void calls.push(`write ${ga}`),
    read: async (_i, ga) => void calls.push(`read ${ga}`),
    waitFor: async () => null,
    publish: async (topic) => void calls.push(`mqtt ${topic}`),
    dryRun,
  };
  return { c, calls };
}

describe("dry run", () => {
  test("changing actions are described, not run; reads, logs and delays still run", async () => {
    const { c, calls } = ctx(true);
    expect(await runAction({ action: "write", ga: "1/1/2", value: "{{value}}", dpt: "1.001", verify: { ga: "1/1/12" } }, c, tg())).toBe(
      "dry run: write house 1/1/2 = true (verify via 1/1/12)",
    );
    expect(await runAction({ action: "mqtt", topic: "a/{{ga}}", payload: { v: "{{value}}" }, retain: true }, c, tg())).toBe('dry run: mqtt a/1/1/1 {"v":true} (retain)');
    expect(await runAction({ action: "webhook", url: "https://x.example/hook" }, c)).toBe("dry run: webhook POST https://x.example/hook");
    expect(await runAction({ action: "read", ga: "1/1/12" }, c)).toBeUndefined();
    expect(await runAction({ action: "delay", for: "1ms" }, c)).toBeUndefined();
    expect(calls).toEqual(["read 1/1/12"]);
  });
  test("secrets stay out of the text", () => {
    const { c } = ctx(true);
    const t = dryRunText({ action: "hue", bridge: "10.0.0.5", key: "SECRET", room: "Kitchen", on: true }, c);
    expect(t).toBe('hue 10.0.0.5 {"room":"Kitchen","on":true}');
    expect(dryRunText({ action: "webhook", url: "https://x.example", headers: { authorization: "Bearer SECRET" } }, c)).not.toContain("SECRET");
  });
  test("off: actions run", async () => {
    const { c, calls } = ctx(false);
    expect(await runAction({ action: "write", ga: "1/1/2", value: true, dpt: "1.001" }, c)).toBeUndefined();
    expect(calls).toEqual(["write 1/1/2"]);
  });
  test("the engine notes the dry run in the trace", async () => {
    const { c, calls } = ctx(true);
    const e = new RuleEngine([{ name: "r", when: { type: "telegram", ga: "1/1/1" }, then: [{ action: "write", ga: "1/1/2", value: false, dpt: "1.001" }] }], c);
    await e.onTelegram(tg());
    expect(calls).toEqual([]);
    expect(e.trace.list().r!.map((x) => x.result)).toEqual(["fired", "dry run: write house 1/1/2 = false"]);
  });
});

describe("trace", () => {
  test("why a rule didn't fire: value, conditions, cooldown, action error", async () => {
    const { c } = ctx(false);
    c.write = async () => {
      throw new Error("interface not connected");
    };
    const rules: Rule[] = [
      { name: "night", when: { type: "telegram", ga: "1/1/1", value: true }, if: { between: ["22:00", "06:00"] }, cooldown: "1m", then: [{ action: "write", ga: "1/1/2", value: true, dpt: "1.001" }] },
    ];
    const e = new RuleEngine(rules, c);
    await e.onTelegram(tg({ value: false }), new Date(2026, 11, 7, 23));
    await e.onTelegram(tg(), new Date(2026, 11, 7, 12));
    await e.onTelegram(tg(), new Date(2026, 11, 7, 23));
    await e.onTelegram(tg(), new Date(2026, 11, 7, 23, 0, 30));
    const t = e.trace.list("night").night!;
    expect(t.map((x) => x.result)).toEqual([
      "no match: value false",
      "skipped: outside 22:00-06:00",
      "fired",
      "action write failed: interface not connected",
      "skipped: cooldown (30s left)",
    ]);
    expect(t[0]!.trigger).toBe("telegram 1/1/1 write false from 1.1.5");
  });
  test("keeps the last entries per rule, filters by rule and time", () => {
    const tr = new Trace(3);
    for (let i = 0; i < 5; i++) tr.add("a", `r${i}`);
    tr.add("b", "x", "schedule");
    expect(tr.list("a").a!.map((x) => x.result)).toEqual(["r2", "r3", "r4"]);
    expect(tr.list().b![0]!.trigger).toBe("schedule");
    expect(tr.list(undefined, Date.now() + 60_000)).toEqual({});
  });
  test("conditionFailure messages", () => {
    const now = new Date(2026, 11, 7, 12); // a Monday
    expect(conditionFailure({ days: ["sat", "sun"] }, now)).toBe("today is mon (want sat, sun)");
    expect(conditionFailure({ state: [{ ga: "2/1/1", value: true }] }, now, undefined, () => false)).toBe("state 2/1/1 is false (want = true)");
    expect(conditionFailure({ state: [{ ga: "2/1/1", above: 20 }] }, now)).toBe("state 2/1/1 unknown");
    expect(conditionFailure({ away: ["anna", "ben"] }, now, undefined, undefined, (p) => p === "ben")).toBe("not away: ben");
    expect(conditionFailure({ grid: "up" }, now, undefined, undefined, undefined, () => "down")).toBe("grid is down (want up)");
    expect(conditionFailure({ days: ["mon"] }, now)).toBeNull();
  });
  test("describeEvent", () => {
    expect(describeEvent({ topic: "a/b", payload: "on", value: "on" })).toBe("mqtt a/b on");
    expect(describeEvent({ event: "down", reason: "L1 0 V", since: "x" })).toBe("grid down (L1 0 V)");
    expect(describeEvent({ field: "gusts", value: 70 })).toBe("weather gusts = 70");
  });
});
