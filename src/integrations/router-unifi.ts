// Ubiquiti UniFi Network. With `apiKey`: the official local Integration API (X-API-KEY,
// /proxy/network/integration/v1/sites/{siteId}/clients, connected clients only, paged by offset/limit; the site
// UUID is looked up by its internal reference ("default") or name). With user/password instead: the older API used by
// the web UI: UniFi OS consoles log in at /api/auth/login and serve /proxy/network/api/s/<site>/stat/sta,
// self-hosted controllers (host: "https://192.168.1.2:8443") at /api/login and /api/s/<site>/stat/sta.

import type { RouterConfig } from "../core/config";
import { baseUrl, httpError, json, type HttpIO, type RouterClient, type RouterSource } from "./routers";

const PAGE = 200; // the API's maximum

/** A page of Integration API clients -> connected clients with a MAC (VPN clients have none). */
export function parseUnifiClients(page: any): RouterClient[] {
  const data: any[] = Array.isArray(page?.data) ? page.data : [];
  return data
    .filter((c) => typeof c?.macAddress === "string")
    .map((c) => ({ mac: c.macAddress, ip: typeof c.ipAddress === "string" ? c.ipAddress : undefined, name: typeof c.name === "string" && c.name ? c.name : undefined }));
}

/** stat/sta of the older API -> connected stations. */
export function parseUnifiStations(body: any): RouterClient[] {
  const data: any[] = Array.isArray(body?.data) ? body.data : [];
  return data
    .filter((c) => typeof c?.mac === "string")
    .map((c) => ({ mac: c.mac, ip: typeof c.ip === "string" ? c.ip : undefined, name: (c.name || c.hostname || undefined) as string | undefined }));
}

export function unifi(cfg: RouterConfig, io: HttpIO): RouterSource {
  const base = baseUrl(cfg.host, "https");
  const site = cfg.site ?? "default";
  return cfg.apiKey ? integration(base, site, cfg.apiKey, io) : legacy(base, site, cfg, io);
}

function integration(base: string, site: string, key: string, io: HttpIO): RouterSource {
  const headers = { "x-api-key": key, accept: "application/json" };
  // UniFi OS consoles: /proxy/network/integration; a self-hosted Network application: /integration
  let prefixes = ["/proxy/network/integration/v1", "/integration/v1"];
  let siteId: string | undefined;

  const get = async (path: string, what: string) => {
    for (const p of prefixes) {
      const res = await io.request(base + p + path, { headers });
      if (res.status === 404 && prefixes.length > 1) continue;
      if (res.status !== 200) throw httpError(res, what);
      prefixes = [p]; // found: stay with it
      return json(res, what);
    }
    throw new Error(`${what}: no Integration API on this device (UniFi Network 9.0 or newer needed)`);
  };

  return {
    async list() {
      if (!siteId) {
        const sites = await get(`/sites?limit=${PAGE}`, "unifi sites");
        const want = site.toLowerCase();
        const s = (sites?.data ?? []).find((x: any) => [x?.internalReference, x?.name, x?.id].some((v) => typeof v === "string" && v.toLowerCase() === want));
        if (!s) throw new Error(`unifi: no site "${site}" (sites: ${(sites?.data ?? []).map((x: any) => x?.internalReference).join(", ")})`);
        siteId = s.id as string;
      }
      const out: RouterClient[] = [];
      for (let offset = 0; ; ) {
        const page = await get(`/sites/${siteId}/clients?offset=${offset}&limit=${PAGE}`, "unifi clients");
        out.push(...parseUnifiClients(page));
        const count = Number(page?.count ?? page?.data?.length ?? 0);
        offset += count;
        if (!count || offset >= Number(page?.totalCount ?? 0)) return out;
      }
    },
  };
}

function legacy(base: string, site: string, cfg: RouterConfig, io: HttpIO): RouterSource {
  let unifiOs: boolean | undefined; // undefined until the first login tells
  let cookie: string | undefined;

  async function login() {
    const body = JSON.stringify({ username: cfg.user, password: cfg.password ?? "" });
    const post = (path: string) => io.request(base + path, { method: "POST", headers: { "content-type": "application/json" }, body });
    let res = await post(unifiOs === false ? "/api/login" : "/api/auth/login");
    if (unifiOs === undefined) {
      unifiOs = res.status !== 404;
      if (!unifiOs) res = await post("/api/login");
    }
    if (res.status !== 200) throw httpError(res, "unifi login");
    cookie = res.cookies.map((c) => c.split(";")[0]).join("; ");
    if (!cookie) throw new Error("unifi login: no session cookie");
  }

  return {
    async list() {
      for (let attempt = 0; ; attempt++) {
        if (!cookie) await login();
        const res = await io.request(`${base}${unifiOs ? "/proxy/network" : ""}/api/s/${encodeURIComponent(site)}/stat/sta`, { headers: { cookie: cookie!, accept: "application/json" } });
        if (res.status === 401 && !attempt) {
          cookie = undefined; // session expired
          continue;
        }
        if (res.status !== 200) throw httpError(res, "unifi stat/sta");
        return parseUnifiStations(json(res, "unifi stat/sta"));
      }
    },
  };
}
