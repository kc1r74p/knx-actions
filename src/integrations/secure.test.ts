import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { substituteEnv, validate, type InterfaceConfig } from "../core/config";
import { clientOptions } from "./knx";

const dir = mkdtempSync(join(tmpdir(), "knx-secure-"));
const keyring = join(dir, "project.knxkeys");
writeFileSync(keyring, "<Keyring/>"); // only existence is checked at validation
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const check = (i: Partial<InterfaceConfig>) => () => validate({ knxInterfaces: [{ name: "h", host: "10.0.0.1", ...i }], rules: [] });

describe("secure validation", () => {
  test("valid setups", () => {
    expect(check({ protocol: "TunnelTCP", secure: { keyring, keyringPassword: "pw" } })).not.toThrow();
    expect(check({ protocol: "TunnelTCP", secure: { tunnelUserId: 2, tunnelPassword: "pw", tunnelAddress: "1.1.254" } })).not.toThrow();
    expect(check({ protocol: "TunnelTCP", secure: { keyring, keyringPassword: "pw", tunnelPassword: "override" } })).not.toThrow();
    expect(check({ protocol: "Multicast", physAddr: "1.1.250", secure: { keyring, keyringPassword: "pw" } })).not.toThrow();
  });

  test("common mistakes", () => {
    expect(check({ secure: { keyring, keyringPassword: "pw" } })).toThrow(/no secure UDP tunnel/); // default TunnelUDP
    expect(check({ protocol: "TunnelTCP", secure: {} })).toThrow(/needs credentials/);
    expect(check({ protocol: "TunnelTCP", secure: { tunnelPassword: "pw" } })).toThrow(/needs secure.tunnelUserId/);
    expect(check({ protocol: "TunnelTCP", secure: { tunnelUserId: 2 } })).toThrow(/needs secure.tunnelPassword/);
    expect(check({ protocol: "TunnelTCP", secure: { keyring } })).toThrow(/go together/);
    expect(check({ protocol: "TunnelTCP", secure: { keyring: join(dir, "nope.knxkeys"), keyringPassword: "pw" } })).toThrow(/not found/);
    expect(check({ protocol: "Multicast", physAddr: "1.1.250", secure: { tunnelUserId: 2, tunnelPassword: "pw" } })).toThrow(/backbone key/);
    expect(check({ protocol: "TunnelTCP", secure: { tunnelUserId: 200, tunnelPassword: "pw" } })).toThrow(/1-127/);
    expect(check({ protocol: "TunnelTCP", secure: { tunnelUserId: 2, tunnelPassword: "pw", tunnelAddress: "1/1/254" } })).toThrow(/individual address/);
  });

  test("group keys: hex or base64 of 16 bytes", () => {
    const base = { protocol: "TunnelTCP" as const, secure: { tunnelUserId: 2, tunnelPassword: "pw" } };
    const hex = "00112233445566778899aabbccddeeff";
    const b64 = Buffer.from(hex, "hex").toString("base64");
    expect(check({ ...base, secure: { ...base.secure, groupKeys: { "1/1/1": hex, "1/1/2": b64 } } })).not.toThrow();
    expect(check({ ...base, secure: { ...base.secure, groupKeys: { "1/1/1": "abc" } } })).toThrow(/32 hex/);
    expect(check({ ...base, secure: { ...base.secure, groupKeys: { "1.1.1": hex } } })).toThrow(/not a group address/);
  });

  test("secrets come from env", () => {
    const cfg = substituteEnv({ keyringPassword: "${KNX_KEYRING_PASSWORD}" }, { KNX_KEYRING_PASSWORD: "s3cret" });
    expect(cfg.keyringPassword).toBe("s3cret");
  });
});

describe("clientOptions", () => {
  test("plain interface has no secure options", () => {
    const o = clientOptions({ name: "h", host: "knx.local" }, "10.0.0.1");
    expect(o).toMatchObject({ hostProtocol: "TunnelUDP", ipAddr: "10.0.0.1", ipPort: 3671 });
    expect(o.isSecureKNXEnabled).toBeUndefined();
    expect(o.secureTunnelConfig).toBeUndefined();
  });

  test("secure maps to knxultimate names, omitting unset fields", () => {
    const o = clientOptions(
      {
        name: "h",
        host: "10.0.0.1",
        protocol: "TunnelTCP",
        secure: { keyring, keyringPassword: "pw", tunnelAddress: "1.1.254", requireDeviceAuthentication: true, groupKeys: { "1/1/1": "00112233445566778899aabbccddeeff" } },
      },
      "10.0.0.1",
    );
    expect(o.isSecureKNXEnabled).toBe(true);
    expect(o.secureTunnelConfig).toEqual({
      knxkeys_file_path: keyring,
      knxkeys_password: "pw",
      tunnelInterfaceIndividualAddress: "1.1.254",
      requireDeviceAuthentication: true,
      groupKeys: { "1/1/1": "00112233445566778899aabbccddeeff" },
    });
  });
});
