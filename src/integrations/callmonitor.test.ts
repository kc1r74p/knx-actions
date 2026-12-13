import { describe, expect, test } from "bun:test";
import { createServer, type Socket } from "node:net";
import { CallMonitor, CallTracker, callMismatch, maskNumber, numberMatches } from "./callmonitor";
import { RuleEngine } from "../core/engine";
import { validate, type Config, type Rule } from "../core/config";
import type { ActionContext } from "../core/actions";
import type { CallEvent } from "../core/events";
import { describeEvent } from "../core/trace";

// made-up numbers (German drama range 0301234...) only
const T = "12.12.26 18:30:05";

describe("CallTracker", () => {
  test("incoming call: ring, connect, disconnect carry caller/callee", () => {
    const t = new CallTracker();
    expect(t.feed(`${T};RING;0;0301234567;0309876543;SIP0;`)).toEqual({ kind: "call", event: "ring", id: "0", time: T, direction: "in", caller: "0301234567", callee: "0309876543", line: "SIP0" });
    expect(t.open()).toHaveLength(1);
    expect(t.feed(`${T};CONNECT;0;10;0301234567;`)).toMatchObject({ event: "connect", caller: "0301234567", callee: "0309876543", extension: "10" });
    expect(t.feed(`${T};DISCONNECT;0;42;\r`)).toMatchObject({ event: "disconnect", caller: "0301234567", duration: 42, answered: true, extension: "10" });
    expect(t.open()).toEqual([]);
  });

  test("outgoing call, missed call, hidden number, unknown lines", () => {
    const t = new CallTracker();
    expect(t.feed(`${T};CALL;1;11;0309876543;0301111111;SIP1;`)).toMatchObject({ event: "call", direction: "out", caller: "0309876543", callee: "0301111111", extension: "11", line: "SIP1" });
    expect(t.feed(`${T};RING;2;;0309876543;SIP0;`)).toMatchObject({ event: "ring", caller: "" });
    expect(t.feed(`${T};DISCONNECT;2;0;`)).toMatchObject({ event: "disconnect", caller: "", answered: false, duration: 0 });
    expect(t.feed(`${T};DISCONNECT;9;5;`)).toBeUndefined(); // started before we connected
    expect(t.feed(`${T};CONNECT;9;10;0302222222;`)).toMatchObject({ event: "connect", caller: "0302222222" });
    expect(t.feed("garbage")).toBeUndefined();
    expect(t.feed(`${T};HOLD;1;`)).toBeUndefined();
  });
});

test("numberMatches: exact (formatting ignored), prefix, anonymous", () => {
  expect(numberMatches("0301234567", "030 123-4567")).toBe(true);
  expect(numberMatches("0301234567", ["0171*", "030*"])).toBe(true);
  expect(numberMatches("0301234567", "0171*")).toBe(false);
  expect(numberMatches("", "anonymous")).toBe(true);
  expect(numberMatches("0301234567", "anonymous")).toBe(false);
});

test("callMismatch", () => {
  const ev: CallEvent = { kind: "call", event: "disconnect", id: "0", time: T, direction: "in", caller: "0301234567", callee: "0309876543", duration: 0, answered: false };
  expect(callMismatch(ev, { type: "call", event: "disconnect", answered: false, to: "0309876543" })).toBeUndefined();
  expect(callMismatch(ev, { type: "call" })).toBe("disconnect");
  expect(callMismatch(ev, { type: "call", event: "disconnect", from: "0171*" })).toBe("disconnect from 030****567");
  expect(callMismatch(ev, { type: "call", event: "disconnect", answered: true })).toBe("disconnect, not answered");
});

