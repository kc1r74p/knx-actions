import { describe, expect, test } from "bun:test";
import { handleWebhook, parseBody } from "./hooks";
import { RuleEngine } from "./engine";
import { validate, type Config, type Rule } from "./config";
import type { ActionContext } from "./actions";

const TOKEN = "0123456789abcdef0123";
const config = { knxInterfaces: [], webhooks: { doorbell: { token: TOKEN }, intercom: { token: TOKEN, get: true } }, rules: [] } as unknown as Config;

function call(path: string, init: RequestInit & { token?: string } = {}) {
  const fired: unknown[][] = [];
  const headers = new Headers(init.headers);
  if (init.token) headers.set("authorization", `Bearer ${init.token}`);
  const req = new Request(`http://localhost${path}`, { method: "POST", ...init, headers });
  const name = new URL(req.url).pathname.split("/")[2]!;
  return handleWebhook(req, name, { config: () => config, fire: (...a) => void fired.push(a) }).then(async (res) => ({ status: res.status, json: await res.json(), fired }));
}

describe("webhook endpoint", () => {
  test("bearer token, JSON body: 202 and the hook fires", async () => {
    const r = await call("/hooks/doorbell?room=hall", { token: TOKEN, body: JSON.stringify({ state: "ring" }), headers: { "content-type": "application/json" } });
    expect(r.status).toBe(202);
    expect(r.fired).toEqual([["doorbell", { state: "ring" }, { room: "hall" }]]);
  });

  test("?token= works too and is not passed on as a parameter", async () => {
    const r = await call(`/hooks/doorbell?token=${TOKEN}&x=1`);
    expect(r.status).toBe(202);
    expect(r.fired).toEqual([["doorbell", undefined, { x: "1" }]]);
  });

  test("wrong token, missing token and unknown hook all answer 401", async () => {
    expect((await call("/hooks/doorbell", { token: "nope-nope-nope-nope" })).status).toBe(401);
    expect((await call("/hooks/doorbell")).status).toBe(401);
    expect((await call("/hooks/garage", { token: TOKEN })).status).toBe(401);
    expect((await call("/hooks/__proto__", { token: TOKEN })).status).toBe(401);
  });

  test("GET only on hooks with get: true (405 elsewhere, after the token check)", async () => {
    const r = await call(`/hooks/intercom?token=${TOKEN}&event=call&from=101`, { method: "GET" });
    expect(r.status).toBe(202);
    expect(r.fired).toEqual([["intercom", undefined, { event: "call", from: "101" }]]);
    expect((await call(`/hooks/doorbell?token=${TOKEN}`, { method: "GET" })).status).toBe(405);
    expect((await call(`/hooks/intercom?token=${TOKEN}`, { method: "PUT" })).status).toBe(405);
    expect((await call("/hooks/intercom?token=nope-nope-nope-nope", { method: "GET" })).status).toBe(401);
  });

  test("bad JSON 400, too large 413; form fields and text", async () => {
    expect((await call("/hooks/doorbell", { token: TOKEN, body: "{nope", headers: { "content-type": "application/json" } })).status).toBe(400);
    expect((await call("/hooks/doorbell", { token: TOKEN, body: "x".repeat(70_000) })).status).toBe(413);
    expect(parseBody("a=1&b=two", "application/x-www-form-urlencoded")).toEqual({ a: "1", b: "two" });
    expect(parseBody("hello", "text/plain")).toBe("hello");
    expect(parseBody('{"a":1}', "")).toEqual({ a: 1 });
    expect(parseBody("  ", "application/json")).toBeUndefined();
  });
});

