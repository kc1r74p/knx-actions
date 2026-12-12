// Minimal Modbus TCP client (no dependencies): read holding/input registers, coils, discrete inputs;
// write single coils, single registers and 32-bit values. One short TCP connection per request,
// requests to the same host run one after another (many devices allow only a connection or two).

import { Socket } from "node:net";
import { parseDuration, type ModbusFormat, type ModbusTarget } from "../core/config";
import { decodePoint, encodePoint, isWritable, parsePoint, span, type Point } from "./sunspec";

const WIDTH: Record<ModbusFormat, number> = { uint16: 1, int16: 1, uint32: 2, int32: 2, float32: 2, bool: 1 };

const EXCEPTIONS: Record<number, string> = {
  1: "illegal function",
  2: "illegal data address",
  3: "illegal data value",
  4: "server device failure",
  6: "server device busy",
  10: "gateway path unavailable",
  11: "gateway target device failed to respond",
};

/** "host" or "host:port" -> [host, port]. */
export function splitHost(h: string): [string, number] {
  const m = /^(.+):(\d+)$/.exec(h);
  return m ? [m[1]!, Number(m[2])] : [h, 502];
}

/** Registers (big-endian words) -> number. 32-bit values: wordOrder says which word comes first. */
export function decodeRegisters(data: Buffer, format: ModbusFormat, wordOrder: "big" | "little" = "big"): number {
  let b = data;
  if (WIDTH[format] === 2 && wordOrder === "little") b = Buffer.concat([data.subarray(2, 4), data.subarray(0, 2)]);
  switch (format) {
    case "uint16":
      return b.readUInt16BE(0);
    case "int16":
      return b.readInt16BE(0);
    case "uint32":
      return b.readUInt32BE(0);
    case "int32":
      return b.readInt32BE(0);
    case "float32":
      return b.readFloatBE(0);
    default:
      throw new Error(`format ${format} is not a register format`);
  }
}

/** number -> register bytes. Throws when the value doesn't fit the format. */
export function encodeRegisters(value: number, format: ModbusFormat, wordOrder: "big" | "little" = "big"): Buffer {
  const b = Buffer.alloc(WIDTH[format] * 2);
  const int = (min: number, max: number) => {
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`modbus value ${value} doesn't fit ${format} (${min}..${max})`);
  };
  switch (format) {
    case "uint16":
      int(0, 0xffff);
      b.writeUInt16BE(value);
      break;
    case "int16":
      int(-0x8000, 0x7fff);
      b.writeInt16BE(value);
      break;
    case "uint32":
      int(0, 0xffffffff);
      b.writeUInt32BE(value);
      break;
    case "int32":
      int(-0x80000000, 0x7fffffff);
      b.writeInt32BE(value);
      break;
    case "float32":
      if (!Number.isFinite(value)) throw new Error(`modbus value ${value} is not a number`);
      b.writeFloatBE(value);
      break;
    default:
      throw new Error(`format ${format} is not a register format`);
  }
  return WIDTH[format] === 2 && wordOrder === "little" ? Buffer.concat([b.subarray(2, 4), b.subarray(0, 2)]) : b;
}

const queues = new Map<string, Promise<unknown>>();
let tid = 0;

/** Send one PDU and return the response PDU (function code first). Serialized per host. */
export function request(host: string, unit: number, pdu: Buffer, timeoutMs: number): Promise<Buffer> {
  const prev = queues.get(host) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(() => transact(host, unit, pdu, timeoutMs));
  queues.set(host, run);
  void run.catch(() => {}).finally(() => queues.get(host) === run && queues.delete(host));
  return run;
}

function transact(hostPort: string, unit: number, pdu: Buffer, timeoutMs: number): Promise<Buffer> {
  const [host, port] = splitHost(hostPort);
  const id = (tid = (tid + 1) & 0xffff);
  const mbap = Buffer.alloc(7);
  mbap.writeUInt16BE(id, 0);
  mbap.writeUInt16BE(0, 2); // protocol: Modbus
  mbap.writeUInt16BE(pdu.length + 1, 4);
  mbap.writeUInt8(unit, 6);

  return new Promise((resolve, reject) => {
    const sock = new Socket();
    let buf = Buffer.alloc(0);
    const done = (err: Error | null, res?: Buffer) => {
      clearTimeout(timer);
      sock.destroy();
      err ? reject(err) : resolve(res!);
    };
    const timer = setTimeout(() => done(new Error(`modbus ${hostPort}: no response within ${timeoutMs} ms`)), timeoutMs);
    sock.on("error", (e) => done(new Error(`modbus ${hostPort}: ${e.message}`)));
    sock.on("close", () => done(new Error(`modbus ${hostPort}: connection closed`)));
    sock.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 7) {
        const len = buf.readUInt16BE(4);
        if (buf.length < 6 + len) return;
        const frame = buf.subarray(0, 6 + len);
        buf = buf.subarray(6 + len);
        if (frame.readUInt16BE(0) !== id) continue; // stale answer to an earlier request
        const res = frame.subarray(7);
        if (res[0]! & 0x80) {
          const code = res[1] ?? 0;
          return done(new Error(`modbus ${hostPort} unit ${unit}: exception ${code} (${EXCEPTIONS[code] ?? "unknown"})`));
        }
        if (res[0] !== pdu[0]) return done(new Error(`modbus ${hostPort}: unexpected function code ${res[0]}`));
        return done(null, res);
      }
    });
    sock.connect(port, host, () => sock.write(Buffer.concat([mbap, pdu])));
  });
}

