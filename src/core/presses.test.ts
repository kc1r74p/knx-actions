import { describe, expect, test } from "bun:test";
import { RuleEngine } from "./engine";
import type { KnxTelegram } from "./events";
import { parseDuration, validate, type Rule } from "./config";
import { runAction, type ActionContext } from "./actions";

const tg = (value: unknown = true): KnxTelegram => ({ interface: "house", ga: "1/1/1", src: "1.1.5", event: "write", value });
const ctx = (sent: unknown[]) =>
  ({ defaultInterface: "house", write: async (_i: string, _g: string, v: unknown) => void sent.push(v) }) as unknown as ActionContext;
const rule = (value?: boolean): Rule => ({
  name: "egg timer",
  when: { type: "presses", ga: "1/1/1", gap: "200ms", ...(value !== undefined && { value }) },
  then: [{ action: "write", ga: "1/1/2", value: "{{count}}" }],
});
const quiet = () => Bun.sleep(parseDuration("300ms")!);

describe("presses trigger", () => {
  test("fires once with the number of presses, then starts over", async () => {
    const sent: unknown[] = [];
    const engine = new RuleEngine([rule()], ctx(sent));
    await engine.onTelegram(tg(true));
    await engine.onTelegram(tg(false));
    await engine.onTelegram(tg(true));
    expect(sent).toEqual([]);
    await quiet();
    await engine.onTelegram(tg(true));
    await quiet();
    expect(sent).toEqual([3, 1]);
    engine.stop();
  });

  test("value counts only matching telegrams", async () => {
    const sent: unknown[] = [];
    const engine = new RuleEngine([rule(true)], ctx(sent));
    for (const v of [true, false, true, false]) await engine.onTelegram(tg(v));
    await quiet();
    expect(sent).toEqual([2]);
    engine.stop();
  });

  test("delay takes its length from the trigger", async () => {
    await runAction({ action: "delay", for: "{{count}}ms" }, ctx([]), { ...tg(), count: 5 });
    await expect(runAction({ action: "delay", for: "{{count}}m" }, ctx([]), tg())).rejects.toThrow("not a duration");
  });

  test("validation", () => {
    const base = { knxInterfaces: [{ name: "house", host: "192.168.1.10" }] };
    const check = (when: object, then: object[] = [{ action: "delay", for: "{{count}}m" }]) =>
      () => validate({ ...base, rules: [{ name: "r", when, then }] } as never);
    expect(check({ type: "presses", ga: "1/1/1" })).not.toThrow();
    expect(check({ type: "presses" })).toThrow("presses trigger needs");
    expect(check({ type: "presses", ga: "1/1/1", gap: "1m" })).toThrow("gap");
    expect(check({ type: "presses", ga: "1/1/1" }, [{ action: "delay", for: "soon" }])).toThrow("delay needs");
  });
});
