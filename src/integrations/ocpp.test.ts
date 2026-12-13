import { afterEach, describe, expect, test } from "bun:test";
import { OcppServer, parseMeterValues, type OcppEvent } from "./ocpp";
import { RuleEngine } from "../core/engine";
import { validate, type Config, type OcppConfig, type Rule } from "../core/config";
import { dryRunText, runAction, type ActionContext } from "../core/actions";
import { metrics } from "../core/metrics";
import { restartNeeded } from "../core/runtime";

/** A fake charge point: a WebSocket client that speaks OCPP 1.6J frames. */
class FakeCp {
  inbox: unknown[][] = [];
  private waiters: ((m: unknown[]) => void)[] = [];
  closed = false;
  /** answers to central-system CALLs by action (or a function of the payload); default Accepted */
  answers: Record<string, unknown> = {};
  autoAnswer = true;
  calls: unknown[][] = [];

  constructor(readonly ws: WebSocket) {
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data)) as unknown[];
      if (m[0] === 2) {
        this.calls.push(m);
        if (this.autoAnswer) {
          const given = this.answers[m[2] as string] ?? { status: "Accepted" };
          const a = typeof given === "function" ? given(m[3]) : given;
          if (a === "error") ws.send(JSON.stringify([4, m[1], "NotSupported", "no", {}]));
          else if (a !== "silent") ws.send(JSON.stringify([3, m[1], a]));
        }
        return;
      }
      const w = this.waiters.shift();
      if (w) w(m);
      else this.inbox.push(m);
    };
    ws.onclose = () => void (this.closed = true);
  }

  static connect(port: number, path: string, opts: { user?: string; password?: string; protocol?: string | null } = {}): Promise<FakeCp> {
    const headers: Record<string, string> = {};
    if (opts.password !== undefined) headers.authorization = `Basic ${Buffer.from(`${opts.user}:${opts.password}`).toString("base64")}`;
    const protocols = opts.protocol === null ? undefined : [opts.protocol ?? "ocpp1.6"];
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers, protocols } as never);
    return new Promise((resolve, reject) => {
      ws.onopen = () => resolve(new FakeCp(ws));
      ws.onerror = () => reject(new Error("refused"));
    });
  }

  private next(): Promise<unknown[]> {
    const m = this.inbox.shift();
    if (m) return Promise.resolve(m);
    return new Promise((r) => this.waiters.push(r));
  }

  /** CALL to the central system; resolves with [3|4, ...]. */
  async call(action: string, payload: object): Promise<unknown[]> {
    const id = crypto.randomUUID();
    this.ws.send(JSON.stringify([2, id, action, payload]));
    const m = await this.next();
    expect(m[1]).toBe(id);
    return m;
  }

  close() {
    this.ws.close();
  }
}

const tick = (ms = 30) => Bun.sleep(ms);
/** The error message of a promise that must fail (expect().rejects doesn't let the server read its socket meanwhile). */
const fails = (p: Promise<unknown>) => p.then(() => "resolved", (e: Error) => e.message);
const cfg = (extra: Partial<OcppConfig> = {}): OcppConfig => ({ heartbeat: "2m", timeout: "1s", chargers: { garage: { id: "CP001", password: "secret-pass" }, carport: {} }, ...extra });

let server: OcppServer | undefined;
afterEach(() => {
  server?.stop();
  server = undefined;
});

function start(c = cfg()) {
  const events: OcppEvent[] = [];
  server = new OcppServer(c, (ev) => events.push(ev), { port: 0, hostname: "127.0.0.1" });
  server.start();
  return { server, events, port: server.port! };
}

const garage = (port: number) => FakeCp.connect(port, "/ocpp/CP001", { user: "CP001", password: "secret-pass" });

