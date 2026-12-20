// Who is home. Sources report sightings (a device by MAC, or a person directly) through `report()`; a person is
// home while any of their devices (or they themselves) was seen within awayAfter.
//
// Built-in sources:
// - ARP: a device on the LAN has to answer ARP, so sending it a packet and then reading /proc/net/arp tells
//   whether it is here. No router API needed. Linux + host networking. Each scan: read the table (it reflects the
//   probes of the previous scan), then probe again: the last known IP of every configured device, plus the whole
//   local subnet now and then to find devices whose IP is unknown or changed.
// - routers (presence.routers, src/integrations/routers.ts): polled, their list of connected devices is a sighting.
//   A failing router's last list still counts for keepFor; after that its devices age out (onFail: away) or
//   everyone counts as home (onFail: home).
// Push sources (e.g. a geofence app) call `report(source, [{ person }])` whenever they know someone is here, and
// `forget(person, source)` when they know the person left (see there).

import { createSocket } from "node:dgram";
import { readFile } from "node:fs/promises";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { parseDuration, type PresenceConfig, type RouterConfig } from "../core/config";
import { isMac } from "../integrations/wol";
import { createRouter, type RouterSource } from "../integrations/routers";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

const SWEEP_EVERY = 5 * 60_000; // subnet sweep, only while some device isn't in the table
const PROBE = Buffer.from([0]);

/** "AA-BB-CC-DD-EE-FF" / "aabbccddeeff" -> "aa:bb:cc:dd:ee:ff" */
export const normMac = (m: string) =>
  m.trim().toLowerCase().replace(/[:-]/g, "").match(/../g)!.join(":");

/** A people entry: a MAC (normalized) or a hostname (lower case, as the router reports it). */
const deviceKey = (d: string) => (isMac(d) ? normMac(d) : d.trim().toLowerCase());

/** /proc/net/arp -> MAC -> IP of the complete entries (flag 0x2; failed/incomplete ones have 0x0). */
export function parseArp(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split("\n").slice(1)) {
    const [ip, , flags, mac] = line.trim().split(/\s+/);
    if (!ip || !mac || !(Number(flags) & 2) || mac === "00:00:00:00:00:00") continue;
    out.set(mac.toLowerCase(), ip);
  }
  return out;
}

const toInt = (ip: string) => ip.split(".").reduce((n, b) => n * 256 + Number(b), 0);
const toIp = (n: number) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join(".");

/** Host addresses of the local IPv4 subnets. Only /22 and smaller (≤ 1022 hosts): Docker's /16 bridges are skipped. */
export function subnetHosts(ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()): string[] {
  const out = new Set<string>();
  for (const a of Object.values(ifaces).flat()) {
    if (!a || a.family !== "IPv4" || a.internal || !a.cidr) continue;
    const bits = Number(a.cidr.split("/")[1]);
    if (bits < 22 || bits > 30) continue;
    const own = toInt(a.address);
    const net = own - (own % 2 ** (32 - bits));
    for (let h = net + 1; h < net + 2 ** (32 - bits) - 1; h++) if (h !== own) out.add(toIp(h));
  }
  return [...out];
}

/** Send one tiny UDP packet to each IP (port 9, discard): the kernel resolves their MACs via ARP. */
function probe(ips: string[]): Promise<void> {
  if (!ips.length) return Promise.resolve();
  return new Promise((resolve) => {
    const sock = createSocket("udp4");
    sock.on("error", () => {}); // unreachable hosts are expected
    let left = ips.length;
    const done = () => {
      if (--left) return;
      sock.close();
      resolve();
    };
    for (const ip of ips) sock.send(PROBE, 9, ip, done);
  });
}

export interface PresenceIO {
  readArp(): Promise<string>;
  probe(ips: string[]): Promise<void>;
  hosts(): string[];
  now(): number;
}

const realIO: PresenceIO = { readArp: () => readFile("/proc/net/arp", "utf8"), probe, hosts: () => subnetHosts(), now: Date.now };

/** What a source saw: a device by MAC (with what it knows about it), or a person directly. */
export interface Sighting {
  mac?: string;
  person?: string;
  ip?: string;
  name?: string;
}

interface Router {
  name: string;
  cfg: RouterConfig;
  source: RouterSource;
  every: number;
  keepFor: number;
  last: Sighting[]; // the last list that came through
  lastOk?: number;
  error?: string;
}

/** A device on a router that is in nobody's `people` list. */
export interface NewDevice {
  router: string;
  mac: string;
  ip?: string;
  name?: string;
}

