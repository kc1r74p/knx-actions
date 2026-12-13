// Firewalls that see the LAN through their ARP table.
// pfSense has no REST API of its own: the pfREST package (pfSense-pkg-RESTAPI, /api/v2) with an API key
// (X-API-Key) serves GET /api/v2/diagnostics/arp_table. OPNsense's built-in API (key + secret as Basic auth)
// serves GET /api/diagnostics/interface/get_arp (getArp before 25.7). ARP entries outlive a device that left by up
// to their expiry (pfSense: 20 minutes by default), so leaving shows up later than with an access point.

import type { RouterConfig } from "../core/config";
import { baseUrl, httpError, json, type HttpIO, type RouterClient, type RouterSource } from "./routers";

const isMac = (m: unknown): m is string => typeof m === "string" && /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(m);

/** pfREST arp_table: live entries (not permanent: those are the firewall's own interfaces; no "expired"). */
export function parsePfsenseArp(body: any): RouterClient[] {
  const data: any[] = Array.isArray(body?.data) ? body.data : [];
  return data
    .filter((e) => isMac(e?.mac_address) && e.permanent !== true && !/expired/i.test(String(e.expires ?? "")))
    .map((e) => ({ mac: e.mac_address, ip: e.ip_address || undefined, name: e.hostname && e.hostname !== "?" ? e.hostname : undefined }));
}

/** OPNsense get_arp: a plain array; expired and permanent entries left out. */
export function parseOpnsenseArp(body: any): RouterClient[] {
  const data: any[] = Array.isArray(body) ? body : Array.isArray(body?.rows) ? body.rows : [];
  return data
    .filter((e) => isMac(e?.mac) && e.expired !== true && e.permanent !== true)
    .map((e) => ({ mac: e.mac, ip: e.ip || undefined, name: e.hostname || undefined }));
}

export function pfsense(cfg: RouterConfig, io: HttpIO): RouterSource {
  const url = `${baseUrl(cfg.host, "https")}/api/v2/diagnostics/arp_table?limit=0`;
  return {
    async list() {
      const res = await io.request(url, { headers: { "x-api-key": cfg.apiKey ?? "", accept: "application/json" } });
      if (res.status !== 200) throw httpError(res, "pfsense arp_table");
      return parsePfsenseArp(json(res, "pfsense arp_table"));
    },
  };
}

export function opnsense(cfg: RouterConfig, io: HttpIO): RouterSource {
  const base = `${baseUrl(cfg.host, "https")}/api/diagnostics/interface/`;
  const headers = { authorization: `Basic ${Buffer.from(`${cfg.apiKey ?? ""}:${cfg.apiSecret ?? ""}`).toString("base64")}`, accept: "application/json" };
  let paths = ["get_arp", "getArp"]; // 25.7 renamed it; the old name for older versions
  return {
    async list() {
      for (const p of paths) {
        const res = await io.request(base + p, { headers, timeoutMs: 20_000 }); // a big table takes a while
        if ((res.status === 404 || res.status === 403) && paths.length > 1 && p === paths[0]) continue;
        if (res.status !== 200) throw httpError(res, "opnsense get_arp");
        paths = [p];
        return parseOpnsenseArp(json(res, "opnsense get_arp"));
      }
      throw new Error("opnsense get_arp: unreachable");
    },
  };
}
