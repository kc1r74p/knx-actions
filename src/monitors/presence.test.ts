import { describe, expect, test } from "bun:test";
import { normMac, parseArp, Presence, subnetHosts, type PresenceIO } from "./presence";
import { conditionsMet } from "../operators/conditions";
import { validate, type Config } from "../core/config";

const ARP = `IP address       HW type     Flags       HW address            Mask     Device
192.168.1.23     0x1         0x2         AA:BB:CC:DD:EE:01     *        eth0
192.168.1.24     0x1         0x0         00:00:00:00:00:00     *        eth0
192.168.1.25     0x1         0x0         aa:bb:cc:dd:ee:03     *        eth0
192.168.1.1      0x1         0x2         aa:bb:cc:dd:ee:99     *        eth0
`;

describe("parseArp", () => {
  test("only complete entries, MACs lower case", () => {
    expect(parseArp(ARP)).toEqual(new Map([["aa:bb:cc:dd:ee:01", "192.168.1.23"], ["aa:bb:cc:dd:ee:99", "192.168.1.1"]]));
  });
});

test("normMac", () => {
  expect(normMac("AA-BB-CC-DD-EE-01")).toBe("aa:bb:cc:dd:ee:01");
  expect(normMac("aabbccddee01")).toBe("aa:bb:cc:dd:ee:01");
});

test("subnetHosts: /24 without own address, big and internal nets skipped", () => {
  const nic = (address: string, cidr: string, internal = false) => ({ address, cidr, internal, family: "IPv4", netmask: "", mac: "" }) as never;
  const hosts = subnetHosts({ eth0: [nic("192.168.1.10", "192.168.1.10/24")], docker0: [nic("172.17.0.1", "172.17.0.1/16")], lo: [nic("127.0.0.1", "127.0.0.1/8", true)] });
  expect(hosts.length).toBe(253);
  expect(hosts[0]).toBe("192.168.1.1");
  expect(hosts.at(-1)).toBe("192.168.1.254");
  expect(hosts).not.toContain("192.168.1.10");
});

/** Fake ARP table and clock. */
function fake() {
  const io = {
    table: new Map<string, string>(), // mac -> ip
    t: 0,
    probes: [] as string[][],
    fail: false,
    readArp: async () => {
      if (io.fail) throw new Error("ENOENT");
      return "header\n" + [...io.table].map(([mac, ip]) => `${ip} 0x1 0x2 ${mac} * eth0`).join("\n");
    },
    probe: async (ips: string[]) => void io.probes.push(ips),
    hosts: () => ["192.168.1.2", "192.168.1.3"],
    now: () => io.t,
  };
  return io satisfies PresenceIO;
}

const MIN = 60_000;

