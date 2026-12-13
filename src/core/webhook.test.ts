import { afterAll, describe, expect, test } from "bun:test";
import { runAction, type ActionContext } from "./actions";
import { substituteEnv, validate, type Action } from "./config";
import type { KnxTelegram } from "./events";

// Real HTTP server that records what it received.
const got: { method: string; path: string; headers: Record<string, string>; body: string }[] = [];
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/slow") await Bun.sleep(3000);
    got.push({ method: req.method, path: u.pathname + u.search, headers: Object.fromEntries(req.headers), body: await req.text() });
    return new Response("ok", { status: u.pathname === "/fail" ? 500 : 200 });
  },
});
afterAll(() => server.stop(true));
const base = `http://localhost:${server.port}`;

const ctx: ActionContext = {
  defaultInterface: "house",
  write: async () => {},
  read: async () => {},
  waitFor: async () => null, // actuator never confirms
  publish: async () => {},
};
const tg: KnxTelegram = { interface: "house", ga: "2/1/1", src: "1.1.5", event: "write", value: 27.5 };

describe("webhook", () => {
  test("placeholders in url, headers and body; custom method", async () => {
    got.length = 0;
    await runAction(
      {
        action: "webhook",
        url: `${base}/hook/{{interface}}?ga={{ga}}`,
        method: "put",
        headers: { Authorization: "Bearer abc", "X-Ga": "{{ga}}" },
        body: { temp: "{{value}}", text: "{{ga}} is {{value}}°C" },
      },
      ctx,
      tg,
    );
    expect(got[0]!.method).toBe("PUT");
    expect(got[0]!.path).toBe("/hook/house?ga=2/1/1");
    expect(got[0]!.headers.authorization).toBe("Bearer abc");
    expect(got[0]!.headers["x-ga"]).toBe("2/1/1");
    expect(JSON.parse(got[0]!.body)).toEqual({ temp: 27.5, text: "2/1/1 is 27.5°C" });
  });

  test("string body sent as is (e.g. ntfy text message)", async () => {
    got.length = 0;
    await runAction({ action: "webhook", url: `${base}/ntfy`, body: "Too hot: {{value}}" }, ctx, tg);
    expect(got[0]!.body).toBe("Too hot: 27.5");
  });

  test("HTTP error and timeout throw", async () => {
    await expect(runAction({ action: "webhook", url: `${base}/fail` }, ctx, tg)).rejects.toThrow(/HTTP 500/);
    await expect(runAction({ action: "webhook", url: `${base}/slow`, timeout: "1s" }, ctx, tg)).rejects.toThrow();
  });
});

describe("verify onFail", () => {
  test("runs onFail actions with {{error}} and original placeholders, then still fails", async () => {
    got.length = 0;
    const a: Action = {
      action: "write",
      ga: "1/1/2",
      value: false,
      dpt: "1.001",
      verify: {
        ga: "1/1/12",
        timeout: "1s",
        retries: 0,
        read: false,
        onFail: [{ action: "webhook", url: `${base}/alert`, body: { msg: "{{error}}", from: "{{ga}}" } }],
      },
    };
    await expect(runAction(a, ctx, tg)).rejects.toThrow(/not confirmed/);
    expect(JSON.parse(got[0]!.body)).toEqual({ msg: "write 1/1/2=false not confirmed by 1/1/12 after 1 attempt(s)", from: "2/1/1" });
  });
});

describe("env substitution", () => {
  test("replaces ${VAR}, escapes $${, reports missing", () => {
    const missing = new Set<string>();
    const out = substituteEnv({ a: "Bearer ${TOKEN}", b: ["$${NOT}"], c: 5, d: "${NOPE}" }, { TOKEN: "s3cret" }, missing);
    expect(out).toEqual({ a: "Bearer s3cret", b: ["${NOT}"], c: 5, d: "" });
    expect([...missing]).toEqual(["NOPE"]);
  });

  test("validate: webhook url scheme, onFail actions are validated too", () => {
    const cfg = (then: Action[]) => ({ knxInterfaces: [{ name: "house", host: "h" }], rules: [{ name: "r", when: { type: "schedule" as const, at: "10:00" }, then }] });
    expect(() => validate(cfg([{ action: "webhook", url: "ftp://x" }]))).toThrow(/http/);
    const bad: Action = { action: "write", ga: "1/1/2", value: 1, dpt: "1.001", verify: { ga: "1/1/2", onFail: [{ action: "mqtt", topic: "x" }] } };
    expect(() => validate({ ...cfg([bad]), groupAddresses: { "1/1/2": { dpt: "1.001" } } })).toThrow(/onFail: mqtt action needs/);
  });
});
