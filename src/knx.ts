// One long-lived KNXClient per configured interface (tunnel slots are scarce).

import { KNXClient, KNXClientEvents, dptlib } from "knxultimate";
import type { Config, InterfaceConfig } from "./config";
import type { ActionContext } from "./actions";
import type { KnxTelegram } from "./rules";
import { log } from "./log";
import { TelegramWaiters } from "./waiters";

interface Conn {
  cfg: InterfaceConfig;
  client: KNXClient;
  connected: boolean;
}

export class KnxHub implements ActionContext {
  private conns = new Map<string, Conn>();
  private waiters = new TelegramWaiters();
  readonly defaultInterface: string;

  constructor(
    private config: Config,
    private onTelegram: (t: KnxTelegram) => void,
  ) {
    this.defaultInterface = config.interfaces[0]!.name;
  }

  waitFor(match: (t: KnxTelegram) => boolean, timeoutMs: number) {
    return this.waiters.wait(match, timeoutMs);
  }

  start() {
    for (const cfg of this.config.interfaces) {
      const client = new KNXClient({
        hostProtocol: cfg.protocol ?? "TunnelUDP",
        ipAddr: cfg.host,
        ipPort: cfg.port ?? 3671,
        ...(cfg.physAddr && { physAddr: cfg.physAddr }), // passing undefined breaks the lib default
        autoReconnect: true,
        strictDatapoints: true, // throw on out-of-range values instead of sending garbage
        loglevel: (process.env.KNX_LOGLEVEL as any) ?? "error",
      });
      const conn: Conn = { cfg, client, connected: false };
      this.conns.set(cfg.name, conn);

      client.on(KNXClientEvents.error, (e) => log.error(`[${cfg.name}]`, e.name, e.message));
      client.on(KNXClientEvents.connected, () => {
        conn.connected = true;
        log.info(`[${cfg.name}] connected to ${cfg.host}:${cfg.port ?? 3671}`);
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
        this.waiters.notify(t);
        this.onTelegram(t);
      });

      log.info(`[${cfg.name}] connecting to ${cfg.host}:${cfg.port ?? 3671} (${cfg.protocol ?? "TunnelUDP"})`);
      client.Connect();
    }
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

  private conn(name?: string): Conn {
    const c = name ? this.conns.get(name) : this.conns.values().next().value;
    if (!c) throw new Error(`unknown interface "${name}"`);
    if (!c.connected) throw new Error(`interface "${c.cfg.name}" not connected`);
    return c;
  }

  async write(iface: string | undefined, ga: string, value: unknown, dpt?: string) {
    const c = this.conn(iface);
    const d = dpt ?? this.config.groupAddresses?.[ga]?.dpt;
    if (!d) throw new Error(`no DPT known for ${ga}`);
    log.info(`[${c.cfg.name}] write ${ga} = ${JSON.stringify(value)} (${d})`);
    await c.client.write(ga, value as any, d);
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
      port: c.cfg.port ?? 3671,
      connected: c.connected,
    }));
  }

  async stop() {
    await Promise.allSettled([...this.conns.values()].map((c) => c.client.Disconnect()));
  }
}
