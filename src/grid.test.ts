import { describe, expect, test } from "bun:test";
import { fmtDuration, GridMonitor, type GridEvent, type GridIO } from "./grid";
import { conditionsMet, RuleEngine } from "./rules";
import { validate, type Config, type GridConfig, type Rule } from "./config";
import type { ActionContext } from "./actions";

/** Fake meter voltage + KNX GAs (value + time seen), fake clock. */
function fake() {
  const io = {
    volts: 230 as number | Error,
    relay: true as boolean | undefined,
    knx: new Map<string, { value: unknown; at: number }>(), // GA -> value, for maxAge tests
    reads: [] as [string, number][],
    t: 0,
    readModbus: async () => {
      if (io.volts instanceof Error) throw io.volts;
      return io.volts;
    },
    state: (_iface: string | undefined, ga: string) => io.knx.get(ga) ?? (io.relay === undefined ? undefined : { value: io.relay, at: io.t }),
    read: async (_iface: string | undefined, ga: string) => void io.reads.push([ga, io.t]),
    now: () => io.t,
  };
  return io satisfies GridIO;
}

const cfg = (extra: Partial<GridConfig> = {}): GridConfig => ({
  downAfter: "5s",
  upAfter: "1m",
  checks: [
    { name: "L1", modbus: { host: "192.168.1.70", unit: 240, sunspec: "meter.PhVphA" }, above: 195, below: 253 },
    { name: "grid relay", ga: "0/7/1", value: true },
  ],
  ...extra,
});

const S = 1000;

function monitor(c = cfg()) {
  const io = fake();
  const events: GridEvent[] = [];
  const m = new GridMonitor(c, (e) => events.push(e), io);
  const at = async (sec: number) => {
    io.t = sec * S;
    await m.tick();
  };
  return { io, events, m, at };
}

describe("GridMonitor", () => {
  test("down only after downAfter without a break, with the reason", async () => {
    const { io, events, m, at } = monitor();
    await at(0);
    io.volts = 0;
    await at(2);
    await at(4);
    expect(m.state).toBe("up");
    io.volts = 230; // a blip: starts over
    await at(6);
    io.volts = 0;
    await at(8);
    await at(12);
    expect(events).toEqual([]);
    await at(13);
    expect(m.state).toBe("down");
    expect(events).toEqual([{ event: "down", reason: "L1 = 0", since: new Date(13 * S).toISOString() }]);
  });

  test("up only after upAfter stable; a failure in between restarts the wait; downFor is the outage", async () => {
    const { io, events, m, at } = monitor(cfg({ downAfter: "0s" }));
    io.volts = 0;
    await at(0);
    expect(events.map((e) => e.event)).toEqual(["down"]);
    io.volts = 231;
    await at(100);
    await at(150);
    io.relay = false; // grid relay drops again: unstable
    await at(155);
    expect(m.status()).toMatchObject({ state: "down", reason: "grid relay = false" });
    io.relay = true;
    await at(160);
    expect(m.status()).toMatchObject({ state: "down", upInSeconds: 60 });
    await at(219);
    expect(m.state).toBe("down");
    await at(220);
    expect(m.state).toBe("up");
    expect(events[1]).toEqual({ event: "up", downFor: "3m 40s", since: new Date(220 * S).toISOString() });
  });

  test("unreachable meter: down by default, ignored with unreachable: ignore", async () => {
    const a = monitor(cfg({ downAfter: "0s" }));
    a.io.volts = new Error("no response within 5000 ms");
    await a.at(0);
    expect(a.events[0]).toMatchObject({ event: "down", reason: "L1 unreachable" });
    const b = monitor(cfg({ downAfter: "0s", unreachable: "ignore" }));
    b.io.volts = new Error("no response within 5000 ms");
    await b.at(0);
    expect(b.m.state).toBe("up");
  });

  test("unknown values prove nothing: no recovery on unknowns alone", async () => {
    const { io, m, at } = monitor(cfg({ downAfter: "0s", upAfter: "0s", checks: [{ ga: "0/7/1", value: true }] }));
    io.relay = false;
    await at(0);
    expect(m.state).toBe("down");
    io.relay = undefined;
    await at(10);
    expect(m.state).toBe("down");
    io.relay = true;
    await at(11);
    expect(m.state).toBe("up");
  });

  test("RMS voltage of an energy actuator (DPT 14.027) with maxAge: stale value = down, read at half", async () => {
    const { io, events, m, at } = monitor(cfg({ downAfter: "0s", checks: [{ name: "L1 actuator", ga: "0/7/2", above: 195, below: 253, maxAge: "2m" }] }));
    io.relay = undefined; // the fake's relay fallback: off, only the actuator GA exists
    await at(30); // never seen yet: grace period from start, no read
    expect(m.state).toBe("up");
    expect(io.reads).toEqual([]);
    io.knx.set("0/7/2", { value: 229.4, at: 40 * S });
    await at(90);
    expect(io.reads).toEqual([]); // 50 s old < 1 min
    await at(101);
    expect(io.reads).toEqual([["0/7/2", 101 * S]]); // older than maxAge/2: ask for a fresh value
    await at(110);
    expect(io.reads.length).toBe(1); // not again within maxAge/2
    await at(160);
    expect(m.state).toBe("up"); // 120 s old: not yet over maxAge
    await at(161);
    expect(m.state).toBe("down");
    expect(events[0]!.reason).toBe("L1 actuator: no value for 2m 1s");
    io.knx.set("0/7/2", { value: 0, at: 170 * S }); // the actuator reports 0 V: still down, now with the value
    await at(170);
    expect(m.status()).toMatchObject({ reason: "L1 actuator = 0" });
  });

  test("maxAge with unreachable: ignore treats a stale value as unknown", async () => {
    const { io, m, at } = monitor(cfg({ downAfter: "0s", unreachable: "ignore", checks: [{ ga: "0/7/2", above: 195, maxAge: "1m" }] }));
    io.relay = undefined;
    io.knx.set("0/7/2", { value: 230, at: 0 });
    await at(200);
    expect(m.state).toBe("up");
  });

  test("fmtDuration", () => {
    expect(fmtDuration(0)).toBe("0s");
    expect(fmtDuration(65_000)).toBe("1m 5s");
    expect(fmtDuration(90_061_000)).toBe("1d 1h 1m 1s");
  });
});