describe("ocpp meter values", () => {
  test("phases summed (power, energy), highest phase current, kW/kWh scaled, SoC, energy by default", () => {
    const r = parseMeterValues([
      {
        timestamp: "2026-12-12T10:00:00Z",
        sampledValue: [
          { value: "12.345", unit: "kWh" }, // no measurand: Energy.Active.Import.Register
          { value: "2300", measurand: "Power.Active.Import", phase: "L1", unit: "W" },
          { value: "2310", measurand: "Power.Active.Import", phase: "L2", unit: "W" },
          { value: "2290", measurand: "Power.Active.Import", phase: "L3", unit: "W" },
          { value: "10", measurand: "Current.Import", phase: "L1", unit: "A" },
          { value: "10.2", measurand: "Current.Import", phase: "L2", unit: "A" },
          { value: "0.1", measurand: "Current.Import", phase: "N", unit: "A" },
          { value: "61", measurand: "SoC", location: "EV", unit: "Percent" },
          { value: "230", measurand: "Voltage", phase: "L1-N" },
        ],
      },
    ]);
    expect(r).toEqual({ energy: 12345, power: 6900, current: 10.2, soc: 61 });
    // a total wins over phases; kW
    expect(parseMeterValues([{ sampledValue: [{ value: "7.4", measurand: "Power.Active.Import", unit: "kW" }, { value: "1", measurand: "Power.Active.Import", phase: "L1" }] }])).toEqual({ power: 7400 });
    expect(parseMeterValues(undefined)).toEqual({});
    expect(parseMeterValues([{ sampledValue: [{ value: "abc" }] }])).toEqual({});
  });
});

