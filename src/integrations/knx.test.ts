import { expect, test } from "bun:test";
import { KnxHub, resolveHost } from "./knx";
import { validate } from "../core/config";

test("resolveHost: IP passes through, hostname resolves to IPv4", async () => {
  expect(await resolveHost("192.168.1.10")).toBe("192.168.1.10");
  expect(await resolveHost("localhost")).toMatch(/^127\./);
  await expect(resolveHost("does-not-exist.invalid")).rejects.toThrow();
});

test("validate: port range and localAddress", () => {
  const cfg = (i: object) => ({ knxInterfaces: [{ name: "a", host: "knx.example.com", ...i }], rules: [] });
  expect(() => validate(cfg({ port: 13671, localAddress: "10.8.0.2" }))).not.toThrow();
  expect(() => validate(cfg({ port: 70000 }))).toThrow(/port/);
  expect(() => validate(cfg({ localAddress: "eth0" }))).toThrow(/localAddress/);
});

test("no knxInterfaces: the hub starts and stops quietly, KNX actions fail with a clear error", async () => {
  const hub = new KnxHub({ knxInterfaces: [], rules: [] }, () => {});
  hub.start();
  expect(hub.defaultInterface).toBe("");
  expect(hub.status()).toEqual([]);
  await expect(hub.write(undefined, "1/1/1", true, "1.001")).rejects.toThrow(/no KNX interface configured/);
  await expect(hub.read(hub.defaultInterface, "1/1/1")).rejects.toThrow(/no KNX interface configured/);
  await hub.stop();
});
