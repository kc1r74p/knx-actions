import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { log } from "../core/log";
import { Failures, getJson, getText, PeriodicFeed, RefreshLoop } from "./feed-base";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("RefreshLoop", () => {
  test("runs at once, then again after each run finished, until stopped", async () => {
    let runs = 0;
    const loop = new RefreshLoop(async () => void runs++, () => 10);
    loop.start();
    expect(runs).toBe(1); // at once
    await wait(55);
    loop.stop();
    const at = runs;
    expect(at).toBeGreaterThanOrEqual(3);
    await wait(40);
    expect(runs).toBe(at); // stopped
  });

  test("a slow run never overlaps the next one, and the delay can depend on the result", async () => {
    let active = 0;
    let maxActive = 0;
    const delays: unknown[] = [];
    const loop = new RefreshLoop(
      async () => {
        maxActive = Math.max(maxActive, ++active);
        await wait(15);
        active--;
        return active === 0 ? "ok" : "bad";
      },
      (r) => (delays.push(r), 5),
    );
    loop.start();
    await wait(80);
    loop.stop();
    expect(maxActive).toBe(1);
    expect(delays.length).toBeGreaterThanOrEqual(2);
    expect(new Set(delays)).toEqual(new Set(["ok"]));
  });

  test("stopping during a run lets it finish but schedules nothing", async () => {
    let runs = 0;
    const loop = new RefreshLoop(async () => (await wait(20), void runs++), () => 5);
    loop.start();
    loop.stop();
    await wait(60);
    expect(runs).toBe(1);
  });
});

describe("PeriodicFeed", () => {
  test("start() and stop() come from the base; delay() gets what refresh() returned", async () => {
    const seen: unknown[] = [];
    class F extends PeriodicFeed {
      n = 0;
      async refresh() {
        return ++this.n % 2 === 0;
      }
      protected delay(ok: unknown) {
        seen.push(ok);
        return ok ? 30 : 5; // sooner after a failure
      }
    }
    const f = new F();
    f.start();
    await wait(60);
    f.stop();
    expect(seen.slice(0, 2)).toEqual([false, true]);
    const n = f.n;
    await wait(50);
    expect(f.n).toBe(n);
  });
});

describe("Failures", () => {
  test("a failure is logged once until the message changes; ok() starts over; sources are separate", () => {
    const warn = spyOn(log, "warn").mockImplementation(() => {});
    const f = new Failures();
    expect(f.fail("a", new Error("down"), (m) => `a: ${m}`)).toBe("down");
    f.fail("a", new Error("down"), (m) => `a: ${m}`);
    f.fail("a", new Error("timeout"), (m) => `a: ${m}`);
    f.fail("b", new Error("down"), (m) => `b: ${m}`);
    expect(warn.mock.calls.map((c) => c[0])).toEqual(["a: down", "a: timeout", "b: down"]);
    expect([f.get("a"), f.get("b"), f.get("c")]).toEqual(["timeout", "down", undefined]);
    f.ok("a");
    expect(f.get("a")).toBeUndefined();
    f.fail("a", new Error("timeout"), (m) => `a: ${m}`);
    expect(warn.mock.calls).toHaveLength(4); // logged again after it had recovered
    f.fail("", new Error("x"), (m) => m);
    expect(f.get()).toBe("x");
    expect(f.entries()).toEqual([["b", "down"], ["a", "timeout"], ["", "x"]]);
    warn.mockRestore();
  });
});

describe("getJson and getText", () => {
  const seen: { path: string; headers: Record<string, string>; method: string }[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const u = new URL(req.url);
      seen.push({ path: u.pathname, headers: Object.fromEntries(req.headers), method: req.method });
      if (u.pathname === "/json") return Response.json({ a: 1 });
      if (u.pathname === "/text") return new Response("hello");
      if (u.pathname === "/slow") {
        await wait(300);
        return Response.json({});
      }
      return new Response("no", { status: 503 });
    },
  });
  afterAll(() => server.stop());
  const base = `http://127.0.0.1:${server.port}`;

  test("parses JSON and text, sends the headers", async () => {
    expect(await getJson(`${base}/json`, { timeoutMs: 2000, headers: { accept: "application/json", "user-agent": "knx-actions" } })).toEqual({ a: 1 });
    expect(await getText(`${base}/text`, { timeoutMs: 2000 })).toBe("hello");
    expect(seen[0]!.headers["user-agent"]).toBe("knx-actions");
    expect(seen[0]!.headers.accept).toBe("application/json");
  });

  test("a non-2xx answer names the source the way the feed asks", async () => {
    await expect(getJson(`${base}/x`, { timeoutMs: 2000 })).rejects.toThrow(/^HTTP 503$/);
    await expect(getJson(`${base}/x`, { timeoutMs: 2000, name: "USGS" })).rejects.toThrow(/^USGS -> HTTP 503$/);
    await expect(getJson(`${base}/x`, { timeoutMs: 2000, name: "host" })).rejects.toThrow(`127.0.0.1:${server.port} -> HTTP 503`);
  });

  test("a slow server times out; init options (a POST with its own headers) pass through", async () => {
    await expect(getJson(`${base}/slow`, { timeoutMs: 50 })).rejects.toThrow();
    await getJson(`${base}/json`, { timeoutMs: 2000, init: { method: "POST", headers: { authorization: "Bearer t" }, body: "{}" } });
    const last = seen.at(-1)!;
    expect([last.method, last.headers.authorization]).toEqual(["POST", "Bearer t"]);
  });
});
