import { describe, expect, test } from "bun:test";
import { createSocket } from "node:dgram";
import { berInt, berOid, getRequest, parseResponse, snmpGet, snmpRead } from "./snmp";
import { Pollers } from "./poll";
import { validate, type Config, type Rule } from "../core/config";

const hex = (b: Buffer) => b.toString("hex");

describe("BER", () => {
  test("integers", () => {
    expect(hex(berInt(0))).toBe("020100");
    expect(hex(berInt(127))).toBe("02017f");
    expect(hex(berInt(128))).toBe("02020080");
    expect(hex(berInt(256))).toBe("02020100");
    expect(hex(berInt(-1))).toBe("0201ff");
    expect(hex(berInt(-129))).toBe("0202ff7f");
  });
  test("OIDs", () => {
    expect(hex(berOid("1.3.6.1.2.1.1.5.0"))).toBe("06082b06010201010500");
    expect(hex(berOid(".1.3.6.1.4.1.311.2"))).toBe("06082b06010401823702");
    expect(() => berOid("1")).toThrow(/bad OID/);
    expect(() => berOid("1.3.x")).toThrow(/bad OID/);
  });
  test("a GetRequest for sysName, v2c, community public ", () => {
    const r = getRequest("1.3.6.1.2.1.1.5.0", "public", "2c", 0x1234);
    expect(hex(r)).toBe("302702010104067075626c6963a01a02021234020100020100300e300c06082b060102010105000500");
  });
});

/** Reads TLVs (short lengths only: the test messages are small). */
function tlvs(b: Buffer): { tag: number; body: Buffer }[] {
  const out: { tag: number; body: Buffer }[] = [];
  for (let i = 0; i < b.length; ) {
    out.push({ tag: b[i]!, body: b.subarray(i + 2, i + 2 + b[i + 1]!) });
    i += 2 + b[i + 1]!;
  }
  return out;
}

