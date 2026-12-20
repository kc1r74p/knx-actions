import { describe, expect, test } from "bun:test";
import { RuleEngine } from "./engine";
import { validate, type Config, type Rule } from "./config";
import type { ActionContext } from "./actions";

function setup(extra: Partial<ActionContext> = {}) {
  const out: string[] = [];
  const paused = new Set<string>();
  const sent: { to: string[]; title?: string; message: string }[] = [];
  const ctx: ActionContext = {
    defaultInterface: "h",
    write: async (_i, ga, v) => void out.push(`${ga}=${v}`),
    read: async () => {},
    waitFor: async () => null,
    publish: async () => {},
    paused,
    setRuleEnabled: (name, enabled) => void (enabled ? paused.delete(name) : paused.add(name)),
    notify: async (m) => void sent.push(m),
    ...extra,
  };
  const rule: Rule = {
    name: "flappy",
    when: { type: "telegram", ga: "1/1/1" },
    maxFires: { count: 3, per: "1m", notify: "phone" },
    then: [{ action: "write", ga: "1/1/2", value: true, dpt: "1.001" }],
  };
  const e = new RuleEngine([rule], ctx);
  const fire = (at: number) => e.onTelegram({ interface: "h", ga: "1/1/1", src: "1.1.1", event: "write", value: true }, new Date(at));
  return { e, out, paused, sent, fire };
}

describe("maxFires circuit breaker", () => {
  test("runs up to count times, then pauses the rule, says why and notifies once", async () => {
    const { e, out, paused, sent, fire } = setup();
    for (let i = 0; i < 3; i++) await fire(1000 + i * 1000);
    expect(out).toHaveLength(3);
    await fire(5000); // the fourth within a minute
    expect(out).toHaveLength(3);
    expect(paused.has("flappy")).toBe(true);
    expect(e.trips()).toHaveProperty("flappy");
    expect(e.trace.list("flappy")["flappy"]!.map((t) => t.result).join("\n")).toMatch(/circuit breaker: 3 runs within 1m \(maxFires 3\)/);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: ["phone"], title: "Rule paused: flappy" });
    await fire(6000); // paused: the engine doesn't even look at it
    expect(out).toHaveLength(3);
    expect(sent).toHaveLength(1);
  });

  test("runs spread over more than `per` never trip it", async () => {
    const { out, paused, fire } = setup();
    for (let i = 0; i < 10; i++) await fire(1000 + i * 30_000); // two per minute
    expect(out).toHaveLength(10);
    expect(paused.size).toBe(0);
  });

  test("resuming starts the count again", async () => {
    const { out, paused, e, fire } = setup();
    for (let i = 0; i < 4; i++) await fire(1000 + i * 100);
    expect(paused.has("flappy")).toBe(true);
    paused.delete("flappy"); // the rule action `rule: flappy enabled: true`
    await fire(2000);
    expect(out).toHaveLength(4);
    expect(e.trips()).toHaveProperty("flappy"); // the first trip stays on record
  });

  test("a rule's cooldown skips don't count as runs", async () => {
    const { out, paused, e } = setup();
    const rule: Rule = { name: "cool", when: { type: "telegram", ga: "1/1/1" }, cooldown: "10s", maxFires: { count: 2, per: "1m" }, then: [{ action: "write", ga: "1/1/2", value: true, dpt: "1.001" }] };
    const eng = new RuleEngine([rule], { defaultInterface: "h", write: async (_i, ga) => void out.push(ga), read: async () => {}, waitFor: async () => null, publish: async () => {}, paused, setRuleEnabled: (n, en) => void (en ? paused.delete(n) : paused.add(n)) });
    for (let i = 0; i < 20; i++) await eng.onTelegram({ interface: "h", ga: "1/1/1", src: "1.1.1", event: "write", value: true }, new Date(1000 + i * 100)); // 2 s, one cooldown
    expect(out).toHaveLength(1);
    expect(paused.size).toBe(0);
    void e;
  });

  test("a dry-run copy (simulate) never trips the real rule", async () => {
    const { e, out, paused } = setup();
    const copy = e.dryRunCopy();
    for (let i = 0; i < 10; i++) await copy.onTelegram({ interface: "h", ga: "1/1/1", src: "x", event: "write", value: true }, new Date(1000 + i));
    expect(paused.size).toBe(0);
    expect(out).toEqual([]); // dry run: nothing written either
    copy.dispose();
  });

  test("validation", () => {
    const base = (maxFires: unknown, notify: Config["notify"] | null = { targets: { phone: { ntfy: { topic: "t" } } } } as never): Config =>
      ({ knxInterfaces: [{ name: "h", host: "1.2.3.4" }], groupAddresses: { "1/1/1": { dpt: "1.001" } }, ...(notify && { notify }), rules: [{ name: "r", when: { type: "telegram", ga: "1/1/1" }, maxFires, then: [{ action: "log", message: "x" }] }] }) as Config;
    const err = (c: Config) => {
      try {
        validate(c);
        return "";
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(err(base({ count: 20, per: "1h" }))).toBe("");
    expect(err(base({ count: 20, per: "1h", notify: ["phone"] }))).toBe("");
    expect(err(base(5))).toMatch(/maxFires must be a mapping/);
    expect(err(base({ count: 0, per: "1h" }))).toMatch(/count must be a whole number/);
    expect(err(base({ count: 5, per: "100ms" }))).toMatch(/per must be a duration of at least 1s/);
    expect(err(base({ count: 5, per: "1h", x: 1 }))).toMatch(/unknown field "x"/);
    expect(err(base({ count: 5, per: "1h", notify: "nobody" }))).toMatch(/must name targets of notify.targets \(phone\)/);
    expect(err(base({ count: 5, per: "1h", notify: "phone" }, null))).toMatch(/needs the top-level "notify"/);
  });
});