describe("ocpp central system", () => {
  test("connect: Basic auth, unknown ids and wrong passwords are refused, subprotocol ocpp1.6", async () => {
    const { port, events } = start();
    await expect(FakeCp.connect(port, "/ocpp/CP001", { user: "CP001", password: "wrong-pass" })).rejects.toThrow();
    await expect(FakeCp.connect(port, "/ocpp/CP001")).rejects.toThrow(); // no auth
    await expect(FakeCp.connect(port, "/ocpp/nobody")).rejects.toThrow();
    await expect(FakeCp.connect(port, "/ocpp/carport", { protocol: "ocpp2.0.1" })).rejects.toThrow();
    const cp = await garage(port);
    expect(cp.ws.protocol).toBe("ocpp1.6");
    // no password configured, id = name; a box that appends the id to a base URL without /ocpp works too
    const cp2 = await FakeCp.connect(port, "/carport", { protocol: null });
    await tick();
    expect(events.map((e) => [e.charger, e.event])).toEqual([["garage", "connected"], ["carport", "connected"]]);
    expect(server!.connected()).toEqual([["garage", true], ["carport", true]]);
    cp.close();
    cp2.close();
    await tick();
    expect(events.at(-1)).toEqual({ kind: "ocpp", charger: "carport", event: "disconnected" });
    expect(server!.connected()).toEqual([["garage", false], ["carport", false]]);
  });

  test("boot, heartbeat, status (first one per connector = baseline), unknown action = NotImplemented", async () => {
    const { port, events } = start();
    const cp = await garage(port);
    const boot = await cp.call("BootNotification", { chargePointVendor: "Acme", chargePointModel: "Box 11", firmwareVersion: "1.2" });
    expect(boot[0]).toBe(3);
    expect(boot[2]).toMatchObject({ status: "Accepted", interval: 120 });
    expect((await cp.call("Heartbeat", {}))[2]).toHaveProperty("currentTime");
    await cp.call("StatusNotification", { connectorId: 1, errorCode: "NoError", status: "Available" });
    await cp.call("StatusNotification", { connectorId: 1, errorCode: "NoError", status: "Preparing" });
    await cp.call("StatusNotification", { connectorId: 1, errorCode: "NoError", status: "Preparing" }); // no change
    const st = events.filter((e) => e.event === "status");
    expect(st).toEqual([{ kind: "ocpp", charger: "garage", event: "status", connector: 1, status: "Preparing", previous: "Available" }]);
    expect(server!.statuses("garage")).toEqual(["Preparing"]);
    expect(server!.statuses("carport")).toBeUndefined(); // not connected
    const bad = await cp.call("GetCompositeSchedule", {});
    expect(bad.slice(0, 3)).toEqual([4, bad[1], "NotImplemented"]);
    expect(server!.status().garage).toMatchObject({ path: "/ocpp/CP001", connected: true, boot: { vendor: "Acme", model: "Box 11", firmware: "1.2" }, connectors: { 1: { status: "Preparing" } } });
    cp.close();
  });

  test("transaction: start, meter values, stop with session energy; idTags", async () => {
    const { port, events } = start(cfg({ idTags: ["04A1B2C3"] }));
    const cp = await garage(port);
    expect((await cp.call("Authorize", { idTag: "04A1B2C3" }))[2]).toEqual({ idTagInfo: { status: "Accepted" } });
    expect((await cp.call("Authorize", { idTag: "stranger" }))[2]).toEqual({ idTagInfo: { status: "Invalid" } });
    expect((await cp.call("Authorize", { idTag: "knx-actions" }))[2]).toEqual({ idTagInfo: { status: "Accepted" } }); // our remote starts
    const before = metrics.ocppEnergy.get({ charger: "garage" });
    const started = (await cp.call("StartTransaction", { connectorId: 1, idTag: "04A1B2C3", meterStart: 100_000, timestamp: "2026-12-12T10:00:00Z" }))[2] as { transactionId: number; idTagInfo: object };
    expect(started.idTagInfo).toEqual({ status: "Accepted" });
    const tx = started.transactionId;
    expect(Number.isInteger(tx)).toBe(true);
    await cp.call("StatusNotification", { connectorId: 1, errorCode: "NoError", status: "Available" });
    await cp.call("StatusNotification", { connectorId: 1, errorCode: "NoError", status: "Charging" });
    await cp.call("MeterValues", {
      connectorId: 1,
      transactionId: tx,
      meterValue: [{ timestamp: "2026-12-12T10:05:00Z", sampledValue: [{ value: "100500" }, { value: "6900", measurand: "Power.Active.Import" }, { value: "55", measurand: "SoC" }] }],
    });
    expect(server!.powers()).toEqual([["garage", 1, 6900]]);
    const stop = await cp.call("StopTransaction", { transactionId: tx, meterStop: 107_250, timestamp: "2026-12-12T11:00:00Z", reason: "EVDisconnected" });
    expect(stop[2]).toEqual({});
    const kinds = events.map((e) => e.event);
    expect(kinds).toEqual(["connected", "start", "status", "meter", "stop"]);
    expect(events[1]).toMatchObject({ event: "start", connector: 1, idTag: "04A1B2C3", transactionId: tx, energy: 100_000, sessionEnergy: 0 });
    expect(events[3]).toMatchObject({ event: "meter", connector: 1, power: 6900, energy: 100_500, sessionEnergy: 500, soc: 55, status: "Charging", idTag: "04A1B2C3" });
    expect(events[4]).toMatchObject({ event: "stop", connector: 1, transactionId: tx, idTag: "04A1B2C3", reason: "EVDisconnected", energy: 107_250, sessionEnergy: 7250, power: 0 });
    expect(metrics.ocppEnergy.get({ charger: "garage" }) - before).toBe(7250);
    // an unknown idTag still gets a transaction id (the box stops it), but no start event
    const n = events.length;
    const r = (await cp.call("StartTransaction", { connectorId: 1, idTag: "stranger", meterStart: 0, timestamp: "2026-12-12T12:00:00Z" }))[2] as { idTagInfo: { status: string }; transactionId: number };
    expect(r.idTagInfo.status).toBe("Invalid");
    expect(r.transactionId).toBeGreaterThan(tx);
    expect(events.length).toBe(n);
    cp.close();
  });

  test("remote commands: payloads, accepted / rejected / CALLERROR / timeout, limit sent again only when changed", async () => {
    const { port } = start();
    const cp = await garage(port);
    await tick();
    expect(await server!.command({ charger: "garage", command: "start" })).toBe("garage RemoteStartTransaction Accepted");
    expect(cp.calls.at(-1)!.slice(2)).toEqual(["RemoteStartTransaction", { idTag: "knx-actions" }]);
    expect(await fails(server!.command({ charger: "garage", command: "stop" }))).toMatch(/no transaction running/);
    const tx = ((await cp.call("StartTransaction", { connectorId: 2, idTag: "knx-actions", meterStart: 0, timestamp: "2026-12-12T10:00:00Z" }))[2] as { transactionId: number }).transactionId;
    await server!.command({ charger: "garage", command: "stop" });
    expect(cp.calls.at(-1)!.slice(2)).toEqual(["RemoteStopTransaction", { transactionId: tx }]);

    await server!.command({ charger: "garage", command: "limit", limit: 10, phases: 3 });
    const set = cp.calls.at(-1)!;
    expect(set[2]).toBe("SetChargingProfile");
    expect(set[3]).toMatchObject({
      connectorId: 0,
      csChargingProfiles: {
        chargingProfileId: 1000,
        stackLevel: 0,
        chargingProfilePurpose: "TxDefaultProfile",
        chargingProfileKind: "Absolute",
        chargingSchedule: { chargingRateUnit: "A", chargingSchedulePeriod: [{ startPeriod: 0, limit: 10, numberPhases: 3 }] },
      },
    });
    const calls = cp.calls.length;
    expect(await server!.command({ charger: "garage", command: "limit", limit: 10, phases: 3 })).toMatch(/unchanged/);
    expect(cp.calls.length).toBe(calls);
    await server!.command({ charger: "garage", command: "limit", limit: 0 }); // pause
    expect((cp.calls.at(-1)![3] as any).csChargingProfiles.chargingSchedule.chargingSchedulePeriod[0].limit).toBe(0);
    // TxProfile for the running transaction, in W
    await server!.command({ charger: "garage", command: "limit", limit: 3680, unit: "W", profile: "tx" });
    expect(cp.calls.at(-1)![3]).toMatchObject({ connectorId: 2, csChargingProfiles: { chargingProfileId: 2002, transactionId: tx, chargingProfilePurpose: "TxProfile", chargingSchedule: { chargingRateUnit: "W" } } });

    await server!.command({ charger: "garage", command: "unavailable", connector: 2 });
    expect(cp.calls.at(-1)!.slice(2)).toEqual(["ChangeAvailability", { connectorId: 2, type: "Inoperative" }]);
    cp.answers.ChangeAvailability = { status: "Scheduled" };
    expect(await server!.command({ charger: "garage", command: "available" })).toBe("garage ChangeAvailability Scheduled");
    await server!.command({ charger: "garage", command: "reset", hard: true });
    expect(cp.calls.at(-1)!.slice(2)).toEqual(["Reset", { type: "Hard" }]);

    cp.answers.UnlockConnector = { status: "UnlockFailed" };
    const rejected = metrics.ocppMessages.get({ direction: "out", action: "UnlockConnector", result: "rejected" });
    expect(await fails(server!.command({ charger: "garage", command: "unlock" }))).toMatch(/UnlockFailed/);
    expect(metrics.ocppMessages.get({ direction: "out", action: "UnlockConnector", result: "rejected" })).toBe(rejected + 1);
    cp.answers.Reset = "error";
    expect(await fails(server!.command({ charger: "garage", command: "reset" }))).toMatch(/NotSupported/);
    cp.answers.Reset = "silent";
    const timeouts = metrics.ocppMessages.get({ direction: "out", action: "Reset", result: "timeout" });
    expect(await fails(server!.command({ charger: "garage", command: "reset", timeout: "1s" }))).toMatch(/no answer within 1s/);
    expect(metrics.ocppMessages.get({ direction: "out", action: "Reset", result: "timeout" })).toBe(timeouts + 1);
    expect(await fails(server!.command({ charger: "carport", command: "reset" }))).toMatch(/not connected/);
    cp.close();
  });

  test("limit from gridPower: own power plus export minus reserve, A at 230 V, pause below min, cap at max", async () => {
    const { port } = start();
    const cp = await garage(port);
    await cp.call("MeterValues", { connectorId: 1, meterValue: [{ sampledValue: [{ value: "4140", measurand: "Power.Active.Import" }] }] });
    const limit = () => (cp.calls.at(-1)![3] as any).csChargingProfiles.chargingSchedule.chargingSchedulePeriod[0].limit;
    await server!.command({ charger: "garage", command: "limit", gridPower: -2000, reserve: 100 }); // (4140 + 2000 - 100) / 690 = 8.75
    expect(limit()).toBe(8);
    await server!.command({ charger: "garage", command: "limit", gridPower: 1500 }); // 2640 W = 3.8 A < 6 -> pause
    expect(limit()).toBe(0);
    await server!.command({ charger: "garage", command: "limit", gridPower: -9000, max: 16 });
    expect(limit()).toBe(16);
    await server!.command({ charger: "garage", command: "limit", gridPower: -1000, phases: 1, unit: "W", min: 1400 });
    expect(limit()).toBe(5140);
    expect(await fails(server!.command({ charger: "garage", command: "limit", gridPower: "n/a" }))).toMatch(/gridPower must be a number/);
    cp.close();
  });

  test("reconnect: the new connection replaces the old one, pending commands fail on disconnect, limits are sent again", async () => {
    const { port, events } = start();
    const cp1 = await garage(port);
    await tick();
    await server!.command({ charger: "garage", command: "limit", limit: 16 });
    cp1.answers.Reset = "silent";
    const pending = server!.command({ charger: "garage", command: "reset", timeout: "5s" }).catch((e: Error) => e);
    await tick();
    const cp2 = await garage(port); // e.g. after a network blip the box opens a new socket
    expect(String(await pending)).toMatch(/garage reconnected/);
    await tick();
    expect(cp1.closed).toBe(true);
    expect(server!.connected()[0]).toEqual(["garage", true]);
    const n = cp2.calls.length;
    await server!.command({ charger: "garage", command: "limit", limit: 16 });
    expect(cp2.calls.length).toBe(n + 1); // the box may have lost its profile
    expect(events.map((e) => e.event)).toEqual(["connected", "connected"]);
    cp2.close();
  });

  test("reconfigure keeps connected chargers, closes removed or changed ones", async () => {
    const { port } = start();
    const cp = await garage(port);
    const cp2 = await FakeCp.connect(port, "/ocpp/carport");
    await tick();
    server!.reconfigure(cfg({ chargers: { garage: { id: "CP001", password: "secret-pass", idTag: "app" } } }));
    await tick();
    expect(cp.closed).toBe(false);
    expect(cp2.closed).toBe(true);
    await server!.command({ charger: "garage", command: "start" });
    expect(cp.calls.at(-1)![3]).toEqual({ idTag: "app" });
    server!.reconfigure(cfg({ chargers: { garage: { id: "CP001", password: "new-password" } } }));
    await tick();
    expect(cp.closed).toBe(true);
  });
});