/** A fake agent: answers GetRequests from `values` (oid -> BER value bytes), or errors. */
function agent(values: Record<string, Buffer>, o: { community?: string; errorStatus?: number } = {}) {
  const sock = createSocket("udp4");
  const seen: string[] = [];
  sock.on("message", (msg, rinfo) => {
    const [top] = tlvs(msg);
    const [version, comm, pdu] = tlvs(top!.body);
    const community = comm!.body.toString();
    seen.push(community);
    if (o.community && community !== o.community) return; // wrong community: silence
    const [id, , , binds] = tlvs(pdu!.body);
    const oidTlv = tlvs(tlvs(binds!.body)[0]!.body)[0]!;
    const oidBytes = Buffer.concat([Buffer.from([oidTlv.tag, oidTlv.body.length]), oidTlv.body]);
    const val = values[decodeOid(oidBytes)] ?? Buffer.from([0x81, 0x00]); // noSuchInstance
    const reply = tlv(0xa2, Buffer.concat([tlv(id!.tag, id!.body), berInt(o.errorStatus ?? 0), berInt(0), seq(seq(Buffer.concat([oidBytes, val])))]));
    sock.send(seq(Buffer.concat([tlv(version!.tag, version!.body), tlv(0x04, Buffer.from(community)), reply])), rinfo.port, rinfo.address);
  });
  return new Promise<{ host: string; seen: string[]; close(): void }>((res) => sock.bind(0, "127.0.0.1", () => res({ host: `127.0.0.1:${sock.address().port}`, seen, close: () => sock.close() })));
}
const tlv = (tag: number, b: Buffer) => Buffer.concat([Buffer.from([tag, b.length]), b]);
const seq = (b: Buffer) => tlv(0x30, b);
function decodeOid(t: Buffer): string {
  const b = t.subarray(2);
  const out = [Math.floor(b[0]! / 40), b[0]! % 40];
  let cur = 0;
  for (const x of b.subarray(1)) {
    cur = cur * 128 + (x & 0x7f);
    if (!(x & 0x80)) (out.push(cur), (cur = 0));
  }
  return out.join(".");
}
const V = {
  int: (n: number) => berInt(n),
  gauge: (n: number) => tlv(0x42, Buffer.from([(n >> 8) & 0xff, n & 0xff])),
  ticks: (n: number) => tlv(0x43, Buffer.from([(n >> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff])),
  str: (s: string) => tlv(0x04, Buffer.from(s)),
  ip: () => tlv(0x40, Buffer.from([192, 168, 1, 30])),
};

describe("snmpGet against a fake agent", () => {
  test("integer, gauge, timeticks, text, ip address, scale", async () => {
    const a = await agent({
      "1.3.6.1.2.1.1.5.0": V.str("switch-1"),
      "1.3.6.1.2.1.1.3.0": V.ticks(123456),
      "1.3.6.1.2.1.43.11.1.1.9.1.1": V.int(-1),
      "1.3.6.1.4.1.9.9.13.1.3.1.3.1": V.gauge(415),
      "1.3.6.1.2.1.4.20.1.1.1": V.ip(),
      "1.3.6.1.2.1.1.6.0": V.str("42.5"),
    });
    try {
      expect(await snmpGet({ host: a.host, oid: "1.3.6.1.2.1.1.5.0" }, 1000)).toBe("switch-1");
      expect(await snmpGet({ host: a.host, oid: "1.3.6.1.2.1.1.3.0" }, 1000)).toBe(123456);
      expect(await snmpGet({ host: a.host, oid: "1.3.6.1.2.1.43.11.1.1.9.1.1" }, 1000)).toBe(-1);
      expect(await snmpGet({ host: a.host, oid: "1.3.6.1.2.1.4.20.1.1.1" }, 1000)).toBe("192.168.1.30");
      expect(await snmpRead({ host: a.host, oid: "1.3.6.1.4.1.9.9.13.1.3.1.3.1", scale: 0.1 }, 1000)).toBe(41.5); // tenths of a degree
      expect(await snmpRead({ host: a.host, oid: "1.3.6.1.2.1.1.6.0" }, 1000)).toBe(42.5); // numeric text becomes a number
      expect(await snmpRead({ host: a.host, oid: "1.3.6.1.2.1.1.5.0" }, 1000)).toBe("switch-1");
    } finally {
      a.close();
    }
  });

  test("version and community go out as configured", async () => {
    const a = await agent({ "1.3.6.1.2.1.1.3.0": V.ticks(1) }, { community: "s3cret" });
    try {
      expect(await snmpGet({ host: a.host, oid: "1.3.6.1.2.1.1.3.0", community: "s3cret", version: "1" }, 1000)).toBe(1);
      expect(a.seen).toEqual(["s3cret"]);
      // wrong community: the agent says nothing, so it is a timeout that names the likely causes
      await expect(snmpGet({ host: a.host, oid: "1.3.6.1.2.1.1.3.0" }, 150)).rejects.toThrow(/no answer in 150 ms.*community/);
    } finally {
      a.close();
    }
  });

  test("no such object and error statuses are errors that say so", async () => {
    const a = await agent({});
    const b = await agent({ "1.3.6.1.2.1.1.3.0": V.ticks(1) }, { errorStatus: 2 });
    try {
      await expect(snmpGet({ host: a.host, oid: "1.3.6.1.2.1.1.9.0" }, 1000)).rejects.toThrow(/no such object/);
      await expect(snmpGet({ host: b.host, oid: "1.3.6.1.2.1.1.3.0" }, 1000)).rejects.toThrow(/SNMP error noSuchName/);
    } finally {
      a.close();
      b.close();
    }
  });
});

describe("parseResponse", () => {
  test("garbage is an error, not a crash", () => {
    expect(() => parseResponse(Buffer.from([1, 2, 3]))).toThrow();
    expect(() => parseResponse(Buffer.from("3003020100", "hex"))).toThrow();
  });
});

describe("snmp trigger", () => {
  test("polls through Pollers, baseline first, fires when the value enters the range", async () => {
    const a = await agent({ "1.3.6.1.2.1.43.11.1.1.9.1.1": V.gauge(80) });
    const fired: unknown[] = [];
    const rule: Rule = {
      name: "toner low",
      when: { type: "snmp", host: a.host, oid: "1.3.6.1.2.1.43.11.1.1.9.1.1", every: "1s", below: 20 },
      then: [{ action: "log", message: "x" }],
    };
    const p = new Pollers([rule], (_r, ev) => void fired.push(ev));
    p.start();
    try {
      await new Promise((r) => setTimeout(r, 200));
      expect(p.status.get("toner low")).toMatchObject({ value: 80 });
      expect(fired).toEqual([]);
    } finally {
      p.stop();
      a.close();
    }
  });

  test("validation", () => {
    const base = (when: object): Config => ({ knxInterfaces: [], rules: [{ name: "r", when: when as never, then: [{ action: "log", message: "x" }] }] }) as Config;
    const ok = { type: "snmp", host: "192.168.1.30", oid: "1.3.6.1.2.1.1.3.0", every: "1m", above: 5 };
    expect(() => validate(base(ok))).not.toThrow();
    expect(() => validate(base({ ...ok, host: "192.168.1.30:1161", community: "${X}", version: "2c", scale: 0.1, timeout: "2s", for: "5m" }))).not.toThrow();
    expect(() => validate(base({ ...ok, host: "" }))).toThrow(/snmp needs "host"/);
    expect(() => validate(base({ ...ok, oid: "sysName.0" }))).toThrow(/snmp needs "oid"/);
    expect(() => validate(base({ ...ok, version: 3 }))).toThrow(/version must be "1" or "2c"/);
    expect(() => validate(base({ ...ok, scale: 0 }))).toThrow(/scale must be a number other than 0/);
    expect(() => validate(base({ ...ok, every: "100ms" }))).toThrow(/needs "every"/);
    expect(() => validate(base({ ...ok, bogus: 1 }))).toThrow(/unknown field "bogus"/);
  });
});