const timeout = (t: { timeout?: string }) => parseDuration(t.timeout ?? "5s")!;

/** Read `count` registers (FC3 holding, FC4 input) starting at `register`. */
export async function readRegisters(host: string, unit: number, register: number, count: number, timeoutMs: number, fc: 3 | 4 = 3): Promise<Buffer> {
  const pdu = Buffer.alloc(5);
  pdu.writeUInt8(fc, 0);
  pdu.writeUInt16BE(register, 1);
  pdu.writeUInt16BE(count, 3);
  const res = await request(host, unit, pdu, timeoutMs);
  const data = res.subarray(2, 2 + res[1]!);
  if (data.length < count * 2) throw new Error(`modbus ${host}: short response (${data.length} bytes)`);
  return data;
}

const SUNSPEC_BASES = [40000, 0, 50000];
/** "host|unit" -> SunSpec model id -> register of its first point (after the ID/length header). */
const sunspecMaps = new Map<string, Map<number, number>>();

/** Find the "SunS" marker and walk the model chain. Cached per host and unit. */
async function sunspecModels(host: string, unit: number, ms: number): Promise<Map<number, number>> {
  const key = `${host}|${unit}`;
  const cached = sunspecMaps.get(key);
  if (cached) return cached;
  let lastErr = "";
  for (const base of SUNSPEC_BASES) {
    let marker: Buffer;
    try {
      marker = await readRegisters(host, unit, base, 2, ms);
    } catch (e) {
      lastErr = (e as Error).message;
      if (/no response|ECONNREFUSED|EHOSTUNREACH|connection closed/.test(lastErr)) break; // device not there at all
      continue;
    }
    if (marker.toString("latin1") !== "SunS") continue;
    const models = new Map<number, number>();
    let addr = base + 2;
    for (let i = 0; i < 64; i++) {
      const head = await readRegisters(host, unit, addr, 2, ms);
      const id = head.readUInt16BE(0);
      if (id === 0xffff) break; // end of the chain
      models.set(id, addr + 2);
      addr += 2 + head.readUInt16BE(2);
    }
    sunspecMaps.set(key, models);
    return models;
  }
  throw new Error(`sunspec ${host} unit ${unit}: no SunSpec map found at registers ${SUNSPEC_BASES.join(", ")}${lastErr ? ` (${lastErr})` : ""}`);
}

type SunSpecRef = { host: string; unit?: number; sunspec: string; timeout?: string };

/** The point (int or float variant, as the device has it) and the register its model starts at. */
async function sunspecPoint(t: SunSpecRef): Promise<{ point: Point; base: number; unit: number }> {
  const p = parsePoint(t.sunspec);
  if (!p) throw new Error(`sunspec: unknown point "${t.sunspec}"`);
  const unit = t.unit ?? 1;
  const models = await sunspecModels(t.host, unit, timeout(t));
  const id = [...p.family.int, ...p.family.float].find((m) => models.has(m));
  if (id === undefined)
    throw new Error(`sunspec ${t.host} unit ${unit}: no ${p.family.name} model (${[...p.family.int, ...p.family.float].join("/")}); the device has ${[...models.keys()].join(", ") || "none"}`);
  return { point: (p.family.float.includes(id) ? p.family.points.float : p.family.points.int).get(p.point)!, base: models.get(id)!, unit };
}

/** Run with the SunSpec map; on any error forget the map, so it is looked up again (firmware update, other device). */
async function withMap<T>(t: SunSpecRef, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    sunspecMaps.delete(`${t.host}|${t.unit ?? 1}`);
    throw e;
  }
}

