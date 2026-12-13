import { describe, expect, test } from "bun:test";
import { runAction, type ActionContext } from "./actions";
import { validate, type Action, type Config } from "./config";
import { RuleEngine } from "./engine";
import { readOnConnectFor } from "./runtime";

const GAS = { "1/4/6": { name: "Bedroom dimmer", dpt: "5.001" }, "1/4/7": { name: "Bedroom dimmer status", dpt: "5.001" }, "8/0/1": { name: "Button", dpt: "1.001" } };
const cfg = (rules: object[]): Config => ({ knxInterfaces: [{ name: "house", host: "10.0.0.2" }], groupAddresses: GAS, rules }) as unknown as Config;
const rule = (o: object) => ({ name: "r", when: { type: "telegram", ga: "Button", value: true }, then: [{ action: "log", message: "x" }], ...o });
const errs = (c: Config) => {
  try {
    validate(c);
    return "";
  } catch (e) {
    return (e as Error).message;
  }
};

/** A recording context: every write with the time since the start. */
function ctx(known: Record<string, unknown> = {}) {
  const writes: { ga: string; value: unknown; ms: number }[] = [];
  const t0 = Date.now();
  const c = {
    defaultInterface: "house",
    write: async (_i: string, ga: string, value: unknown) => void writes.push({ ga, value, ms: Date.now() - t0 }),
    read: async () => {},
    waitFor: async () => null,
    publish: async () => {},
    state: (_i: string, ga: string) => known[ga],
  } as unknown as ActionContext;
  return { c, writes };
}
const fade = (o: object): Action => ({ action: "fade", ga: "1/4/6", ...o }) as Action;

