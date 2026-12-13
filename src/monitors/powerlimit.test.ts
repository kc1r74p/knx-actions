import { describe, expect, test } from "bun:test";
import { PowerLimit, signalActive, type LimitEvent } from "./powerlimit";
import { RuleEngine } from "../core/engine";
import { conditionFailure } from "../operators/conditions";
import type { KnxTelegram } from "../core/events";
import { mqttTopics, readOnConnectFor } from "../core/runtime";
import { validate, type Config } from "../core/config";
import type { ActionContext } from "../core/actions";

const tg = (value: unknown): KnxTelegram => ({ interface: "house", ga: "0/7/5", src: "1.1.9", event: "write", value });

describe("power limit (§14a)", () => {
  test("signal values", () => {
    expect([true, 1, "ON", "active", false, 0, "off", "x"].map(signalActive)).toEqual([true, true, true, true, false, false, false, undefined]);
  });

  test("relay contact: start / end, invert, unknown until the first signal", () => {
    const evs: LimitEvent[] = [];
    const p = new PowerLimit({ ga: "0/7/5", invert: true }, (e) => evs.push(e));
    expect(p.limited).toBeUndefined();
    p.onTelegram(tg(true)); // closed contact = normal (inverted)
    expect([p.limited, evs]).toEqual([false, []]);
    p.onTelegram(tg(false));
    p.onTelegram({ ...tg(true), event: "read" }); // reads don't count
    p.onTelegram(tg(true));
    expect(evs).toEqual([{ kind: "limit", event: "start", limit: 4200, failsafe: false }, { kind: "limit", event: "end", failsafe: false }]);
  });

  test("mqtt bridge with a limit in W; heartbeat timeout -> failsafe; change while limited", () => {
    const evs: LimitEvent[] = [];
    const p = new PowerLimit({ mqtt: { topic: "eebus/lpc", path: "active", limitPath: "limit" }, timeout: "2m", failsafe: 3000 }, (e) => evs.push(e));
    const msg = (value: object) => ({ topic: "eebus/lpc", payload: JSON.stringify(value), value });
    const t0 = Date.now();
    p.onMqtt(msg({ active: true, limit: 6000 }));
    p.onMqtt(msg({ active: true, limit: 5000 }));
    p.check(t0 + 60_000);
    expect(p.limited).toBe(true);
    p.check(t0 + 130_000); // no message for 2 min
    expect(p.status()).toMatchObject({ limited: true, limit: 3000, failsafe: true });
    p.onMqtt(msg({ active: false }));
    expect(evs.map((e) => [e.event, e.limit, e.failsafe])).toEqual([["start", 6000, false], ["change", 5000, false], ["change", 3000, true], ["end", undefined, false]]);
  });

  test("engine: limit rules fire, start and end cancel each other; if.limited", async () => {
    const out: unknown[] = [];
    let limited: boolean | undefined;
    const ctx: ActionContext = {
      defaultInterface: "house", write: async (_i, _g, v) => void out.push(v), read: async () => {}, waitFor: async () => null, publish: async () => {},
      limited: () => limited,
    };
    const e = new RuleEngine([
      { name: "on", when: { type: "limit" }, then: [{ action: "write", ga: "0/0/1", value: "limit {{limit}} W", dpt: "16.001" }] },
      { name: "off", when: { type: "limit", event: "end" }, then: [{ action: "delay", for: "1h" }, { action: "write", ga: "0/0/1", value: "never", dpt: "16.001" }] },
    ], ctx);
    void e.onLimit({ kind: "limit", event: "end", failsafe: false }); // staged return, waits in its delay
    await e.onLimit({ kind: "limit", event: "start", limit: 4200, failsafe: false }); // cancels it
    expect(out).toEqual(["limit 4200 W"]);
    expect(e.runs()).toEqual({});
    limited = true;
    const feeds = { limited: () => limited };
    expect(conditionFailure({ limited: false }, new Date(), undefined, undefined, undefined, undefined, feeds)).toBe("power limit active");
    limited = undefined;
    expect(conditionFailure({ limited: false }, new Date(), undefined, undefined, undefined, undefined, feeds)).toBe("power limit unknown");
  });

  test("validation, subscription, read on connect", () => {
    const base = { knxInterfaces: [{ name: "house", host: "1.2.3.4" }], groupAddresses: { "0/7/5": { dpt: "1.001" } }, mqtt: { url: "mqtt://b" } };
    const cfg = (powerLimit: unknown, rule: object = {}) => ({ ...base, powerLimit, rules: [{ name: "r", when: { type: "limit" }, then: [], ...rule }] }) as unknown as Config;
    expect(() => validate(cfg({ ga: "0/7/5", timeout: "2m" }, { if: { limited: true } }))).not.toThrow();
    expect(readOnConnectFor(cfg({ ga: "0/7/5" }))).toEqual({ house: ["0/7/5"] });
    expect(mqttTopics(cfg({ mqtt: { topic: "eebus/lpc" } }))).toEqual(["eebus/lpc"]);
    expect(() => validate(cfg({ ga: "0/7/5", mqtt: { topic: "x" } }))).toThrow(/ga .* or mqtt .*, one of them/);
    expect(() => validate(cfg({ ga: "0/7/9" }))).toThrow(/must be listed in groupAddresses/);
    expect(() => validate(cfg({ mqtt: { topic: "a/#" } }))).toThrow(/without wildcards/);
    expect(() => validate(cfg({ ga: "0/7/5", timeout: "1s" }))).toThrow(/at least 10s/);
    expect(() => validate(cfg(undefined))).toThrow(/limit trigger needs the top-level "powerLimit"/);
  });
});
