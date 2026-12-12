// OpenWrt (and access points running it) over ubus JSON-RPC at /ubus (uhttpd-mod-ubus, installed with LuCI):
// `session login` -> ubus_rpc_session, then `iwinfo devices` and `iwinfo assoclist` per radio: the Wi-Fi clients
// associated right now. `luci-rpc getHostHints` adds names and IPs (optional: missing rights only lose the names).
// Wired devices aren't "associated": `luci-rpc getDHCPLeases` adds the clients with a DHCP lease (only with `leases: true`).
// A lease outlives the device by up to the lease time (often 12 h), so it is a weaker sign than a Wi-Fi association.
// Sessions expire (300 s idle): access denied logs in again.

import type { RouterConfig } from "../core/config";
import { baseUrl, httpError, json, type HttpIO, type RouterClient, type RouterSource } from "./routers";

const NO_SESSION = "00000000000000000000000000000000";

class UbusError extends Error {
  constructor(
    message: string,
    readonly denied: boolean,
  ) {
    super(message);
  }
}

/** assoclist results of all radios + host hints -> clients. */
export function parseAssoc(lists: any[], hints: any = {}): RouterClient[] {
  const out = new Map<string, RouterClient>();
  for (const l of lists)
    for (const s of Array.isArray(l?.results) ? l.results : []) {
      if (typeof s?.mac !== "string") continue;
      const h = hints?.[s.mac.toUpperCase()] ?? hints?.[s.mac.toLowerCase()];
      out.set(s.mac.toLowerCase(), { mac: s.mac, ip: Array.isArray(h?.ipaddrs) ? h.ipaddrs[0] : undefined, name: typeof h?.name === "string" ? h.name : undefined });
    }
  return [...out.values()];
}

/** getDHCPLeases result -> clients with a lease (expires = seconds left; 0 = over, -1 = static). IPv6 leases left out. */
export function parseLeases(res: any): RouterClient[] {
  const out: RouterClient[] = [];
  for (const l of Array.isArray(res?.dhcp_leases) ? res.dhcp_leases : []) {
    if (typeof l?.macaddr !== "string" || l.expires === 0) continue;
    out.push({ mac: l.macaddr, ip: typeof l.ipaddr === "string" ? l.ipaddr : undefined, name: typeof l.hostname === "string" && l.hostname !== "*" ? l.hostname : undefined });
  }
  return out;
}

export function openwrt(cfg: RouterConfig, io: HttpIO): RouterSource {
  const url = `${baseUrl(cfg.host, "https")}/ubus`;
  let sid: string | undefined;
  let id = 0;

  /** ubus call: the data of a [0, data] result; code 6 (permission denied) and -32002 (bad session) are `denied`. */
  async function call(session: string, object: string, method: string, args: object = {}): Promise<any> {
    const res = await io.request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "call", params: [session, object, method, args] }),
    });
    if (res.status !== 200) throw httpError(res, `openwrt ${object} ${method}`);
    const body = json(res, `openwrt ${object} ${method}`);
    if (body?.error) throw new UbusError(`openwrt ${object} ${method}: ${body.error.message} (${body.error.code})`, body.error.code === -32002);
    const [code, data] = Array.isArray(body?.result) ? body.result : [-1];
    if (code !== 0) throw new UbusError(`openwrt ${object} ${method}: ubus status ${code}${code === 6 ? " (permission denied)" : ""}`, code === 6);
    return data ?? {};
  }

  async function login() {
    const r = await call(NO_SESSION, "session", "login", { username: cfg.user ?? "root", password: cfg.password ?? "" }).catch((e) => {
      throw e instanceof UbusError && e.denied ? new Error("openwrt login: wrong user or password") : e;
    });
    if (typeof r?.ubus_rpc_session !== "string") throw new Error("openwrt login: no session");
    sid = r.ubus_rpc_session;
  }

  async function read(): Promise<RouterClient[]> {
    const devices: string[] = (await call(sid!, "iwinfo", "devices")).devices ?? [];
    const lists = await Promise.all(devices.map((d) => call(sid!, "iwinfo", "assoclist", { device: d })));
    const hints = await call(sid!, "luci-rpc", "getHostHints").catch(() => ({})); // names only
    const wifi = parseAssoc(lists, hints);
    if (cfg.leases !== true) return wifi;
    const leases = parseLeases(await call(sid!, "luci-rpc", "getDHCPLeases").catch(() => ({}))); // optional: no rights = Wi-Fi only
    const known = new Set(wifi.map((c) => c.mac.toLowerCase()));
    return [...wifi, ...leases.filter((c) => !known.has(c.mac.toLowerCase()))];
  }

  return {
    async list() {
      for (let attempt = 0; ; attempt++) {
        if (!sid) await login();
        try {
          return await read();
        } catch (e) {
          if (!(e instanceof UbusError && e.denied) || attempt) throw e;
          sid = undefined; // expired session
        }
      }
    },
  };
}
