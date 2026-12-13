import { describe, expect, test } from "bun:test";
import { aggregate } from "./aggregate";
import { conditionFailure } from "./conditions";
import { RuleEngine } from "../core/engine";
import type { KnxTelegram } from "../core/events";
import { validate, type Config } from "../core/config";
import { readOnConnectFor } from "../core/runtime";
import type { ActionContext } from "../core/actions";

const rooms = ["2/1/1", "2/1/2", "2/1/3"];
const rain = ["8/0/1", "8/0/2", "8/0/3"];

describe("aggregate", () => {
  test("min / max / avg / sum skip unknown values; count of matching values", () => {
    const v: Record<string, unknown> = { "2/1/1": 21.5, "2/1/2": 18.2, "8/0/1": true, "8/0/2": false, "8/0/3": true };
    const get = (ga: string) => v[ga];
    expect(aggregate({ gas: rooms, fn: "min" }, get)).toEqual({ value: 18.2, known: 2 });
    expect(aggregate({ gas: rooms, fn: "avg" }, get)).toEqual({ value: 19.85, known: 2 });
    expect(aggregate({ gas: rooms, fn: "sum" }, get).value).toBe(39.7);
    expect(aggregate({ gas: rain, fn: "count" }, get)).toEqual({ value: 2, known: 3 });
    expect(aggregate({ gas: rain, fn: "count", match: false }, get).value).toBe(1);
    expect(aggregate({ gas: ["9/9/1", "9/9/2"], fn: "max" }, get)).toEqual({ value: undefined, known: 0 });
  });

  test("if.aggregate: coldest room, 2 of 3 rain sensors", () => {
    const v: Record<string, unknown> = { "2/1/1": 21.5, "2/1/2": 17.4, "2/1/3": 20, "8/0/1": true, "8/0/2": false };
    const state = (c: { ga: string }) => v[c.ga];
    expect(conditionFailure({ aggregate: [{ gas: rooms, fn: "min", below: 18 }] }, new Date(), undefined, state)).toBeNull();
    expect(conditionFailure({ aggregate: [{ gas: rain, fn: "count", above: 1 }] }, new Date(), undefined, state)).toBe("count of 8/0/1, 8/0/2, 8/0/3 is 1 (want > 1)");
    expect(conditionFailure({ aggregate: [{ gas: ["9/9/1", "9/9/2"], fn: "avg", above: 1 }] }, new Date(), undefined, state)).toBe("avg of 9/9/1, 9/9/2 unknown");
  });

  test("trigger: mean wind of three sensors above 50 fires once on entering, uses the others' last values", async () => {
    const st: Record<string, unknown> = { "8/2/2": 40, "8/2/3": 45 };
    const out: unknown[] = [];
    const ctx: ActionContext = {
      defaultInterface: "house", write: async (_i, _g, v) => void out.push(v), read: async () => {}, waitFor: async () => null, publish: async () => {},
      state: (_i, ga) => st[ga],
    };
    const e = new RuleEngine([{ name: "storm", when: { type: "aggregate", gas: ["8/2/1", "8/2/2", "8/2/3"], fn: "avg", above: 50 }, then: [{ action: "write", ga: "0/0/1", value: "{{fn}} {{value}} from {{known}}", dpt: "16.001" }] }], ctx);
    const tg = (ga: string, value: number): KnxTelegram => ({ interface: "house", ga, src: "1.1.9", event: "write", value });
    const send = async (ga: string, v: number) => {
      await e.onTelegram(tg(ga, v));
      st[ga] = v; // like the hub, after the rules saw it
    };
    await send("8/2/1", 50); // baseline: avg 45
    await send("8/2/1", 80); // avg 55: fires
    await send("8/2/2", 60); // still above: no second fire
    await send("8/2/3", 0); // avg 46.7: left
    await send("8/2/3", 30); // avg 56.7: fires again
    await send("9/9/9", 99); // not one of them
    expect(out).toEqual(["avg 55 from 3", "avg 56.666667 from 3"]);
  });

  test("validation; aggregate GAs are read on connect", () => {
    const gas = Object.fromEntries([...rooms, ...rain].map((g) => [g, { dpt: g.startsWith("8") ? "1.005" : "9.001" }]));
    const cfg = (rule: object) => ({ knxInterfaces: [{ name: "house", host: "1.2.3.4" }], groupAddresses: gas, rules: [{ name: "r", when: { type: "schedule", at: "07:00" }, then: [], ...rule }] }) as unknown as Config;
    const ok = cfg({ when: { type: "aggregate", gas: rain, fn: "count", above: 1, for: "1m" }, if: { aggregate: [{ gas: rooms, fn: "min", below: 18 }] } });
    expect(() => validate(ok)).not.toThrow();
    expect(readOnConnectFor(ok)).toEqual({ house: [...rooms, ...rain] });
    expect(() => validate(cfg({ if: { aggregate: [{ gas: rooms, fn: "median", below: 1 }] } }))).toThrow(/fn must be one of: min, max, avg, sum, count/);
    expect(() => validate(cfg({ if: { aggregate: [{ gas: ["2/1/1"], fn: "min", below: 1 }] } }))).toThrow(/at least two group addresses/);
    expect(() => validate(cfg({ if: { aggregate: [{ gas: rooms, fn: "min" }] } }))).toThrow(/needs value, above or below/);
    expect(() => validate(cfg({ if: { aggregate: [{ gas: ["2/1/1", "7/7/7"], fn: "min", below: 1 }] } }))).toThrow(/7\/7\/7 must be listed in groupAddresses/);
    expect(() => validate(cfg({ when: { type: "aggregate", gas: rooms, fn: "min", match: 1 } }))).toThrow(/match only works with fn: count/);
  });
});
