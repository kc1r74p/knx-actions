import { describe, expect, test } from "bun:test";
import { Persist, type Snapshot } from "./persist";
import { RuleEngine } from "./engine";
import { validate, type Config, type Rule } from "./config";
import type { ActionContext } from "./actions";

const mem = () => {
  const files = new Map<string, string>();
  return { files, io: { read: (p: string) => files.get(p), write: (p: string, t: string) => void files.set(p, t) } };
};

const ctx = (out: string[]): ActionContext => ({
  defaultInterface: "h",
  write: async (_i, ga) => void out.push(ga),
  read: async () => {},
  waitFor: async () => null,
  publish: async () => {},
});
const rules: Rule[] = [
  { name: "a", cooldown: "1h", when: { type: "telegram", ga: "1/1/1" }, then: [{ action: "write", ga: "1/1/2", value: true, dpt: "1.001" }] },
  { name: "b", maxFires: { count: 2, per: "1h" }, when: { type: "telegram", ga: "1/1/3" }, then: [{ action: "write", ga: "1/1/4", value: true, dpt: "1.001" }] },
];
const tg = (ga: string) => ({ interface: "h", ga, src: "1.1.1", event: "write" as const, value: true });

describe("Persist file", () => {
  test("saves only what changed, reads it back, survives garbage", () => {
    const { files, io } = mem();
    const p = new Persist("/d/runtime.json", io);
    expect(p.load()).toBeUndefined();
    const s: Snapshot = { version: 1, savedAt: 1000, locks: { a: 5000 }, fired: { a: 900 }, fires: {}, trips: {} };
    expect(p.save(s)).toBe(true);
    expect(p.save({ ...s, savedAt: 2000 })).toBe(false); // only the time changed
    expect(p.save({ ...s, locks: {} })).toBe(true);
    expect(new Persist("/d/runtime.json", io).load()).toMatchObject({ locks: {}, fired: { a: 900 } });
    files.set("/d/runtime.json", "{ nope");
    expect(new Persist("/d/runtime.json", io).load()).toBeUndefined();
    files.set("/d/runtime.json", JSON.stringify({ version: 2 }));
    expect(new Persist("/d/runtime.json", io).load()).toBeUndefined();
  });
});

describe("engine snapshot and restore", () => {
  test("a cooldown and the maxFires count survive a restart", async () => {
    const out: string[] = [];
    const e1 = new RuleEngine(rules, ctx(out));
    const t0 = new Date(1_000_000).getTime();
    await e1.onTelegram(tg("1/1/1"), new Date(t0)); // a: cooldown 1h
    await e1.onTelegram(tg("1/1/3"), new Date(t0));
    await e1.onTelegram(tg("1/1/3"), new Date(t0 + 1000)); // b: 2 of 2
    const snap = JSON.parse(JSON.stringify(e1.snapshot(t0 + 2000)));
    expect(Object.keys(snap.locks)).toEqual(["a"]);
    expect(snap.fires.b).toHaveLength(2);

    // a "restart": a new engine without memory fires again; one with the snapshot doesn't
    out.length = 0;
    const fresh = new RuleEngine(rules, ctx(out));
    await fresh.onTelegram(tg("1/1/1"), new Date(t0 + 60_000));
    expect(out).toEqual(["1/1/2"]);

    out.length = 0;
    const restored = new RuleEngine(rules, ctx(out));
    restored.restore(snap, t0 + 60_000);
    await restored.onTelegram(tg("1/1/1"), new Date(t0 + 60_000)); // still in its cooldown
    expect(out).toEqual([]);
    expect(restored.lastFired().a).toBe(t0);
    await restored.onTelegram(tg("1/1/1"), new Date(t0 + 3_700_000)); // an hour and a bit later: free again
    expect(out).toEqual(["1/1/2"]);
  });

  test("restore drops rules that are gone, old entries, and cooldowns that ended", () => {
    const e = new RuleEngine(rules, ctx([]));
    const now = 10 * 86_400_000;
    e.restore(
      { version: 1, savedAt: now - 1000, locks: { a: now - 5, gone: now + 5000 }, fired: { a: now - 8 * 86_400_000, b: now - 1000, gone: now }, fires: { b: [now - 9 * 86_400_000, now - 100] }, trips: {} },
      now,
    );
    expect(e.locks(now)).toEqual({});
    expect(Object.keys(e.lastFired())).toEqual(["b"]);
    expect(e.snapshot(now).fires).toEqual({ b: [now - 100] });
  });
});

describe("persist validation", () => {
  const err = (persist: unknown) => {
    try {
      validate({ knxInterfaces: [], persist, rules: [] } as unknown as Config);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  test("", () => {
    expect(err({})).toBe("");
    expect(err({ paused: true, maxAge: "1d" })).toBe("");
    expect(err("yes")).toMatch(/persist must be a mapping/);
    expect(err({ paused: "yes" })).toMatch(/paused must be true or false/);
    expect(err({ maxAge: "5s" })).toMatch(/maxAge must be a duration of at least 1m/);
    expect(err({ other: 1 })).toMatch(/unknown/);
  });
});
