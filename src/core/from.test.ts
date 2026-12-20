import { describe, expect, test } from "bun:test";
import { RuleEngine } from "./engine";
import { validate, type Config, type Rule } from "./config";
import type { ActionContext } from "./actions";

const run = (rule: Rule) => {
  const out: string[] = [];
  const ctx: ActionContext = { defaultInterface: "h", write: async (_i, ga) => void out.push(ga), read: async () => {}, waitFor: async () => null, publish: async () => {} };
  const e = new RuleEngine([rule], ctx);
  return { e, out, tg: (value: unknown, ga = "1/1/1") => e.onTelegram({ interface: "h", ga, src: "1.1.1", event: "write", value }), mq: (value: unknown, topic = "a/b") => e.onMqtt({ topic, payload: JSON.stringify(value), value } as never) };
};
const then: Rule["then"] = [{ action: "write", ga: "9/9/9", value: true, dpt: "1.001" }];

describe("from on a telegram trigger", () => {
  test("fires on A to B, not on the first value, not on a repeat, not on other changes", async () => {
    const { out, tg, e } = run({ name: "r", when: { type: "telegram", ga: "1/1/1", from: 100, value: 0 }, then });
    await tg(0); // first value: the baseline
    await tg(100);
    await tg(100); // a repeat is no change
    expect(out).toEqual([]);
    await tg(0); // 100 -> 0
    expect(out).toEqual(["9/9/9"]);
    await tg(50);
    await tg(0); // 50 -> 0: not from 100
    expect(out).toHaveLength(1);
    await tg(100);
    await tg(0);
    expect(out).toHaveLength(2);
    expect(e.trace.list("r")["r"]!.map((t) => t.result).join("\n")).toMatch(/no match: changed from 50, not from 100/);
  });
  test("from alone: any change away from that value", async () => {
    const { out, tg } = run({ name: "r", when: { type: "telegram", ga: "1/1/1", from: true }, then });
    await tg(true);
    await tg(false); // true -> false
    await tg(true); // false -> true: not from true
    await tg(false);
    expect(out).toHaveLength(2);
  });
  test("each address has its own previous value", async () => {
    const { out, tg } = run({ name: "r", when: { type: "telegram", ga: "1/1/1", from: true, value: false }, then });
    await tg(true, "1/1/1");
    await tg(false, "1/1/2"); // another address: not this rule
    await tg(false, "1/1/1");
    expect(out).toHaveLength(1);
  });
});

describe("from on mqtt and variable triggers", () => {
  test("mqtt: per topic, with a path", async () => {
    const { out, mq } = run({ name: "r", when: { type: "mqtt", topic: "z/door", path: "state", from: "open", value: "closed" }, then });
    const m = (state: string) => mq({ state }, "z/door");
    await m("open");
    await m("closed"); // open -> closed
    await m("closed"); // a repeat
    await m("open");
    await m("closed");
    expect(out).toHaveLength(2);
  });
  test("variable: the previous value comes with the change", async () => {
    const out: string[] = [];
    const ctx: ActionContext = { defaultInterface: "h", write: async (_i, ga) => void out.push(ga), read: async () => {}, waitFor: async () => null, publish: async () => {} };
    const e = new RuleEngine([{ name: "r", when: { type: "variable", name: "mode", from: "away", value: "home" }, then }], ctx);
    await e.onVariable("mode", "home", "sleep");
    expect(out).toEqual([]);
    await e.onVariable("mode", "home", "away");
    expect(out).toEqual(["9/9/9"]);
    await e.onVariable("mode", "away", "home");
    expect(out).toHaveLength(1);
  });
});

describe("from validation", () => {
  const base = (when: object, extra: Partial<Config> = {}): Config =>
    ({ knxInterfaces: [{ name: "h", host: "1.2.3.4" }], groupAddresses: { "1/1/1": { dpt: "1.001" } }, mqtt: { url: "mqtt://x" }, variables: { mode: { values: ["home", "away"], default: "home" } }, rules: [{ name: "r", when, then: [{ action: "log", message: "x" }] }], ...extra }) as Config;
  const err = (c: Config) => {
    try {
      validate(c);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  test("", () => {
    expect(err(base({ type: "telegram", ga: "1/1/1", from: true, value: false }))).toBe("");
    expect(err(base({ type: "mqtt", topic: "a/b", from: "x", value: "y" }))).toBe("");
    expect(err(base({ type: "variable", name: "mode", from: "away", value: "home" }))).toBe("");
    expect(err(base({ type: "telegram", gas: ["1/1/1", "1/1/1"], from: true }))).toMatch(/from follows one address/);
    expect(err(base({ type: "mqtt", topic: "a/+", from: 1 }))).toMatch(/from follows one source/);
    expect(err(base({ type: "telegram", ga: "1/1/1", from: true, value: true }))).toMatch(/from and value are the same/);
    expect(err(base({ type: "telegram", ga: "1/1/1", from: true, value: false, for: "1m" }))).toMatch(/from can't be combined with increase, for/);
    expect(err(base({ type: "variable", name: "mode", from: "away", value: "away" }))).toMatch(/from and value are the same/);
    expect(err(base({ type: "variable", name: "mode", from: "party" }))).toMatch(/party/);
    expect(err(base({ type: "http", url: "http://x", every: "1m", from: 1 }))).toMatch(/unknown field "from"/);
  });
});
