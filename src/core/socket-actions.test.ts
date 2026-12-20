import { describe, expect, test } from "bun:test";
import { runAction, type ActionContext } from "./actions";
import { validate, type Action, type Config } from "./config";

type Call = { proto: string; target: string; data: string; expect?: string; timeoutMs: number };
const stub = (calls: Call[]) => ({ defaultInterface: "house", socket: async (proto, target, data, o) => void calls.push({ proto, target, data: data.toString("hex"), ...o }) }) as ActionContext;

describe("tcp and udp actions", () => {
  test("text and hex, placeholders rendered, defaults", async () => {
    const calls: Call[] = [];
    const ctx = stub(calls);
    await runAction({ action: "tcp", host: "10.0.0.5:23", send: "MV{{value}}\r", expect: "MV{{value}}" } as Action, ctx, { ga: "1/1/1", value: 45 } as never);
    await runAction({ action: "udp", host: "10.0.0.5:6454", hex: "41 {{b}}", timeout: "1s" } as Action, ctx, { b: "ff" } as never);
    expect(calls[0]).toEqual({ proto: "tcp", target: "10.0.0.5:23", data: Buffer.from("MV45\r").toString("hex"), expect: "MV45", timeoutMs: 3000 });
    expect(calls[1]).toEqual({ proto: "udp", target: "10.0.0.5:6454", data: "41ff", expect: undefined, timeoutMs: 1000 });
  });
  test("a dry run sends nothing", async () => {
    const calls: Call[] = [];
    const out = await runAction({ action: "tcp", host: "10.0.0.5:23", send: "PWON\r" }, { ...stub(calls), dryRun: true } as ActionContext);
    expect(calls).toEqual([]);
    expect(String(out)).toContain('tcp 10.0.0.5:23 "PWON\\r"');
  });
  test("bad hex after rendering fails the action instead of sending garbage", async () => {
    const calls: Call[] = [];
    await expect(runAction({ action: "udp", host: "10.0.0.5:6454", hex: "{{b}}" } as Action, stub(calls), { b: "xyz" } as never)).rejects.toThrow(/hex/);
    expect(calls).toEqual([]);
  });
});

describe("validation", () => {
  const base = (then: unknown[]) => ({ knxInterfaces: [{ name: "house", host: "10.0.0.1" }], groupAddresses: {}, rules: [{ name: "r", when: { type: "schedule", at: "10:00" }, then }] }) as unknown as Config;
  test("tcp / udp", () => {
    expect(() => validate(base([{ action: "tcp", host: "10.0.0.5:23", send: "PWON\r", expect: "PWON", timeout: "2s" }]))).not.toThrow();
    expect(() => validate(base([{ action: "udp", host: "10.0.0.5:6454", hex: "41 72 74" }]))).not.toThrow();
    expect(() => validate(base([{ action: "udp", host: "10.0.0.5:6454", hex: "{{x}}" }]))).not.toThrow();
    expect(() => validate(base([{ action: "tcp", host: "10.0.0.5", send: "x" }]))).toThrow(/host:port/);
    expect(() => validate(base([{ action: "tcp", host: "{{who}}:23", send: "x" }]))).toThrow(/can't be a \{\{placeholder\}\}/);
    expect(() => validate(base([{ action: "tcp", host: "10.0.0.5:23" }]))).toThrow(/exactly one of/);
    expect(() => validate(base([{ action: "tcp", host: "10.0.0.5:23", send: "x", hex: "00" }]))).toThrow(/exactly one of/);
    expect(() => validate(base([{ action: "udp", host: "10.0.0.5:9", hex: "5" }]))).toThrow(/odd number/);
    expect(() => validate(base([{ action: "udp", host: "10.0.0.5:9", send: "x", expect: "y" }]))).toThrow(/unknown field/);
    expect(() => validate(base([{ action: "tcp", host: "10.0.0.5:23", send: "x", timeout: "soon" }]))).toThrow(/timeout/);
    expect(() => validate(base([{ action: "tcp", host: "10.0.0.5:23", send: "x".repeat(5000) }]))).toThrow(/more than 4096/);
  });
});