describe("grid rules", () => {
  function engine(rules: Rule[]) {
    const writes: unknown[][] = [];
    const ctx: ActionContext = {
      defaultInterface: "house",
      write: async (...a) => void writes.push(a),
      read: async () => {},
      waitFor: async () => null,
      publish: async () => {},
    };
    return { e: new RuleEngine(rules, ctx), writes };
  }
  const down: GridEvent = { event: "down", reason: "L1 = 0", since: "" };
  const up: GridEvent = { event: "up", downFor: "5m", since: "" };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  test("event match, for (staged), cancelled by the opposite event", async () => {
    const { e, writes } = engine([
      { name: "down", when: { type: "grid", event: "down" }, then: [{ action: "write", ga: "1/1/1", value: false }] },
      { name: "up later", when: { type: "grid", event: "up", for: "40ms" }, then: [{ action: "write", ga: "1/1/2", value: true }] },
    ]);
    await e.onGrid(up);
    await sleep(10);
    await e.onGrid(down); // failed again before the 40 ms: the staged step never runs
    await sleep(60);
    expect(writes).toEqual([["house", "1/1/1", false, undefined]]);
    await e.onGrid(up);
    await sleep(60);
    expect(writes.at(-1)).toEqual(["house", "1/1/2", true, undefined]);
    e.stop();
  });

  test("a running grid-up sequence is cancelled when the grid goes down again", async () => {
    const { e, writes } = engine([
      { name: "down", when: { type: "grid", event: "down" }, then: [{ action: "log", message: "down" }] },
      {
        name: "restore",
        when: { type: "grid", event: "up" },
        then: [
          { action: "write", ga: "1/1/2", value: true },
          { action: "delay", for: "40ms" },
          { action: "write", ga: "7/3/1", value: true }, // heavy load: must not follow
        ],
      },
    ]);
    void e.onGrid(up);
    await sleep(10);
    await e.onGrid(down);
    await sleep(60);
    expect(writes).toEqual([["house", "1/1/2", true, undefined]]);
  });

  test("if.grid", () => {
    const now = new Date();
    expect(conditionsMet({ grid: "up" }, now, undefined, undefined, undefined, () => "up")).toBe(true);
    expect(conditionsMet({ grid: "up" }, now, undefined, undefined, undefined, () => "down")).toBe(false);
    expect(conditionsMet({ grid: "down" }, now)).toBe(false); // no monitor
  });
});

describe("validate grid", () => {
  const base = (grid: unknown, rule: Partial<Rule> = {}): Config => ({
    interfaces: [{ name: "house", host: "1.2.3.4" }],
    groupAddresses: { "0/7/1": { dpt: "1.001" } },
    grid: grid as GridConfig,
    rules: [{ name: "r", when: { type: "grid", event: "down" }, then: [{ action: "log", message: "x" }], ...rule }],
  });
  test("ok", () => {
    expect(() => validate(base(cfg(), { if: { grid: "down" } }))).not.toThrow();
    expect(() => validate(base(cfg(), { when: { type: "grid", event: "up", for: "15m" } }))).not.toThrow();
  });
  test("errors", () => {
    expect(() => validate(base(undefined))).toThrow(/grid trigger needs the top-level "grid"/);
    expect(() => validate(base(cfg(), { when: { type: "grid", event: "gone" as never } }))).toThrow(/event: down or up/);
    expect(() => validate(base({ checks: [] }))).toThrow(/at least one check/);
    expect(() => validate(base({ checks: [{ ga: "0/7/1" }] }))).toThrow(/needs value, above or below/);
    expect(() => validate(base({ checks: [{ ga: "0/7/9", value: true }] }))).toThrow(/must be listed in groupAddresses/);
    expect(() => validate(base({ checks: [{ ga: "0/7/1", modbus: { host: "x", register: 1 }, value: true }] }))).toThrow(/exactly one source/);
    expect(() => validate(base({ checks: [{ modbus: { host: "x", sunspec: "meter.Volts" }, above: 1 }] }))).toThrow(/unknown sunspec point/);
    expect(() => validate(base({ every: "100ms", checks: cfg().checks }))).toThrow(/at least 1s/);
    expect(() => validate(base(cfg({ unreachable: "maybe" as never })))).toThrow(/unreachable must be down or ignore/);
    expect(() => validate(base(cfg(), { if: { grid: "on" as never } }))).toThrow(/if.grid must be up or down/);
    expect(() => validate(base({ checks: [{ modbus: { host: "x", register: 1 }, above: 1, maxAge: "1m" }] }))).toThrow(/maxAge only works with ga/);
    expect(() => validate(base({ checks: [{ ga: "0/7/1", value: true, maxAge: "1s" }] }))).toThrow(/at least 2s/);
  });
});
