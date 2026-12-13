import { describe, expect, test } from "bun:test";
import { createSocket } from "node:dgram";
import type { AddressInfo } from "node:net";
import { magicPacket } from "./wol";
import { runAction, type ActionContext } from "../core/actions";
import { validate, type Config } from "../core/config";

describe("magicPacket", () => {
  test("6 x FF, then the MAC 16 times; separators optional", () => {
    const p = magicPacket("AA:bb:cc:dd:ee:01");
    expect(p.length).toBe(102);
    expect(p.subarray(0, 6)).toEqual(Buffer.alloc(6, 0xff));
    for (let i = 0; i < 16; i++) expect(p.subarray(6 + i * 6, 12 + i * 6).toString("hex")).toBe("aabbccddee01");
    expect(magicPacket("aa-bb-cc-dd-ee-01")).toEqual(p);
    expect(magicPacket("aabbccddee01")).toEqual(p);
    expect(() => magicPacket("aa:bb:cc-dd:ee:01")).toThrow(/not a MAC/); // mixed separators
    expect(() => magicPacket("aa:bb:cc:dd:ee")).toThrow(/not a MAC/);
  });
});

describe("wol action", () => {
  test("sends the packet over UDP, MAC from a placeholder", async () => {
    const sock = createSocket("udp4");
    await new Promise<void>((r) => sock.bind(0, "127.0.0.1", r));
    const got = new Promise<Buffer>((r) => sock.once("message", r));
    const ctx = { defaultInterface: "house", write: async () => {}, read: async () => {}, waitFor: async () => null, publish: async () => {} } as ActionContext;
    await runAction({ action: "wol", mac: "{{value}}", address: "127.0.0.1", port: (sock.address() as AddressInfo).port }, ctx, {
      topic: "pc/wake", value: "aa:bb:cc:dd:ee:01", payload: "",
    });
    expect(await got).toEqual(magicPacket("aa:bb:cc:dd:ee:01"));
    sock.close();
  });

  test("validation", () => {
    const cfg = (a: object): Config =>
      ({ knxInterfaces: [{ name: "house", host: "1.2.3.4" }], rules: [{ name: "r", when: { type: "telegram" }, then: [{ action: "wol", ...a }] }] }) as Config;
    expect(() => validate(cfg({ mac: "aa:bb:cc:dd:ee:ff", address: "192.168.1.255", port: 7 }))).not.toThrow();
    expect(() => validate(cfg({ mac: "{{value}}" }))).not.toThrow();
    expect(() => validate(cfg({}))).toThrow(/wol needs "mac"/);
    expect(() => validate(cfg({ mac: "nope" }))).toThrow(/wol needs "mac"/);
    expect(() => validate(cfg({ mac: "aa:bb:cc:dd:ee:ff", address: "nas.lan" }))).toThrow(/IPv4 broadcast/);
    expect(() => validate(cfg({ mac: "aa:bb:cc:dd:ee:ff", port: 0 }))).toThrow(/port/);
  });
});