describe("fade action", () => {
  test("writes the ramp: whole steps, the first at once, the last exactly `to`", async () => {
    const { c, writes } = ctx();
    await runAction(fade({ from: 0, to: 5, over: "250ms", every: "10ms" }), c);
    expect(writes.map((w) => w.value)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(writes[0]!.ms).toBeLessThan(40);
    expect(writes.at(-1)!.ms).toBeGreaterThanOrEqual(230);
    expect(writes.at(-1)!.ms).toBeLessThan(450);
    expect(writes.every((w) => w.ga === "1/4/6")).toBe(true);
  });

  test("without from it starts at the last known value, or at the status address's", async () => {
    const a = ctx({ "1/4/6": 80 });
    await runAction(fade({ to: 76, over: "100ms", every: "10ms" }), a.c);
    expect(a.writes.map((w) => w.value)).toEqual([80, 79, 78, 77, 76]);
    const b = ctx({ "1/4/6": 10, "1/4/7": 50 });
    await runAction(fade({ to: 48, over: "100ms", every: "10ms", state: "1/4/7" }), b.c);
    expect(b.writes.map((w) => w.value)).toEqual([50, 49, 48]);
  });

  test("an unknown start value is an error that says what to give", async () => {
    await expect(runAction(fade({ to: 0, over: "100ms" }), ctx().c)).rejects.toThrow(/its current value is not known: give from, or state/);
  });

  test("placeholders, and from == to is one write", async () => {
    const { c, writes } = ctx();
    await runAction(fade({ from: "{{start}}", to: "{{value}}", over: "100ms", every: "10ms" }), c, { kind: "webhook", start: 3, value: 5 } as never);
    expect(writes.map((w) => w.value)).toEqual([3, 4, 5]);
    const same = ctx();
    await runAction(fade({ from: 40, to: 40, over: "1h" }), same.c);
    expect(same.writes.map((w) => w.value)).toEqual([40]);
    await expect(runAction(fade({ from: 0, to: "{{nope}}", over: "100ms" }), ctx().c, { kind: "webhook" } as never)).rejects.toThrow(/to is not a number/);
  });

  test("canceling the run stops the fade where it is", async () => {
    const { c, writes } = ctx();
    const ac = new AbortController();
    const done = runAction(fade({ from: 0, to: 100, over: "2s", every: "20ms" }), c, undefined, ac.signal);
    await new Promise((r) => setTimeout(r, 120));
    ac.abort();
    await expect(done).rejects.toThrow(/canceled/);
    const n = writes.length;
    expect(n).toBeGreaterThan(1);
    expect(n).toBeLessThan(40);
    await new Promise((r) => setTimeout(r, 100));
    expect(writes).toHaveLength(n);
  });

  test("a rule with mode restart: pressing again starts the fade over", async () => {
    // not validated: the config wants at least 1s between steps, the test wants it fast
    const rules = [rule({ when: { type: "telegram", ga: "1/1/1" }, then: [{ action: "fade", ga: "1/4/6", from: 0, to: 50, over: "1s", every: "100ms" }] })] as unknown as Config["rules"];
    const x = ctx();
    const e = new RuleEngine(rules, x.c);
    const tg = { interface: "house", ga: "1/1/1", src: "1.1.1", event: "write", value: true } as never;
    void e.onTelegram(tg);
    await new Promise((r) => setTimeout(r, 350));
    const before = x.writes.length;
    void e.onTelegram(tg); // restart: the first run is canceled, a new one begins at 0
    await new Promise((r) => setTimeout(r, 60));
    expect(x.writes.slice(before).map((w) => w.value)[0]).toBe(0);
    e.stop();
  });

  test("a dry run says what it would do and writes nothing", async () => {
    const { c, writes } = ctx();
    const r = await runAction(fade({ from: 0, to: 60, over: "15m" }), { ...c, dryRun: true });
    expect(r).toBe("dry run: fade house 1/4/6 from 0 to 60 over 15m");
    expect(writes).toEqual([]);
  });
});

describe("fade config", () => {
  test("names work in ga and state; a good fade validates", () => {
    const c = cfg([rule({ then: [{ action: "fade", ga: "Bedroom dimmer", state: "Bedroom dimmer status", to: 0, over: "10m" }] })]);
    expect(errs(c)).toBe("");
    expect(c.rules[0]!.then[0]).toMatchObject({ ga: "1/4/6", state: "1/4/7" });
    expect(errs(cfg([rule({ then: [{ action: "fade", ga: "1/4/6", from: "{{value}}", to: "{{value}}", over: "15m", every: "5s" }] })]))).toBe("");
  });

  test("mistakes", () => {
    const bad = (a: object) => errs(cfg([rule({ then: [{ action: "fade", ga: "1/4/6", to: 0, over: "10m", ...a }] })]));
    expect(bad({ over: undefined })).toMatch(/needs "over", a duration from 1s to 24h/);
    expect(bad({ over: "500ms" })).toMatch(/needs "over"/);
    expect(bad({ over: "2d" })).toMatch(/needs "over"/);
    expect(bad({ to: undefined })).toMatch(/needs "to"/);
    expect(bad({ to: "up" })).toMatch(/needs "to"/);
    expect(bad({ from: "x" })).toMatch(/fade from must be a number/);
    expect(bad({ every: "100ms" })).toMatch(/every must be a duration of at least 1s/);
    expect(bad({ from: 0, state: "1/4/7" })).toMatch(/from or state, not both/);
    expect(bad({ state: "nope" })).toMatch(/is not a group address/);
    expect(bad({ ga: "9/9/9" })).toMatch(/needs a dpt/);
    expect(bad({ interface: "x" })).toMatch(/unknown interface "x"/);
    expect(errs(cfg([rule({ then: [{ action: "fade", group: "g", to: 0, over: "1m" }] })]))).toMatch(/unknown field "group"/);
  });

  test("a fade without a start value reads its address on connect (also nested)", () => {
    const c = cfg([
      rule({ then: [{ action: "fade", ga: "1/4/6", to: 0, over: "1m" }, { action: "repeat", times: 2, then: [{ action: "fade", ga: "1/4/6", state: "1/4/7", to: 5, over: "1m" }] }, { action: "fade", ga: "1/4/6", from: 10, to: 0, over: "1m" }] }),
    ]);
    validate(c);
    expect(readOnConnectFor(c).house).toEqual(["1/4/6", "1/4/7"]);
  });
});
