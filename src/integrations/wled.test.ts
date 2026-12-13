import { afterAll, describe, expect, test } from "bun:test";
import { parseColor, wledState, wledUrl } from "./wled";
import { runAction, type ActionContext } from "../core/actions";
import { RuleEngine } from "../core/engine";
import type { KnxTelegram } from "../core/events";
import { validate, type Rule, type WledAction } from "../core/config";

// Fake WLED controller: records POSTs to /json/state, answers like WLED ({"success":true}).
const got: { path: string; body: any }[] = [];
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    got.push({ path, body: await req.json() });
    if (path.startsWith("/broken")) return new Response("nope", { status: 500 });
    return Response.json({ success: !JSON.stringify(got.at(-1)!.body).includes("reject") });
  },
});
afterAll(() => server.stop(true));
const HOST = `localhost:${server.port}`;

const ctx: ActionContext = {
  defaultInterface: "house",
  write: async () => {},
  read: async () => {},
  waitFor: async () => null,
  publish: async () => {},
};
const w = (a: Omit<WledAction, "action" | "host">, host = HOST): WledAction => ({ action: "wled", host, ...a });
const tg = (ga: string, value: unknown): KnxTelegram => ({ interface: "house", ga, src: "1.1.9", event: "write", value });

/** Run rules against one telegram, return the WLED bodies sent. */
async function fire(rules: Rule[], t: KnxTelegram) {
  got.length = 0;
  await new RuleEngine(rules, ctx).onTelegram(t);
  return got.map((g) => g.body);
}

describe("wledState mapping", () => {
  test("friendly fields -> WLED JSON", () => {
    expect(wledState(w({ on: true, brightness: 50, preset: 3, transition: "2s" }))).toEqual({ on: true, bri: 128, ps: 3, tt: 20 });
    expect(wledState(w({ on: "toggle" }))).toEqual({ on: "t" });
    expect(wledState(w({ cct: 128 }))).toEqual({ seg: [{ cct: 128 }] });
    expect(() => wledState(w({ cct: 300 }))).toThrow("cct");
    expect(wledState(w({ color: "#ff8800", effect: 9, segment: 1, transition: 0.5 }))).toEqual({ tt: 5, seg: [{ id: 1, col: [[255, 136, 0]], fx: 9 }] });
  });
  test("brightness implies on/off unless given", () => {
    expect(wledState(w({ brightness: 0 }))).toEqual({ bri: 0, on: false });
    expect(wledState(w({ brightness: 100, on: false }))).toEqual({ on: false, bri: 255 });
  });
  test("raw state passes through and wins", () => {
    expect(wledState(w({ on: true, state: { on: false, nl: { on: true, dur: 30 } } }))).toEqual({ on: false, nl: { on: true, dur: 30 } });
  });
  test("bad rendered values throw", () => {
    expect(() => wledState(w({ on: "{{value}}" }), { topic: "x", value: "maybe", payload: "maybe" })).toThrow(/on must be/);
  });
  test("parseColor / wledUrl", () => {
    expect(parseColor("00ff00")).toEqual([0, 255, 0]);
    expect(parseColor([1, 2, 3])).toEqual([1, 2, 3]);
    expect(parseColor("red")).toBeNull();
    expect(wledUrl("192.168.1.50")).toBe("http://192.168.1.50/json/state");
    expect(wledUrl("wled.local:8080/")).toBe("http://wled.local:8080/json/state");
    expect(wledUrl("https://wled.example")).toBe("https://wled.example/json/state");
  });
});

