import { describe, expect, test } from "bun:test";
import { buildSchema, OUT, render } from "../../scripts/gen-config-keys";
import { parseConfig, unknownFields, validate, type Config } from "./config";

const rule = (r: object) => ({ knxInterfaces: [], rules: [{ name: "r", then: [{ action: "log", message: "x" }], ...r }] });

describe("config-keys", () => {
  test("generated file is up to date (run `bun run config-keys`)", async () => {
    expect((await Bun.file(OUT).text()).replaceAll("\r\n", "\n")).toBe(render(await buildSchema()));
  }, 30_000);

  test("config.example.yaml has no unknown fields", async () => {
    expect(unknownFields(parseConfig(await Bun.file(`${import.meta.dir}/../../config/config.example.yaml`).text()))).toEqual([]);
  });
});

describe("unknownFields", () => {
  test("typo in a trigger field: did you mean", () => {
    expect(unknownFields(rule({ when: { type: "modbus", host: "h", register: 1, every: "1m", abvoe: 3 } }))).toEqual([
      'rule "r": when: unknown field "abvoe" (did you mean "above"?)',
    ]);
  });

  test("field of another trigger: lists the allowed ones", () => {
    expect(unknownFields(rule({ when: { type: "schedule", hour: 7 } }))).toEqual([
      'rule "r": when: unknown field "hour" (allowed here: type, at, every)',
    ]);
  });

  test("unknown trigger type or action: did you mean, else the list; missing action", () => {
    const errs = unknownFields(rule({ when: { type: "shedule", at: "07:00" }, then: [{ action: "wirte" }, { action: "zzz" }, { ga: "1/1/1" }] }));
    expect(errs).toEqual([
      'rule "r": then[0]: unknown action "wirte" (did you mean "write"?)',
      expect.stringMatching(/^rule "r": then\[1\]: unknown action "zzz" \(one of: write, read, fade, log/),
      expect.stringMatching(/^rule "r": then\[2\]: needs "action" \(write, read, fade/),
      'rule "r": when: unknown type "shedule" (did you mean "schedule"?)',
    ]);
  });

  test("actions are checked by their type, also nested in repeat and verify", () => {
    const errs = unknownFields(
      rule({
        when: { type: "schedule", at: "07:00" },
        then: [
          { action: "log", mesage: "x" },
          { action: "repeat", times: 2, then: [{ action: "wled", host: "h", colour: "#fff" }] },
          { action: "write", ga: "1/1/1", value: true, verify: { ga: "1/1/2", onFial: [] } },
        ],
      }),
    );
    expect(errs).toEqual([
      'rule "r": then[0]: unknown field "mesage" (did you mean "message"?)',
      'rule "r": then[1].then[0]: unknown field "colour" (did you mean "color"?)',
      expect.stringContaining('rule "r": then[2].verify: unknown field "onFial" (did you mean "onFail"?'),
    ]);
  });

  test("top level, sections and free-key mappings", () => {
    const errs = unknownFields({
      knxInterfaces: [{ name: "a", host: "h", prot: "TunnelUDP" }],
      groupAddresses: { "1/1/1": { name: "x", dpt: "1.001", dtp: 1 } },
      timezon: "Europe/Berlin",
      rules: [],
    });
    expect(errs).toEqual([
      expect.stringContaining('knxInterfaces[0]: unknown field "prot"'),
      expect.stringContaining('groupAddresses.1/1/1: unknown field "dtp" (did you mean "dpt"?)'),
      'top level: unknown field "timezon" (did you mean "timezone"?)',
    ]);
  });

  test("conditions, also nested in any/not", () => {
    const errs = unknownFields(rule({ when: { type: "schedule", at: "07:00" }, if: { not: { dayz: ["mon"] }, any: [{ betwen: ["1:00", "2:00"] }] } }));
    expect(errs).toEqual([expect.stringContaining('if.not: unknown field "dayz" (did you mean "days"?)'), expect.stringContaining('if.any[0]: unknown field "betwen" (did you mean "between"?)')]);
  });

  test("free-form fields are not checked (vars, webhook body/headers, wled/hue state)", () => {
    const cfg = {
      vars: { anything: { goes: 1 } },
      ...rule({
        when: { type: "schedule", at: "07:00" },
        then: [
          { action: "webhook", url: "http://x", headers: { "X-Any": "1" }, body: { free: { form: true } } },
          { action: "wled", host: "h", state: { seg: [{ fx: 1 }] } },
        ],
      }),
    };
    expect(unknownFields(cfg)).toEqual([]);
  });

  test("validate() refuses unknown fields", () => {
    expect(() => validate(rule({ when: { type: "schedule", at: "07:00" }, cooldwn: "1m" }) as unknown as Config)).toThrow(
      /unknown field "cooldwn" \(did you mean "cooldown"\?\)/,
    );
  });

  test("schedule without at says what it needs", () => {
    expect(() => validate(rule({ when: { type: "schedule" } }) as unknown as Config)).toThrow(/schedule needs at/);
  });
});
