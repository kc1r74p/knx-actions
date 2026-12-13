import { describe, expect, test } from "bun:test";
import { runAction, type ActionContext } from "../core/actions";
import { validate, type Config } from "../core/config";
import { RuleEngine } from "../core/engine";
import type { KnxTelegram } from "../core/events";
import { readOnConnectFor } from "../core/runtime";
import { Maintenance, type MaintenanceEvent, type MaintenanceIO } from "./maintenance";

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 1, 0, 0);

/** An in-memory state file and a recorder of due events. */
function setup(items: Record<string, object>, file: { text?: string } = {}) {
  const events: MaintenanceEvent[] = [];
  const io: MaintenanceIO = { read: () => file.text, write: (_p, t) => void (file.text = t) };
  const m = new Maintenance("m.json", (ev) => events.push(ev), () => "house", io);
  m.configure(items as never);
  return { m, events, file, io };
}
const tg = (ga: string, value: unknown, event = "write"): KnxTelegram => ({ interface: "house", ga, value, event, src: "1.1.1" }) as KnxTelegram;
const fan = { filter: { name: "Ventilation filter", ga: "7/1/1", runtime: "10h", cycles: 3 } };

describe("counting", () => {
  test("runtime is the time on; the run going on now counts; a first value that is on counts no cycle", () => {
    const { m } = setup(fan);
    m.onTelegram(tg("7/1/1", true), T0); // already on after a start: not a cycle
    expect(m.status(T0 + 2 * H).filter).toMatchObject({ runtimeHours: 2, cycles: 0, running: true, due: false });
    m.onTelegram(tg("7/1/1", false), T0 + 3 * H);
    expect(m.status(T0 + 5 * H).filter).toMatchObject({ runtimeHours: 3, cycles: 0, running: false });
    m.onTelegram(tg("7/1/1", true), T0 + 6 * H);
    expect(m.status(T0 + 7 * H).filter).toMatchObject({ runtimeHours: 4, cycles: 1, running: true });
  });

  test("a number is on above `above` (power in W), reads and other addresses are ignored", () => {
    const { m } = setup({ washer: { ga: "7/5/3", cycles: 5, above: 10 } });
    m.onTelegram(tg("7/5/3", 3), T0); // standby
    m.onTelegram(tg("7/5/3", 800), T0 + H);
    m.onTelegram(tg("7/5/3", 6), T0 + 2 * H);
    m.onTelegram(tg("7/5/3", 900, "read"), T0 + 3 * H); // a read request: nothing
    m.onTelegram(tg("9/9/9", 900), T0 + 3 * H);
    expect(m.status(T0 + 4 * H).washer).toMatchObject({ cycles: 1, runtimeHours: 1, running: false });
  });

  test("the interface matters; the same address on another one is not counted", () => {
    const { m } = setup({ filter: { ga: "7/1/1", cycles: 5, interface: "garage" } });
    m.onTelegram(tg("7/1/1", true), T0);
    expect(m.status(T0 + H).filter!.running).toBe(false);
    m.onTelegram({ ...tg("7/1/1", true), interface: "garage" } as KnxTelegram, T0);
    expect(m.status(T0 + H).filter!.running).toBe(true);
  });
});

