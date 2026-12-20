import { describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { createSocket } from "node:dgram";
import { sendSocket, sendTcp, sendUdp } from "./netsend";
import { parseHex, payloadBytes, showPayload, splitHostPort } from "../operators/netsend";

describe("pure parts", () => {
  test("host:port", () => {
    expect(splitHostPort("192.168.1.40:23")).toEqual({ host: "192.168.1.40", port: 23 });
    expect(splitHostPort("denon.lan:8102")).toEqual({ host: "denon.lan", port: 8102 });
    expect(splitHostPort("[::1]:6454")).toEqual({ host: "::1", port: 6454 });
    for (const bad of ["192.168.1.40", "host:0", "host:65536", "host:abc", ":23", "a b:23", "http://x:23", 5, undefined]) expect(splitHostPort(bad)).toBeNull();
  });
  test("hex: separators and 0x are fine, odd or non-hex is not", () => {
    expect([...parseHex("50 57 4F 4E 0D")]).toEqual([0x50, 0x57, 0x4f, 0x4e, 0x0d]);
    expect([...parseHex("0x50,0x57")]).toEqual([0x50, 0x57]);
    expect([...parseHex("ff:00-7f")]).toEqual([0xff, 0, 0x7f]);
    expect(() => parseHex("5")).toThrow(/odd/);
    expect(() => parseHex("zz")).toThrow(/not 0-9/);
    expect(() => parseHex(" ")).toThrow(/empty/);
  });
  test("payload: text as UTF-8, hex as bytes, placeholders rendered first, empty and too long refused", () => {
    const up = (s: string) => s.replace("{{x}}", "ON");
    expect(payloadBytes({ send: "PW{{x}}\r" }, up).toString()).toBe("PWON\r");
    expect([...payloadBytes({ hex: "01 {{x}}" }, (s) => s.replace("{{x}}", "ff"))]).toEqual([1, 255]);
    expect(() => payloadBytes({ send: "" }, up)).toThrow(/nothing/);
    expect(() => payloadBytes({ send: "x".repeat(5000) }, up)).toThrow(/limit/);
  });
  test("one-line description is cut", () => {
    expect(showPayload({ send: "PWON\r" }, (s) => s)).toBe('"PWON\\r"');
    expect(showPayload({ hex: "01 02" }, (s) => s)).toBe("hex 01 02");
    expect(showPayload({ send: "x".repeat(200) }, (s) => s).length).toBe(80);
  });
});

/** A TCP server on a free port: records what it gets, answers with `reply` (if any). */
function server(reply?: string): Promise<{ srv: Server; port: number; got: string[] }> {
  return new Promise((resolve) => {
    const got: string[] = [];
    const srv = createServer((c) => {
      c.on("data", (d) => {
        got.push(d.toString());
        if (reply !== undefined) c.write(reply);
      });
      c.on("error", () => {});
    }).listen(0, "127.0.0.1", () => resolve({ srv, port: (srv.address() as { port: number }).port, got }));
  });
}
const until = async (f: () => boolean) => {
  for (let i = 0; i < 100 && !f(); i++) await Bun.sleep(10);
};

describe("tcp", () => {
  test("sends and closes", async () => {
    const { srv, port, got } = await server();
    await sendTcp(`127.0.0.1:${port}`, Buffer.from("PWON\r"), { timeoutMs: 2000 });
    await until(() => got.length > 0);
    expect(got.join("")).toBe("PWON\r");
    srv.close();
  });
  test("expect: resolves when the reply has the text", async () => {
    const { srv, port } = await server("PWON\r");
    await sendTcp(`127.0.0.1:${port}`, Buffer.from("PW?\r"), { expect: "PWON", timeoutMs: 2000 });
    srv.close();
  });
  test("expect: fails with what came back when the text never does", async () => {
    const { srv, port } = await server("ERR\r");
    await expect(sendTcp(`127.0.0.1:${port}`, Buffer.from("PW?\r"), { expect: "PWON", timeoutMs: 300 })).rejects.toThrow(/no reply containing "PWON".*ERR/);
    srv.close();
  });
  test("connection refused is an error that names the target", async () => {
    const { srv, port } = await server();
    srv.close();
    await Bun.sleep(20);
    await expect(sendTcp(`127.0.0.1:${port}`, Buffer.from("x"), { timeoutMs: 1000 })).rejects.toThrow(new RegExp(`tcp 127.0.0.1:${port}`));
  });
  test("a target without a port is refused", async () => {
    await expect(sendSocket("tcp", "127.0.0.1", Buffer.from("x"), { timeoutMs: 100 })).rejects.toThrow(/host:port/);
    await expect(sendSocket("udp", "127.0.0.1", Buffer.from("x"), { timeoutMs: 100 })).rejects.toThrow(/host:port/);
  });
});

describe("udp", () => {
  test("sends one datagram", async () => {
    const sock = createSocket("udp4");
    const got: Buffer[] = [];
    sock.on("message", (m) => got.push(m));
    await new Promise<void>((r) => sock.bind(0, "127.0.0.1", r));
    const port = sock.address().port;
    await sendUdp(`127.0.0.1:${port}`, Buffer.from([0x41, 0x72, 0x74, 0]), { timeoutMs: 2000 });
    await until(() => got.length > 0);
    expect([...got[0]!]).toEqual([0x41, 0x72, 0x74, 0]);
    sock.close();
  });
});
