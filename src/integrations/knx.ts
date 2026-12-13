// One long-lived KNXClient per configured interface (tunnel slots are scarce).

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { KNXClient, KNXClientEvents, dptlib, type KNXClientOptions, type SecureConfig } from "knxultimate";
import type { Config, InterfaceConfig } from "../core/config";
import type { KnxTelegram } from "../core/events";
import { log } from "../core/log";
import { TelegramWaiters } from "./waiters";
import { metrics } from "../core/metrics";

interface Conn {
  cfg: InterfaceConfig;
  client?: KNXClient; // undefined until the host resolved
  resolved?: string; // IP the host resolved to
  connected: boolean;
}

const DNS_RETRY_MS = 30_000;
const READ_GAP_MS = 100; // between the reads at connect, so a slow gateway isn't flooded

/** IP literal -> as is; hostname -> first IPv4 address (KNXnet/IP is IPv4 only). */
export async function resolveHost(host: string): Promise<string> {
  if (isIP(host) === 4) return host;
  const { address } = await lookup(host, { family: 4 });
  return address;
}

/** Map our interface config to knxultimate options. Pure, so it's unit-testable. */
export function clientOptions(cfg: InterfaceConfig, ip: string): KNXClientOptions {
  const s = cfg.secure;
  // passing undefined breaks the lib defaults, so only set what is configured
  const secureTunnelConfig: SecureConfig | undefined = s && {
    ...(s.keyring && { knxkeys_file_path: s.keyring }),
    ...(s.keyringPassword && { knxkeys_password: s.keyringPassword }),
    ...(s.tunnelAddress && { tunnelInterfaceIndividualAddress: s.tunnelAddress }),
    ...(s.tunnelUserId !== undefined && { tunnelUserId: s.tunnelUserId }),
    ...(s.tunnelPassword && { tunnelUserPassword: s.tunnelPassword }),
    ...(s.deviceAuthenticationPassword && { deviceAuthenticationPassword: s.deviceAuthenticationPassword }),
    ...(s.requireDeviceAuthentication !== undefined && { requireDeviceAuthentication: s.requireDeviceAuthentication }),
    ...(s.strictSecurity !== undefined && { strictSecurity: s.strictSecurity }),
    ...(s.groupKeys && { groupKeys: s.groupKeys }),
  };
  return {
    hostProtocol: cfg.protocol ?? "TunnelUDP",
    ipAddr: ip, // knxultimate needs an IP literal, hostnames break it
    ipPort: cfg.port ?? 3671,
    ...(cfg.physAddr && { physAddr: cfg.physAddr }),
    ...(cfg.localAddress && { localIPAddress: cfg.localAddress }),
    ...(secureTunnelConfig && { isSecureKNXEnabled: true, secureTunnelConfig }),
    autoReconnect: true,
    strictDatapoints: true, // throw on out-of-range values instead of sending garbage
    loglevel: (process.env.KNX_LOGLEVEL as any) ?? "error",
  };
}

export class KnxHub {
  private conns = new Map<string, Conn>();
  private waiters = new TelegramWaiters();
  private stopped = false;
  /** "interface ga" -> last known value (bus writes/responses and our own writes). */
  private values = new Map<string, { value: unknown; at: number }>();
  readonly defaultInterface: string;

  constructor(
    private config: Config,
    private onTelegram: (t: KnxTelegram) => void,
    /** GAs to read after each (re)connect, per interface: fills the state for if.state conditions. */
    private readOnConnect: Record<string, string[]> = {},
  ) {
    this.defaultInterface = config.knxInterfaces[0]?.name ?? ""; // "" = no KNX configured
  }

  /** Last known value of a GA, or undefined. */
  state(iface: string, ga: string): unknown {
    return this.values.get(`${iface} ${ga}`)?.value;
  }

  /** Last known value of a GA with the time it was seen (epoch ms), or undefined. */
  stateAt(iface: string, ga: string): { value: unknown; at: number } | undefined {
    return this.values.get(`${iface} ${ga}`);
  }

  /** Known values of the GAs read at connect (the ones conditions use), for /status. */
  states() {
    const out: Record<string, { value: unknown; ageSeconds: number }> = {};
    for (const [iface, gas] of Object.entries(this.readOnConnect))
      for (const ga of gas) {
        const v = this.values.get(`${iface} ${ga}`);
        if (v) out[`${iface} ${ga}`] = { value: v.value, ageSeconds: Math.round((Date.now() - v.at) / 1000) };
      }
    return out;
  }

  /** Called with every new value of a GA (bus writes/responses and our own writes): the history store records it. */
  onValue?: (iface: string, ga: string, value: unknown) => void;

  private remember(iface: string, ga: string, value: unknown) {
    const at = Date.now();
    this.values.set(`${iface} ${ga}`, { value, at });
    this.onValue?.(iface, ga, value);
  }

  private async readAll(conn: Conn, gas = this.readOnConnect[conn.cfg.name] ?? []) {
    for (const ga of gas) {
      if (!conn.connected || this.stopped) return;
      try {
        await conn.client!.read(ga);
      } catch (e) {
        log.warn(`[${conn.cfg.name}] read ${ga} at connect failed: ${(e as Error).message}`);
      }
      await Bun.sleep(READ_GAP_MS);
    }
  }

