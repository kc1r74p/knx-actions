import { describe, expect, test } from "bun:test";
import { normMac, parseArp, Presence, subnetHosts, type PresenceIO } from "./presence";
import { conditionsMet } from "../operators/conditions";
import { validate, type Config, type RouterConfig } from "../core/config";
import type { RouterClient } from "../integrations/routers";
import { networkMismatch } from "../operators/match";
import { RuleEngine } from "../core/engine";
import type { ActionContext } from "../core/actions";
import type { Rule } from "../core/config";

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

describe("Presence with routers", () => {
  /** Fake routers: set `lists[name]` to what it reports, or an Error to fail. */
  function setup(routers: Record<string, Partial<RouterConfig>>, extra: object = {}) {
    const io = fake();
    const lists: Record<string, RouterClient[] | Error> = {};
    const full = Object.fromEntries(Object.entries(routers).map(([n, r]) => [n, { type: "fritzbox", host: "192.168.178.1", password: "x", ...r } as RouterConfig]));
    const made: string[] = [];
    const p = new Presence({ awayAfter: "10m", routers: full, people: { anna: ["aa:bb:cc:dd:ee:01"], ben: ["aa:bb:cc:dd:ee:03"] }, ...extra }, io, (c) => {
      const name = Object.keys(full).find((n) => full[n] === c)!;
      made.push(name);
      return {
        list: async () => {
          const l = lists[name];
          if (l instanceof Error) throw l;
          return l ?? [];
        },
      };
    });
    return { io, p, lists, made };
  }

  test("a router's connected devices make their owners home; names and source in status; ARP off by default", async () => {
    const { io, p, lists, made } = setup({ fritz: {}, ap: { type: "openwrt" } });
    expect(made).toEqual(["fritz", "ap"]);
    lists.fritz = [{ mac: "AA:BB:CC:DD:EE:01", ip: "192.168.178.20", name: "Annas-Phone" }, { mac: "11:22:33:44:55:66" }];
    io.t = 11 * MIN;
    await p.poll("fritz");
    await p.poll("ap");
    expect(p.isHome("anna")).toBe(true);
    expect(p.isHome("ben")).toBe(false);
    expect(p.status().anna!.devices[0]).toMatchObject({ ip: "192.168.178.20", name: "Annas-Phone", via: "fritz", here: true });
    expect(p.routerStatus()).toEqual({
      fritz: { type: "fritzbox", ok: true, lastOk: new Date(11 * MIN).toISOString(), clients: 2 },
      ap: { type: "openwrt", ok: true, lastOk: new Date(11 * MIN).toISOString(), clients: 0 },
    });
    p.start();
    p.stop();
    expect(io.probes).toEqual([]); // no ARP with routers unless arp: true
  });

  test("a hostname entry matches the router-reported name, case-insensitive; MAC entries still work", async () => {
    const { io, p, lists } = setup({ fritz: {} }, { people: { anna: ["Annas-iPhone", "aa:bb:cc:dd:ee:01"], ben: ["bens-pixel"] } });
    lists.fritz = [{ mac: "11:22:33:44:55:66", name: "ANNAS-iphone", ip: "192.168.178.20" }, { mac: "77:77:77:77:77:77", name: "other" }];
    io.t = 11 * MIN;
    await p.poll("fritz");
    expect(p.isHome("anna")).toBe(true);
    expect(p.isHome("ben")).toBe(false);
    expect(p.status().anna!.devices[0]).toMatchObject({ hostname: "annas-iphone", name: "ANNAS-iphone", via: "fritz", here: true });
    expect(p.status().anna!.devices[1]).toMatchObject({ mac: "aa:bb:cc:dd:ee:01", here: false });
    io.t = 22 * MIN; // not reported again: ages out
    expect(p.isHome("anna")).toBe(false);
  });

  test("onFail: home covers hostname entries", async () => {
    const { io, p, lists } = setup({ fritz: { keepFor: "1m", onFail: "home" } }, { people: { ben: ["bens-pixel"] } });
    lists.fritz = new Error("timeout");
    io.t = 30 * MIN;
    await p.poll("fritz");
    expect(p.isHome("ben")).toBe(true);
  });

  test("a failing router: last list counts for keepFor, then devices age out (onFail: away)", async () => {
    const { io, p, lists } = setup({ fritz: { keepFor: "5m" } });
    lists.fritz = [{ mac: "aa:bb:cc:dd:ee:01" }];
    await p.poll("fritz");
    lists.fritz = new Error("HTTP 500");
    io.t = 4 * MIN;
    await p.poll("fritz"); // within keepFor: anna still seen now
    expect(p.routerStatus().fritz).toMatchObject({ ok: false, error: "HTTP 500" });
    io.t = 6 * MIN;
    await p.poll("fritz"); // past keepFor: not refreshed any more
    io.t = 14 * MIN - 1;
    expect(p.isHome("anna")).toBe(true); // seen at 4 min
    io.t = 14 * MIN;
    expect(p.isHome("anna")).toBe(false);
    lists.fritz = [{ mac: "aa:bb:cc:dd:ee:01" }];
    await p.poll("fritz");
    expect(p.isHome("anna")).toBe(true);
    expect(p.routerStatus().fritz!.ok).toBe(true);
  });

  test("onFail: home: everyone counts as home while the router is down past keepFor", async () => {
    const { io, p, lists } = setup({ fritz: { keepFor: "1m", onFail: "home" } });
    lists.fritz = new Error("timeout");
    io.t = 30 * MIN;
    await p.poll("fritz");
    expect(p.isHome("anna")).toBe(true);
    expect(p.isHome("ben")).toBe(true);
  });

  test("routers and ARP together: any source counts", async () => {
    const { io, p, lists } = setup({ fritz: {} }, { arp: true });
    io.table.set("aa:bb:cc:dd:ee:03", "192.168.1.30");
    lists.fritz = [{ mac: "aa:bb:cc:dd:ee:01" }];
    io.t = 11 * MIN;
    await p.scan();
    await p.poll("fritz");
    expect([p.isHome("anna"), p.isHome("ben")]).toEqual([true, true]);
    expect(p.status().ben!.devices[0]!.via).toBe("arp");
  });

  test("report(): a push source can name a person directly", () => {
    const { io, p } = setup({ fritz: {} });
    io.t = 20 * MIN;
    expect(p.isHome("ben")).toBe(false);
    p.report("geofence", [{ person: "ben" }, { person: "nobody" }, { mac: "not a mac" }]);
    expect(p.isHome("ben")).toBe(true);
    io.t = 30 * MIN;
    expect(p.isHome("ben")).toBe(false);
  });

  test("report() with keep: a person sighting counts that long instead of awayAfter", () => {
    const { io, p } = setup({ fritz: {} });
    io.t = 20 * MIN;
    p.report("owntracks", [{ person: "ben" }], io.t, 60 * MIN);
    io.t = 79 * MIN;
    expect(p.isHome("ben")).toBe(true);
    io.t = 81 * MIN;
    expect(p.isHome("ben")).toBe(false);
  });

  test("forget(): only that source's report ends; other sources age out normally", async () => {
    const io = fake();
    const p = new Presence({ awayAfter: "10m", people: { anna: ["aa:bb:cc:dd:ee:01"], ben: [] } }, io);
    io.table.set("aa:bb:cc:dd:ee:01", "192.168.1.23");
    io.t = 1 * MIN;
    await p.scan(); // phone on the Wi-Fi
    p.report("owntracks", [{ person: "anna" }, { person: "ben" }], io.t, 24 * 60 * MIN);
    io.t = 2 * MIN;
    p.forget("anna", "owntracks");
    p.forget("ben", "owntracks");
    p.forget("nobody", "owntracks"); // unknown: ignored
    expect(p.isHome("anna")).toBe(true); // the Wi-Fi sighting still counts
    expect(p.isHome("ben")).toBe(false); // no devices, no other source: away at once
    io.table.clear();
    io.t = 12 * MIN + 1;
    await p.scan();
    expect(p.isHome("anna")).toBe(false); // aged out after awayAfter
    expect(p.isHome("ben")).toBe(false);
    p.report("owntracks", [{ person: "ben" }]);
    expect(p.isHome("ben")).toBe(true);
  });

  test("ARP is off by default when nobody has a MAC (OwnTracks only)", () => {
    const io = fake();
    const arp = (c: object) => (new Presence({ people: { ben: [] }, ...c }, io) as unknown as { arp: boolean }).arp;
    expect(arp({})).toBe(false);
    expect(arp({ people: { anna: ["aa:bb:cc:dd:ee:01"], ben: [] } })).toBe(true);
    expect(arp({ arp: true })).toBe(true);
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
    knxInterfaces: [{ name: "a", host: "1.2.3.4" }],
    rules: [{ name: "r", when: { type: "telegram", ga: "1/1/1" }, if: cond, then: [{ action: "log", message: "x" }] }],
    ...extra,
  });
  test("ok", () => {
    expect(() => validate(base({ presence: { people: { anna: ["aa:bb:cc:dd:ee:01", "AA-BB-CC-DD-EE-02"] } } }))).not.toThrow();
  });
  test("errors", () => {
    expect(() => validate(base({}))).toThrow(/needs the top-level "presence"/);
    expect(() => validate(base({ presence: { people: { anna: ["not a host!"] } } }))).toThrow(/neither a MAC address/);
    expect(() => validate(base({ presence: { people: { anna: ["Annas-iPhone", "aa:bb:cc:dd:ee:01"] } } }))).not.toThrow();
    expect(() => validate(base({ presence: { people: { anna: "aa:bb:cc:dd:ee:01" as never } } }))).toThrow(/must be a list of MAC addresses or hostnames/);
    expect(() => validate(base({ presence: { people: {} } }))).toThrow(/at least one person/);
    expect(() => validate(base({ presence: { people: { anna: ["aa:bb:cc:dd:ee:01"] } } }, { home: ["ben"] }))).toThrow(/unknown person "ben"/);
    expect(() => validate(base({ presence: { every: "1s", people: { anna: ["aa:bb:cc:dd:ee:01"] } } }))).toThrow(/at least 5s/);
    expect(() => validate(base({ presence: { every: "1m", awayAfter: "1m", people: { anna: ["aa:bb:cc:dd:ee:01"] } } }))).toThrow(/twice/);
  });
  const people = { anna: ["aa:bb:cc:dd:ee:01"] };
  const router = (r: object) => validate(base({ presence: { people, routers: { r: r as RouterConfig } } }));
  test("routers ok", () => {
    expect(() => router({ type: "fritzbox", host: "192.168.178.1", user: "knx", password: "x" })).not.toThrow();
    expect(() => router({ type: "fritzbox", host: "https://fritz.box:49443", password: "x", every: "1m", keepFor: "0s", onFail: "home" })).not.toThrow();
    expect(() => router({ type: "glinet", host: "192.168.8.1", password: "x" })).not.toThrow();
    expect(() => router({ type: "unifi", host: "192.168.1.1", apiKey: "k", site: "default" })).not.toThrow();
    expect(() => router({ type: "unifi", host: "https://192.168.1.2:8443", user: "u", password: "p" })).not.toThrow();
    expect(() => router({ type: "openwrt", host: "http://192.168.1.2", password: "x" })).not.toThrow();
    expect(() => router({ type: "pfsense", host: "192.168.1.1", apiKey: "k" })).not.toThrow();
    expect(() => router({ type: "opnsense", host: "192.168.1.1", apiKey: "k", apiSecret: "s" })).not.toThrow();
    expect(() => validate(base({ presence: { people, arp: true, routers: { a: { type: "pfsense", host: "fw", apiKey: "k" } } } }))).not.toThrow();
  });
  test("routers errors", () => {
    expect(() => router({ type: "netgear", host: "x" })).toThrow(/type must be one of fritzbox, glinet/);
    expect(() => router({ type: "fritzbox", host: "192.168.178.1" })).toThrow(/fritzbox needs password/);
    expect(() => router({ type: "unifi", host: "h", user: "u" })).toThrow(/unifi needs apiKey/);
    expect(() => router({ type: "opnsense", host: "h", apiKey: "k" })).toThrow(/apiKey and apiSecret/);
    expect(() => router({ type: "fritzbox", host: "http://h/path", password: "x" })).toThrow(/no path/);
    expect(() => router({ type: "fritzbox", host: "h", password: "x", apiKey: "k" })).toThrow(/apiKey not used by fritzbox/);
    expect(() => router({ type: "fritzbox", host: "h", password: "x", every: "5s" })).toThrow(/at least 10s/);
    expect(() => router({ type: "fritzbox", host: "h", password: "x", every: "6m" })).toThrow(/twice the router's every/);
    expect(() => router({ type: "fritzbox", host: "h", password: "x", onFail: "maybe" })).toThrow(/onFail must be away or home/);
    expect(() => validate(base({ presence: { people, routers: {} } }))).toThrow(/at least one router/);
    expect(() => validate(base({ presence: { people, arp: false } }))).toThrow(/arp: false needs presence.routers/);
  });
});

describe("new devices on a router", () => {
  const setup = () => {
    const lists: Record<string, RouterClient[]> = { fritz: [], ap: [] };
    const full = { fritz: { type: "fritzbox", host: "h", password: "x" }, ap: { type: "openwrt", host: "h2" } } as unknown as Record<string, RouterConfig>;
    const p = new Presence({ awayAfter: "10m", routers: full, people: { anna: ["aa:bb:cc:dd:ee:01"], ben: ["annas-phone"] } }, fake(), (c) => ({
      list: async () => lists[Object.keys(full).find((n) => full[n] === c)!]!,
    }));
    const seen: object[] = [];
    p.onNewDevice = (d) => void seen.push(d);
    return { p, lists, seen };
  };

  test("the first poll is the baseline; later strangers fire once; people's devices never", async () => {
    const { p, lists, seen } = setup();
    lists.fritz = [{ mac: "AA:BB:CC:DD:EE:01" }, { mac: "11:22:33:44:55:66", ip: "192.168.178.50", name: "tv" }];
    await p.poll("fritz");
    expect(seen).toEqual([]);
    lists.fritz = [...lists.fritz, { mac: "DE-AD-BE-EF-00-01", ip: "192.168.178.60", name: "unknown-esp" }, { mac: "aa:bb:cc:dd:ee:77", name: "Annas-Phone" }];
    await p.poll("fritz");
    await p.poll("fritz");
    expect(seen).toEqual([{ router: "fritz", mac: "de:ad:be:ef:00:01", ip: "192.168.178.60", name: "unknown-esp" }]);
  });

  test("each router has its own baseline; a failing poll fires nothing", async () => {
    const { p, lists, seen } = setup();
    await p.poll("fritz");
    lists.ap = [{ mac: "11:22:33:44:55:66" }];
    await p.poll("ap"); // baseline of ap
    expect(seen).toEqual([]);
    lists.ap = [{ mac: "11:22:33:44:55:66" }, { mac: "11:22:33:44:55:67" }];
    await p.poll("ap");
    expect(seen).toMatchObject([{ router: "ap", mac: "11:22:33:44:55:67" }]);
  });
});

describe("network trigger", () => {
  const ev = { kind: "network" as const, event: "new" as const, router: "fritz", mac: "a4:cf:12:00:11:22", name: "esp" };
  test("networkMismatch: router and ignored MACs / prefixes", () => {
    expect(networkMismatch(ev, { type: "network" })).toBeUndefined();
    expect(networkMismatch(ev, { type: "network", router: "fritz" })).toBeUndefined();
    expect(networkMismatch(ev, { type: "network", router: "ap" })).toBe("new device on fritz");
    expect(networkMismatch(ev, { type: "network", ignore: ["A4-CF-12"] })).toBe("ignored a4:cf:12:00:11:22");
    expect(networkMismatch(ev, { type: "network", ignore: ["b8:27:eb", "a4:cf:12:00:11:22"] })).toBe("ignored a4:cf:12:00:11:22");
    expect(networkMismatch(ev, { type: "network", ignore: ["b8:27:eb"] })).toBeUndefined();
  });

  test("fires rules with placeholders; the filters skip", async () => {
    const out: unknown[] = [];
    const ctx: ActionContext = { defaultInterface: "h", write: async (_i, _g, v) => void out.push(v), read: async () => {}, waitFor: async () => null, publish: async () => {} };
    const say = (text: string) => [{ action: "write" as const, ga: "0/0/1", value: text, dpt: "16.001" }];
    const rules: Rule[] = [
      { name: "any", when: { type: "network" }, then: say("new {{mac}} {{name}} on {{router}}") },
      { name: "ap only", when: { type: "network", router: "ap" }, then: say("ap") },
    ];
    await new RuleEngine(rules, ctx).onNetwork(ev);
    expect(out).toEqual(["new a4:cf:12:00:11:22 esp on fritz"]);
  });

  test("validate", () => {
    const base = (when: object, presence: object | null = { people: { a: ["aa:bb:cc:dd:ee:01"] }, routers: { fritz: { type: "fritzbox", host: "h", password: "x" } } }): Config =>
      ({ knxInterfaces: [], rules: [{ name: "r", when: when as never, then: [{ action: "log", message: "x" }] }], ...(presence && { presence }) }) as Config;
    expect(() => validate(base({ type: "network", router: "fritz", ignore: ["a4:cf:12", "b827eb112233"] }))).not.toThrow();
    expect(() => validate(base({ type: "network" }, null))).toThrow(/needs routers in presence\.routers/);
    expect(() => validate(base({ type: "network", router: "x" }))).toThrow(/unknown router "x"/);
    expect(() => validate(base({ type: "network", ignore: ["nope"] }))).toThrow(/ignore must be a list of MAC/);
    expect(() => validate(base({ type: "network", event: "gone" }))).toThrow(/event must be new/);
  });
});
