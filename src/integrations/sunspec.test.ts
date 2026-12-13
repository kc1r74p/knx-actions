import { afterAll, describe, expect, test } from "bun:test";
import { createServer, type AddressInfo } from "node:net";
import { FAMILIES, parsePoint } from "./sunspec";
import { sunspecRead, sunspecWrite } from "./modbus";
import { runAction, type ActionContext } from "../core/actions";
import { poll } from "./poll";
import { validate, type Config, type ModbusTrigger } from "../core/config";

describe("point tables", () => {
  test("inverter int layout (model 103, length 50) and derived float layout (113, length 60)", () => {
    const { int, float } = FAMILIES.inverter.points;
    expect(int.get("W")).toEqual({ name: "W", offset: 12, kind: "i16", sf: 13 });
    expect(int.get("WH")).toEqual({ name: "WH", offset: 22, kind: "acc32", sf: 24 });
    expect(int.get("St")).toEqual({ name: "St", offset: 36, kind: "enum16", sf: undefined });
    expect(int.get("EvtVnd4")!.offset + 2).toBe(50);
    expect(float.get("W")).toEqual({ name: "W", offset: 20, kind: "f32" });
    expect(float.get("St")!.offset).toBe(46);
    expect(float.get("EvtVnd4")!.offset + 2).toBe(60);
  });
  test("meter int layout (201-204) and float (211-214)", () => {
    const { int, float } = FAMILIES.meter.points;
    expect(int.get("W")).toMatchObject({ offset: 16, sf: 20 });
    expect(int.get("TotWhExp")).toMatchObject({ offset: 36, sf: 52 });
    expect(int.get("TotWhImp")).toMatchObject({ offset: 44, sf: 52 });
    expect(float.get("W")!.offset).toBe(26);
    expect(float.get("TotWhImp")!.offset).toBe(66);
  });
  test("storage int layout (model 124, length 24), no float variant", () => {
    const { int, float } = FAMILIES.storage.points;
    expect(int.get("WChaMax")).toEqual({ name: "WChaMax", offset: 0, kind: "u16", sf: 16 });
    expect(int.get("ChaState")).toEqual({ name: "ChaState", offset: 6, kind: "u16", sf: 20 });
    expect(int.get("ChaSt")).toMatchObject({ offset: 9, kind: "enum16", sf: undefined });
    expect(int.get("InWRte")).toMatchObject({ offset: 11, kind: "i16", sf: 23 });
    expect(int.get("ChaGriSet")!.offset).toBe(15);
    expect(Math.max(...[...int.values()].map((p) => (p.sf ?? 0) + 1))).toBe(24);
    expect(FAMILIES.storage.float).toEqual([]);
    expect(float.size).toBe(int.size); // derived, unused
  });
  test("parsePoint: default inverter, family prefix, case-insensitive", () => {
    expect(parsePoint("W")).toMatchObject({ family: { name: "inverter" }, point: "W" });
    expect(parsePoint("meter.totwhimp")).toMatchObject({ family: { name: "meter" }, point: "TotWhImp" });
    expect(parsePoint("dcw")?.point).toBe("DCW");
    expect(parsePoint("Nope")).toBeNull();
    expect(parsePoint("battery.W")).toBeNull();
    expect(parsePoint("storage.chastate")).toMatchObject({ family: { name: "storage" }, point: "ChaState" });
  });
});

