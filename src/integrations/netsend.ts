// The tcp and udp actions: send bytes to host:port. TCP connects, sends and closes (or waits for a reply that contains `expect`);
// UDP sends one datagram (broadcast addresses work). For devices with a simple text or binary protocol: receivers, projectors,
// relay boards, Art-Net nodes, serial gateways (ser2net).

import { createConnection } from "node:net";
import { createSocket } from "node:dgram";
import { splitHostPort } from "../operators/netsend";

export interface SocketOptions {
  expect?: string; // tcp: wait for a reply containing this text
  timeoutMs: number;
}

export function sendTcp(target: string, data: Buffer, o: SocketOptions): Promise<void> {
  const hp = splitHostPort(target);
  if (!hp) return Promise.reject(new Error(`tcp: "${target}" is not host:port`));
  return new Promise((resolve, reject) => {
    let got = "";
    let end = false;
    const sock = createConnection({ host: hp.host, port: hp.port });
    const done = (err?: Error) => {
      if (end) return;
      end = true;
      clearTimeout(timer);
      sock.destroy();
      err ? reject(new Error(`tcp ${target}: ${err.message}`)) : resolve();
    };
    const timer = setTimeout(
      () => done(new Error(o.expect === undefined ? `no connection in ${o.timeoutMs} ms` : `no reply containing ${JSON.stringify(o.expect)} in ${o.timeoutMs} ms${got ? ` (got ${JSON.stringify(got.slice(0, 80))})` : ""}`)),
      o.timeoutMs,
    );
    sock.on("error", (e) => done(e));
    sock.on("connect", () => (o.expect === undefined ? sock.end(data) : sock.write(data)));
    sock.on("data", (d) => {
      got += d.toString("utf8");
      if (o.expect !== undefined && got.includes(o.expect)) done();
    });
    sock.on("close", () => done(o.expect === undefined ? undefined : new Error(`closed before a reply containing ${JSON.stringify(o.expect)}${got ? ` (got ${JSON.stringify(got.slice(0, 80))})` : ""}`)));
  });
}

export function sendUdp(target: string, data: Buffer, o: SocketOptions): Promise<void> {
  const hp = splitHostPort(target);
  if (!hp) return Promise.reject(new Error(`udp: "${target}" is not host:port`));
  return new Promise((resolve, reject) => {
    const sock = createSocket(hp.host.includes(":") ? "udp6" : "udp4");
    let end = false;
    const done = (err?: Error | null) => {
      if (end) return;
      end = true;
      clearTimeout(timer);
      sock.close();
      err ? reject(new Error(`udp ${target}: ${err.message}`)) : resolve();
    };
    const timer = setTimeout(() => done(new Error(`not sent in ${o.timeoutMs} ms`)), o.timeoutMs);
    sock.on("error", done);
    sock.bind(() => {
      try {
        sock.setBroadcast(true);
      } catch {
        // an IPv6 socket has no broadcast; unicast and multicast still work
      }
      sock.send(data, hp.port, hp.host, done);
    });
  });
}

export const sendSocket = (proto: "tcp" | "udp", target: string, data: Buffer, o: SocketOptions) => (proto === "tcp" ? sendTcp : sendUdp)(target, data, o);
