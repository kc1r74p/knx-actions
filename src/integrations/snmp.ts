// SNMP v1 / v2c GET over UDP (port 161): one value from a printer, switch, NAS, UPS card or any device with an agent.
// Hand-written BER, like the Modbus and ONVIF clients: no dependency. Read-only; SNMPv3 (users, keys) isn't supported:
// keep the community read-only and the agent on your LAN (v1/v2c send it in clear text).

import { createSocket } from "node:dgram";
import { randomInt } from "node:crypto";

const T = { int: 0x02, str: 0x04, null: 0x05, oid: 0x06, seq: 0x30, getReq: 0xa0, getRes: 0xa2, ip: 0x40, counter32: 0x41, gauge32: 0x42, ticks: 0x43, opaque: 0x44, counter64: 0x46 } as const;

// ---- BER ----

const len = (n: number) => (n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]));
const tlv = (tag: number, ...body: Buffer[]) => {
  const b = Buffer.concat(body);
  return Buffer.concat([Buffer.from([tag]), len(b.length), b]);
};

/** Two's complement integer, as short as it goes. */
export function berInt(n: number): Buffer {
  const out: number[] = [];
  let v = BigInt(n);
  do {
    out.unshift(Number(v & 0xffn));
    v >>= 8n;
  } while (v !== 0n && v !== -1n);
  // keep the sign bit right
  if (n >= 0 && out[0]! & 0x80) out.unshift(0);
  if (n < 0 && !(out[0]! & 0x80)) out.unshift(0xff);
  return tlv(T.int, Buffer.from(out));
}

/** "1.3.6.1.2.1.1.5.0" (a leading dot is fine) -> OBJECT IDENTIFIER. */
export function berOid(oid: string): Buffer {
  const p = oid.replace(/^\./, "").split(".").map(Number);
  if (p.length < 2 || p.some((x) => !Number.isInteger(x) || x < 0) || p[0]! > 2 || (p[0]! < 2 && p[1]! > 39)) throw new Error(`bad OID "${oid}"`);
  const out: number[] = [];
  for (const n of [p[0]! * 40 + p[1]!, ...p.slice(2)]) {
    const parts = [n & 0x7f];
    for (let v = Math.floor(n / 128); v > 0; v = Math.floor(v / 128)) parts.unshift((v & 0x7f) | 0x80);
    out.push(...parts);
  }
  return tlv(T.oid, Buffer.from(out));
}

/** GetRequest message for one OID. */
export function getRequest(oid: string, community: string, version: "1" | "2c", id: number): Buffer {
  const varbind = tlv(T.seq, berOid(oid), tlv(T.null));
  const pdu = tlv(T.getReq, berInt(id), berInt(0), berInt(0), tlv(T.seq, varbind));
  return tlv(T.seq, berInt(version === "1" ? 0 : 1), tlv(T.str, Buffer.from(community, "utf8")), pdu);
}

interface Node {
  tag: number;
  body: Buffer;
}

/** The TLVs one after another in `b`. */
function children(b: Buffer): Node[] {
  const out: Node[] = [];
  let i = 0;
  while (i < b.length) {
    const tag = b[i++]!;
    let l = b[i++]!;
    if (l & 0x80) {
      const n = l & 0x7f;
      if (n < 1 || n > 4 || i + n > b.length) throw new Error("SNMP: bad length");
      l = 0;
      for (let k = 0; k < n; k++) l = l * 256 + b[i++]!;
    }
    if (i + l > b.length) throw new Error("SNMP: truncated reply");
    out.push({ tag, body: b.subarray(i, i + l) });
    i += l;
  }
  return out;
}

const readInt = (b: Buffer): number => {
  let v = b.length && b[0]! & 0x80 ? -1n : 0n;
  for (const x of b) v = (v << 8n) | BigInt(x);
  return Number(v);
};
const readUint = (b: Buffer): number => b.reduce((v, x) => v * 256 + x, 0);

export interface SnmpReply {
  id: number;
  value: number | string;
}

