import { expect, test } from "bun:test";
import { resolveHost } from "./knx";
import { validate } from "./config";

test("resolveHost: IP passes through, hostname resolves to IPv4", async () => {
  expect(await resolveHost("192.168.1.10")).toBe("192.168.1.10");
  expect(await resolveHost("localhost")).toMatch(/^127\./);
  await expect(resolveHost("does-not-exist.invalid")).rejects.toThrow();
});

test("validate: port range and localAddress", () => {
  const cfg = (i: object) => ({ interfaces: [{ name: "a", host: "knx.example.com", ...i }], rules: [] });
  expect(() => validate(cfg({ port: 13671, localAddress: "10.8.0.2" }))).not.toThrow();
  expect(() => validate(cfg({ port: 70000 }))).toThrow(/port/);
  expect(() => validate(cfg({ localAddress: "eth0" }))).toThrow(/localAddress/);
});