export class Presence {
  /** Told about each device a router shows that nobody listed in `people` owns, once (the first poll of a router is the baseline). */
  onNewDevice?: (d: NewDevice) => void;
  private strangers = new Set<string>(); // macs of such devices seen so far
  private baselined = new Set<string>(); // routers polled once
  private people: [string, string[]][];
  private seen = new Map<string, number>(); // mac -> last time a source saw it
  private ips = new Map<string, string>(); // mac -> last known IP
  private names = new Map<string, string>(); // mac -> name the router knows it by
  private via = new Map<string, string>(); // mac -> source that saw it last
  private personSeen = new Map<string, Map<string, { at: number; until: number }>>(); // person -> source -> direct sighting
  private noGrace = new Set<string>(); // people without devices whose source said they left: no start grace
  private started: number;
  private lastSweep = -Infinity;
  private failing = false;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private running = false;
  private awayAfter: number;
  private arp: boolean;
  private routers: Router[];

  constructor(
    private cfg: PresenceConfig,
    private io: PresenceIO = realIO,
    makeRouter: (cfg: RouterConfig) => RouterSource = (c) => createRouter(c),
  ) {
    this.people = Object.entries(cfg.people).map(([name, devs]) => [name, devs.map(deviceKey)]);
    this.awayAfter = parseDuration(cfg.awayAfter ?? "10m")!;
    this.started = io.now(); // everyone counts as home for awayAfter after start: no alerts on a restart
    // people without MACs (OwnTracks only) need no ARP
    this.arp = cfg.arp ?? (!cfg.routers && this.macs().length > 0);
    this.routers = Object.entries(cfg.routers ?? {}).map(([name, c]) => ({
      name,
      cfg: c,
      source: makeRouter(c),
      every: parseDuration(c.every ?? "30s")!,
      keepFor: parseDuration(c.keepFor ?? "5m")!,
      last: [],
    }));
  }

  private keys() {
    return this.people.flatMap(([, m]) => m);
  }

  /** The MAC entries only: ARP can't look up a hostname. */
  private macs() {
    return this.keys().filter(isMac);
  }

  private here(mac: string, now: number) {
    return now - (this.seen.get(mac) ?? this.started) < this.awayAfter;
  }

  /**
   * true while any of the person's devices was seen within awayAfter, or a source reported the person directly
   * (and that hasn't run out, unless that source called forget()). Nothing seen (a table
   * that can't be read, a dead router) means away: fail-safe for alarms.
   */
  isHome(person: string): boolean | undefined {
    const macs = this.people.find(([n]) => n === person)?.[1];
    if (!macs) return undefined;
    const now = this.io.now();
    const recent = (at: number) => now - at < this.awayAfter;
    if (macs.some((m) => recent(this.seen.get(m) ?? this.started))) return true;
    if (!macs.length && !this.noGrace.has(person) && recent(this.started)) return true; // no devices (OwnTracks only): the same grace after a start
    for (const s of this.personSeen.get(person)?.values() ?? []) if (now < s.until) return true;
    return false;
  }

  /**
   * A source saw these devices / people now. Unknown MACs and people are ignored. The extension point for new
   * sources: pollers like the routers call it every round, push sources whenever they hear something.
   * `keep`: a person sighting counts this long instead of awayAfter (a geofence that only speaks on changes).
   */
  report(source: string, sightings: Sighting[], now = this.io.now(), keep = this.awayAfter) {
    const wanted = new Set(this.keys());
    const people = new Set(this.people.map(([n]) => n));
    for (const s of sightings) {
      if (s.person !== undefined && people.has(s.person)) {
        let bySource = this.personSeen.get(s.person);
        if (!bySource) this.personSeen.set(s.person, (bySource = new Map()));
        bySource.set(source, { at: now, until: now + keep });
      }
      const keys: string[] = [];
      if (s.mac !== undefined) {
        try {
          keys.push(normMac(s.mac));
        } catch {
          // not a MAC
        }
      }
      if (s.name) keys.push(s.name.trim().toLowerCase()); // a hostname entry matches the router-reported name
      for (const key of keys) {
        if (!wanted.has(key)) continue;
        this.seen.set(key, now);
        this.via.set(key, source);
        if (s.ip && isMac(key)) this.ips.set(key, s.ip); // IPs feed the ARP probes: MACs only
        if (s.name) this.names.set(key, s.name);
      }
    }
  }

  /**
   * A source knows the person left (a geofence: outside the home zone): only that source's own report stops
   * counting. Other sources (Wi-Fi, routers, ARP) age out normally, so the person is away once the last of them
   * is older than awayAfter (a device still seen keeps them home). A person without devices has no other source, so
   * the grace after a start ends for them too. So "away" takes up to awayAfter.
   */
  forget(person: string, source: string, _now = this.io.now()) {
    this.personSeen.get(person)?.delete(source);
    if (this.people.some(([n, d]) => n === person && !d.length)) this.noGrace.add(person); // nobody else could have seen them
  }