describe("webhook trigger", () => {
  function setup(rules: Rule[]) {
    const out: unknown[] = [];
    const ctx: ActionContext = { defaultInterface: "h", write: async (_i, _g, v) => void out.push(v), read: async () => {}, waitFor: async () => null, publish: async () => {} };
    return { out, e: new RuleEngine(rules, ctx) };
  }
  const say = (text: string) => [{ action: "write" as const, ga: "0/0/1", value: text, dpt: "16.001" }];

  test("every call fires; body and query as placeholders", async () => {
    const { out, e } = setup([{ name: "ring", when: { type: "webhook", hook: "doorbell" }, then: say("{{body.who}} at {{query.door}}") }]);
    await e.onWebhook("doorbell", { who: "Postman" }, { door: "front" });
    await e.onWebhook("garage", { who: "x" }, {});
    expect(out).toEqual(["Postman at front"]);
  });

  test("path + value/above: only matching calls fire", async () => {
    const { out, e } = setup([
      { name: "on", when: { type: "webhook", hook: "h", path: "state", value: "on" }, then: say("on") },
      { name: "hot", when: { type: "webhook", hook: "h", path: "data.temp", above: 30 }, then: say("hot {{value}}") },
    ]);
    await e.onWebhook("h", { state: "off", data: { temp: 20 } }, {});
    await e.onWebhook("h", { state: "on", data: { temp: 31.5 } }, {});
    expect(out.sort()).toEqual(["hot 31.5", "on"]);
  });

  test("a form body is text: above / below read numeric text as numbers (weather stations post forms)", async () => {
    const { out, e } = setup([{ name: "gust", when: { type: "webhook", hook: "w", path: "windgustmph", above: 35 }, then: say("gust {{value}}") }]);
    const body = (s: string) => parseBody(s, "application/x-www-form-urlencoded");
    await e.onWebhook("w", body("PASSKEY=ABC&windgustmph=12.5"), {});
    await e.onWebhook("w", body("PASSKEY=ABC&windgustmph=40.2"), {});
    await e.onWebhook("w", body("PASSKEY=ABC&windgustmph=n/a"), {});
    expect(out).toEqual(["gust 40.2"]);
  });

  test("query: filters on a URL parameter, numbers and booleans compared as such", async () => {
    const { out, e } = setup([
      { name: "call", when: { type: "webhook", hook: "door", query: "event", value: "call" }, then: say("call from {{query.from}}") },
      { name: "relay", when: { type: "webhook", hook: "door", query: "relay", value: 1 }, then: say("relay {{value}}") },
      { name: "loud", when: { type: "webhook", hook: "door", query: "db", above: 60 }, then: say("loud") },
      { name: "open", when: { type: "webhook", hook: "door", query: "open", value: true }, then: say("open") },
    ]);
    await e.onWebhook("door", undefined, { event: "motion" });
    await e.onWebhook("door", undefined, { event: "call", from: "101" });
    await e.onWebhook("door", undefined, { relay: "1", db: "75", open: "true" });
    await e.onWebhook("door", undefined, { relay: "0", db: "abc", open: "false" });
    expect(out.sort()).toEqual(["call from 101", "loud", "open", "relay 1"]);
  });

  test("validation", () => {
    const cfg = (rule: object, webhooks: object = { doorbell: { token: "${DOORBELL_TOKEN}-0123456789" } }) => ({ knxInterfaces: [], webhooks, rules: [{ name: "r", then: [], ...rule }] }) as unknown as Config;
    expect(() => validate(cfg({ when: { type: "webhook", hook: "doorbell", path: "state", value: "ring" } }))).not.toThrow();
    expect(() => validate(cfg({ when: { type: "webhook", hook: "garage" } }))).toThrow(/unknown hook "garage"/);
    expect(() => validate(cfg({ when: { type: "webhook", hook: "doorbell", query: "event", value: "call" } }, { doorbell: { token: TOKEN, get: true } }))).not.toThrow();
    expect(() => validate(cfg({ when: { type: "webhook", hook: "doorbell", query: "event", path: "x" } }))).toThrow(/not both/);
    expect(() => validate(cfg({ when: { type: "webhook", hook: "doorbell", query: "token" } }))).toThrow(/URL parameter name/);
    expect(() => validate(cfg({ when: { type: "schedule", at: "07:00" } }, { doorbell: { token: TOKEN, get: "yes" } }))).toThrow(/get must be true or false/);
    expect(() => validate(cfg({ when: { type: "schedule", at: "07:00" } }, { doorbell: { token: "short" } }))).toThrow(/at least 16 characters/);
    expect(() => validate(cfg({ when: { type: "schedule", at: "07:00" } }, { "front door": { token: TOKEN } }))).toThrow(/part of the URL/);
    expect(() => validate({ knxInterfaces: [], rules: [{ name: "r", when: { type: "webhook", hook: "x" }, then: [] }] } as unknown as Config)).toThrow(/needs the top-level "webhooks"/);
  });
});
