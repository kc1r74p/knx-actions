import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkConfig } from "./check";
import { loadConfig, parseConfig, substituteEnv, unknownFields, validate } from "./config";

const dir = mkdtempSync(join(tmpdir(), "knx-config-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, text: string) => {
  const p = join(dir, name);
  writeFileSync(p, text);
  return p;
};

describe("YAML config", () => {
  test("comments, anchors, unquoted GAs/times, quoted placeholders", () => {
    const cfg = parseConfig(`
# a comment
vars:
  stripe: &stripe 192.168.1.50
knxInterfaces:
  - { name: house, host: 192.168.1.10 }   # inline comment
groupAddresses:
  1/1/2: { dpt: "1.001" }
rules:
  - name: night
    when: { type: schedule, at: 23:30 }
    then:
      - { action: write, ga: 1/1/2, value: no }
      - { action: wled, host: *stripe, brightness: "{{value}}" }
`);
    expect(cfg.rules[0]!.when).toEqual({ type: "schedule", at: "23:30" }); // YAML 1.2: not sexagesimal
    expect(cfg.rules[0]!.then[0]).toEqual({ action: "write", ga: "1/1/2", value: "no" }); // not the "Norway problem"
    expect(cfg.rules[0]!.then[1]).toMatchObject({ host: "192.168.1.50", brightness: "{{value}}" });
    expect(() => validate(cfg)).not.toThrow();
  });

  test("unquoted placeholders get a helpful error with the location", () => {
    expect(() => parseConfig(`rules:\n  - then:\n      - { action: log, message: x }\n      - action: write\n        value: {{value}}\n`)).toThrow(
      /unquoted .* at rules\[0\]\.then\[1\]\.value.*value: "\{\{value\}\}"/,
    );
  });

  test("syntax errors and non-mappings name the file", () => {
    expect(() => parseConfig("a: [1, 2", "my.yaml")).toThrow(/cannot parse my\.yaml/);
    expect(() => parseConfig("- just\n- a list", "my.yaml")).toThrow(/must contain a mapping/);
  });
});

describe("loadConfig", () => {
  const yaml = "knxInterfaces:\n  - { name: house, host: 10.0.0.1 }\nrules: []\n";
  test("loads .yaml, .yml and still .json", async () => {
    expect((await loadConfig(file("a.yaml", yaml))).knxInterfaces[0]!.name).toBe("house");
    expect((await loadConfig(file("b.yml", yaml))).knxInterfaces[0]!.name).toBe("house");
    expect((await loadConfig(file("c.json", '{"knxInterfaces":[{"name":"j","host":"10.0.0.1"}]}'))).knxInterfaces[0]!.name).toBe("j");
  });
  test("env substitution works in YAML", async () => {
    process.env.KNX_TEST_HOST = "10.9.9.9";
    // block style may stay unquoted; inside { } it must be quoted
    const cfg = await loadConfig(file("env.yaml", 'knxInterfaces:\n  - name: h\n    host: ${KNX_TEST_HOST}\n  - { name: i, host: "${KNX_TEST_HOST}" }\n'));
    expect(cfg.knxInterfaces.map((i) => i.host)).toEqual(["10.9.9.9", "10.9.9.9"]);
    await expect(loadConfig(file("env-bad.yaml", "knxInterfaces:\n  - { name: h, host: ${KNX_TEST_HOST} }\n"))).rejects.toThrow(/quote values with braces/);
  });
});

describe("shipped examples", () => {
  test("config/config.example.yaml is valid", () => {
    const text = readFileSync(join(import.meta.dir, "../../config/config.example.yaml"), "utf8");
    const cfg = substituteEnv(parseConfig(text), { HUE_KEY: "k", PHONE_TOKEN: "0123456789abcdef", INTERCOM_TOKEN: "0123456789abcdef", FRONTDOOR_PASSWORD: "x", MAIL_PASSWORD: "x", OCPP_PASSWORD: "x".repeat(16), NTFY_TOPIC: "alerts_x1", NTFY_TOKEN: "tk", PUSHOVER_TOKEN: "a", PUSHOVER_USER: "u", TELEGRAM_TOKEN: "1:a", TELEGRAM_CHAT: "1" });
    expect(() => validate(cfg)).not.toThrow();
    const types = new Set(cfg.rules.map((r) => r.when.type));
    expect([...types].sort()).toEqual(["aggregate", "aircraft", "anomaly", "appliance", "busload", "calendar", "call", "departure", "earthquake", "grid", "http", "mail", "modbus", "moon", "mqtt", "notify", "ocpp", "onvif", "price", "reachable", "renewable", "rss", "schedule", "sequence", "silent", "space", "stock", "sun", "telegram", "ups", "variable", "warning", "water", "weather", "webhook", "zone"]);
  });
});

describe("renamed keys", () => {
  test("old top-level interfaces says what to do", () => {
    expect(() => validate({ interfaces: [], rules: [] } as never)).toThrow(/renamed to "knxInterfaces"/);
  });
});

describe("examples/", () => {
  const dir = join(import.meta.dir, "../../examples");
  const files = readdirSync(dir).filter((f) => f.endsWith(".yaml")).sort();
  test("there are examples", () => expect(files.length).toBeGreaterThan(10));
  for (const f of files) {
    test(`${f} is valid and has no unknown fields`, () => {
      const r = checkConfig(readFileSync(join(dir, f), "utf8"), f, {}, { allowMissingEnv: true });
      expect(r.errors).toEqual([]);
      expect(unknownFields(parseConfig(readFileSync(join(dir, f), "utf8")))).toEqual([]);
    });
  }
  test("split-config/ is valid and its files are read", () => {
    const r = checkConfig(readFileSync(join(dir, "split-config/config.yaml"), "utf8"), join(dir, "split-config/config.yaml"), {});
    expect(r.errors).toEqual([]);
    expect(r.summary!.at(-1)).toBe("included: 3 file(s): addresses.yaml, rules/10-hallway.yaml, rules/20-living-room.yaml");
  });
  test("README.md lists every example", () => {
    const readme = readFileSync(join(dir, "README.md"), "utf8");
    for (const f of files) expect(readme).toContain(`(${f})`);
  });
});

describe("without KNX", () => {
  const rule = (when: object, then: object[] = [{ action: "log", message: "x" }], iff?: object) => ({ name: "r", when, ...(iff && { if: iff }), then });
  test("no knxInterfaces: MQTT, schedules, webhooks etc. are fine", async () => {
    const cfg = await loadConfig(file("noknx.yaml", 'mqtt: { url: "mqtt://broker" }\nrules:\n  - name: r\n    when: { type: mqtt, topic: a/b }\n    then:\n      - { action: webhook, url: "https://example.com" }\n'));
    expect(cfg.knxInterfaces).toEqual([]);
    expect(() => validate({ knxInterfaces: [], rules: [rule({ type: "schedule", at: "10:00" })] } as never)).not.toThrow();
  });
  test("KNX features say they need an interface", () => {
    const v = (r: object, extra: object = {}) => () => validate({ rules: [r], groupAddresses: { "1/1/1": { dpt: "1.001" } }, ...extra } as never);
    expect(v(rule({ type: "telegram", ga: "1/1/1" }))).toThrow(/telegram trigger needs a KNX interface/);
    expect(v(rule({ type: "schedule", at: "10:00" }, [{ action: "write", ga: "1/1/1", value: true }]))).toThrow(/write action needs a KNX interface/);
    expect(v(rule({ type: "schedule", at: "10:00" }, [{ action: "read", ga: "1/1/1" }]))).toThrow(/read action needs a KNX interface/);
    expect(v(rule({ type: "schedule", at: "10:00" }, undefined, { state: [{ ga: "1/1/1", value: true }] }))).toThrow(/if.state needs a KNX interface/);
    expect(v(rule({ type: "mqtt", topic: "m", increase: 100, since: { ga: "1/1/1" } }), { mqtt: { url: "mqtt://b" } })).toThrow(/since needs a KNX interface/);
    expect(v(rule({ type: "schedule", at: "10:00" }), { grid: { checks: [{ ga: "1/1/1", value: true }] } })).toThrow(/a ga check needs a KNX interface/);
    expect(() => validate({ knxInterfaces: {}, rules: [] } as never)).toThrow(/knxInterfaces must be a list/);
  });
});
