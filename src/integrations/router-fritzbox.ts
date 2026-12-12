// AVM FRITZ!Box over TR-064 (SOAP, HTTP Digest): service Hosts:1 at /upnp/control/hosts.
// X_AVM-DE_GetHostListPath returns a path to an XML list of all known hosts (one request, `Active` = connected now);
// older boxes without it are read entry by entry (GetHostNumberOfEntries + GetGenericHostEntry).
// Port 49000 (http) by default; https on 49443 with host: "https://192.168.178.1:49443".

import type { RouterConfig } from "../core/config";
import { digestAuth } from "./onvif";
import { baseUrl, httpError, type HttpIO, type HttpResponse, type RouterClient, type RouterSource } from "./routers";

const SERVICE = "urn:dslforum-org:service:Hosts:1";
const CONTROL = "/upnp/control/hosts";

const unescape = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** Text of the first <tag> in xml (namespace prefixes ignored), unescaped. */
export function xmlTag(xml: string, tag: string): string | undefined {
  const m = xml.match(new RegExp(`<(?:\\w+:)?${tag.replace(/[-.]/g, "\\$&")}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${tag.replace(/[-.]/g, "\\$&")}>`));
  return m ? unescape(m[1]!.trim()) : undefined;
}

export function soapEnvelope(action: string, args: Record<string, string | number> = {}): string {
  const inner = Object.entries(args)
    .map(([k, v]) => `<${k}>${v}</${k}>`)
    .join("");
  return (
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
    `<s:Body><u:${action} xmlns:u="${SERVICE}">${inner}</u:${action}></s:Body></s:Envelope>`
  );
}

/** The host list XML (devicehostlist.lua): the active entries with a MAC. */
export function parseHostList(xml: string): RouterClient[] {
  const out: RouterClient[] = [];
  for (const m of xml.matchAll(/<Item>([\s\S]*?)<\/Item>/g)) {
    const item = m[1]!;
    const mac = xmlTag(item, "MACAddress");
    if (!mac || xmlTag(item, "Active") !== "1") continue;
    out.push({ mac, ip: xmlTag(item, "IPAddress") || undefined, name: xmlTag(item, "HostName") || undefined });
  }
  return out;
}

export function fritzbox(cfg: RouterConfig, io: HttpIO): RouterSource {
  const base = baseUrl(cfg.host, "http", 49000);
  let challenge: string | undefined; // last Digest challenge, reused until the box sends a new one
  let legacy = false; // no X_AVM-DE_GetHostListPath (old firmware): entry by entry

  async function soap(action: string, args: Record<string, string | number> = {}): Promise<string> {
    const send = (ch?: string) => {
      const headers: Record<string, string> = { "content-type": 'text/xml; charset="utf-8"', soapaction: `"${SERVICE}#${action}"` };
      const auth = ch ? digestAuth(ch, cfg.user ?? "", cfg.password ?? "", "POST", CONTROL) : undefined;
      if (auth) headers.authorization = auth;
      return io.request(base + CONTROL, { method: "POST", headers, body: soapEnvelope(action, args) });
    };
    let res: HttpResponse = await send(challenge);
    if (res.status === 401 && res.header("www-authenticate")) {
      challenge = res.header("www-authenticate");
      res = await send(challenge);
    }
    if (res.status === 200) return res.text;
    const code = xmlTag(res.text, "errorCode");
    if (code) {
      const e = new Error(`fritzbox ${action}: UPnP error ${code} ${xmlTag(res.text, "errorDescription") ?? ""}`.trim());
      (e as Error & { upnp?: string }).upnp = code;
      throw e;
    }
    throw httpError(res, `fritzbox ${action}`);
  }

  async function entries(): Promise<RouterClient[]> {
    const n = Number(xmlTag(await soap("GetHostNumberOfEntries"), "NewHostNumberOfEntries"));
    if (!Number.isInteger(n) || n < 0) throw new Error("fritzbox: GetHostNumberOfEntries gave no number");
    const out: RouterClient[] = [];
    for (let i = 0; i < n; i++) {
      const x = await soap("GetGenericHostEntry", { NewIndex: i });
      const mac = xmlTag(x, "NewMACAddress");
      if (mac && xmlTag(x, "NewActive") === "1") out.push({ mac, ip: xmlTag(x, "NewIPAddress") || undefined, name: xmlTag(x, "NewHostName") || undefined });
    }
    return out;
  }

  return {
    async list() {
      if (legacy) return entries();
      let path: string | undefined;
      try {
        path = xmlTag(await soap("X_AVM-DE_GetHostListPath"), "NewX_AVM-DE_HostListPath");
      } catch (e) {
        if ((e as { upnp?: string }).upnp !== "401") throw e; // 401 = Invalid Action: firmware without it
        legacy = true;
        return entries();
      }
      if (!path) throw new Error("fritzbox: X_AVM-DE_GetHostListPath returned no path");
      // the path carries a session id: no further login
      const res = await io.request(base + (path.startsWith("/") ? path : `/${path}`));
      if (res.status !== 200) throw httpError(res, "fritzbox host list");
      return parseHostList(res.text);
    },
  };
}
