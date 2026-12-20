// Sonos over UPnP (port 1400, SOAP over HTTP): play an announcement clip and put the speaker back as it was.
// Hand-written, like the Wake-on-LAN and WLED clients: no dependency. A Sonos has fixed control URLs; other
// UPnP/DLNA renderers (`upnp` speakers) tell theirs in the device description (`upnpCaller()`).

import { log } from "../core/log";

export type SonosService = "AVTransport" | "RenderingControl";

/** One SOAP call: resolves with the leaf values of the reply (CurrentURI, CurrentVolume, ...), throws on a fault. */
export type SonosCall = (service: SonosService, action: string, args?: Record<string, string | number>) => Promise<Record<string, string>>;

const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const xmlUnescape = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** "192.168.1.60", "192.168.1.60:1400" or "http://host:port" -> base URL (port 1400 unless given). */
export function sonosBase(host: string): string {
  const h = host.trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(h)) return h;
  return `http://${/:\d+$/.test(h) ? h : `${h}:1400`}`;
}

/** The SOAP envelope for one action. Argument values are escaped. */
export function soapEnvelope(service: SonosService, action: string, args: Record<string, string | number> = {}, urn = `urn:schemas-upnp-org:service:${service}:1`): string {
  const body = Object.entries(args)
    .map(([k, v]) => `<${k}>${xmlEscape(String(v))}</${k}>`)
    .join("");
  return `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${urn}">${body}</u:${action}></s:Body></s:Envelope>`;
}

/** Leaf elements of a SOAP reply as name -> text (entities decoded: metadata comes back as escaped XML). */
export function soapValues(xml: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of xml.matchAll(/<(\w+)>([^<]*)<\/\1>/g)) out[m[1]!] = xmlUnescape(m[2]!);
  return out;
}

/** A SOAP caller for one speaker. */
export function sonosCaller(host: string, timeoutMs = 5000, fetchFn: typeof fetch = fetch): SonosCall {
  const base = sonosBase(host);
  return async (service, action, args) => {
    const url = `${base}/MediaRenderer/${service}/Control`;
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": 'text/xml; charset="utf-8"', soapaction: `"urn:schemas-upnp-org:service:${service}:1#${action}"` },
      body: soapEnvelope(service, action, args),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) {
      const code = /<errorCode>(\d+)<\/errorCode>/.exec(text)?.[1];
      throw new Error(`sonos ${base} ${action}: HTTP ${res.status}${code ? ` (UPnP error ${code})` : ""}`);
    }
    return soapValues(text);
  };
}

/** The control URLs of a renderer's device description XML: service name -> { type (urn), url }. */
export function upnpServices(xml: string, descriptionUrl: string): Partial<Record<SonosService, { type: string; url: string }>> {
  const out: Partial<Record<SonosService, { type: string; url: string }>> = {};
  const base = /<URLBase>\s*([^<\s]+)\s*<\/URLBase>/i.exec(xml)?.[1] ?? descriptionUrl;
  for (const m of xml.matchAll(/<service>([\s\S]*?)<\/service>/gi)) {
    const type = /<serviceType>\s*([^<\s]+)\s*<\/serviceType>/i.exec(m[1]!)?.[1];
    const ctl = /<controlURL>\s*([^<\s]+)\s*<\/controlURL>/i.exec(m[1]!)?.[1];
    const name = /^urn:schemas-upnp-org:service:(AVTransport|RenderingControl):\d+$/.exec(type ?? "")?.[1] as SonosService | undefined;
    if (!name || !type || !ctl || out[name]) continue;
    try {
      out[name] = { type, url: new URL(xmlUnescape(ctl), base).href };
    } catch {
      /* a control URL that doesn't resolve: the service stays missing */
    }
  }
  return out;
}

