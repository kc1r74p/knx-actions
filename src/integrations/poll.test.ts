import { afterAll, describe, expect, test } from "bun:test";
import { pollStep, type PollState } from "../operators/match";
import { RuleEngine } from "../core/engine";
import type { PollEvent } from "../core/events";
import { httpPoll, Pollers } from "./poll";
import { validate, type Config, type HttpTrigger, type PollTrigger, type Rule } from "../core/config";
import type { ActionContext } from "../core/actions";

const http = (p: Partial<HttpTrigger> = {}): HttpTrigger => ({ type: "http", url: "http://x", every: "1m", ...p });

/** Feed a sequence of polled values through pollStep; returns which polls fired. */
function run(t: PollTrigger, values: unknown[]) {
  let state: PollState = { known: false, matched: false };
  return values.map((v) => {
    const r = pollStep(t, state, v);
    state = r.state;
    return r.fire;
  });
}

describe("pollStep", () => {
  test("threshold fires once when crossed, again only after it dropped", () => {
    expect(run(http({ path: "wind", above: 40 }), [{ wind: 50 }, { wind: 20 }, { wind: 45 }, { wind: 60 }, { wind: 30 }, { wind: 41 }]))
      .toEqual([false, false, true, false, false, true]); // first poll is the baseline, even when matching
  });
  test("without value/above/below: fires on every change", () => {
    expect(run(http(), ["a", "a", "b", "b", { x: 1 }, { x: 1 }])).toEqual([false, false, true, false, true, false]);
  });
  test("missing path field neither matches nor counts as a change", () => {
    expect(run(http({ path: "a.b", value: 1 }), [{ a: { b: 0 } }, {}, { a: { b: 1 } }])).toEqual([false, false, true]);
    expect(run(http({ path: "a" }), [{ a: 1 }, {}, { a: 1 }])).toEqual([false, false, false]);
  });
  test("modbus values", () => {
    expect(run({ type: "modbus", host: "h", register: 0, every: "10s", value: true }, [false, true, true, false, true]))
      .toEqual([false, true, false, false, true]);
  });
});

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/fail") return new Response("nope", { status: 503 });
    if (u.pathname === "/echo") return Response.json({ method: req.method, auth: req.headers.get("authorization"), body: await req.text() });
    return new Response("plain text");
  },
});
afterAll(() => server.stop(true));
const base = `http://localhost:${server.port}`;

describe("httpPoll", () => {
  test("JSON body is parsed, method/headers/body are sent", async () => {
    const ev = await httpPoll(http({ url: `${base}/echo`, method: "post", headers: { Authorization: "Bearer t" }, body: { q: 1 } }));
    expect(ev).toMatchObject({ status: 200, value: { method: "POST", auth: "Bearer t", body: '{"q":1}' } });
  });
  test("text stays text; non-2xx throws", async () => {
    expect((await httpPoll(http({ url: `${base}/text` }))).value).toBe("plain text");
    expect(httpPoll(http({ url: `${base}/fail` }))).rejects.toThrow(/HTTP 503/);
  });
});

describe("Pollers", () => {
  test("polls every interval and runs the rule on an edge, with {{placeholders}} from the poll", async () => {
    const writes: unknown[][] = [];
    const ctx: ActionContext = {
      defaultInterface: "house",
      write: async (...a) => void writes.push(a),
      read: async () => {},
      waitFor: async () => null,
      publish: async () => {},
    };
    const rule: Rule = {
      name: "windy",
      when: http({ every: "20ms", path: "wind", above: 40 }),
      then: [{ action: "write", ga: "3/1/1", value: "{{value.wind}}", dpt: "9.005" }],
    };
    const seq = [10, 50, 55, 20, 60];
    let i = 0;
    const fake = async (): Promise<PollEvent> => ({ url: "http://x", status: 200, body: "", value: { wind: seq[Math.min(i++, seq.length - 1)] } });
    const engine = new RuleEngine([rule], ctx);
    const p = new Pollers([rule], (r, ev) => void engine.onPoll(r, ev), fake);
    p.start();
    await Bun.sleep(170);
    p.stop();
    expect(writes).toEqual([["house", "3/1/1", 50, "9.005"], ["house", "3/1/1", 60, "9.005"]]);
    expect(p.status.get("windy")).toMatchObject({ value: 60 });
  });

  test("errors are recorded and polling continues", async () => {
    let n = 0;
    const rule: Rule = { name: "flaky", when: http({ every: "10ms" }), then: [] };
    const p = new Pollers([rule], () => {}, async () => {
      if (++n === 1) throw new Error("boom");
      return { url: "x", status: 200, body: "", value: n };
    });
    p.start();
    await Bun.sleep(40);
    p.stop();
    expect(n).toBeGreaterThan(1);
    expect(p.status.get("flaky")?.error).toBeUndefined();
  });
});

describe("validation", () => {
  const cfg = (when: unknown): Config => ({ knxInterfaces: [{ name: "house", host: "1.2.3.4" }], rules: [{ name: "r", when, then: [] }] }) as Config;
  test("http trigger", () => {
    expect(() => validate(cfg({ type: "http", url: "https://api.example/x", every: "10m", path: "current.wind", above: 40 }))).not.toThrow();
    expect(() => validate(cfg({ type: "http", url: "ftp://x", every: "10m" }))).toThrow(/url must start/);
    expect(() => validate(cfg({ type: "http", url: "http://x" }))).toThrow(/needs "every"/);
    expect(() => validate(cfg({ type: "http", url: "http://x", every: "500ms" }))).toThrow(/at least 1s/);
    expect(() => validate(cfg({ type: "http", url: "http://x", every: "1m", path: "a..b" }))).toThrow(/path/);
    expect(() => validate(cfg({ type: "http", url: "http://x", every: "1m", above: "40" }))).toThrow(/above must be a number/);
  });
});
