import { afterAll, describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { Monitors, parseTarget, probeTimeout, realIO, type MonitorEvent } from "./reachability";
import { RuleEngine } from "../core/engine";
import { validate, type Config, type MonitorConfig, type Rule } from "../core/config";
import type { ActionContext } from "../core/actions";

describe("parseTarget", () => {
  test("host:port, IPv6, URLs; no bare hosts", () => {
    expect(parseTarget("1.1.1.1:443")).toEqual({ kind: "tcp", host: "1.1.1.1", port: 443 });
    expect(parseTarget("nas.local:5000")).toEqual({ kind: "tcp", host: "nas.local", port: 5000 });
    expect(parseTarget("[2606:4700::1111]:53")).toEqual({ kind: "tcp", host: "2606:4700::1111", port: 53 });
    expect(parseTarget("https://example.com/health")).toEqual({ kind: "http", url: "https://example.com/health" });
    expect(parseTarget("1.1.1.1")).toBeNull();
    expect(parseTarget("host:99999")).toBeNull();
    expect(parseTarget(42)).toBeNull();
  });
});

/** Fake clock + targets whose answers the test sets. */
function fake(cfg: Record<string, MonitorConfig>) {
  let now = 0;
  const up = new Map<string, boolean>();
  const events: MonitorEvent[] = [];
  const m = new Monitors(cfg, (e) => events.push(e), {
    probe: async (t) => {
      if (!up.get(t)) throw new Error("timeout");
    },
    now: () => now,
  });
  const round = async (name: string, at: number) => {
    now = at;
    await m.check(name);
  };
  return { m, up, events, round };
}

const S = 1000;

describe("Monitors", () => {
  const cfg = { internet: { targets: ["1.1.1.1:443", "8.8.8.8:53"], downAfter: "1m", upAfter: "30s" } };

  test("down only when all targets fail for downAfter; up after upAfter", async () => {
    const { m, up, events, round } = fake(cfg);
    up.set("1.1.1.1:443", true);
    await round("internet", 0); // one target answers: fine
    expect(m.isUp("internet")).toBe(true);
    up.set("1.1.1.1:443", false);
    await round("internet", 10 * S);
    await round("internet", 40 * S);
    expect(events).toEqual([]);
    await round("internet", 70 * S); // failing since 10 s
    expect(events).toEqual([{ monitor: "internet", event: "down", reason: "1.1.1.1:443: timeout; 8.8.8.8:53: timeout", since: new Date(10 * S).toISOString() }]);
    expect(m.isUp("internet")).toBe(false);
    up.set("8.8.8.8:53", true);
    await round("internet", 100 * S);
    await round("internet", 130 * S);
    expect(events[1]).toEqual({ monitor: "internet", event: "up", downFor: "1m 30s", since: new Date(100 * S).toISOString() });
    expect(m.status().internet!.state).toBe("up");
  });

  test("a short drop or a flap restarts the wait", async () => {
    const { up, events, round } = fake(cfg);
    await round("internet", 0);
    up.set("1.1.1.1:443", true);
    await round("internet", 30 * S); // back before downAfter
    up.set("1.1.1.1:443", false);
    await round("internet", 40 * S);
    await round("internet", 90 * S);
    expect(events).toEqual([]);
    await round("internet", 100 * S);
    expect(events.map((e) => e.event)).toEqual(["down"]);
    up.set("1.1.1.1:443", true);
    await round("internet", 110 * S);
    up.set("1.1.1.1:443", false);
    await round("internet", 120 * S); // flap: not stable yet
    up.set("1.1.1.1:443", true);
    await round("internet", 130 * S);
    await round("internet", 150 * S);
    expect(events.map((e) => e.event)).toEqual(["down"]);
    await round("internet", 160 * S);
    expect(events.map((e) => e.event)).toEqual(["down", "up"]);
  });

  test("assumed up at start: down at start is reported after downAfter", async () => {
    const { events, round } = fake({ nas: { targets: ["10.0.0.5:5000"], downAfter: "0s" } });
    await round("nas", 0);
    expect(events.map((e) => e.event)).toEqual(["down"]);
  });
});

describe("real probes", () => {
  const tcp = createServer((s) => s.end()).listen(0, "127.0.0.1");
  const http = Bun.serve({ port: 0, fetch: (req) => new Response("x", { status: new URL(req.url).pathname === "/bad" ? 503 : 204 }) });
  afterAll(() => {
    tcp.close();
    http.stop();
  });
  const port = () => (tcp.address() as { port: number }).port;

  test("tcp: open port answers, closed port fails", async () => {
    await new Promise((r) => tcp.once("listening", r).listening && r(null));
    await realIO.probe(`127.0.0.1:${port()}`, 2000);
    const closed = createServer().listen(0, "127.0.0.1");
    await new Promise((r) => closed.once("listening", r));
    const p = (closed.address() as { port: number }).port;
    await new Promise((r) => closed.close(r));
    await expect(realIO.probe(`127.0.0.1:${p}`, 2000)).rejects.toThrow(/ECONNREFUSED|timeout/);
  });
  test("http: 2xx ok, 5xx fails", async () => {
    await realIO.probe(`http://127.0.0.1:${http.port}/ok`, 2000);
    await expect(realIO.probe(`http://127.0.0.1:${http.port}/bad`, 2000)).rejects.toThrow("HTTP 503");
  });
});

describe("reachable rules", () => {
  function engine(rules: Rule[], up: Record<string, boolean> = {}) {
    const writes: unknown[] = [];
    const ctx: ActionContext = {
      defaultInterface: "house",
      write: async (_i, ga, value) => void writes.push([ga, value]),
      read: async () => {},
      waitFor: async () => null,
      publish: async () => {},
      reachable: (m) => up[m],
    };
    return { e: new RuleEngine(rules, ctx), writes };
  }
  const ev = (event: "down" | "up", monitor = "internet"): MonitorEvent => ({ monitor, event, since: "" });

  test("fires per monitor and event; the other event cancels a running sequence", async () => {
    const { e, writes } = engine([
      { name: "down", when: { type: "reachable", monitor: "internet", event: "down" }, then: [{ action: "write", ga: "1/1/1", value: true, dpt: "1.001" }, { action: "delay", for: "1s" }, { action: "write", ga: "1/1/1", value: false, dpt: "1.001" }] },
      { name: "up", when: { type: "reachable", monitor: "internet", event: "up" }, then: [{ action: "write", ga: "1/1/2", value: true, dpt: "1.001" }] },
    ]);
    void e.onMonitor(ev("down"));
    await e.onMonitor(ev("down", "nas")); // other monitor: nothing
    await e.onMonitor(ev("up"));
    await Bun.sleep(1100);
    expect(writes).toEqual([["1/1/1", true], ["1/1/2", true]]); // the down sequence never wrote false
    expect(e.trace.list("down").down!.at(-1)!.result).toBe("run canceled (internet is up)");
  });

  test("if.reachable / if.unreachable", async () => {
    const rule = (iff: object): Rule => ({ name: "r", when: { type: "schedule", at: "10:00" }, if: iff, then: [{ action: "write", ga: "1/1/1", value: true, dpt: "1.001" }] });
    const at10 = new Date(2026, 11, 7, 10, 0);
    const a = engine([rule({ unreachable: ["internet"] })], { internet: false });
    await a.e.onTick(at10);
    expect(a.writes.length).toBe(1);
    const b = engine([rule({ reachable: ["internet", "nas"] })], { internet: true, nas: false });
    await b.e.onTick(at10);
    expect(b.writes.length).toBe(0);
    expect(b.e.trace.list("r").r![0]!.result).toBe("skipped: not reachable: nas");
  });
});

describe("validation", () => {
  const base = (extra: Partial<Config>, rules: unknown[] = []) => ({ knxInterfaces: [{ name: "house", host: "10.0.0.1" }], rules, ...extra }) as Config;
  const mon = { monitors: { internet: { targets: ["1.1.1.1:443", "https://example.com"] } } };
  const rule = (when: object, iff?: object) => ({ name: "r", when, ...(iff && { if: iff }), then: [{ action: "log", message: "x" }] });
  test("monitors config", () => {
    expect(() => validate(base(mon))).not.toThrow();
    expect(() => validate(base({ monitors: {} }))).toThrow(/at least one monitor/);
    expect(() => validate(base({ monitors: { x: { targets: ["1.1.1.1"] } } }))).toThrow(/host:port.*ICMP/);
    expect(() => validate(base({ monitors: { x: { targets: [] } } }))).toThrow(/at least one target/);
    expect(() => validate(base({ monitors: { x: { targets: ["a:1"], every: "1s" } } }))).toThrow(/at least 5s/);
    expect(() => validate(base({ monitors: { x: { targets: ["a:1"], every: "10s", timeout: "10s" } } }))).toThrow(/shorter than every/);
    expect(() => validate(base({ monitors: { x: { targets: ["a:1"], every: "5s" } } }))).not.toThrow(); // default timeout shrinks
    expect(probeTimeout({ targets: [], every: "5s" })).toBe(2500);
    expect(probeTimeout({ targets: [] })).toBe(5000);
  });
  test("trigger and conditions", () => {
    expect(() => validate(base(mon, [rule({ type: "reachable", monitor: "internet", event: "down" }, { reachable: ["internet"] })]))).not.toThrow();
    expect(() => validate(base(mon, [rule({ type: "reachable", monitor: "nas", event: "down" })]))).toThrow(/unknown monitor "nas"/);
    expect(() => validate(base(mon, [rule({ type: "reachable", monitor: "internet", event: "gone" })]))).toThrow(/event: down or up/);
    expect(() => validate(base({}, [rule({ type: "reachable", monitor: "internet", event: "up" })]))).toThrow(/needs the top-level "monitors"/);
    expect(() => validate(base(mon, [rule({ type: "schedule", at: "10:00" }, { unreachable: ["wan"] })]))).toThrow(/if.unreachable: unknown monitor "wan"/);
  });
});