/** Fake SunSpec device: registers per unit, FC3 only, unmapped addresses -> exception 2. */
const units = new Map<number, Map<number, number>>();
const put = (unit: number, addr: number, words: number[]) => {
  const m = units.get(unit) ?? new Map<number, number>();
  units.set(unit, m);
  words.forEach((w, i) => m.set(addr + i, w & 0xffff));
};
const f32 = (v: number) => {
  const b = Buffer.alloc(4);
  b.writeFloatBE(v);
  return [b.readUInt16BE(0), b.readUInt16BE(2)];
};
let requests = 0;
const server = createServer((sock) => {
  sock.on("data", (req: Buffer) => {
    requests++;
    const unit = req[6]!;
    const addr = req.readUInt16BE(8);
    const qty = req.readUInt16BE(10);
    const regs = units.get(unit);
    const head = Buffer.alloc(7);
    req.copy(head, 0, 0, 4);
    head[6] = unit;
    const send = (pdu: Buffer) => (head.writeUInt16BE(pdu.length + 1, 4), sock.write(Buffer.concat([head, pdu])));
    const fc = req[7]!;
    if (fc === 6 || fc === 16) {
      // writes: FC6 one register, FC16 several (into the unit's map)
      const words = fc === 6 ? [req.readUInt16BE(10)] : Array.from({ length: qty }, (_, i) => req.readUInt16BE(13 + i * 2));
      if (!regs) return send(Buffer.from([fc | 0x80, 2]));
      words.forEach((w, i) => regs.set(addr + i, w));
      return send(req.subarray(7, 12)); // echo: function, address and value (FC6) / quantity (FC16)
    }
    const data = Buffer.alloc(qty * 2);
    for (let i = 0; i < qty; i++) {
      const v = regs?.get(addr + i);
      if (v === undefined) return send(Buffer.from([0x83, 2]));
      data.writeUInt16BE(v, i * 2);
    }
    send(Buffer.concat([Buffer.from([3, data.length]), data]));
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
afterAll(() => server.close());

// unit 1: map at 40000: common model 1, inverter 103 (integer + SF), float meter 213
{
  const inv = new Array(50).fill(0);
  inv[12] = 1234; // W
  inv[13] = -1; // W_SF -> 123.4 W
  inv[22] = 0x0001; // WH high word
  inv[23] = 0x86a0; // WH low word: 100000
  inv[24] = 1; // WH_SF -> 1000000 Wh
  inv[29] = 0x8000; // DCW not implemented
  inv[30] = 0;
  inv[36] = 4; // St: MPPT
  const meter = new Array(124).fill(0);
  [meter[26], meter[27]] = f32(-850.5); // W (exporting)
  [meter[66], meter[67]] = f32(4321.25); // TotWhImp
  put(1, 40000, [0x5375, 0x6e53, 1, 66, ...new Array(66).fill(0), 103, 50, ...inv, 213, 124, ...meter, 0xffff, 0]);
}
// unit 2: map at register 0, no meter
put(2, 0, [0x5375, 0x6e53, 1, 2, 0, 0, 101, 50, ...new Array(12).fill(0), 500, 0, ...new Array(36).fill(0), 0xffff, 0]);
// unit 4: hybrid inverter 103 + storage 124 (Fronius GEN24 style)
{
  const stor = new Array(24).fill(0);
  stor[0] = 5000; // WChaMax
  stor[6] = 875; // ChaState
  stor[20] = -1; // ChaState_SF -> 87.5 %
  stor[8] = 0xffff; // InBatV not implemented
  stor[9] = 4; // ChaSt: charging
  stor[11] = -250; // InWRte
  stor[23] = -1; // InOutWRte_SF -> -25 %
  put(4, 40000, [0x5375, 0x6e53, 1, 66, ...new Array(66).fill(0), 103, 50, ...new Array(50).fill(0), 124, 24, ...stor, 0xffff, 0]);
}
// unit 3: plain Modbus device without SunSpec
put(3, 100, [1, 2]);

describe("sunspecRead against a fake device", () => {
  test("integer model with scale factors; map cached after the first read", async () => {
    expect(await sunspecRead({ host, sunspec: "W" })).toBe(123.4);
    const before = requests;
    expect(await sunspecRead({ host, sunspec: "WH" })).toBe(1000000);
    expect(requests - before).toBe(1); // no discovery again
    expect(await sunspecRead({ host, sunspec: "St" })).toBe(4);
    expect(await sunspecRead({ host, sunspec: "DCW" })).toBeUndefined(); // 0x8000 = not implemented
  });
  test("float meter model", async () => {
    expect(await sunspecRead({ host, sunspec: "meter.W" })).toBe(-850.5);
    expect(await sunspecRead({ host, sunspec: "meter.TotWhImp" })).toBe(4321.25);
  });
  test("map at register 0 (fallback base)", async () => {
    expect(await sunspecRead({ host, unit: 2, sunspec: "W" })).toBe(500);
    await expect(sunspecRead({ host, unit: 2, sunspec: "meter.W" })).rejects.toThrow(/no meter model .* the device has 1, 101/);
  });
  test("storage model 124: state of charge, charge state, rates", async () => {
    expect(await sunspecRead({ host, unit: 4, sunspec: "storage.ChaState" })).toBe(87.5);
    expect(await sunspecRead({ host, unit: 4, sunspec: "storage.ChaSt" })).toBe(4);
    expect(await sunspecRead({ host, unit: 4, sunspec: "storage.WChaMax" })).toBe(5000);
    expect(await sunspecRead({ host, unit: 4, sunspec: "storage.InWRte" })).toBe(-25);
    expect(await sunspecRead({ host, unit: 4, sunspec: "storage.InBatV" })).toBeUndefined();
    await expect(sunspecRead({ host, unit: 1, sunspec: "storage.ChaState" })).rejects.toThrow(/no storage model \(124\)/);
  });
  test("storage writes: scale factor applied, value read back; verify through the action", async () => {
    expect(await sunspecWrite({ host, unit: 4, sunspec: "storage.OutWRte" }, 12.34)).toBe(12.3); // SF -1: raw 123
    expect(await sunspecRead({ host, unit: 4, sunspec: "storage.OutWRte" })).toBe(12.3);
    expect(await sunspecWrite({ host, unit: 4, sunspec: "storage.InOutWRte_RvrtTms" }, "900")).toBe(900); // no SF; placeholder strings ok
    const ctx = { defaultInterface: "h", write: async () => {}, read: async () => {}, waitFor: async () => null, publish: async () => {} } as unknown as ActionContext;
    await runAction({ action: "modbus", host, unit: 4, sunspec: "storage.InWRte", value: -50, verify: { after: "0s" } }, ctx);
    expect(await sunspecRead({ host, unit: 4, sunspec: "storage.InWRte" })).toBe(-50);
  });
  test("storage writes refused: read-only point, out of range", async () => {
    await expect(sunspecWrite({ host, unit: 4, sunspec: "storage.ChaState" }, 50)).rejects.toThrow(/read-only/);
    await expect(sunspecWrite({ host, unit: 4, sunspec: "storage.InOutWRte_RvrtTms" }, 70000)).rejects.toThrow(/out of range/);
    await expect(sunspecWrite({ host, unit: 4, sunspec: "storage.WChaMax" }, "lots")).rejects.toThrow(/must be a number/);
  });
  test("no SunSpec map", async () => {
    await expect(sunspecRead({ host, unit: 3, sunspec: "W" })).rejects.toThrow(/no SunSpec map found/);
  });
  test("poll(): modbus trigger with sunspec", async () => {
    const t: ModbusTrigger = { type: "modbus", host, sunspec: "W", every: "30s" };
    expect(await poll(t)).toEqual({ host, unit: 1, sunspec: "W", value: 123.4 });
  });
});

describe("validate sunspec", () => {
  const cfg = (when: Partial<ModbusTrigger>): Config => ({
    knxInterfaces: [{ name: "a", host: "1.2.3.4" }],
    rules: [{ name: "r", when: { type: "modbus", host: "192.168.1.70", every: "30s", ...when } as ModbusTrigger, then: [{ action: "log", message: "x" }] }],
  });
  test("ok without register", () => {
    expect(() => validate(cfg({ sunspec: "W", above: 3000 }))).not.toThrow();
    expect(() => validate(cfg({ sunspec: "meter.TotWhImp", unit: 2, increase: 1000 }))).not.toThrow();
  });
  test("errors", () => {
    expect(() => validate(cfg({ sunspec: "Watts" }))).toThrow(/unknown sunspec point "Watts"; inverter points: A, AphA/);
    expect(() => validate(cfg({ sunspec: "battery.SoC" }))).toThrow(/use a point like/);
    expect(() => validate(cfg({ sunspec: "W", register: 30775 }))).toThrow(/register can't be combined with sunspec/);
    expect(() => validate(cfg({ sunspec: "W", format: "int32" }))).toThrow(/format can't be combined/);
    expect(() => validate(cfg({}))).toThrow(/register must be an integer/);
  });
  test("modbus action with sunspec: only writable points", () => {
    const act = (a: object): Config => ({ knxInterfaces: [], rules: [{ name: "r", when: { type: "schedule", at: "07:00" }, then: [{ action: "modbus", host: "192.168.1.70", unit: 1, value: 0, ...a }] }] }) as unknown as Config;
    expect(() => validate(act({ sunspec: "storage.OutWRte", verify: true }))).not.toThrow();
    expect(() => validate(act({ sunspec: "storage.ChaState" }))).toThrow(/"storage.ChaState" is read-only; writable: WChaMax/);
    expect(() => validate(act({ sunspec: "W" }))).toThrow(/is read-only; writable: none in this model/);
    expect(() => validate(act({ sunspec: "storage.OutWRte", register: 5 }))).toThrow(/register can't be combined with sunspec/);
  });
});