  /** Config reload: new group addresses (DPTs) apply at once; GAs newly listed in readOnConnect that have no value yet are read now. */
  reconfigure(config: Config, readOnConnect: Record<string, string[]>) {
    this.config = config;
    this.readOnConnect = readOnConnect;
    for (const conn of this.conns.values()) {
      if (!conn.connected) continue; // read at the next connect anyway
      const missing = (readOnConnect[conn.cfg.name] ?? []).filter((ga) => !this.values.has(`${conn.cfg.name} ${ga}`));
      if (missing.length) void this.readAll(conn, missing);
    }
  }

  waitFor(match: (t: KnxTelegram) => boolean, timeoutMs: number) {
    return this.waiters.wait(match, timeoutMs);
  }

  start() {
    for (const cfg of this.config.knxInterfaces) {
      const conn: Conn = { cfg, connected: false };
      this.conns.set(cfg.name, conn);
      void this.connect(conn);
    }
  }

  /** Resolve the host (retrying while DNS fails), then create the long-lived client. */
  private async connect(conn: Conn) {
    const { cfg } = conn;
    const port = cfg.port ?? 3671;
    while (!this.stopped) {
      try {
        conn.resolved = await resolveHost(cfg.host);
        break;
      } catch (e) {
        log.error(`[${cfg.name}] cannot resolve "${cfg.host}": ${(e as Error).message}; retrying in ${DNS_RETRY_MS / 1000}s`);
        await Bun.sleep(DNS_RETRY_MS);
      }
    }
    if (this.stopped) return;

    const via = conn.resolved !== cfg.host ? `${cfg.host} (${conn.resolved})` : cfg.host;
    const client = new KNXClient(clientOptions(cfg, conn.resolved!));
    conn.client = client;

    client.on(KNXClientEvents.error, (e) => log.error(`[${cfg.name}]`, e.name, e.message));
    client.on(KNXClientEvents.connected, () => {
      conn.connected = true;
      log.info(`[${cfg.name}] connected to ${via}:${port}`);
      void this.readAll(conn);
    });
    client.on(KNXClientEvents.disconnected, (reason) => {
      conn.connected = false;
      log.warn(`[${cfg.name}] disconnected: ${reason}`);
    });
    client.on(KNXClientEvents.indication, (packet, echoed) => {
      if (echoed) return; // our own telegrams — ignoring them prevents feedback loops
      const cemi = packet.cEMIMessage;
      const npdu = cemi.npdu;
      const ga = cemi.dstAddress.toString();
      const event = npdu.isGroupRead ? "read" : npdu.isGroupResponse ? "response" : npdu.isGroupWrite ? "write" : null;
      if (!event) return;
      const t: KnxTelegram = {
        interface: cfg.name,
        ga,
        src: cemi.srcAddress.toString(),
        event,
        value: event === "read" ? null : this.decode(ga, npdu.dataValue),
      };
      log.info(`[${cfg.name}] ${t.src} -> ${ga} ${event} ${JSON.stringify(t.value)}`);
      metrics.telegrams.inc({ interface: cfg.name, event });
      if (event !== "read") this.remember(cfg.name, ga, t.value);
      this.waiters.notify(t);
      this.onTelegram(t);
    });

    log.info(
      `[${cfg.name}] connecting to ${via}:${port} (${cfg.protocol ?? "TunnelUDP"}` +
        (cfg.secure ? ", KNX Secure" : "") +
        (cfg.localAddress ? `, from ${cfg.localAddress}` : "") + ")",
    );
    client.Connect();
  }

  private decode(ga: string, buf: Buffer): unknown {
    const dpt = this.config.groupAddresses?.[ga]?.dpt;
    if (!dpt) return buf.toString("hex"); // unknown DPT: hand rules the raw hex
    try {
      return dptlib.fromBuffer(buf, dptlib.resolve(dpt));
    } catch {
      return buf.toString("hex");
    }
  }

  private conn(name?: string): Conn & { client: KNXClient } {
    if (!this.config.knxInterfaces.length) throw new Error('no KNX interface configured (top-level "knxInterfaces")');
    const c = name ? this.conns.get(name) : this.conns.values().next().value;
    if (!c) throw new Error(`unknown interface "${name}"`);
    if (!c.connected || !c.client) throw new Error(`interface "${c.cfg.name}" not connected`);
    return c as Conn & { client: KNXClient };
  }

  async write(iface: string | undefined, ga: string, value: unknown, dpt?: string) {
    const c = this.conn(iface);
    const d = dpt ?? this.config.groupAddresses?.[ga]?.dpt;
    if (!d) throw new Error(`no DPT known for ${ga}`);
    log.info(`[${c.cfg.name}] write ${ga} = ${JSON.stringify(value)} (${d})`);
    await c.client.write(ga, value as any, d);
    this.remember(c.cfg.name, ga, value); // our echo is ignored, so record what we sent
  }

  async read(iface: string | undefined, ga: string) {
    const c = this.conn(iface);
    log.info(`[${c.cfg.name}] read ${ga}`);
    await c.client.read(ga);
  }

  status() {
    return [...this.conns.values()].map((c) => ({
      name: c.cfg.name,
      host: c.cfg.host,
      secure: !!c.cfg.secure,
      ...(c.resolved && c.resolved !== c.cfg.host && { resolved: c.resolved }),
      port: c.cfg.port ?? 3671,
      connected: c.connected,
    }));
  }

  async stop() {
    this.stopped = true;
    await Promise.allSettled([...this.conns.values()].map((c) => c.client?.Disconnect()));
  }
}