test("clear: the app's profiles by id, Unknown is fine, empty filter when the id filter is refused, limit sent again", async () => {
  const { port } = start();
  const cp = await garage(port);
  await cp.call("StatusNotification", { connectorId: 1, errorCode: "NoError", status: "Charging" });
  await server!.command({ charger: "garage", command: "limit", limit: 10 });
  cp.answers.ClearChargingProfile = (p: { id?: number }) => ({ status: p.id === 1000 ? "Accepted" : "Unknown" });
  const n = cp.calls.length;
  expect(await server!.command({ charger: "garage", command: "clear" })).toBe("garage ClearChargingProfile 1 of 3 profile(s)");
  expect(cp.calls.slice(n).map((m) => m.slice(2))).toEqual([
    ["ClearChargingProfile", { id: 1000 }],
    ["ClearChargingProfile", { id: 1001 }],
    ["ClearChargingProfile", { id: 2001 }],
  ]);
  // the cache is gone: the same limit goes out again
  await server!.command({ charger: "garage", command: "limit", limit: 10 });
  expect(cp.calls.at(-1)![2]).toBe("SetChargingProfile");
  // a box that doesn't take the id filter: everything on that connector is cleared
  cp.answers.ClearChargingProfile = (p: { id?: number }) => (p.id !== undefined ? "error" : { status: "Accepted" });
  const m = cp.calls.length;
  expect(await server!.command({ charger: "garage", command: "clear", connector: 1 })).toBe("garage ClearChargingProfile all");
  expect(cp.calls.slice(m).map((x) => x[3])).toEqual([{ id: 1001 }, { connectorId: 1 }]);
  cp.answers.ClearChargingProfile = "silent";
  expect(await fails(server!.command({ charger: "garage", command: "clear", timeout: "1s" }))).toMatch(/no answer within 1s/);
  expect(dryRunText({ action: "ocpp", charger: "garage", command: "clear", connector: 1 }, { write: async () => {}, read: async () => {}, waitFor: async () => null, publish: async () => {}, defaultInterface: "h" })).toBe("ocpp garage clear connector 1");
  cp.close();
});

