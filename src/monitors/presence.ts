// Presence from the kernel's ARP table: a device on the LAN has to answer ARP, so sending it a packet
// and then reading /proc/net/arp tells whether it is here. No router API needed. Linux + host networking.
//
// Each scan: read the table (it reflects the probes of the previous scan), then probe again: the last
// known IP of every configured device, plus the whole local subnet now and then to find devices whose
// IP is unknown or changed. Probing also turns stale entries into failed ones when a device left.

import { createSocket } from "node:dgram";
import { readFile } from "node:fs/promises";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { parseDuration, type PresenceConfig } from "../core/config";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

const SWEEP_EVERY = 5 * 60_000; // subnet sweep, only while some device isn't in the table
const PROBE = Buffer.from([0]);

/** "AA-BB-CC-DD-EE-FF" / "aabbccddeeff" -> "aa:bb:cc:dd:ee:ff" */
export const normMac = (m: string) =>
  m.trim().toLowerCase().replace(/[:-]/g, "").match(/../g)!.join(":");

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

export class Presence {
  private people: [string, string[]][];
  private seen = new Map<string, number>(); // mac -> last time it was in the table
  private ips = new Map<string, string>(); // mac -> last known IP
  private started: number;
  private lastSweep = -Infinity;
  private failing = false;
  private timer?: ReturnType<typeof setTimeout>;
  private awayAfter: number;

  constructor(
    private cfg: PresenceConfig,
    private io: PresenceIO = realIO,
  ) {
    this.people = Object.entries(cfg.people).map(([name, macs]) => [name, macs.map(normMac)]);
    this.awayAfter = parseDuration(cfg.awayAfter ?? "10m")!;
    this.started = io.now(); // everyone counts as home for awayAfter after start: no alerts on a restart
  }

  private macs() {
    return this.people.flatMap(([, m]) => m);
  }

  private here(mac: string, now: number) {
    return now - (this.seen.get(mac) ?? this.started) < this.awayAfter;
  }

  /** true while any of the person's devices was seen within awayAfter. A table that can't be read means away (fail-safe for alarms). */
  isHome(person: string): boolean | undefined {
    const macs = this.people.find(([n]) => n === person)?.[1];
    if (!macs) return undefined;
    const now = this.io.now();
    return macs.some((m) => this.here(m, now));
  }

  async scan() {
    const now = this.io.now();
    let missing = false;
    try {
      const table = parseArp(await this.io.readArp());
      for (const mac of this.macs()) {
        const ip = table.get(mac);
        if (!ip) missing = true;
        else this.seen.set(mac, now), this.ips.set(mac, ip);
      }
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

  start() {
    const every = parseDuration(this.cfg.every ?? "15s")!;
    const loop = async () => {
      await this.scan();
      if (this.timer !== undefined) this.timer = setTimeout(loop, every);
    };
    this.timer = setTimeout(loop, 0);
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = undefined;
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
            const at = this.seen.get(mac);
            return { mac, ip: this.ips.get(mac), lastSeen: at && new Date(at).toISOString(), here: this.here(mac, now) };
          }),
        },
      ]),
    );
  }
}
