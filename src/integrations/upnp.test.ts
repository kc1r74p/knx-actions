import { describe, expect, test } from "bun:test";
import { upnpCaller, upnpServices } from "./sonos";

const DESC = `<?xml version="1.0"?><root xmlns="urn:schemas-upnp-org:device-1-0"><device><serviceList>
<service><serviceType>urn:schemas-upnp-org:service:ConnectionManager:1</serviceType><controlURL>/cm/ctl</controlURL></service>
<service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType><controlURL>/AVT/ctl?x=1&amp;y=2</controlURL></service>
<service><serviceType>urn:schemas-upnp-org:service:RenderingControl:2</serviceType><controlURL>http://other.local/rc</controlURL></service>
</serviceList></device></root>`;

describe("upnpServices", () => {
  test("finds the two services and resolves their control URLs", () => {
    const s = upnpServices(DESC, "http://192.168.1.70:49152/description.xml");
    expect(s.AVTransport).toEqual({ type: "urn:schemas-upnp-org:service:AVTransport:1", url: "http://192.168.1.70:49152/AVT/ctl?x=1&y=2" });
    expect(s.RenderingControl).toEqual({ type: "urn:schemas-upnp-org:service:RenderingControl:2", url: "http://other.local/rc" });
  });
  test("URLBase wins as the base", () => {
    const s = upnpServices(`<root><URLBase>http://10.0.0.5:80/</URLBase>${DESC}</root>`, "http://x/d.xml");
    expect(s.AVTransport?.url).toBe("http://10.0.0.5/AVT/ctl?x=1&y=2");
  });
});

describe("upnpCaller", () => {
  test("reads the description once and calls the control URL with the service type", async () => {
    const seen: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const u = new URL(req.url);
        if (u.pathname === "/description.xml") {
          seen.push("description");
          return new Response(DESC.replace("http://other.local/rc", "/RC/ctl"));
        }
        seen.push(`${u.pathname} ${req.headers.get("soapaction")}`);
        return new Response(`<s:Envelope><s:Body><u:GetVolumeResponse><CurrentVolume>17</CurrentVolume></u:GetVolumeResponse></s:Body></s:Envelope>`);
      },
    });
    try {
      const call = upnpCaller(`http://127.0.0.1:${server.port}/description.xml`);
      expect((await call("RenderingControl", "GetVolume", { InstanceID: 0, Channel: "Master" })).CurrentVolume).toBe("17");
      await call("AVTransport", "Play", { InstanceID: 0, Speed: 1 });
      expect(seen).toEqual(["description", '/RC/ctl "urn:schemas-upnp-org:service:RenderingControl:2#GetVolume"', '/AVT/ctl "urn:schemas-upnp-org:service:AVTransport:1#Play"']);
    } finally {
      server.stop(true);
    }
  });
  test("a description without AVTransport is an error that names it", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("<root/>") });
    try {
      await expect(upnpCaller(`http://127.0.0.1:${server.port}/d.xml`)("AVTransport", "Play")).rejects.toThrow(/no AVTransport/);
    } finally {
      server.stop(true);
    }
  });
});
