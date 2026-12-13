import { afterAll, describe, expect, test } from "bun:test";
import { createServer, type AddressInfo } from "node:net";
import { decodeRegisters, encodeRegisters, modbusRead, modbusWrite, splitHost } from "./modbus";
import { runAction, type ActionContext } from "../core/actions";
import { validate, type Config, type ModbusTarget } from "../core/config";

/** Fake Modbus TCP device: 100 holding registers, 100 input registers, 16 coils, unit 1 only. */
const holding = new Uint16Array(100);
const input = new Uint16Array(100);
const coils = new Array<boolean>(16).fill(false);
input[10] = 215; // e.g. 21.5 °C in tenths
input[20] = 0xffff; // int16 -1
const server = createServer((sock) => {
  sock.on("data", (req: Buffer) => {
    const unit = req[6]!;
    const pdu = req.subarray(7);
    const fc = pdu[0]!;
    const addr = pdu.readUInt16BE(1);
    const reply = (res: Buffer) => {
      const head = Buffer.alloc(7);
      req.copy(head, 0, 0, 4); // transaction + protocol id
      head.writeUInt16BE(res.length + 1, 4);
      head[6] = unit;
      sock.write(Buffer.concat([head, res]));
    };
    if (unit !== 1) return reply(Buffer.from([fc | 0x80, 11]));
    if (fc === 3 || fc === 4) {
      const qty = pdu.readUInt16BE(3);
      if (addr + qty > 100) return reply(Buffer.from([fc | 0x80, 2]));
      const regs = fc === 3 ? holding : input;
      const data = Buffer.alloc(qty * 2);
      for (let i = 0; i < qty; i++) data.writeUInt16BE(regs[addr + i]!, i * 2);
      return reply(Buffer.concat([Buffer.from([fc, data.length]), data]));
    }
    if (fc === 1) return reply(Buffer.from([1, 1, coils[addr] ? 1 : 0]));
    if (fc === 5) {
      coils[addr] = pdu.readUInt16BE(3) === 0xff00;
      return reply(pdu);
    }
    if (fc === 6) {
      if (addr !== 99) holding[addr] = pdu.readUInt16BE(3); // register 99 accepts writes but ignores them (verify test)
      return reply(pdu);
    }
    if (fc === 16) {
      const qty = pdu.readUInt16BE(3);
      for (let i = 0; i < qty; i++) holding[addr + i] = pdu.readUInt16BE(6 + i * 2);
      return reply(pdu.subarray(0, 5));
    }
    reply(Buffer.from([fc | 0x80, 1]));
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
afterAll(() => server.close());
const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
const t = (p: Partial<ModbusTarget>): ModbusTarget => ({ host, register: 0, timeout: "1s", ...p });

describe("register encoding", () => {
  test("16/32-bit and float, both word orders", () => {
    expect(decodeRegisters(Buffer.from([0xff, 0xfe]), "int16")).toBe(-2);
    expect(decodeRegisters(Buffer.from([0x00, 0x01, 0x00, 0x02]), "uint32")).toBe(65538);
    expect(decodeRegisters(Buffer.from([0x00, 0x02, 0x00, 0x01]), "uint32", "little")).toBe(65538);
    expect(encodeRegisters(65538, "uint32", "little")).toEqual(Buffer.from([0x00, 0x02, 0x00, 0x01]));
    expect(decodeRegisters(encodeRegisters(21.5, "float32"), "float32")).toBe(21.5);
    expect(decodeRegisters(encodeRegisters(-5, "int32"), "int32")).toBe(-5);
  });
  test("out of range values throw instead of wrapping", () => {
    expect(() => encodeRegisters(70000, "uint16")).toThrow(/doesn't fit uint16/);
    expect(() => encodeRegisters(-1, "uint32")).toThrow(/doesn't fit/);
  });
  test("splitHost", () => {
    expect(splitHost("10.0.0.5")).toEqual(["10.0.0.5", 502]);
    expect(splitHost("inverter.lan:1502")).toEqual(["inverter.lan", 1502]);
  });
});

describe("modbus over TCP (fake device)", () => {
  test("read input register with scale and int16", async () => {
    expect(await modbusRead(t({ kind: "input", register: 10, scale: 0.1 }))).toBe(21.5);
    expect(await modbusRead(t({ kind: "input", register: 20, format: "int16" }))).toBe(-1);
  });
  test("write + read back: uint16 (FC6), float32 and int32 (FC16), scaled", async () => {
    await modbusWrite(t({ register: 1 }), 1234);
    await modbusWrite(t({ register: 2, format: "float32" }), 3.25);
    await modbusWrite(t({ register: 4, format: "int32", wordOrder: "little" }), -100000);
    await modbusWrite(t({ register: 6, scale: 0.1 }), "21.5"); // placeholder strings are numbers
    expect(holding[1]).toBe(1234);
    expect(await modbusRead(t({ register: 2, format: "float32" }))).toBe(3.25);
    expect(await modbusRead(t({ register: 4, format: "int32", wordOrder: "little" }))).toBe(-100000);
    expect(holding[6]).toBe(215);
  });
  test("coils (FC5 / FC1)", async () => {
    await modbusWrite(t({ kind: "coil", register: 3 }), true);
    expect(await modbusRead(t({ kind: "coil", register: 3 }))).toBe(true);
    await modbusWrite(t({ kind: "coil", register: 3 }), "OFF");
    expect(coils[3]).toBe(false);
    expect(modbusWrite(t({ kind: "coil", register: 3 }), "maybe")).rejects.toThrow(/true\/false/);
  });
  test("exceptions and timeouts", async () => {
    expect(modbusRead(t({ register: 99, format: "uint32" }))).rejects.toThrow(/exception 2 \(illegal data address\)/);
    expect(modbusRead(t({ unit: 7 }))).rejects.toThrow(/exception 11/);
    expect(modbusRead({ host: "127.0.0.1:1", register: 0, timeout: "1s" })).rejects.toThrow(/modbus 127.0.0.1:1/);
  });
  test("concurrent requests to one host are serialized and all answered", async () => {
    const reads = await Promise.all([10, 10, 10, 10].map((r) => modbusRead(t({ kind: "input", register: r }))));
    expect(reads).toEqual([215, 215, 215, 215]);
  });
  test("modbus action renders {{value}}", async () => {
    const ctx = { defaultInterface: "house", write: async () => {}, read: async () => {}, waitFor: async () => null, publish: async () => {} } as ActionContext;
    await runAction({ action: "modbus", host, register: 8, value: "{{value}}" }, ctx, { interface: "house", ga: "1/1/1", src: "1.1.1", event: "write", value: 42 });
    expect(holding[8]).toBe(42);
  });
});

describe("modbus verify (read back)", () => {
  const errors: string[] = [];
  const ctx = {
    defaultInterface: "house", read: async () => {}, waitFor: async () => null, publish: async () => {},
    write: async (_i: string | undefined, _g: string, v: unknown) => void errors.push(String(v)),
  } as unknown as ActionContext;
  const onFail = [{ action: "write" as const, ga: "0/0/9", value: "{{error}}", dpt: "16.001" }];

  test("confirmed: scaled value read back equals the encoded one", async () => {
    await runAction({ action: "modbus", host, register: 30, value: 21.55, scale: 0.1, verify: { after: "0s" }, timeout: "1s" }, ctx);
    expect(holding[30]).toBe(216); // 21.55 / 0.1 rounded: 21.6 is what the device holds, and what verify expects
  });

  test("device ignored the write: onFail with {{error}}, the action fails", async () => {
    holding[99] = 5;
    await expect(runAction({ action: "modbus", host, register: 99, value: 7, verify: { after: "0s", onFail }, timeout: "1s" }, ctx)).rejects.toThrow(/wrote 7, read back 5/);
    expect(errors.at(-1)).toMatch(/register 99: wrote 7, read back 5/);
  });

  test("tolerance; coils; verify: true", async () => {
    holding[99] = 6;
    await runAction({ action: "modbus", host, register: 99, value: 7, verify: { after: "0s", tolerance: 1 }, timeout: "1s" }, ctx);
    await runAction({ action: "modbus", host, register: 3, kind: "coil", value: "on", verify: true, timeout: "1s" }, ctx);
    expect(coils[3]).toBe(true);
  });
});

describe("validation", () => {
  const cfg = (when: unknown, then: unknown[] = []): Config =>
    ({ knxInterfaces: [{ name: "house", host: "1.2.3.4" }], rules: [{ name: "r", when, then }] }) as Config;
  const tg = { type: "telegram" };
  test("trigger and action", () => {
    expect(() => validate(cfg({ type: "modbus", host: "10.0.0.5", register: 30775, kind: "input", format: "int32", every: "30s", above: 1500 }))).not.toThrow();
    expect(() => validate(cfg(tg, [{ action: "modbus", host: "10.0.0.5:502", unit: 3, register: 40, value: "{{value}}", scale: 0.1 }]))).not.toThrow();
    expect(() => validate(cfg({ type: "modbus", host: "10.0.0.5", register: 1 }))).toThrow(/needs "every"/);
    expect(() => validate(cfg(tg, [{ action: "modbus", host: "h", register: 1, kind: "input", value: 1 }]))).toThrow(/read-only/);
    expect(() => validate(cfg(tg, [{ action: "modbus", host: "h", register: 1 }]))).toThrow(/needs "value"/);
    expect(() => validate(cfg(tg, [{ action: "modbus", host: "h", register: 70000, value: 1 }]))).toThrow(/register must be/);
    expect(() => validate(cfg(tg, [{ action: "modbus", host: "h", register: 1, value: 1, verify: { after: "2s", tolerance: 0.5, onFail: [{ action: "log", message: "{{error}}" }] } }]))).not.toThrow();
    expect(() => validate(cfg(tg, [{ action: "modbus", host: "h", register: 1, value: 1, verify: { after: "soon" } }]))).toThrow(/verify.after/);
    expect(() => validate(cfg(tg, [{ action: "modbus", host: "h", register: 1, value: 1, verify: { tolerance: -1 } }]))).toThrow(/verify.tolerance/);
    expect(() => validate(cfg(tg, [{ action: "modbus", host: "h", register: 1, value: 1, verify: { onFail: [{ action: "delay" }] } }]))).toThrow(/onFail: delay needs "for"/);
    expect(() => validate(cfg(tg, [{ action: "modbus", host: "h", register: 1, kind: "coil", format: "int16", value: 1 }]))).toThrow(/values are bool/);
    expect(() => validate(cfg(tg, [{ action: "modbus", host: "h", register: 1, format: "bool", value: 1 }]))).toThrow(/only for kind coil/);
    expect(() => validate(cfg(tg, [{ action: "modbus", host: "h", register: 1, format: "int64", value: 1 }]))).toThrow(/format must be/);
  });
});
