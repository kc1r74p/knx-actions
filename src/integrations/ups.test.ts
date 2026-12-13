import { describe, expect, test } from "bun:test";
import { nutList, parseNutVars, upsValues, UpsMonitor } from "./ups";
import { RuleEngine } from "../core/engine";
import { conditionFailure } from "../operators/conditions";
import { validate, type Config } from "../core/config";
import type { ActionContext } from "../core/actions";

const reply = (status: string, charge = 100) =>
  [`BEGIN LIST VAR ups`, `VAR ups battery.charge "${charge}"`, `VAR ups battery.runtime "1800"`, `VAR ups device.model "Back-UPS \\"Pro\\""`, `VAR ups ups.status "${status}"`, `END LIST VAR ups`, ""].join("\n");

describe("nut", () => {
  test("parse and derive onBattery / online / lowBattery", () => {
    const v = upsValues(parseNutVars(reply("OB DISCHRG LB", 9)));
    expect(v).toMatchObject({ "battery.charge": 9, "battery.runtime": 1800, "device.model": 'Back-UPS "Pro"', onBattery: true, online: false, lowBattery: true });
    expect(() => parseNutVars("ERR UNKNOWN-UPS\n")).toThrow(/NUT: UNKNOWN-UPS/);
  });

  test("talks to a NUT server over TCP", async () => {
    const got: string[] = [];
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(s, d) {
          got.push(d.toString());
          s.write("BEGIN LIST VAR ups\n");
          setTimeout(() => s.write(`VAR ups ups.status "OL"\nEND LIST VAR ups\n`), 10); // split over two packets
        },
      },
    });
    try {
      expect(parseNutVars(await nutList(`127.0.0.1:${server.port}`, "ups"))).toEqual({ "ups.status": "OL" });
      expect(got).toEqual(["LIST VAR ups\n"]);
    } finally {
      server.stop(true);
    }
  });

  test("monitor -> engine: on battery fires, low battery while on battery fires, if.ups", async () => {
    const out: unknown[] = [];
    let mon: UpsMonitor | undefined;
    const ctx: ActionContext = {
      defaultInterface: "h", write: async (_i, _g, v) => void out.push(v), read: async () => {}, waitFor: async () => null, publish: async () => {},
      source: (_k, n, f) => mon?.values.get(n)?.[f],
    };
    const e = new RuleEngine(
      [
        { name: "ob", when: { type: "ups", ups: "main", field: "onBattery", value: true }, then: [{ action: "write", ga: "0/0/1", value: "on battery", dpt: "16.001" }] },
        { name: "low", when: { type: "ups", ups: "main", field: "battery.charge", below: 30 }, if: { ups: [{ ups: "main", field: "onBattery", value: true }] }, then: [{ action: "write", ga: "0/0/1", value: "{{field}} {{value}}", dpt: "16.001" }] },
      ],
      ctx,
    );
    const replies = [reply("OL"), reply("OB DISCHRG", 80), reply("OB DISCHRG", 25)];
    mon = new UpsMonitor({ main: { host: "nas" } }, (n, v) => void e.onSource("ups", n, v), { list: async () => replies.shift()! });
    for (let i = 0; i < 3; i++) await mon.poll("main");
    await Bun.sleep(1);
    expect(out).toEqual(["on battery", "battery.charge 25"]);
    expect(conditionFailure({ ups: [{ ups: "main", field: "online", value: true }] }, new Date(), undefined, undefined, undefined, undefined, { source: ctx.source })).toBe("ups main online is false (want = true)");
  });

  test("validation", () => {
    const cfg = (rule: object, ups: object = { main: { host: "192.168.1.5", ups: "apc" } }) => ({ knxInterfaces: [], ups, rules: [{ name: "r", then: [], ...rule }] }) as unknown as Config;
    expect(() => validate(cfg({ when: { type: "ups", ups: "main", field: "onBattery", value: true, for: "30s" } }))).not.toThrow();
    expect(() => validate(cfg({ when: { type: "ups", ups: "x", field: "onBattery", value: true } }))).toThrow(/unknown ups "x"/);
    expect(() => validate(cfg({ when: { type: "ups", ups: "main" } }))).toThrow(/needs "field"/);
    expect(() => validate(cfg({ when: { type: "ups", ups: "main", field: "onBattery", for: "30s" } }))).toThrow(/for needs value/);
    expect(() => validate(cfg({ when: { type: "schedule", at: "07:00" } }, { main: { host: "a b" } }))).toThrow(/host must be the NUT server/);
  });
});