describe("due", () => {
  test("by runtime, once, with the numbers in the event; the tick finds it without a telegram", () => {
    const { m, events } = setup({ filter: { name: "Filter", ga: "7/1/1", runtime: "10h" } });
    m.onTelegram(tg("7/1/1", true), T0);
    m.tick(T0 + 9 * H);
    expect(events).toEqual([]);
    m.tick(T0 + 10 * H + 60_000);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "maintenance", item: "filter", name: "Filter", event: "due", runtimeHours: 10, cycles: 0, reason: "runtime 10h reached" });
    m.tick(T0 + 20 * H);
    expect(events).toHaveLength(1); // once
    expect(m.status(T0 + 20 * H).filter!.due).toBe(true);
  });

  test("by cycles", () => {
    const { m, events } = setup({ descale: { ga: "7/1/2", cycles: 2 } });
    for (let i = 0; i < 3; i++) {
      m.onTelegram(tg("7/1/2", true), T0 + i * 2 * H);
      m.onTelegram(tg("7/1/2", false), T0 + i * 2 * H + H);
    }
    expect(events.map((e) => e.reason)).toEqual(["2 cycles reached"]); // the first value is on, so cycle 1 and 2 are starts 2 and 3
  });

  test("remind: again every so often while still due, with how long it is overdue", () => {
    const { m, events } = setup({ filter: { ga: "7/1/1", cycles: 1, remind: "2d" } });
    m.onTelegram(tg("7/1/1", false), T0);
    m.onTelegram(tg("7/1/1", true), T0 + H);
    expect(events).toHaveLength(1);
    m.tick(T0 + 24 * H);
    expect(events).toHaveLength(1);
    m.tick(T0 + H + 48 * H);
    expect(events).toHaveLength(2);
    expect(events[1]!.overdue).toBe("48 h");
    m.tick(T0 + H + 60 * H);
    expect(events).toHaveLength(2);
  });

  test("serviced starts over, and it can become due again", () => {
    const { m, events } = setup({ filter: { ga: "7/1/1", cycles: 1 } });
    m.onTelegram(tg("7/1/1", false), T0);
    m.onTelegram(tg("7/1/1", true), T0 + H);
    expect(events).toHaveLength(1);
    m.serviced("filter", T0 + 2 * H);
    expect(m.status(T0 + 2 * H).filter).toMatchObject({ cycles: 0, runtimeHours: 0, due: false, running: true });
    expect(m.status(T0 + 2 * H).filter!.servicedAt).toBe(new Date(T0 + 2 * H).toISOString());
    m.onTelegram(tg("7/1/1", false), T0 + 3 * H);
    m.onTelegram(tg("7/1/1", true), T0 + 4 * H);
    expect(events).toHaveLength(2);
    expect(() => m.serviced("nope")).toThrow(/unknown maintenance item/);
  });
});

describe("saving", () => {
  test("a restart keeps the counters (the run going on is saved as run time) and counts from the first value", () => {
    const file: { text?: string } = {};
    const a = setup(fan, file);
    a.m.onTelegram(tg("7/1/1", true), T0);
    a.m.onTelegram(tg("7/1/1", false), T0 + 2 * H);
    a.m.onTelegram(tg("7/1/1", true), T0 + 3 * H);
    a.m.stop(T0 + 5 * H); // running since T0+3h: 2 more hours
    const b = setup(fan, file);
    expect(b.m.status(T0 + 6 * H).filter).toMatchObject({ runtimeHours: 4, cycles: 1, running: false }); // not running until a value says so
    b.m.onTelegram(tg("7/1/1", true), T0 + 6 * H);
    expect(b.m.status(T0 + 7 * H).filter).toMatchObject({ runtimeHours: 5, cycles: 1, running: true });
  });

  test("saved on a change and every ten minutes, items that are gone are forgotten, a damaged file is ignored, a failing disk is not fatal", () => {
    const file: { text?: string } = {};
    const { m } = setup(fan, file);
    m.tick(T0);
    expect(JSON.parse(file.text!).filter).toMatchObject({ runtimeMs: 0, cycles: 0, due: false });
    m.configure({ other: { ga: "7/1/2", cycles: 1 } } as never);
    m.tick(T0 + 60_000);
    expect(Object.keys(JSON.parse(file.text!))).toEqual(["other"]);
    expect(setup(fan, { text: "{ nope" }).m.status(T0).filter).toMatchObject({ runtimeHours: 0 });
    const bad = new Maintenance("m.json", () => {}, () => "house", { read: () => undefined, write: () => { throw new Error("disk full"); } });
    bad.configure(fan as never);
    expect(() => bad.tick(T0)).not.toThrow();
  });

  test("no path: memory only", () => {
    const writes: string[] = [];
    const m = new Maintenance(undefined, () => {}, () => "house", { read: () => undefined, write: (p) => void writes.push(p) });
    m.configure(fan as never);
    m.tick(T0);
    m.stop(T0);
    expect(writes).toEqual([]);
  });
});