/** Read a SunSpec point ("W", "meter.TotWhImp"), scaled. undefined when the device doesn't implement it. */
export function sunspecRead(t: SunSpecRef): Promise<number | undefined> {
  return withMap(t, async () => {
    const { point, base, unit } = await sunspecPoint(t);
    const [from, to] = span(point);
    const data = await readRegisters(t.host, unit, base + from, to - from, timeout(t));
    return decodePoint(point, data, from);
  });
}

/**
 * Write a read-write SunSpec point (storage controls like OutWRte, InOutWRte_RvrtTms), with its scale factor.
 * Returns the value the registers really hold now (rounded to the scale factor), for verify.
 */
export function sunspecWrite(t: SunSpecRef, value: unknown): Promise<number> {
  return withMap(t, async () => {
    const p = parsePoint(t.sunspec);
    if (p && !isWritable(p.family, p.point)) throw new Error(`sunspec point "${t.sunspec}" is read-only`);
    const n = toNumber(value);
    const { point, base, unit } = await sunspecPoint(t);
    let sf: number | undefined;
    if (point.sf !== undefined) {
      sf = (await readRegisters(t.host, unit, base + point.sf, 1, timeout(t))).readInt16BE(0);
      if (sf === -0x8000) throw new Error(`sunspec ${t.sunspec}: the device doesn't implement its scale factor`);
    }
    const { data, written } = encodePoint(point, n, sf);
    await writeRegisters(t.host, unit, base + point.offset, data, timeout(t));
    return written;
  });
}

/** Read the value a target points at: bool for coil/discrete, else a (scaled) number. */
export async function modbusRead(t: ModbusTarget): Promise<boolean | number> {
  const kind = t.kind ?? "holding";
  const format = t.format ?? "uint16";
  const bits = kind === "coil" || kind === "discrete";
  if (bits) {
    const pdu = Buffer.from([kind === "coil" ? 1 : 2, t.register >> 8, t.register & 0xff, 0, 1]);
    const res = await request(t.host, t.unit ?? 1, pdu, timeout(t));
    return (res[2]! & 1) === 1;
  }
  const data = await readRegisters(t.host, t.unit ?? 1, t.register, WIDTH[format], timeout(t), kind === "input" ? 4 : 3);
  const raw = decodeRegisters(data, format, t.wordOrder);
  return t.scale === undefined ? raw : round(raw * t.scale);
}

function toNumber(value: unknown): number {
  const parsed = typeof value === "boolean" ? Number(value) : typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof parsed !== "number" || Number.isNaN(parsed)) throw new Error(`modbus value must be a number, got ${JSON.stringify(value)}`);
  return parsed;
}

/** FC6 for one register, FC16 for more. */
async function writeRegisters(host: string, unit: number, register: number, data: Buffer, ms: number) {
  const pdu =
    data.length === 2
      ? Buffer.concat([Buffer.from([6, register >> 8, register & 0xff]), data])
      : Buffer.concat([Buffer.from([16, register >> 8, register & 0xff, 0, data.length / 2, data.length]), data]);
  await request(host, unit, pdu, ms);
}

/**
 * Write a value: coil -> FC5, 16-bit -> FC6, 32-bit -> FC16. Numeric strings are accepted (placeholders).
 * Returns what the device should hold now (after scale and rounding), for verify.
 */
export async function modbusWrite(t: ModbusTarget, value: unknown): Promise<boolean | number> {
  const kind = t.kind ?? "holding";
  let pdu: Buffer;
  if (kind === "coil") {
    const on = value === true || value === 1 || value === "true" || value === "1" || value === "on" || value === "ON";
    const off = value === false || value === 0 || value === "false" || value === "0" || value === "off" || value === "OFF";
    if (!on && !off) throw new Error(`modbus coil value must be true/false, got ${JSON.stringify(value)}`);
    pdu = Buffer.from([5, t.register >> 8, t.register & 0xff, on ? 0xff : 0, 0]);
    await request(t.host, t.unit ?? 1, pdu, timeout(t));
    return on;
  }
  if (kind !== "holding") throw new Error(`modbus ${kind} is read-only`);
  const format = t.format ?? "uint16";
  let n = toNumber(value);
  if (t.scale !== undefined) n = n / t.scale;
  if (format !== "float32") n = Math.round(n);
  const data = encodeRegisters(n, format, t.wordOrder);
  await writeRegisters(t.host, t.unit ?? 1, t.register, data, timeout(t));
  const raw = decodeRegisters(data, format, t.wordOrder);
  return t.scale === undefined ? raw : round(raw * t.scale);
}

/** Drop float noise from scaling (0.1 * 215 = 21.500000000000004). */
const round = (n: number) => Math.round(n * 1e6) / 1e6;