describe("Presence", () => {
  const cfg = { awayAfter: "10m", people: { anna: ["AA:BB:CC:DD:EE:01", "aa:bb:cc:dd:ee:02"], ben: ["aa:bb:cc:dd:ee:03"] } };

  test("home after start until awayAfter, any device counts, then away", async () => {
    const io = fake();
    const p = new Presence(cfg, io);
    expect(p.isHome("anna")).toBe(true); // no alerts right after a restart
    expect(p.isHome("nobody")).toBeUndefined();
    io.table.set("aa:bb:cc:dd:ee:02", "192.168.1.30"); // anna's tablet
    io.t = 5 * MIN;
    await p.scan();
    io.t = 12 * MIN;
    expect(p.isHome("anna")).toBe(true); // seen 7 min ago
    expect(p.isHome("ben")).toBe(false); // never seen since start
    io.t = 15 * MIN + 1;
    expect(p.isHome("anna")).toBe(false);
    expect(p.status().anna!.devices[1]).toMatchObject({ mac: "aa:bb:cc:dd:ee:02", ip: "192.168.1.30", here: false });
  });

  test("probes known IPs every scan, sweeps the subnet only while a device is missing (every 5 min)", async () => {
    const io = fake();
    const p = new Presence(cfg, io);
    io.table.set("aa:bb:cc:dd:ee:01", "192.168.1.20");
    await p.scan();
    expect(io.probes.at(-1)).toEqual(["192.168.1.20", "192.168.1.2", "192.168.1.3"]);
    io.t = 1 * MIN;
    await p.scan();
    expect(io.probes.at(-1)).toEqual(["192.168.1.20"]); // still missing, but swept a minute ago
    io.t = 6 * MIN;
    io.table.set("aa:bb:cc:dd:ee:02", "192.168.1.21");
    io.table.set("aa:bb:cc:dd:ee:03", "192.168.1.22");
    await p.scan();
    expect(io.probes.at(-1)).toEqual(["192.168.1.20", "192.168.1.21", "192.168.1.22"]); // all found: no sweep
    io.table.clear(); // everyone left: keep probing their last IPs
    io.t = 12 * MIN;
    await p.scan();
    expect(io.probes.at(-1)).toEqual(["192.168.1.20", "192.168.1.21", "192.168.1.22", "192.168.1.2", "192.168.1.3"]);
  });

  test("unreadable table: no probes, people turn away after awayAfter (fail-safe)", async () => {
    const io = fake();
    io.fail = true;
    const p = new Presence(cfg, io);
    await p.scan();
    expect(io.probes).toEqual([]);
    io.t = 11 * MIN;
    expect(p.isHome("anna")).toBe(false);
  });
});

describe("if.home / if.away", () => {
  const where = { anna: true, ben: false } as Record<string, boolean>;
  const home = (p: string) => where[p];
  const met = (c: object, h?: (p: string) => boolean | undefined) => conditionsMet(c, new Date(), undefined, undefined, h ?? home);
  test("home: any of them; away: all of them; unknown never matches", () => {
    expect(met({ home: ["anna", "ben"] })).toBe(true);
    expect(met({ home: ["ben"] })).toBe(false);
    expect(met({ away: ["ben"] })).toBe(true);
    expect(met({ away: ["anna", "ben"] })).toBe(false);
    expect(met({ away: ["carl"] })).toBe(false);
    expect(met({ away: ["ben"] }, () => undefined)).toBe(false);
  });
});

describe("validate presence", () => {
  const base = (extra: Partial<Config>, cond: object = { away: ["anna"] }): Config => ({
    interfaces: [{ name: "a", host: "1.2.3.4" }],
    rules: [{ name: "r", when: { type: "telegram", ga: "1/1/1" }, if: cond, then: [{ action: "log", message: "x" }] }],
    ...extra,
  });
  test("ok", () => {
    expect(() => validate(base({ presence: { people: { anna: ["aa:bb:cc:dd:ee:01", "AA-BB-CC-DD-EE-02"] } } }))).not.toThrow();
  });
  test("errors", () => {
    expect(() => validate(base({}))).toThrow(/needs the top-level "presence"/);
    expect(() => validate(base({ presence: { people: { anna: ["nope"] } } }))).toThrow(/not a MAC/);
    expect(() => validate(base({ presence: { people: { anna: "aa:bb:cc:dd:ee:01" as never } } }))).toThrow(/must be a list of MAC/);
    expect(() => validate(base({ presence: { people: {} } }))).toThrow(/at least one person/);
    expect(() => validate(base({ presence: { people: { anna: ["aa:bb:cc:dd:ee:01"] } } }, { home: ["ben"] }))).toThrow(/unknown person "ben"/);
    expect(() => validate(base({ presence: { every: "1s", people: { anna: ["aa:bb:cc:dd:ee:01"] } } }))).toThrow(/at least 5s/);
    expect(() => validate(base({ presence: { every: "1m", awayAfter: "1m", people: { anna: ["aa:bb:cc:dd:ee:01"] } } }))).toThrow(/twice/);
  });
});