// The README examples, run for real against the fake controller.
describe("README examples", () => {
  test("on/off: a KNX switch (DPT 1.001) mirrored to WLED", async () => {
    const rules: Rule[] = [{ name: "on/off", when: { type: "telegram", ga: "5/1/1" }, then: [w({ on: "{{value}}" })] }];
    expect(await fire(rules, tg("5/1/1", true))).toEqual([{ on: true }]);
    expect(await fire(rules, tg("5/1/1", false))).toEqual([{ on: false }]);
  });

  test("toggle: one push button", async () => {
    const rules: Rule[] = [{ name: "toggle", when: { type: "telegram", ga: "5/1/2", value: true }, then: [w({ on: "toggle" })] }];
    expect(await fire(rules, tg("5/1/2", true))).toEqual([{ on: "t" }]);
    expect(await fire(rules, tg("5/1/2", false))).toEqual([]); // release ignored
  });

  test("scene switch: KNX scene (DPT 17.001, 0-based) -> WLED presets", async () => {
    const scene = (n: number, preset: number): Rule => ({
      name: `scene ${n + 1}`,
      when: { type: "telegram", ga: "5/1/3", value: n },
      then: [w({ preset, transition: "1s" })],
    });
    const rules = [scene(0, 1), scene(1, 2), scene(2, 5)];
    expect(await fire(rules, tg("5/1/3", 1))).toEqual([{ ps: 2, tt: 10 }]);
    expect(await fire(rules, tg("5/1/3", 2))).toEqual([{ ps: 5, tt: 10 }]);
    expect(await fire(rules, tg("5/1/3", 7))).toEqual([]); // unmapped scene: nothing
  });

  test("dimming: absolute (DPT 5.001 %) and brighter/darker buttons", async () => {
    const rules: Rule[] = [
      { name: "dim", when: { type: "telegram", ga: "5/1/4" }, then: [w({ brightness: "{{value}}", transition: 0.5 })] },
      { name: "brighter", when: { type: "telegram", ga: "5/1/5", value: true }, then: [w({ state: { on: true, bri: "~25" } })] },
      { name: "darker", when: { type: "telegram", ga: "5/1/5", value: false }, then: [w({ state: { bri: "~-25" } })] },
    ];
    expect(await fire(rules, tg("5/1/4", 40))).toEqual([{ bri: 102, on: true, tt: 5 }]);
    expect(await fire(rules, tg("5/1/4", 0))).toEqual([{ bri: 0, on: false, tt: 5 }]);
    expect(await fire(rules, tg("5/1/5", true))).toEqual([{ on: true, bri: "~25" }]);
    expect(await fire(rules, tg("5/1/5", false))).toEqual([{ bri: "~-25" }]);
  });

  test("host from a placeholder or env-substituted value", async () => {
    got.length = 0;
    await runAction(w({ on: true }, "{{payload}}"), ctx, { topic: "wled/host", value: HOST, payload: HOST });
    expect(got).toEqual([{ path: "/json/state", body: { on: true } }]);
  });
});

describe("errors", () => {
  test("HTTP errors, success:false and unreachable hosts fail the action", async () => {
    await expect(runAction(w({ on: true }, `${HOST}/broken`), ctx)).rejects.toThrow(/HTTP 500/);
    await expect(runAction(w({ state: { reject: true } }), ctx)).rejects.toThrow(/rejected/);
    await expect(runAction({ ...w({ on: true }, "127.0.0.1:9"), timeout: "1s" }, ctx)).rejects.toThrow();
  });
});

describe("validation", () => {
  const cfg = (then: WledAction[]) => ({
    knxInterfaces: [{ name: "house", host: "h" }],
    rules: [{ name: "r", when: { type: "schedule" as const, at: "10:00" }, then }],
  });
  test("valid, including placeholders", () => {
    expect(() => validate(cfg([w({ on: true, brightness: 80, color: "#00ff00", transition: 1.5 })]))).not.toThrow();
    expect(() => validate(cfg([w({ brightness: "{{value}}" })]))).not.toThrow();
  });
  test("mistakes", () => {
    expect(() => validate(cfg([{ action: "wled", on: true } as WledAction]))).toThrow(/needs "host"/);
    expect(() => validate(cfg([w({ on: true }, "192.168.1 .50")]))).toThrow(/spaces/);
    expect(() => validate(cfg([{ ...w({ on: true }), timeout: "soon" }]))).toThrow(/timeout/);
    expect(() => validate(cfg([w({})]))).toThrow(/at least one/);
    expect(() => validate(cfg([w({ brightness: 255 })]))).toThrow(/0-100/);
    expect(() => validate(cfg([w({ color: "red" })]))).toThrow(/#rrggbb/);
    expect(() => validate(cfg([w({ on: "yes" })]))).toThrow(/toggle/);
  });
});
