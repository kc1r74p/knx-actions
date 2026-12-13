import { afterAll, describe, expect, test } from "bun:test";
import { soapEnvelope, soapValues, sonosAnnounce, sonosBase, sonosCaller } from "./sonos";

/** A fake Sonos: answers the SOAP calls of one speaker, records them, and "plays" the clip for a few polls. */
function fakeSonos(o: { uri?: string; state?: string; clipPolls?: number; neverPlays?: boolean; failGetMedia?: boolean } = {}) {
  const calls: string[] = [];
  let state = o.state ?? "PLAYING";
  let uri = o.uri ?? "x-rincon-queue:RINCON_1234#0";
  let polls = 0;
  let volume = 30;
  const reply = (action: string, fields: Record<string, string> = {}) =>
    new Response(
      `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:${action}Response xmlns:u="urn:x">${Object.entries(fields)
        .map(([k, v]) => `<${k}>${v.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</${k}>`)
        .join("")}</u:${action}Response></s:Body></s:Envelope>`,
    );
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const action = /#(\w+)"/.exec(req.headers.get("soapaction") ?? "")?.[1] ?? "?";
      const body = await req.text();
      const arg = (n: string) => new RegExp(`<${n}>([^<]*)</${n}>`).exec(body)?.[1];
      switch (action) {
        case "GetTransportInfo":
          if (uri.startsWith("http://clip")) {
            if (o.neverPlays) return reply(action, { CurrentTransportState: "STOPPED" });
            polls++;
            state = polls <= (o.clipPolls ?? 2) ? "PLAYING" : "STOPPED";
          }
          return reply(action, { CurrentTransportState: state });
        case "GetMediaInfo":
          if (o.failGetMedia) return new Response("boom", { status: 500 });
          return reply(action, { CurrentURI: uri, CurrentURIMetaData: '<DIDL-Lite><item id="x"/></DIDL-Lite>' });
        case "GetPositionInfo":
          return reply(action, { Track: "3", RelTime: "0:01:30", TrackDuration: "0:03:00" });
        case "GetVolume":
          return reply(action, { CurrentVolume: String(volume) });
        case "SetVolume":
          volume = Number(arg("DesiredVolume"));
          calls.push(`SetVolume ${volume}`);
          return reply(action);
        case "SetAVTransportURI":
          uri = (arg("CurrentURI") ?? "").replace(/&amp;/g, "&");
          state = "STOPPED";
          polls = 0;
          calls.push(`SetAVTransportURI ${uri}${arg("CurrentURIMetaData") ? " +meta" : ""}`);
          return reply(action);
        case "Play":
          state = "PLAYING";
          calls.push("Play");
          return reply(action);
        case "Seek":
          calls.push(`Seek ${arg("Unit")} ${arg("Target")}`);
          return reply(action);
        default:
          return new Response("nope", { status: 500 });
      }
    },
  });
  return { calls, server, host: `127.0.0.1:${server.port}`, volume: () => volume };
}

const servers: { server: { stop(): void } }[] = [];
afterAll(() => servers.forEach((s) => s.server.stop()));
const make = (o?: Parameters<typeof fakeSonos>[0]) => {
  const f = fakeSonos(o);
  servers.push(f);
  return f;
};
const fast = { pollMs: 1, sleep: () => new Promise<void>((r) => setTimeout(r, 1)) };

