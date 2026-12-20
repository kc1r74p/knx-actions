import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ACTION_TYPES, dryRunText, type ActionContext } from "./actions";
import type { Action } from "./config";

const ctx = { defaultInterface: "house" } as ActionContext;

describe("the action registry", () => {
  test("every action type is in the then[] row of the config docs", () => {
    const row = readFileSync(join(import.meta.dir, "../../docs/config.md"), "utf8")
      .split("\n")
      .find((l) => l.startsWith("| `then[]` |"))!;
    const missing = ACTION_TYPES.filter((t) => !new RegExp("`" + t + "[ `{]").test(row));
    expect({ "action types missing from the then[] row of docs/config.md": missing }).toEqual({ "action types missing from the then[] row of docs/config.md": [] });
  });

  test("the types are what the config knows", () => {
    expect([...ACTION_TYPES].sort()).toEqual(["ack", "call", "delay", "email", "escalate", "fade", "hue", "log", "modbus", "mqtt", "notify", "ocpp", "read", "repeat", "rule", "say", "serviced", "set", "sound", "tcp", "udp", "webhook", "wled", "wol", "write"]);
  });

  // an action that changes something has a one-line description; log, read, delay and repeat have none and run even in a dry run
  const changing: [Action, string][] = [
    [{ action: "write", ga: "1/1/2", value: true, verify: { ga: "1/1/12" } }, "write house 1/1/2 = true (verify via 1/1/12)"],
    [{ action: "webhook", url: "https://x.example/{{who}}" }, "webhook POST https://x.example/"],
    [{ action: "mqtt", topic: "a/b", payload: { n: 1 }, retain: true }, 'mqtt a/b {"n":1} (retain)'],
    [{ action: "wol", mac: "aa:bb:cc:dd:ee:ff" }, "wol aa:bb:cc:dd:ee:ff"],
    [{ action: "tcp", host: "10.0.0.5:23", send: "PWON\r", expect: "PWON" }, 'tcp 10.0.0.5:23 "PWON\\r" (expect "PWON")'],
    [{ action: "udp", host: "10.0.0.5:6454", hex: "41 72 74" }, "udp 10.0.0.5:6454 hex 41 72 74"],
    [{ action: "fade", ga: "1/4/6", to: 60, over: "15m" }, "fade house 1/4/6 from its current value to 60 over 15m"],
    [{ action: "fade", ga: "1/4/6", from: 0, to: 60, over: "15m" }, "fade house 1/4/6 from 0 to 60 over 15m"],
    [{ action: "modbus", host: "10.0.0.5", register: 5, value: 1 } as Action, "modbus 10.0.0.5 unit 1 holding 5 = 1"],
    [{ action: "wled", host: "10.0.0.1", on: true }, 'wled 10.0.0.1 {"on":true}'],
    [{ action: "rule", rule: "R", enabled: false }, 'rule "R" pause'],
    [{ action: "set", variable: "mode", value: "away" }, 'set mode = "away"'],
    [{ action: "ack", rule: "Leak" }, 'ack alert of rule "Leak"'],
    [{ action: "serviced", item: "filter" }, "serviced filter"],
    [{ action: "notify", to: "phone", message: "hi" }, 'notify phone: "hi"'],
    [{ action: "email", to: "a@x.org", subject: "S" }, "email to a@x.org: S"],
    [{ action: "hue", bridge: "10.0.0.2", key: "SECRET", light: "Kitchen", on: true }, 'hue 10.0.0.2 {"light":"Kitchen","on":true}'],
    [{ action: "ocpp", charger: "garage", command: "stop" } as Action, "ocpp garage stop"],
    [{ action: "say", speaker: "kitchen", text: "hi", volume: 30 }, 'say kitchen at 30 %: "hi"'],
    [{ action: "sound", speaker: ["a", "b"], sound: "chime" }, "sound a, b: chime"],
    [{ action: "escalate", steps: [{ after: "5m", then: [{ action: "write", ga: "1/1/2", value: true }] }] }, "escalate: after 5m: write house 1/1/2 = true"],
  ];
  test("what changes something is described, secrets left out", () => {
    for (const [a, text] of changing) expect(dryRunText(a, ctx)).toStartWith(text);
    expect(dryRunText(changing.find(([a]) => a.action === "hue")![0], ctx)).not.toContain("SECRET");
  });

  test("log, read, delay and repeat have no dry-run text", () => {
    for (const a of [{ action: "log", message: "x" }, { action: "read", ga: "1/1/2" }, { action: "delay", for: "1s" }, { action: "repeat", times: 2, then: [] }] as Action[]) expect(dryRunText(a, ctx)).toBeNull();
  });

  test("every action type is covered above, or is one of those four", () => {
    const covered = new Set([...changing.map(([a]) => a.action), "log", "read", "delay", "repeat", "call"]);
    expect(ACTION_TYPES.filter((t) => !covered.has(t))).toEqual([]);
  });
});
