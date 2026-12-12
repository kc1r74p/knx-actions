import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { baseUrl, createRouter, type HttpIO, type HttpRequest } from "./routers";
import { parseHostList, xmlTag } from "./router-fritzbox";
import { glinetHash, md5Crypt, shaCrypt, unixCrypt } from "./router-glinet";
import type { RouterConfig } from "../core/config";

interface Reply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  cookies?: string[];
}

/** A fake device: `handle` answers each request; all requests are kept. */
function device(handle: (url: string, req: HttpRequest) => Reply) {
  const calls: (HttpRequest & { url: string })[] = [];
  const io: HttpIO = {
    request: async (url, req = {}) => {
      calls.push({ url, ...req });
      const r = handle(url, req);
      return {
        status: r.status ?? 200,
        text: typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? null),
        header: (n) => r.headers?.[n.toLowerCase()],
        cookies: r.cookies ?? [],
      };
    },
  };
  return { io, calls };
}

const router = (cfg: Omit<RouterConfig, "host"> & { host?: string }, io: HttpIO) => createRouter({ host: "192.168.1.1", ...cfg } as RouterConfig, io);
const macs = (l: { mac: string }[]) => l.map((c) => c.mac.toLowerCase());

test("baseUrl", () => {
  expect(baseUrl("192.168.178.1", "http", 49000)).toBe("http://192.168.178.1:49000");
  expect(baseUrl("https://fritz.box:49443/", "http", 49000)).toBe("https://fritz.box:49443");
  expect(baseUrl("fd00::1", "https")).toBe("https://[fd00::1]");
});