describe("ocpp rules", () => {
  const ctx = (extra: Partial<ActionContext> = {}): ActionContext => ({ write: async () => {}, read: async () => {}, waitFor: async () => null, publish: async () => {}, defaultInterface: "house", ...extra });
  const ev = (e: Partial<OcppEvent>): OcppEvent => ({ kind: "ocpp", charger: "garage", event: "status", connector: 1, ...e });
  const log = (name: string) => [{ action: "log" as const, message: name }];

  test("status filter with from, idTag filter, connector filter", async () => {
    const fired: string[] = [];
    const rules: Rule[] = [
      { name: "done", when: { type: "ocpp", charger: "garage", event: "status", status: ["SuspendedEV", "Finishing"], from: "Charging" }, then: log("done") },
      { name: "anna", when: { type: "ocpp", charger: "garage", event: "start", idTag: "04A1" }, then: log("anna") },
      { name: "c2", when: { type: "ocpp", charger: "garage", event: "status", connector: 2 }, then: log("c2") },
      { name: "up", when: { type: "ocpp", charger: "garage", event: "connected" }, then: log("up") },
    ];
    const e = new RuleEngine(rules, ctx());
    const orig = (e as any).fire.bind(e);
    (e as any).fire = (r: Rule, t: unknown) => (fired.push(r.name), orig(r, t));
    await e.onOcpp(ev({ status: "Finishing", previous: "Charging" }));
    await e.onOcpp(ev({ status: "Finishing", previous: "SuspendedEVSE" }));
    await e.onOcpp(ev({ event: "start", idTag: "04A1" }));
    await e.onOcpp(ev({ event: "start", idTag: "other" }));
    await e.onOcpp(ev({ connector: 2, status: "Charging", previous: "Preparing" }));
    await e.onOcpp({ kind: "ocpp", charger: "garage", event: "connected" });
    await e.onOcpp({ kind: "ocpp", charger: "carport", event: "connected" });
    expect(fired).toEqual(["done", "anna", "c2", "up"]);
  });

  test("meter field edges per connector: baseline, above, for", async () => {
    const fired: unknown[] = [];
    const rules: Rule[] = [{ name: "high", when: { type: "ocpp", charger: "garage", event: "meter", field: "power", above: 3000 }, then: [] }];
    const e = new RuleEngine(rules, ctx());
    const orig = (e as any).fire.bind(e);
    (e as any).fire = (r: Rule, t: OcppEvent) => (fired.push([t.connector, t.value]), orig(r, t));
    await e.onOcpp(ev({ event: "meter", power: 5000 })); // baseline (already high)
    await e.onOcpp(ev({ event: "meter", power: 1000 }));
    await e.onOcpp(ev({ event: "meter", power: 4000 })); // enters the range
    await e.onOcpp(ev({ event: "meter", power: 4100 }));
    await e.onOcpp(ev({ event: "meter", connector: 2, power: 100 })); // own baseline
    await e.onOcpp(ev({ event: "meter", connector: 2, power: 7000 }));
    await e.onOcpp(ev({ event: "meter", soc: 50 })); // no power: ignored
    expect(fired).toEqual([[1, 4000], [2, 7000]]);
  });

  test("if.ocpp and the ocpp action (placeholders, dry run)", async () => {
    const sent: unknown[] = [];
    const c = ctx({ ocppStatus: (n) => (n === "garage" ? ["Charging"] : undefined), ocpp: async (cmd) => (sent.push(cmd), "ok") });
    const rules: Rule[] = [
      { name: "pv", when: { type: "mqtt", topic: "grid/power" }, if: { ocpp: { garage: ["Charging", "SuspendedEVSE"] } }, then: [{ action: "ocpp", charger: "garage", command: "limit", gridPower: "{{value}}", reserve: 200 }] },
      { name: "never", when: { type: "mqtt", topic: "grid/power" }, if: { ocpp: { carport: "Charging" } }, then: [{ action: "ocpp", charger: "carport", command: "stop" }] },
    ];
    const e = new RuleEngine(rules, c);
    await e.onMqtt({ topic: "grid/power", payload: "-2500", value: -2500 });
    expect(sent).toEqual([{ charger: "garage", command: "limit", gridPower: -2500, reserve: 200 }]);
    expect(e.trace.list("never").never!.at(-1)!.result).toMatch(/wallbox carport unknown/);
    // placeholders inside text become numbers
    await runAction({ action: "ocpp", charger: "garage", command: "limit", limit: "{{value}}" }, c, { topic: "x", payload: "8", value: "8" });
    expect(sent.at(-1)).toEqual({ charger: "garage", command: "limit", limit: 8 });
    expect(dryRunText({ action: "ocpp", charger: "garage", command: "limit", limit: 0 }, c)).toBe("ocpp garage limit 0 A");
    expect(dryRunText({ action: "ocpp", charger: "garage", command: "start", connector: 1, idTag: "app" }, c)).toBe("ocpp garage start connector 1 idTag app");
    const dry = await runAction({ action: "ocpp", charger: "garage", command: "stop" }, { ...c, dryRun: true });
    expect(dry).toBe("dry run: ocpp garage stop");
    expect(sent.length).toBe(2);
  });
});