/** A SOAP caller for any UPnP/DLNA media renderer: control URLs come from its device description (read once). */
export function upnpCaller(descriptionUrl: string, timeoutMs = 5000, fetchFn: typeof fetch = fetch): SonosCall {
  let services: Promise<ReturnType<typeof upnpServices>> | undefined;
  const load = async () => {
    const res = await fetchFn(descriptionUrl, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`upnp ${descriptionUrl}: HTTP ${res.status}`);
    const found = upnpServices(await res.text(), descriptionUrl);
    if (!found.AVTransport) throw new Error(`upnp ${descriptionUrl}: no AVTransport service in the device description (is it a media renderer?)`);
    return found;
  };
  return async (service, action, args) => {
    const p = (services ??= load());
    let found;
    try {
      found = await p;
    } catch (e) {
      services = undefined; // try the description again next time
      throw e;
    }
    const svc = found[service];
    if (!svc) throw new Error(`upnp ${descriptionUrl}: the renderer has no ${service} service`);
    const res = await fetchFn(svc.url, {
      method: "POST",
      headers: { "content-type": 'text/xml; charset="utf-8"', soapaction: `"${svc.type}#${action}"` },
      body: soapEnvelope(service, action, args, svc.type),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) {
      const code = /<errorCode>(\d+)<\/errorCode>/.exec(text)?.[1];
      throw new Error(`upnp ${svc.url} ${action}: HTTP ${res.status}${code ? ` (UPnP error ${code})` : ""}`);
    }
    return soapValues(text);
  };
}

export interface AnnounceOptions {
  /** Volume 0-100 for the announcement; the old volume comes back afterwards. */
  volume?: number;
  /** Put the music back after the announcement (default true). */
  resume?: boolean;
  /** Longest wait for the clip to end, default 2 minutes. */
  maxWaitMs?: number;
  /** Time to wait for the speaker to start playing, default 10 s. */
  startWaitMs?: number;
  /** Poll interval of the transport state, default 500 ms. */
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const PLAYING = new Set(["PLAYING", "TRANSITIONING"]);

/**
 * Play the clip at `clipUrl` on one speaker and restore what it was doing: volume, and the queue position or
 * radio station if it was playing. A speaker that is a group member (it plays "x-rincon:<coordinator>") is
 * refused, because changing its source would take it out of the group: address the group's coordinator.
 */
export async function sonosAnnounce(call: SonosCall, clipUrl: string, o: AnnounceOptions = {}): Promise<void> {
  const sleep = o.sleep ?? wait;
  const pollMs = o.pollMs ?? 500;

  // what it does now (best effort: a speaker that can't tell is still announced on)
  let uri = "";
  let meta = "";
  let track = "";
  let relTime = "";
  let state = "";
  let volume: number | undefined;
  try {
    state = (await call("AVTransport", "GetTransportInfo", { InstanceID: 0 })).CurrentTransportState ?? "";
    const media = await call("AVTransport", "GetMediaInfo", { InstanceID: 0 });
    uri = media.CurrentURI ?? "";
    meta = media.CurrentURIMetaData ?? "";
    const pos = await call("AVTransport", "GetPositionInfo", { InstanceID: 0 });
    track = pos.Track ?? "";
    relTime = pos.RelTime ?? "";
    volume = Number((await call("RenderingControl", "GetVolume", { InstanceID: 0, Channel: "Master" })).CurrentVolume);
  } catch (e) {
    log.warn(`sonos: could not read the speaker's state, it will not be restored: ${(e as Error).message}`);
    uri = "";
  }
  if (uri.startsWith("x-rincon:")) throw new Error("this speaker is a member of a group: announce on the group's coordinator (or ungroup it)");
  const wasPlaying = PLAYING.has(state);

  if (o.volume !== undefined) await call("RenderingControl", "SetVolume", { InstanceID: 0, Channel: "Master", DesiredVolume: Math.round(o.volume) });
  try {
    await call("AVTransport", "SetAVTransportURI", { InstanceID: 0, CurrentURI: clipUrl, CurrentURIMetaData: "" });
    await call("AVTransport", "Play", { InstanceID: 0, Speed: 1 });

    // wait for the clip to start and then to end
    const started = Date.now();
    let heard = false;
    for (;;) {
      const s = (await call("AVTransport", "GetTransportInfo", { InstanceID: 0 })).CurrentTransportState ?? "";
      if (PLAYING.has(s)) heard = true;
      else if (heard) break; // played and stopped: done
      const elapsed = Date.now() - started;
      if (!heard && elapsed > (o.startWaitMs ?? 10_000)) throw new Error("the speaker did not start playing the clip (can it reach the audio URL? check speech.baseUrl)");
      if (elapsed > (o.maxWaitMs ?? 120_000)) break;
      await sleep(pollMs);
    }
  } finally {
    await restore();
  }

  async function restore() {
    try {
      if (o.volume !== undefined && volume !== undefined && Number.isFinite(volume))
        await call("RenderingControl", "SetVolume", { InstanceID: 0, Channel: "Master", DesiredVolume: volume });
      if (o.resume === false || !uri) return;
      await call("AVTransport", "SetAVTransportURI", { InstanceID: 0, CurrentURI: uri, CurrentURIMetaData: meta });
      if (!wasPlaying) return;
      if (uri.startsWith("x-rincon-queue:")) {
        if (/^\d+$/.test(track) && track !== "0") await call("AVTransport", "Seek", { InstanceID: 0, Unit: "TRACK_NR", Target: track });
        if (/^\d+:\d{2}:\d{2}/.test(relTime) && relTime !== "0:00:00") await call("AVTransport", "Seek", { InstanceID: 0, Unit: "REL_TIME", Target: relTime }).catch(() => {}); // radio-like items can't seek
      }
      await call("AVTransport", "Play", { InstanceID: 0, Speed: 1 });
    } catch (e) {
      log.warn(`sonos: could not restore the speaker: ${(e as Error).message}`);
    }
  }
}