  async scan() {
    const now = this.io.now();
    let missing = false;
    try {
      const table = parseArp(await this.io.readArp());
      const found: Sighting[] = [];
      for (const mac of this.macs()) {
        const ip = table.get(mac);
        if (!ip) missing = true;
        else found.push({ mac, ip });
      }
      this.report("arp", found, now);
      metrics.presenceScans.inc({ result: "ok" });
      if (this.failing) log.info("presence: ARP table readable again");
      this.failing = false;
    } catch (e) {
      metrics.presenceScans.inc({ result: "error" });
      if (!this.failing) log.warn(`presence: can't read the ARP table (needs Linux): ${(e as Error).message}`);
      this.failing = true;
      return; // no table, no point in probing
    }
    const targets = new Set(this.ips.values());
    if (missing && now - this.lastSweep >= SWEEP_EVERY) {
      for (const h of this.io.hosts()) targets.add(h);
      this.lastSweep = now;
    }
    await this.io.probe([...targets]).catch((e) => log.warn(`presence: probe failed: ${(e as Error).message}`));
  }

  /** One round of a router (by name). A failure keeps its last list for keepFor, then onFail decides. */
  async poll(name: string) {
    const r = this.routers.find((x) => x.name === name);
    if (!r) return;
    try {
      const list = await r.source.list();
      const now = this.io.now();
      if (r.error) log.info(`presence: router ${name} answers again`);
      r.error = undefined;
      r.last = list;
      r.lastOk = now;
      metrics.routerPolls.inc({ router: name, result: "ok" });
      this.report(name, list, now);
      this.noticeStrangers(name, list);
    } catch (e) {
      const now = this.io.now();
      const msg = (e as Error).name === "TimeoutError" ? "no answer (timeout)" : (e as Error).message;
      metrics.routerPolls.inc({ router: name, result: "error" });
      if (r.error !== msg) log.warn(`presence: router ${name}: ${msg}`);
      r.error = msg;
      if (now - (r.lastOk ?? this.started) < r.keepFor) this.report(name, r.last, now);
      else if (r.cfg.onFail === "home") this.report(name, this.keys().map((k) => (isMac(k) ? { mac: k } : { name: k })), now);
    }
  }

  private noticeStrangers(router: string, list: Sighting[]) {
    const mine = new Set(this.keys());
    const first = !this.baselined.has(router);
    this.baselined.add(router);
    for (const c of list) {
      let mac: string;
      try {
        mac = normMac(c.mac ?? "");
      } catch {
        continue; // not a MAC
      }
      if (mine.has(mac) || (c.name && mine.has(c.name.trim().toLowerCase())) || this.strangers.has(mac)) continue;
      this.strangers.add(mac);
      if (!first) this.onNewDevice?.({ router, mac, ...(c.ip && { ip: c.ip }), ...(c.name && { name: c.name }) });
    }
  }

  private loop(every: number, round: () => Promise<void>) {
    const run = async () => {
      this.timers.delete(t);
      await round();
      if (this.running) {
        t = setTimeout(run, every);
        this.timers.add(t);
      }
    };
    let t = setTimeout(run, 0);
    this.timers.add(t);
  }

  start() {
    this.running = true;
    if (this.arp) this.loop(parseDuration(this.cfg.every ?? "15s")!, () => this.scan());
    for (const r of this.routers) this.loop(r.every, () => this.poll(r.name));
  }

  stop() {
    this.running = false;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /** For /status. */
  status() {
    const now = this.io.now();
    return Object.fromEntries(
      this.people.map(([name, macs]) => [
        name,
        {
          home: this.isHome(name),
          devices: macs.map((mac) => {
            const id = isMac(mac) ? { mac } : { hostname: mac };
            const at = this.seen.get(mac);
            return { ...id, ip: this.ips.get(mac), name: this.names.get(mac), via: this.via.get(mac), lastSeen: at && new Date(at).toISOString(), here: this.here(mac, now) };
          }),
        },
      ]),
    );
  }

  /** For /status (routers) and the router_up gauge. */
  routerStatus() {
    return Object.fromEntries(
      this.routers.map((r) => [
        r.name,
        {
          type: r.cfg.type,
          ok: r.lastOk !== undefined && !r.error,
          ...(r.error && { error: r.error }),
          ...(r.lastOk !== undefined && { lastOk: new Date(r.lastOk).toISOString(), clients: r.last.length }),
        },
      ]),
    );
  }
}
