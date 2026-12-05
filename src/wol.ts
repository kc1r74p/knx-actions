// Wake-on-LAN: UDP "magic packet" = 6 x 0xFF + the target MAC 16 times, sent as a broadcast.

import { createSocket } from "node:dgram";

const MAC = /^[0-9a-f]{2}([:-]?)[0-9a-f]{2}(\1[0-9a-f]{2}){4}$/i;

export const isMac = (s: unknown) => typeof s === "string" && MAC.test(s.trim());

/** "aa:bb:cc:dd:ee:ff" (also "-" or no separators) -> 102-byte magic packet. */
export function magicPacket(mac: string): Buffer {
  if (!isMac(mac)) throw new Error(`wol: "${mac}" is not a MAC address like aa:bb:cc:dd:ee:ff`);
  const bytes = Buffer.from(mac.trim().replace(/[:-]/g, ""), "hex");
  const pkt = Buffer.alloc(6 + 16 * 6, 0xff);
  for (let i = 0; i < 16; i++) bytes.copy(pkt, 6 + i * 6);
  return pkt;
}

/** Send the magic packet to address:port (default: limited broadcast, port 9). */
export function sendWol(mac: string, address = "255.255.255.255", port = 9): Promise<void> {
  const pkt = magicPacket(mac);
  return new Promise((resolve, reject) => {
    const sock = createSocket("udp4");
    const done = (err?: Error | null) => {
      sock.close();
      err ? reject(new Error(`wol ${mac} -> ${address}:${port}: ${err.message}`)) : resolve();
    };
    sock.on("error", done);
    sock.bind(() => {
      sock.setBroadcast(true);
      sock.send(pkt, port, address, done);
    });
  });
}