describe("in the engine and the config", () => {
  const GAS = { "7/1/1": { name: "Ventilation fan", dpt: "1.001" }, "8/0/1": { name: "Button", dpt: "1.001" } };
  const cfg = (extra: object, rules: object[] = []): Config => ({ knxInterfaces: [{ name: "house", host: "10.0.0.2" }], groupAddresses: GAS, rules, ...extra }) as unknown as Config;
  const errs = (c: Config) => {
    try {
      validate(c);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };

  test("a maintenance trigger fires its rule (any item, or one), and the serviced action resets the item", async () => {
    const c = cfg(
      { maintenance: { filter: { name: "Filter", ga: "Ventilation fan", runtime: "10h" }, other: { ga: "Ventilation fan", cycles: 5 } } },
      [
        { name: "any", when: { type: "maintenance" }, then: [{ action: "log", message: "{{name}}: {{reason}}, {{runtime}}" }] },
        { name: "only other", when: { type: "maintenance", item: "other" }, then: [{ action: "log", message: "x" }] },
        { name: "button", when: { type: "telegram", ga: "Button" }, then: [{ action: "serviced", item: "filter" }] },
      ],
    );
    expect(errs(c)).toBe("");
    expect((c.maintenance!.filter as { ga: string }).ga).toBe("7/1/1"); // names work
    const fired: string[] = [];
    const served: string[] = [];
    const ctx = { defaultInterface: "house", write: async () => {}, read: async () => {}, waitFor: async () => null, publish: async () => {}, serviced: (i: string) => void served.push(i) } as unknown as ActionContext;
    const e = new RuleEngine(c.rules.map((r) => ({ ...r, then: [{ action: "set", variable: "v", value: r.name }] })) as never, { ...ctx, setVariable: (_n: string, v: unknown) => void fired.push(String(v)) } as never);
    await e.onMaintenance({ kind: "maintenance", item: "filter", name: "Filter", event: "due", runtime: "10 h", runtimeHours: 10, cycles: 0, reason: "runtime 10h reached" });
    expect(fired).toEqual(["any"]);
    await e.onMaintenance({ kind: "maintenance", item: "other", name: "other", event: "due", runtime: "1 h", runtimeHours: 1, cycles: 5, reason: "5 cycles reached" });
    expect(fired).toEqual(["any", "any", "only other"]);
    await runAction({ action: "serviced", item: "filter" }, ctx);
    expect(served).toEqual(["filter"]);
    await expect(runAction({ action: "serviced", item: "filter" }, { ...ctx, serviced: undefined })).rejects.toThrow(/maintenance not configured/);
  });

  test("the addresses are read on connect", () => {
    const c = cfg({ maintenance: { filter: { ga: "7/1/1", runtime: "10h" } } });
    validate(c);
    expect(readOnConnectFor(c).house).toContain("7/1/1");
  });

  test("config mistakes", () => {
    const m = (item: unknown, rules: object[] = []) => cfg({ maintenance: { filter: item } }, rules);
    expect(errs(m({ ga: "7/1/1", runtime: "500h" }))).toBe("");
    expect(errs(m({ ga: "7/1/1", cycles: 200, remind: "7d", above: 5, name: "Filter" }))).toBe("");
    expect(errs(m({ ga: "7/1/1" }))).toMatch(/give runtime \(like "500h"\), cycles \(like 200\) or both/);
    expect(errs(m({ runtime: "500h" }))).toMatch(/\.ga must be a group address/);
    expect(errs(m({ ga: "9/9/9", runtime: "500h" }))).toMatch(/9\/9\/9 must be listed in groupAddresses/);
    expect(errs(m({ ga: "7/1/1", runtime: "10s" }))).toMatch(/runtime must be a duration of at least 1m/);
    expect(errs(m({ ga: "7/1/1", cycles: 0 }))).toMatch(/cycles must be a whole number from 1/);
    expect(errs(m({ ga: "7/1/1", cycles: 1, remind: "5m" }))).toMatch(/remind must be a duration of at least 1h/);
    expect(errs(m({ ga: "7/1/1", cycles: 1, above: "x" }))).toMatch(/above must be a number/);
    expect(errs(m({ ga: "7/1/1", cycles: 1, interface: "x" }))).toMatch(/unknown interface "x"/);
    expect(errs(cfg({ maintenance: {} }))).toMatch(/maintenance needs at least one item/);
    expect(errs(m({ ga: "7/1/1", cycles: 1 }, [{ name: "r", when: { type: "maintenance", item: "nope" }, then: [{ action: "log", message: "x" }] }]))).toMatch(/unknown maintenance item "nope"/);
    expect(errs(cfg({}, [{ name: "r", when: { type: "maintenance" }, then: [{ action: "log", message: "x" }] }]))).toMatch(/needs the top-level "maintenance" config/);
    expect(errs(m({ ga: "7/1/1", cycles: 1 }, [{ name: "r", when: { type: "schedule", at: "10:00" }, then: [{ action: "serviced", item: "nope" }] }]))).toMatch(/serviced: unknown maintenance item "nope"/);
  });
});