describe("ocpp config", () => {
  const base = (extra: Partial<Config> = {}, rules: Rule[] = []): Config => ({ knxInterfaces: [], ocpp: cfg(), rules, ...extra }) as Config;
  const errs = (c: Config) => {
    try {
      validate(c);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };

  test("valid config, trigger, condition and action", () => {
    expect(
      errs(
        base({}, [
          { name: "a", when: { type: "ocpp", charger: "garage", event: "meter", field: "power", above: 1000, for: "1m" }, if: { ocpp: { garage: "Charging" } }, then: [{ action: "ocpp", charger: "garage", command: "limit", limit: "{{value}}", unit: "W" }] },
          { name: "b", when: { type: "ocpp", charger: "carport", event: "status", status: "Finishing", from: ["Charging"] }, then: [{ action: "ocpp", charger: "carport", command: "reset", hard: true }] },
          { name: "c", when: { type: "schedule", every: "1m" }, then: [{ action: "ocpp", charger: "garage", command: "limit", gridPower: -100, reserve: 100, max: 16, phases: 1 }] },
          { name: "d", when: { type: "ocpp", charger: "garage", event: "stop" }, then: [{ action: "ocpp", charger: "garage", command: "clear" }, { action: "ocpp", charger: "garage", command: "clear", connector: 1 }] },
        ]),
      ),
    ).toBe("");
  });

  test("errors", () => {
    expect(errs(base({ ocpp: { port: 8080, chargers: {} } as OcppConfig }))).toMatch(/ocpp.port must differ from the http port[\s\S]*at least one charger/);
    expect(errs(base({ ocpp: { chargers: { a: { password: "short" }, b: { id: "x y" }, c: { id: "a" } } } }))).toMatch(/password must be at least 8[\s\S]*charge point id[\s\S]*used twice/);
    expect(errs(base({ ocpp: { idTags: ["x".repeat(21)], chargers: { a: {} } } }))).toMatch(/ocpp.idTags/);
    const r = (when: any, then: any[] = [], cond?: any): Rule[] => [{ name: "r", when, then, ...(cond && { if: cond }) }];
    expect(errs(base({}, r({ type: "ocpp", charger: "nope", event: "status" })))).toMatch(/charger "nope" is not in ocpp.chargers/);
    expect(errs(base({}, r({ type: "ocpp", charger: "garage", event: "plugged" })))).toMatch(/needs event/);
    expect(errs(base({}, r({ type: "ocpp", charger: "garage", event: "meter", status: "Charging" })))).toMatch(/status only goes with event: status/);
    expect(errs(base({}, r({ type: "ocpp", charger: "garage", event: "status", status: "charging" })))).toMatch(/status must be one of/);
    expect(errs(base({}, r({ type: "ocpp", charger: "garage", event: "meter", above: 5 })))).toMatch(/need a field/);
    expect(errs(base({}, r({ type: "ocpp", charger: "garage", event: "meter", field: "volts" })))).toMatch(/field must be one of/);
    expect(errs(base({}, r({ type: "schedule", every: "1m" }, [], { ocpp: { garage: "Busy" } })))).toMatch(/if.ocpp garage must be one of/);
    const act = (a: any) => errs(base({}, r({ type: "schedule", every: "1m" }, [{ action: "ocpp", charger: "garage", ...a }])));
    expect(act({ command: "fly" })).toMatch(/command must be one of/);
    expect(act({ command: "limit" })).toMatch(/needs limit \(A or W\) or gridPower/);
    expect(act({ command: "limit", limit: 6, gridPower: 0 })).toMatch(/one of them/);
    expect(act({ command: "limit", limit: -1 })).toMatch(/limit must be a number >= 0/);
    expect(act({ command: "limit", limit: 6, reserve: 100 })).toMatch(/reserve only goes with gridPower/);
    expect(act({ command: "stop", limit: 6 })).toMatch(/limit only goes with command limit/);
    expect(act({ command: "unlock", connector: 0 })).toMatch(/unlock needs a connector >= 1/);
    expect(act({ command: "clear", limit: 0 })).toMatch(/limit only goes with command limit/);
    expect(act({ command: "limit", limit: 6, phases: 2 })).toMatch(/phases must be 1 or 3/);
    expect(errs({ knxInterfaces: [], rules: r({ type: "schedule", every: "1m" }, [{ action: "ocpp", charger: "garage", command: "stop" }]) } as Config)).toMatch(/needs the top-level "ocpp"/);
  });

  test("restart needed for the port only; chargers reload", () => {
    const a = base();
    expect(restartNeeded(a, { ...a, ocpp: { ...cfg(), idTags: ["x"] } })).toEqual([]);
    expect(restartNeeded(a, { ...a, ocpp: { ...cfg(), port: 9100 } })).toEqual(["ocpp.port"]);
    expect(restartNeeded(a, { ...a, ocpp: undefined })).toEqual(["ocpp"]);
  });
});
