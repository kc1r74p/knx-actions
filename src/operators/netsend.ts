// The pure parts of the tcp and udp actions: "host:port" and the bytes to send.

export const MAX_SEND = 4096; // bytes

/** "192.168.1.40:23", "denon.lan:23" or "[::1]:23" -> host and port; null when there is no port or it is out of range. */
export function splitHostPort(s: unknown): { host: string; port: number } | null {
  if (typeof s !== "string") return null;
  const m = /^(?:\[([0-9a-fA-F:.]+)\]|([A-Za-z0-9._-]+)):(\d{1,5})$/.exec(s.trim());
  if (!m) return null;
  const port = Number(m[3]);
  return port >= 1 && port <= 65535 ? { host: (m[1] ?? m[2])!, port } : null;
}

/** "50 57 4F 4E 0D", "0x50,0x57" or "50574f4e0d" -> bytes. Throws on odd length or a non-hex character. */
export function parseHex(s: string): Buffer {
  const t = s.replace(/0x/gi, "").replace(/[\s:,-]/g, "");
  if (!t) throw new Error("hex is empty");
  if (!/^[0-9a-f]*$/i.test(t)) throw new Error(`hex has a character that is not 0-9 or a-f: "${s}"`);
  if (t.length % 2) throw new Error(`hex has an odd number of digits: "${s}"`);
  return Buffer.from(t, "hex");
}

/** What to send: `hex` (bytes) or `send` (UTF-8 text), after `render` filled in the placeholders. */
export function payloadBytes(a: { send?: string; hex?: string }, render: (s: string) => string): Buffer {
  const data = a.hex !== undefined ? parseHex(render(a.hex)) : Buffer.from(render(a.send ?? ""), "utf8");
  if (!data.length) throw new Error("nothing to send");
  if (data.length > MAX_SEND) throw new Error(`${data.length} bytes is more than the limit of ${MAX_SEND}`);
  return data;
}

/** The payload as one short line for the dry run and the trace. */
export function showPayload(a: { send?: string; hex?: string }, render: (s: string) => string): string {
  const s = a.hex !== undefined ? `hex ${render(a.hex)}` : JSON.stringify(render(a.send ?? ""));
  return s.length > 80 ? `${s.slice(0, 79)}…` : s;
}
