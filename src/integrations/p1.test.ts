import { describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { crc16, findTelegram, obisOf, p1Read, parseTelegram, readTelegram } from "./p1";
import { Pollers } from "./poll";
import { validate, type Config, type Rule } from "../core/config";

const BODY = [
  "/ISK5\\2M550E-1012",
  "",
  "1-3:0.2.8(50)",
  "0-0:1.0.0(170102192002W)",
  "0-0:96.1.1(4B384547303034303436333935353037)",
  "1-0:1.8.1(000004.426*kWh)",
  "1-0:1.8.2(000002.399*kWh)",
  "0-0:96.14.0(0002)",
  "1-0:1.7.0(00.427*kW)",
  "1-0:2.7.0(00.000*kW)",
  "1-0:99.97.0(0)(0-0:96.7.19)",
  "0-0:96.13.0()",
  "1-0:32.7.0(230.5*V)",
  "0-1:24.2.1(170102161005W)(00123.456*m3)",
  "!",
].join("\r\n");
const withCrc = (body = BODY) => `${body}${crc16(body).toString(16).toUpperCase().padStart(4, "0")}\r\n`;

describe("parsing", () => {
  test("CRC16 is the standard CRC-16/ARC (check value of '123456789')", () => {
    expect(crc16("123456789")).toBe(0xbb3d);
  });
  test("values: the last group, unit dropped, numbers as numbers", () => {
    const v = parseTelegram(BODY);
    expect(v.get("1-0:1.7.0")).toBe(0.427);
    expect(v.get("1-0:1.8.1")).toBe(4.426);
    expect(v.get("0-0:96.14.0")).toBe(2);
    expect(v.get("0-1:24.2.1")).toBe(123.456); // timestamp first, value last
    expect(v.get("1-0:32.7.0")).toBe(230.5);
    expect(v.get("0-0:96.1.1")).toBe("4B384547303034303436333935353037");
    expect(v.get("0-0:96.13.0")).toBe("");
    expect(v.has("1-3:0.2.8")).toBe(true);
  });
  test("DSMR 2/3: the gas value on the next line", () => {
    const v = parseTelegram("/X\r\n0-1:24.3.0(120517020000)(08)(60)(1)(0-1:24.2.1)(m3)\r\n(00124.477)\r\n!\r\n");
    expect(v.get("0-1:24.3.0")).toBe(124.477);
  });
  test("names and OBIS codes", () => {
    expect(obisOf("power")).toBe("1-0:1.7.0");
    expect(obisOf("1-0:2.8.2")).toBe("1-0:2.8.2");
    expect(obisOf("nonsense")).toBeNull();
  });
  test("a telegram needs its end line; a wrong CRC is refused; no CRC (DSMR 2/3) passes", () => {
    expect(findTelegram(BODY.slice(0, 100))).toBeNull();
    expect(findTelegram(BODY)).toBeNull(); // "!" without the end of its line
    expect(findTelegram(`${BODY}\r\n`)!.telegram).toBe(BODY);
    expect(findTelegram(withCrc())!.telegram).toBe(BODY);
    expect(() => findTelegram(`${BODY}0000\r\n`)).toThrow(/CRC/);
    const half = findTelegram(`garbage 1-0:1.7.0(1)\r\n${withCrc()}/next`)!;
    expect(half.telegram).toBe(BODY); // starts at the first "/", rest is kept
    expect(half.rest).toBe("/next");
  });
});

/** A P1 reader: sends the given text after connect. */
function reader(text: () => string): Promise<{ srv: Server; host: string }> {
  return new Promise((resolve) => {
    const srv = createServer((c) => {
      c.on("error", () => {});
      c.write(text());
    }).listen(0, "127.0.0.1", () => resolve({ srv, host: `127.0.0.1:${(srv.address() as { port: number }).port}` }));
  });
}

describe("reading", () => {
  test("p1Read: a name, scaled", async () => {
    const { srv, host } = await reader(() => withCrc());
    expect(await p1Read({ host, field: "power" }, 2000)).toBe(0.427);
    expect(await p1Read({ host, field: "power", scale: 1000 }, 2000)).toBe(427);
    expect(await p1Read({ host, field: "gas" }, 2000)).toBe(123.456);
    expect(await p1Read({ host, field: "0-0:96.1.1" }, 2000)).toBe("4B384547303034303436333935353037");
    srv.close();
  });
  test("a truncated first telegram is skipped, the next one counts", async () => {
    const { srv, host } = await reader(() => `1-0:1.7.0(9.9*kW)\r\n!1234\r\n${withCrc()}`);
    expect(await p1Read({ host, field: "power" }, 2000)).toBe(0.427);
    srv.close();
  });
  test("a bad CRC is skipped; only bad ones time out and say so", async () => {
    const { srv, host } = await reader(() => `${BODY}0000\r\n`);
    await expect(readTelegram(host, 300)).rejects.toThrow(/1 with a bad CRC/);
    srv.close();
  });
  test("a field the meter doesn't send names what it has", async () => {
    const { srv, host } = await reader(() => withCrc());
    await expect(p1Read({ host, field: "voltageL3" }, 2000)).rejects.toThrow(/no 1-0:72\.7\.0.*1-0:1\.7\.0/);
    srv.close();
  });
  test("a silent reader times out", async () => {
    const { srv, host } = await reader(() => "");
    await expect(readTelegram(host, 200)).rejects.toThrow(/nothing received/);
    srv.close();
  });
  test("a closed connection is an error, not a hang", async () => {
    const srv = createServer((c) => c.end()).listen(0, "127.0.0.1");
    await new Promise((r) => srv.once("listening", r));
    await expect(readTelegram(`127.0.0.1:${(srv.address() as { port: number }).port}`, 2000)).rejects.toThrow(/closed/);
    srv.close();
  });
});

describe("as a trigger", () => {
  test("polls and fires when power rises above the limit", async () => {
    let watts = 400;
    const { srv, host } = await reader(() => withCrc(BODY.replace("00.427*kW", `${(watts / 1000).toFixed(3).padStart(6, "0")}*kW`)));
    const rule: Rule = { name: "Heavy load", when: { type: "p1", host, field: "power", scale: 1000, every: "1s", above: 3000 }, then: [{ action: "log", message: "x" }] };
    const fired: unknown[] = [];
    const p = new Pollers([rule], (_r, ev) => fired.push(ev));
    p.start();
    await Bun.sleep(300);
    expect(p.status.get("Heavy load")?.value).toBe(400);
    expect(fired).toEqual([]);
    watts = 3500;
    await Bun.sleep(1300);
    p.stop();
    srv.close();
    expect(fired[0]).toMatchObject({ obis: "1-0:1.7.0", field: "power", value: 3500 });
  });
});

describe("validation", () => {
  const base = (when: object) =>
    ({ knxInterfaces: [{ name: "house", host: "10.0.0.1" }], groupAddresses: {}, rules: [{ name: "r", when, then: [{ action: "log", message: "x" }] }] }) as unknown as Config;
  test("p1 trigger", () => {
    const ok = { type: "p1", host: "192.168.1.60", field: "power", every: "10s", above: 3 };
    expect(() => validate(base(ok))).not.toThrow();
    expect(() => validate(base({ ...ok, host: "192.168.1.60:2000", field: "1-0:2.8.1" }))).not.toThrow();
    expect(() => validate(base({ ...ok, host: "http://x" }))).toThrow(/p1 needs "host"/);
    expect(() => validate(base({ ...ok, field: "watts" }))).toThrow(/p1 needs "field"/);
    expect(() => validate(base({ ...ok, every: "500ms" }))).toThrow(/at least 1s/);
    expect(() => validate(base({ ...ok, scale: 0 }))).toThrow(/scale/);
    expect(() => validate(base({ ...ok, timeout: "soon" }))).toThrow(/timeout/);
    expect(() => validate(base({ ...ok, extra: 1 }))).toThrow(/unknown field/);
  });
});