describe("call trigger", () => {
  test("event, number filters, missed calls, placeholders", async () => {
    const out: unknown[] = [];
    const ctx: ActionContext = { defaultInterface: "h", write: async (_i, _g, v) => void out.push(v), read: async () => {}, waitFor: async () => null, publish: async () => {} };
    const say = (text: string) => [{ action: "write" as const, ga: "0/0/1", value: text, dpt: "16.001" }];
    const rules: Rule[] = [
      { name: "ring", when: { type: "call" }, then: say("ring {{caller}}") },
      { name: "front line", when: { type: "call", to: "0309876543", from: "030*" }, then: say("local to {{callee}}") },
      { name: "missed", when: { type: "call", event: "disconnect", answered: false }, then: say("missed {{caller}}") },
    ];
    const e = new RuleEngine(rules, ctx);
    const t = new CallTracker();
    await e.onCall(t.feed(`${T};RING;0;0301234567;0309876543;SIP0;`)!);
    await e.onCall(t.feed(`${T};DISCONNECT;0;0;`)!);
    await e.onCall(t.feed(`${T};RING;1;01711234567;0309999999;SIP0;`)!);
    expect(out).toEqual(["ring 0301234567", "local to 0309876543", "missed 0301234567", "ring 01711234567"]);
  });

  test("validate", () => {
    const base = (when: object, extra: Partial<Config> = { callMonitor: { host: "192.168.178.1" } }): Config => ({
      knxInterfaces: [],
      rules: [{ name: "r", when: when as never, then: [{ action: "log", message: "x" }] }],
      ...extra,
    });
    expect(() => validate(base({ type: "call", event: "disconnect", from: ["0301234567", "0171*", "anonymous"], to: "+49 30 9876543", answered: false }))).not.toThrow();
    expect(() => validate(base({ type: "call" }, {}))).toThrow(/needs the top-level "callMonitor"/);
    expect(() => validate(base({ type: "call", event: "hangup" }))).toThrow(/event must be one of ring, call, connect, disconnect/);
    expect(() => validate(base({ type: "call", from: 301234567 }))).toThrow(/quoted/);
    expect(() => validate(base({ type: "call", answered: true }))).toThrow(/only works with event: disconnect/);
    expect(() => validate(base({ type: "call" }, { callMonitor: { host: "fritz.box:1012" } }))).toThrow(/port separately/);
    expect(() => validate(base({ type: "call" }, { callMonitor: { host: "fritz.box", port: 0 } }))).toThrow(/port number/);
  });
});

describe("CallMonitor against a fake box", () => {
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(10);
    expect(ok()).toBe(true);
  };

  test("reads events split across packets, reconnects after the box closes the connection", async () => {
    const sockets: Socket[] = [];
    const server = createServer((s) => void sockets.push(s));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const events: CallEvent[] = [];
    const m = new CallMonitor({ host: "127.0.0.1", port }, (ev) => void events.push(ev), undefined, { retryMs: 20 });
    try {
      m.start();
      await until(() => sockets.length === 1 && m.connected);
      sockets[0]!.write(`${T};RING;0;0301234567;03098`);
      sockets[0]!.write(`76543;SIP0;\r\n${T};CONNECT;0;10;0301234567;\r\n`);
      await until(() => events.length === 2);
      expect(events.map((e) => [e.event, e.callee])).toEqual([["ring", "0309876543"], ["connect", "0309876543"]]);
      expect(m.status()).toMatchObject({ connected: true, calls: [{ id: "0", answered: true }], last: { caller: "030****567", callee: "030****543" } });
      expect(events[0]!.caller).toBe("0301234567"); // only the shown copy is masked
      sockets[0]!.destroy(); // box rebooted
      await until(() => sockets.length === 2 && m.connected);
      sockets[1]!.write(`${T};DISCONNECT;0;12;\n`); // a call from before the reconnect is still known
      await until(() => events.length === 3);
      expect(events[2]).toMatchObject({ event: "disconnect", duration: 12, answered: true });
    } finally {
      m.stop();
      for (const s of sockets) s.destroy();
      server.close();
    }
    expect(m.connected).toBe(false);
  });

  test("refused: a hint to turn the call monitor on", async () => {
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    server.close(); // nothing listens there now
    const m = new CallMonitor({ host: "127.0.0.1", port }, () => {}, undefined, { retryMs: 20 });
    m.start();
    await until(() => m.status().error !== undefined);
    m.stop();
    expect(m.status().error).toContain("#96*5*");
  });
});

test("maskNumber keeps the first and last 3 characters; short, empty and anonymous numbers are safe", () => {
  expect(maskNumber("0301234567")).toBe("030****567");
  expect(maskNumber("+493012345678")).toBe("+49*******678");
  expect(maskNumber("112")).toBe("***");
  expect(maskNumber("12345678")).toBe("********");
  expect(maskNumber("")).toBe("");
  expect(maskNumber("anonymous")).toBe("anonymous");
});

test("status() and trace lines mask the numbers; events and placeholders keep them", () => {
  const events: CallEvent[] = [];
  const m = new CallMonitor({ host: "127.0.0.1" }, (ev) => void events.push(ev));
  const t = new CallTracker();
  const ev = t.feed(`${T};RING;0;0301234567;0309876543;SIP0;`)!;
  expect(ev.caller).toBe("0301234567"); // the rule sees the real number
  expect(describeEvent(ev)).not.toContain("0301234567");
  expect(describeEvent(ev)).toContain("030****567");
  expect(JSON.stringify(t.open().map((c) => [c.caller, c.callee]))).toBe('[["030****567","030****543"]]');
  expect(callMismatch(ev, { type: "call", from: "0999*" })).toBe("ring from 030****567");
  expect(m.status().last).toBeUndefined();
});