describe("sonos helpers", () => {
  test("base URL: IP, IP:port, full URL", () => {
    expect(sonosBase("192.168.1.60")).toBe("http://192.168.1.60:1400");
    expect(sonosBase("192.168.1.60:1401")).toBe("http://192.168.1.60:1401");
    expect(sonosBase("http://sonos.lan:1400/")).toBe("http://sonos.lan:1400");
  });
  test("envelope escapes arguments, reply values are unescaped", () => {
    const x = soapEnvelope("AVTransport", "SetAVTransportURI", { InstanceID: 0, CurrentURI: "http://h/a?b=1&c=<2>" });
    expect(x).toContain("<CurrentURI>http://h/a?b=1&amp;c=&lt;2&gt;</CurrentURI>");
    expect(x).toContain('<u:SetAVTransportURI xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">');
    expect(soapValues("<r><CurrentURIMetaData>&lt;DIDL-Lite/&gt;</CurrentURIMetaData><Track>3</Track></r>")).toEqual({ CurrentURIMetaData: "<DIDL-Lite/>", Track: "3" });
  });
  test("a fault is an error naming the UPnP code", async () => {
    const s = Bun.serve({ port: 0, fetch: () => new Response("<errorCode>701</errorCode>", { status: 500 }) });
    servers.push({ server: s });
    await expect(sonosCaller(`127.0.0.1:${s.port}`)("AVTransport", "Pause")).rejects.toThrow(/HTTP 500 \(UPnP error 701\)/);
  });
});

describe("sonosAnnounce", () => {
  test("plays the clip, then restores volume and the queue position", async () => {
    const f = make();
    await sonosAnnounce(sonosCaller(f.host), "http://clip/tts/a.wav", { volume: 55, ...fast });
    expect(f.calls).toEqual([
      "SetVolume 55",
      "SetAVTransportURI http://clip/tts/a.wav",
      "Play",
      "SetVolume 30",
      "SetAVTransportURI x-rincon-queue:RINCON_1234#0 +meta",
      "Seek TRACK_NR 3",
      "Seek REL_TIME 0:01:30",
      "Play",
    ]);
  });

  test("no volume given: the volume is left alone; a radio stream comes back without seeking", async () => {
    const f = make({ uri: "x-sonosapi-stream:s1234?sid=254" });
    await sonosAnnounce(sonosCaller(f.host), "http://clip/tts/a.wav", fast);
    expect(f.calls).toEqual(["SetAVTransportURI http://clip/tts/a.wav", "Play", "SetAVTransportURI x-sonosapi-stream:s1234?sid=254 +meta", "Play"]);
  });

  test("a paused speaker gets its source back but is not started", async () => {
    const f = make({ state: "PAUSED_PLAYBACK" });
    await sonosAnnounce(sonosCaller(f.host), "http://clip/tts/a.wav", fast);
    expect(f.calls.at(-1)).toBe("SetAVTransportURI x-rincon-queue:RINCON_1234#0 +meta");
    expect(f.calls.filter((c) => c === "Play")).toHaveLength(1); // only the clip
  });

  test("resume: false leaves the speaker on the clip", async () => {
    const f = make();
    await sonosAnnounce(sonosCaller(f.host), "http://clip/tts/a.wav", { resume: false, ...fast });
    expect(f.calls).toEqual(["SetAVTransportURI http://clip/tts/a.wav", "Play"]);
  });

  test("a group member is refused before anything changes", async () => {
    const f = make({ uri: "x-rincon:RINCON_COORDINATOR" });
    await expect(sonosAnnounce(sonosCaller(f.host), "http://clip/tts/a.wav", fast)).rejects.toThrow(/group's coordinator/);
    expect(f.calls).toEqual([]);
  });

  test("a clip that never plays fails, and the speaker is still restored", async () => {
    const f = make({ neverPlays: true });
    await expect(sonosAnnounce(sonosCaller(f.host), "http://clip/tts/a.wav", { volume: 40, startWaitMs: 20, ...fast })).rejects.toThrow(/did not start playing/);
    expect(f.calls).toContain("SetVolume 30");
    expect(f.calls).toContain("SetAVTransportURI x-rincon-queue:RINCON_1234#0 +meta");
    expect(f.calls.at(-1)).toBe("Play");
  });

  test("a speaker that can't tell its state is announced on without restoring", async () => {
    const f = make({ failGetMedia: true });
    await sonosAnnounce(sonosCaller(f.host), "http://clip/tts/a.wav", fast);
    expect(f.calls).toEqual(["SetAVTransportURI http://clip/tts/a.wav", "Play"]);
  });
});
