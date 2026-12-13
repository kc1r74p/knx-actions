// Presence from routers and access points: the router knows which devices are connected right now. Each brand is
// one small adapter (router-*.ts) behind `RouterSource`; `Presence` polls them and matches the MACs it gets.
// All local APIs, all through the injectable `HttpIO` (tests run against fake devices). Self-signed HTTPS
// certificates are accepted, like the Hue bridge: these are LAN devices addressed by IP.

import type { RouterConfig } from "../core/config";
import { fritzbox } from "./router-fritzbox";
import { glinet } from "./router-glinet";
import { unifi } from "./router-unifi";
import { openwrt } from "./router-openwrt";
import { opnsense, pfsense } from "./router-pfsense";

/** A device the router reports as connected. */
export interface RouterClient {
  mac: string; // any notation; Presence normalizes it
  ip?: string;
  name?: string;
}

/** One router (or access point / firewall): the devices connected right now. Throws when it can't tell. */
export interface RouterSource {
  list(): Promise<RouterClient[]>;
}

export interface HttpResponse {
  status: number;
  text: string;
  header(name: string): string | undefined;
  cookies: string[]; // Set-Cookie values
}

export interface HttpRequest {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface HttpIO {
  request(url: string, init?: HttpRequest): Promise<HttpResponse>;
}

export const httpIO: HttpIO = {
  async request(url, init = {}) {
    const res = await fetch(url, {
      method: init.method ?? "GET",
      headers: init.headers,
      body: init.body,
      signal: AbortSignal.timeout(init.timeoutMs ?? 10_000),
      redirect: "manual",
      tls: { rejectUnauthorized: false }, // routers use self-signed certificates
    });
    return { status: res.status, text: await res.text(), header: (n) => res.headers.get(n) ?? undefined, cookies: res.headers.getSetCookie() };
  },
};

/** Base URL: `host` as given when it has a scheme (http://192.168.1.1:8080), else `<scheme>://host[:port]`. */
export function baseUrl(host: string, scheme: "http" | "https", port?: number): string {
  if (/^https?:\/\//i.test(host)) return host.replace(/\/+$/, "");
  const h = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host; // bare IPv6
  return `${scheme}://${h}${port ? `:${port}` : ""}`;
}

/** Parse a JSON reply; a clear error instead of a SyntaxError when the device sent HTML (wrong port, login page). */
export function json(res: HttpResponse, what: string): any {
  try {
    return JSON.parse(res.text);
  } catch {
    throw new Error(`${what}: HTTP ${res.status}, not JSON (wrong host or port?)`);
  }
}

export function httpError(res: HttpResponse, what: string): Error {
  const hint = res.status === 401 || res.status === 403 ? " (wrong credentials or missing rights?)" : res.status === 404 ? " (API not available on this device?)" : "";
  return new Error(`${what}: HTTP ${res.status}${hint}`);
}

/** The adapter for a configured router. */
export function createRouter(cfg: RouterConfig, io: HttpIO = httpIO): RouterSource {
  switch (cfg.type) {
    case "fritzbox":
      return fritzbox(cfg, io);
    case "glinet":
      return glinet(cfg, io);
    case "unifi":
      return unifi(cfg, io);
    case "openwrt":
      return openwrt(cfg, io);
    case "pfsense":
      return pfsense(cfg, io);
    case "opnsense":
      return opnsense(cfg, io);
  }
}