/** Decode a GetResponse: request id and the one value; throws on SNMP errors and on "no such object". */
export function parseResponse(msg: Buffer): SnmpReply {
  const top = children(msg)[0];
  if (!top || top.tag !== T.seq) throw new Error("SNMP: not an SNMP message");
  const [, , pdu] = children(top.body);
  if (!pdu || pdu.tag !== T.getRes) throw new Error("SNMP: not a GetResponse");
  const [id, status, , binds] = children(pdu.body);
  if (!id || !status || !binds) throw new Error("SNMP: bad response");
  const code = readInt(status.body);
  if (code !== 0) throw new Error(`SNMP error ${ERRORS[code] ?? code}`);
  const bind = children(binds.body)[0];
  const [, val] = bind ? children(bind.body) : [];
  if (!val) throw new Error("SNMP: reply without a value");
  return { id: readInt(id.body), value: decodeValue(val) };
}

const ERRORS: Record<number, string> = { 1: "tooBig", 2: "noSuchName", 3: "badValue", 4: "readOnly", 5: "genErr" };

function decodeValue(n: Node): number | string {
  switch (n.tag) {
    case T.int:
      return readInt(n.body);
    case T.counter32:
    case T.gauge32:
    case T.ticks:
    case T.counter64:
      return readUint(n.body);
    case T.str:
    case T.opaque:
      return n.body.toString("utf8");
    case T.ip:
      return [...n.body].join(".");
    case T.oid: {
      const [first, ...rest] = n.body;
      const out = [Math.floor((first ?? 0) / 40), (first ?? 0) % 40];
      let cur = 0;
      for (const x of rest) {
        cur = cur * 128 + (x & 0x7f);
        if (!(x & 0x80)) (out.push(cur), (cur = 0));
      }
      return out.join(".");
    }
    case 0x80:
    case 0x81:
      throw new Error("SNMP: no such object (check the OID and that the agent exposes it; scalars end in .0)");
    case 0x82:
      throw new Error("SNMP: end of MIB view");
    default:
      throw new Error(`SNMP: unsupported value type 0x${n.tag.toString(16)}`);
  }
}

// ---- the client ----

export interface SnmpTarget {
  host: string; // IP or hostname, optional ":port" (default 161)
  oid: string;
  community?: string; // default "public"
  version?: "1" | "2c"; // default 2c
  timeout?: string;
  scale?: number;
}

export function splitHost(host: string): { host: string; port: number } {
  const m = /^(.*?)(?::(\d+))?$/.exec(host.trim())!;
  return { host: m[1]!, port: m[2] ? Number(m[2]) : 161 };
}

/** Ask one OID, once. Resolves with a number (counters, gauges, integers, timeticks) or text. */
export function snmpGet(t: SnmpTarget, timeoutMs: number): Promise<number | string> {
  const { host, port } = splitHost(t.host);
  const id = randomInt(1, 0x7fffffff);
  const req = getRequest(t.oid, t.community ?? "public", t.version ?? "2c", id);
  return new Promise((resolve, reject) => {
    const sock = createSocket(/:/.test(host) ? "udp6" : "udp4");
    const done = (f: () => void) => {
      clearTimeout(timer);
      sock.close();
      f();
    };
    const timer = setTimeout(() => done(() => reject(new Error(`SNMP ${t.host}: no answer in ${timeoutMs} ms (wrong host, community or blocked UDP ${port}?)`))), timeoutMs);
    sock.on("error", (e) => done(() => reject(e)));
    sock.on("message", (msg) => {
      try {
        const r = parseResponse(msg);
        if (r.id !== id) return; // an answer to something else
        done(() => resolve(r.value));
      } catch (e) {
        done(() => reject(e));
      }
    });
    sock.send(req, port, host, (e) => e && done(() => reject(e)));
  });
}

/** snmpGet scaled and made numeric where it can be ("42" from an OCTET STRING counts as 42). */
export async function snmpRead(t: SnmpTarget, timeoutMs: number): Promise<number | string> {
  const v = await snmpGet(t, timeoutMs);
  const n = typeof v === "number" ? v : v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined;
  if (n === undefined) return v;
  return t.scale === undefined ? n : Math.round(n * t.scale * 1e6) / 1e6;
}