describe("FRITZ!Box (TR-064)", () => {
  const LIST = `<?xml version="1.0"?><List><ItemCount>3</ItemCount>
<Item><Index>1</Index><IPAddress>192.168.178.24</IPAddress><MACAddress>AA:BB:CC:DD:EE:01</MACAddress><Active>1</Active><HostName>Phone-A</HostName><InterfaceType>802.11</InterfaceType></Item>
<Item><Index>2</Index><IPAddress>192.168.178.25</IPAddress><MACAddress>AA:BB:CC:DD:EE:02</MACAddress><Active>0</Active><HostName>gone</HostName></Item>
<Item><Index>3</Index><IPAddress>192.168.178.26</IPAddress><MACAddress></MACAddress><Active>1</Active><HostName>no-mac</HostName></Item>
</List>`;

  const md5 = (s: string) => createHash("md5").update(s).digest("hex");
  const soapReply = (action: string, inner: string) =>
    `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:${action}Response xmlns:u="urn:dslforum-org:service:Hosts:1">${inner}</u:${action}Response></s:Body></s:Envelope>`;
  const fault = (code: number, text: string) =>
    `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><s:Fault><faultcode>s:Client</faultcode><faultstring>UPnPError</faultstring><detail><UPnPError xmlns="urn:dslforum-org:control-1-0"><errorCode>${code}</errorCode><errorDescription>${text}</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>`;

  /** A box with Digest auth (user knx, password secret) that checks the response hash. */
  function box(opts: { hostListPath?: boolean; hosts?: [string, string, number][] } = {}) {
    const nonce = "F00D";
    const challenge = `Digest realm="F!Box SOAP-Auth", nonce="${nonce}", algorithm=MD5, qop="auth"`;
    return device((url, req) => {
      if (req.method !== "POST") return url === "http://192.168.1.1:49000/devicehostlist.lua?sid=42&x=1" ? { body: LIST } : { status: 404 };
      const auth = req.headers?.authorization ?? "";
      const p = Object.fromEntries([...auth.matchAll(/(\w+)="?([^",]*)"?/g)].map((m) => [m[1], m[2]]));
      const ha1 = md5(`knx:F!Box SOAP-Auth:secret`);
      const ok = p.username === "knx" && p.response === md5(`${ha1}:${nonce}:${p.nc}:${p.cnonce}:auth:${md5(`POST:/upnp/control/hosts`)}`);
      if (!ok) return { status: 401, headers: { "www-authenticate": challenge } };
      const action = req.headers!.soapaction!.split("#")[1]!.replace('"', "");
      if (action === "X_AVM-DE_GetHostListPath")
        return opts.hostListPath === false
          ? { status: 500, body: fault(401, "Invalid Action") }
          : { body: soapReply(action, "<NewX_AVM-DE_HostListPath>/devicehostlist.lua?sid=42&amp;x=1</NewX_AVM-DE_HostListPath>") };
      const hosts = opts.hosts ?? [];
      if (action === "GetHostNumberOfEntries") return { body: soapReply(action, `<NewHostNumberOfEntries>${hosts.length}</NewHostNumberOfEntries>`) };
      if (action === "GetGenericHostEntry") {
        const i = Number(xmlTag(req.body!, "NewIndex"));
        const [mac, name, active] = hosts[i]!;
        return { body: soapReply(action, `<NewIPAddress>192.168.178.${30 + i}</NewIPAddress><NewMACAddress>${mac}</NewMACAddress><NewActive>${active}</NewActive><NewHostName>${name}</NewHostName>`) };
      }
      return { status: 500, body: fault(401, "Invalid Action") };
    });
  }

  test("parseHostList: active entries with a MAC", () => {
    expect(parseHostList(LIST)).toEqual([{ mac: "AA:BB:CC:DD:EE:01", ip: "192.168.178.24", name: "Phone-A" }]);
  });

  test("Digest login, host list path, then the list (no auth, sid in the path)", async () => {
    const { io, calls } = box();
    const r = router({ type: "fritzbox", user: "knx", password: "secret" }, io);
    expect(await r.list()).toEqual([{ mac: "AA:BB:CC:DD:EE:01", ip: "192.168.178.24", name: "Phone-A" }]);
    expect(calls.map((c) => c.url)).toEqual([
      "http://192.168.1.1:49000/upnp/control/hosts", // 401 + challenge
      "http://192.168.1.1:49000/upnp/control/hosts",
      "http://192.168.1.1:49000/devicehostlist.lua?sid=42&x=1",
    ]);
    expect(calls[1]!.headers!.soapaction).toBe('"urn:dslforum-org:service:Hosts:1#X_AVM-DE_GetHostListPath"');
    await r.list();
    expect(calls.length).toBe(5); // the challenge is reused: no 401 round trip
  });

  test("wrong password: an error", async () => {
    const { io } = box();
    await expect(router({ type: "fritzbox", user: "knx", password: "nope" }, io).list()).rejects.toThrow("HTTP 401");
  });

  test("firmware without X_AVM-DE_GetHostListPath: entry by entry", async () => {
    const { io } = box({ hostListPath: false, hosts: [["AA:BB:CC:DD:EE:01", "phone", 1], ["AA:BB:CC:DD:EE:02", "tv", 0]] });
    const r = router({ type: "fritzbox", user: "knx", password: "secret" }, io);
    expect(await r.list()).toEqual([{ mac: "AA:BB:CC:DD:EE:01", ip: "192.168.178.30", name: "phone" }]);
  });
});

describe("GL.iNet (JSON-RPC)", () => {
  test("Unix crypt matches openssl passwd -1/-5/-6", () => {
    expect(md5Crypt("Hello world!", "abcdefgh")).toBe("$1$abcdefgh$fzmjzFdo5nMtBG8gtud5e0");
    expect(md5Crypt("", "xy")).toBe("$1$xy$JSgu5Zv4igzK2ULm5nTM30");
    expect(shaCrypt(256, "Hello world!", "saltstring")).toBe("$5$saltstring$5B8vYYiY.CVt1RlTTf8KbXBH3hsxY/GNooZaBBGWEc5");
    expect(shaCrypt(512, "Hello world!", "saltstring")).toBe("$6$saltstring$svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1");
    expect(() => unixCrypt(2, "x", "y")).toThrow("alg 2");
  });

  test("hash-method: md5 when missing, sha256 on newer firmware", () => {
    const crypt = md5Crypt("pw", "salt1234");
    expect(glinetHash("root", "pw", { alg: 1, salt: "salt1234", nonce: "n" })).toBe(createHash("md5").update(`root:${crypt}:n`).digest("hex"));
    expect(glinetHash("root", "pw", { alg: 1, salt: "salt1234", nonce: "n", "hash-method": "sha256" })).toBe(createHash("sha256").update(`root:${crypt}:n`).digest("hex"));
  });

  /** A router with password "pw" (alg 6, sha256 hash-method); `expire()` drops the session. */
  function gl() {
    let sid = "";
    let n = 0;
    const d = device((url, req) => {
      expect(url).toBe("https://192.168.1.1/rpc");
      const { id, method, params } = JSON.parse(req.body!);
      const err = (code: number, message: string) => ({ body: { jsonrpc: "2.0", id, error: { code, message } } });
      const ok = (result: unknown) => ({ body: { jsonrpc: "2.0", id, result } });
      if (method === "challenge") return ok({ alg: 6, salt: "s4lt", nonce: `nonce${++n}`, "hash-method": "sha256" });
      if (method === "login") {
        const want = createHash("sha256").update(`root:${shaCrypt(512, "pw", "s4lt")}:nonce${n}`).digest("hex");
        if (params.hash !== want) return err(-32000, "Access denied");
        return ok({ sid: (sid = `sid${n}`), username: "root" });
      }
      if (method === "call" && params[0] === sid && params[1] === "clients" && params[2] === "get_list")
        return ok({
          clients: [
            { mac: "AA:BB:CC:DD:EE:01", ip: "192.168.8.100", name: "phone", online: true, iface: "5G" },
            { mac: "AA:BB:CC:DD:EE:02", ip: "192.168.8.101", name: "laptop", online: false },
            { mac: "AA:BB:CC:DD:EE:03", ip: "", name: "" },
          ],
        });
      return err(-32000, "Access denied");
    });
    return { ...d, expire: () => (sid = "gone") };
  }

  test("challenge login, then the online clients; an expired session logs in again", async () => {
    const d = gl();
    const r = router({ type: "glinet", password: "pw" }, d.io);
    expect(await r.list()).toEqual([
      { mac: "AA:BB:CC:DD:EE:01", ip: "192.168.8.100", name: "phone" },
      { mac: "AA:BB:CC:DD:EE:03", ip: undefined, name: undefined },
    ]);
    expect(d.calls.length).toBe(3);
    await r.list();
    expect(d.calls.length).toBe(4); // session reused
    d.expire();
    expect(macs(await r.list())).toEqual(["aa:bb:cc:dd:ee:01", "aa:bb:cc:dd:ee:03"]);
    expect(d.calls.length).toBe(8); // denied call, challenge, login, call
  });

  test("wrong password: an error", async () => {
    await expect(router({ type: "glinet", password: "nope" }, gl().io).list()).rejects.toThrow("Access denied");
  });
});

describe("UniFi", () => {
  const client = (i: number) => ({ type: "WIRELESS", id: `c${i}`, name: `dev${i}`, ipAddress: `192.168.1.${100 + i}`, macAddress: `aa:bb:cc:dd:ee:0${i}`, access: { type: "DEFAULT" } });

  test("Integration API: site by internal reference, clients paged", async () => {
    const { io, calls } = device((url, req) => {
      expect(req.headers?.["x-api-key"]).toBe("k3y");
      const u = new URL(url);
      if (u.pathname === "/proxy/network/integration/v1/sites")
        return { body: { offset: 0, limit: 200, count: 2, totalCount: 2, data: [{ id: "u-other", internalReference: "office", name: "Office" }, { id: "u-1", internalReference: "default", name: "Default" }] } };
      if (u.pathname === "/proxy/network/integration/v1/sites/u-1/clients") {
        const off = Number(u.searchParams.get("offset"));
        const all = [client(1), client(2), { type: "VPN", id: "v", name: "vpn", ipAddress: "10.0.0.2", access: {} }];
        const page = off === 0 ? all.slice(0, 2) : all.slice(2);
        return { body: { offset: off, limit: 200, count: page.length, totalCount: 3, data: page } };
      }
      return { status: 404 };
    });
    const r = router({ type: "unifi", apiKey: "k3y" }, io);
    expect(await r.list()).toEqual([
      { mac: "aa:bb:cc:dd:ee:01", ip: "192.168.1.101", name: "dev1" },
      { mac: "aa:bb:cc:dd:ee:02", ip: "192.168.1.102", name: "dev2" },
    ]);
    expect(calls.length).toBe(3);
    await r.list();
    expect(calls.length).toBe(5); // site id cached
  });

  test("Integration API on a self-hosted Network application: /integration/v1", async () => {
    const { io } = device((url) => {
      const u = new URL(url);
      if (u.pathname === "/integration/v1/sites") return { body: { count: 1, totalCount: 1, data: [{ id: "u-1", internalReference: "default", name: "Default" }] } };
      if (u.pathname === "/integration/v1/sites/u-1/clients") return { body: { count: 1, totalCount: 1, data: [client(1)] } };
      return { status: 404 };
    });
    expect(macs(await router({ type: "unifi", host: "https://192.168.1.2:8443", apiKey: "k" }, io).list())).toEqual(["aa:bb:cc:dd:ee:01"]);
  });

  test("unknown site: the names in the error", async () => {
    const { io } = device(() => ({ body: { count: 1, totalCount: 1, data: [{ id: "u-1", internalReference: "default", name: "Default" }] } }));
    await expect(router({ type: "unifi", apiKey: "k", site: "home" }, io).list()).rejects.toThrow('no site "home" (sites: default)');
  });

  test("user/password on UniFi OS: /api/auth/login cookie, stat/sta via /proxy/network; re-login on 401", async () => {
    let token = "t1";
    const { io, calls } = device((url, req) => {
      const u = new URL(url);
      if (u.pathname === "/api/auth/login") {
        const b = JSON.parse(req.body!);
        if (b.username !== "knx" || b.password !== "pw") return { status: 401 };
        return { body: {}, cookies: [`TOKEN=${token}; path=/; samesite=strict; secure; httponly`] };
      }
      if (u.pathname === "/proxy/network/api/s/default/stat/sta") {
        if (req.headers?.cookie !== `TOKEN=${token}`) return { status: 401 };
        return { body: { meta: { rc: "ok" }, data: [{ mac: "aa:bb:cc:dd:ee:01", ip: "192.168.1.50", hostname: "phone" }, { mac: "aa:bb:cc:dd:ee:02", name: "Anna's watch" }] } };
      }
      return { status: 404 };
    });
    const r = router({ type: "unifi", user: "knx", password: "pw" }, io);
    expect(await r.list()).toEqual([
      { mac: "aa:bb:cc:dd:ee:01", ip: "192.168.1.50", name: "phone" },
      { mac: "aa:bb:cc:dd:ee:02", ip: undefined, name: "Anna's watch" },
    ]);
    token = "t2"; // the session ran out
    expect((await r.list()).length).toBe(2);
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/auth/login", "/proxy/network/api/s/default/stat/sta", "/proxy/network/api/s/default/stat/sta", "/api/auth/login", "/proxy/network/api/s/default/stat/sta"]);
  });

  test("user/password on a self-hosted controller: /api/login and /api/s/<site>/stat/sta", async () => {
    const { io } = device((url) => {
      const u = new URL(url);
      if (u.pathname === "/api/login") return { body: { meta: { rc: "ok" } }, cookies: ["unifises=abc; Path=/"] };
      if (u.pathname === "/api/s/home/stat/sta") return { body: { data: [{ mac: "aa:bb:cc:dd:ee:01" }] } };
      return { status: 404 };
    });
    expect(macs(await router({ type: "unifi", host: "https://192.168.1.2:8443", user: "knx", password: "pw", site: "home" }, io).list())).toEqual(["aa:bb:cc:dd:ee:01"]);
  });
});

describe("OpenWrt (ubus)", () => {
  function owrt(expireWith: "denied" | "status6" = "denied", noLeases = false) {
    let sid = "s1";
    let logins = 0;
    const d = device((url, req) => {
      expect(url).toBe("https://192.168.1.1/ubus");
      const { id, params } = JSON.parse(req.body!);
      const [session, obj, method, args] = params;
      const ok = (data?: unknown) => ({ body: { jsonrpc: "2.0", id, result: data === undefined ? [0] : [0, data] } });
      if (obj === "session" && method === "login") {
        if (args.username !== "root" || args.password !== "pw") return { body: { jsonrpc: "2.0", id, result: [6] } };
        return ok({ ubus_rpc_session: (sid = `s${++logins}`), timeout: 300 });
      }
      if (session !== sid) return expireWith === "denied" ? { body: { jsonrpc: "2.0", id, error: { code: -32002, message: "Access denied" } } } : { body: { jsonrpc: "2.0", id, result: [6] } };
      if (obj === "iwinfo" && method === "devices") return ok({ devices: ["phy0-ap0", "phy1-ap0"] });
      if (obj === "iwinfo" && method === "assoclist")
        return ok({ results: args.device === "phy0-ap0" ? [{ mac: "AA:BB:CC:DD:EE:01", signal: -50 }] : [{ mac: "AA:BB:CC:DD:EE:02" }, { mac: "AA:BB:CC:DD:EE:01" }] });
      if (obj === "luci-rpc" && method === "getHostHints") return ok({ "AA:BB:CC:DD:EE:01": { ipaddrs: ["192.168.1.20"], name: "phone" } });
      if (obj === "luci-rpc" && method === "getDHCPLeases" && !noLeases)
        return ok({
          dhcp_leases: [
            { macaddr: "aa:bb:cc:dd:ee:01", ipaddr: "192.168.1.20", hostname: "phone", expires: 3000 },
            { macaddr: "aa:bb:cc:dd:ee:10", ipaddr: "192.168.1.30", hostname: "nas", expires: 40000 },
            { macaddr: "aa:bb:cc:dd:ee:11", ipaddr: "192.168.1.31", hostname: "*", expires: -1 },
            { macaddr: "aa:bb:cc:dd:ee:12", ipaddr: "192.168.1.32", hostname: "gone", expires: 0 },
          ],
          dhcp6_leases: [{ duid: "x", ip6addr: "fd00::1" }],
        });
      return { body: { jsonrpc: "2.0", id, result: [3] } };
    });
    return { ...d, expire: () => (sid = "old") };
  }

  test("login, associated clients of all radios (deduplicated), names from host hints", async () => {
    const d = owrt();
    const r = router({ type: "openwrt", password: "pw" }, d.io);
    expect((await router({ type: "openwrt", password: "pw" }, d.io).list())).toEqual([
      { mac: "AA:BB:CC:DD:EE:01", ip: "192.168.1.20", name: "phone" },
      { mac: "AA:BB:CC:DD:EE:02", ip: undefined, name: undefined },
    ]);
  });

  test("DHCP leases add wired devices (expired ones left out); off by default (Wi-Fi only); no rights = Wi-Fi only", async () => {
    const r = router({ type: "openwrt", password: "pw", leases: true }, owrt().io);
    expect(macs(await r.list())).toEqual(["aa:bb:cc:dd:ee:01", "aa:bb:cc:dd:ee:02", "aa:bb:cc:dd:ee:10", "aa:bb:cc:dd:ee:11"]);
    expect((await r.list()).find((c) => c.mac === "aa:bb:cc:dd:ee:10")).toEqual({ mac: "aa:bb:cc:dd:ee:10", ip: "192.168.1.30", name: "nas" });
    expect((await r.list()).find((c) => c.mac === "aa:bb:cc:dd:ee:11")!.name).toBeUndefined();
    expect((await router({ type: "openwrt", password: "pw" }, owrt().io).list()).length).toBe(2);
    expect((await router({ type: "openwrt", password: "pw", leases: true }, owrt("denied", true).io).list()).length).toBe(2);
  });

  test("an expired session logs in again (both error shapes)", async () => {
    for (const how of ["denied", "status6"] as const) {
      const d = owrt(how);
      const r = router({ type: "openwrt", password: "pw", leases: true }, d.io);
      await r.list();
      d.expire();
      expect((await r.list()).length).toBe(4);
    }
  });

  test("wrong password: a clear error", async () => {
    await expect(router({ type: "openwrt", password: "nope" }, owrt().io).list()).rejects.toThrow("wrong user or password");
  });
});

describe("pfSense (pfREST) and OPNsense", () => {
  test("pfSense: arp_table with X-API-Key, permanent and expired entries left out", async () => {
    const { io, calls } = device((url, req) => {
      if (req.headers?.["x-api-key"] !== "pfk") return { status: 401, body: { code: 401, status: "unauthorized" } };
      return {
        body: {
          code: 200,
          status: "ok",
          response_id: "SUCCESS",
          data: [
            { ip_address: "192.168.1.20", mac_address: "aa:bb:cc:dd:ee:01", hostname: "phone", interface: "igb1", expires: "Expires in 1154 seconds", permanent: false },
            { ip_address: "192.168.1.1", mac_address: "aa:bb:cc:dd:ee:99", hostname: "?", interface: "igb1", expires: "", permanent: true },
            { ip_address: "192.168.1.30", mac_address: "(incomplete)", hostname: "?", interface: "igb1", expires: "expired", permanent: false },
          ],
        },
      };
    });
    expect(await router({ type: "pfsense", apiKey: "pfk" }, io).list()).toEqual([{ mac: "aa:bb:cc:dd:ee:01", ip: "192.168.1.20", name: "phone" }]);
    expect(calls[0]!.url).toBe("https://192.168.1.1/api/v2/diagnostics/arp_table?limit=0");
    await expect(router({ type: "pfsense", apiKey: "wrong" }, io).list()).rejects.toThrow("HTTP 401 (wrong credentials");
  });

  test("OPNsense: Basic auth with key:secret, get_arp, falls back to getArp on older versions", async () => {
    const entries = [
      { mac: "aa:bb:cc:dd:ee:01", ip: "192.168.1.20", intf: "igb1", expired: false, expires: 1100, permanent: false, hostname: "phone", intf_description: "LAN" },
      { mac: "aa:bb:cc:dd:ee:02", ip: "192.168.1.21", intf: "igb1", expired: true, expires: -1, permanent: false, hostname: "" },
      { mac: "aa:bb:cc:dd:ee:99", ip: "192.168.1.1", intf: "igb1", expired: false, permanent: true, hostname: "" },
    ];
    const { io, calls } = device((url, req) => {
      expect(req.headers?.authorization).toBe(`Basic ${Buffer.from("key:secret").toString("base64")}`);
      return url.endsWith("/getArp") ? { body: entries } : { status: 404 };
    });
    const r = router({ type: "opnsense", apiKey: "key", apiSecret: "secret" }, io);
    expect(await r.list()).toEqual([{ mac: "aa:bb:cc:dd:ee:01", ip: "192.168.1.20", name: "phone" }]);
    await r.list();
    expect(calls.map((c) => c.url.split("/").at(-1))).toEqual(["get_arp", "getArp", "getArp"]);
  });

  test("HTML instead of JSON: a clear error", async () => {
    const { io } = device(() => ({ body: "<html>login</html>" }));
    await expect(router({ type: "pfsense", apiKey: "k" }, io).list()).rejects.toThrow("not JSON (wrong host or port?)");
  });
});
