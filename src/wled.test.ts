import { afterAll, describe, expect, test } from "bun:test";
import { parseColor, wledState, wledUrl } from "./wled";
import { runAction, type ActionContext } from "./actions";
import { RuleEngine, type KnxTelegram } from "./rules";
import { validate, type Rule, type WledAction } from "./config";

// Fake WLED controller: records POSTs to /json/state, answers like WLED ({"success":true}).
const got: { path: string; body: any }[] = [];
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    got.push({ path, body: await req.json() });
    if (req.headers.get("x-fail") || path.startsWith("/broken")) return new Response("nope", { status: 500 });
    return Response.json({ success: !JSON.stringify(got.at(-1)!.body).includes("reject") });
  },
});
afterAll(() => server.stop(true));
const host = `localhost:${server.port}`;

const ctx: ActionContext = {
  defaultInterface: "house",
  write: async () => {},
  read: async () => {},
  waitFor: async () => null,
  publish: async () => {},
  wledDevices: { stripe: host, broken: { host: `${host}/broken`, timeout: "2s" } },
};
const w = (a: Omit<WledAction, "action" | "device">): WledAction => ({ action: "wled", device: "stripe", ...a });
const dimmer: KnxTelegram = { interface: "house", ga: "4/1/1", src: "1.1.9", event: "write", value: 40 };

describe("wledState mapping", () => {
  test("friendly fields -> WLED JSON", () => {
    expect(wledState(w({ on: true, brightness: 50, preset: 3, transition: "2s" }))).toEqual({ on: true, bri: 128, ps: 3, tt: 20 });
    expect(wledState(w({ on: "toggle" }))).toEqual({ on: "t" });
    expect(wledState(w({ color: "#ff8800", effect: 9, segment: 1, transition: 0.5 }))).toEqual({ tt: 5, seg: [{ id: 1, col: [[255, 136, 0]], fx: 9 }] });
  });
  test("brightness implies on/off unless given", () => {
    expect(wledState(w({ brightness: 0 }))).toEqual({ bri: 0, on: false });
    expect(wledState(w({ brightness: 100, on: false }))).toEqual({ on: false, bri: 255 });
  });
  test("raw state passes through and wins", () => {
    expect(wledState(w({ on: true, state: { on: false, nl: { on: true, dur: 30 } } }))).toEqual({ on: false, nl: { on: true, dur: 30 } });
  });
  test("placeholders: KNX dimmer % straight to WLED brightness, MQTT 1 -> on", () => {
    expect(wledState(w({ brightness: "{{value}}" }), dimmer)).toEqual({ bri: 102, on: true });
    expect(wledState(w({ on: "{{value}}" }), { topic: "x", value: 1, payload: "1" })).toEqual({ on: true });
    expect(() => wledState(w({ on: "{{value}}" }), { topic: "x", value: "maybe", payload: "maybe" })).toThrow(/on must be/);
  });
  test("parseColor / wledUrl", () => {
    expect(parseColor("00ff00")).toEqual([0, 255, 0]);
    expect(parseColor([1, 2, 3])).toEqual([1, 2, 3]);
    expect(parseColor("red")).toBeNull();
    expect(wledUrl("192.168.1.50")).toBe("http://192.168.1.50/json/state");
    expect(wledUrl({ host: "https://wled.example" })).toBe("https://wled.example/json/state");
  });
});

describe("wled action over HTTP", () => {
  test("POSTs the state to /json/state", async () => {
    got.length = 0;
    await runAction(w({ on: true, brightness: "{{value}}", color: [255, 0, 0] }), ctx, dimmer);
    expect(got).toEqual([{ path: "/json/state", body: { on: true, bri: 102, seg: [{ col: [[255, 0, 0]] }] } }]);
  });
  test("HTTP errors and success:false fail the action", async () => {
    await expect(runAction({ action: "wled", device: "broken", on: true }, ctx)).rejects.toThrow(/HTTP 500/);
    await expect(runAction(w({ state: { reject: true } }), ctx)).rejects.toThrow(/rejected/);
    await expect(runAction({ action: "wled", device: "nope", on: true }, ctx)).rejects.toThrow(/not configured/);
  });
  test("rule: KNX button -> WLED preset", async () => {
    got.length = 0;
    const rules: Rule[] = [{ name: "party", when: { type: "telegram", ga: "1/1/5", value: true }, then: [w({ preset: 7 })] }];
    await new RuleEngine(rules, ctx).onTelegram({ ...dimmer, ga: "1/1/5", value: true });
    expect(got[0]!.body).toEqual({ ps: 7 });
  });
});

describe("validation", () => {
  const cfg = (then: WledAction[], wled: Record<string, any> = { stripe: "10.0.0.5" }) => ({
    interfaces: [{ name: "house", host: "h" }],
    wled,
    rules: [{ name: "r", when: { type: "schedule" as const, at: "10:00" }, then }],
  });
  test("valid, including placeholders", () => {
    expect(() => validate(cfg([w({ on: true, brightness: 80, color: "#00ff00", transition: 1.5 })]))).not.toThrow();
    expect(() => validate(cfg([w({ brightness: "{{value}}" })]))).not.toThrow();
  });
  test("mistakes", () => {
    expect(() => validate(cfg([{ action: "wled", device: "other", on: true }]))).toThrow(/not found/);
    expect(() => validate(cfg([w({})]))).toThrow(/at least one/);
    expect(() => validate(cfg([w({ brightness: 255 })]))).toThrow(/0-100/);
    expect(() => validate(cfg([w({ color: "red" })]))).toThrow(/#rrggbb/);
    expect(() => validate(cfg([w({ on: "yes" })]))).toThrow(/toggle/);
    expect(() => validate(cfg([w({ on: true })], { stripe: { timeout: "5s" } }))).toThrow(/needs a host/);
  });
});
