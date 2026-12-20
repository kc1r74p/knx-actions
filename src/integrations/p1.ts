// Smart meter P1 port (DSMR 2-5, the Dutch/Belgian/Luxembourg standard; also what a few German and Nordic meters offer): the meter
// sends a text telegram every 1-10 s. A P1 reader on your network (ESP "P1 reader" firmware, a ser2net on a Pi with the USB cable,
// HomeWizard in its TCP mode) serves it on a TCP port. One short connection per poll, like the Modbus and SNMP clients; read-only.
//
//   /ISK5\2M550E-1012
//   1-0:1.8.1(012345.678*kWh)           import, tariff 1 (low)
//   1-0:1.7.0(00.427*kW)                import power now
//   0-1:24.2.1(210101120000W)(00123.456*m3)   gas: the last group is the value
//   !A1B2                               CRC16 of everything before it (DSMR 4+), checked when present

import { createConnection } from "node:net";
import { splitHostPort } from "../operators/netsend";

/** Friendly names for the OBIS codes people use most (DSMR 4/5). Any OBIS code like "1-0:1.8.0" works too. */
export const P1_FIELDS: Record<string, string> = {
  power: "1-0:1.7.0", // kW taken from the grid now
  powerExport: "1-0:2.7.0", // kW fed in now
  import1: "1-0:1.8.1", // kWh, tariff 1 (low / night)
  import2: "1-0:1.8.2", // kWh, tariff 2 (normal / day)
  export1: "1-0:2.8.1",
  export2: "1-0:2.8.2",
  tariff: "0-0:96.14.0", // 1 or 2
  powerL1: "1-0:21.7.0",
  powerL2: "1-0:41.7.0",
  powerL3: "1-0:61.7.0",
  voltageL1: "1-0:32.7.0", // V
  voltageL2: "1-0:52.7.0",
  voltageL3: "1-0:72.7.0",
  currentL1: "1-0:31.7.0", // A
  currentL2: "1-0:51.7.0",
  currentL3: "1-0:71.7.0",
  gas: "0-1:24.2.1", // m³ (DSMR 4/5; the M-Bus channel is the second digit)
};

const OBIS = /^\d-\d{1,2}:\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/** A friendly name or an OBIS code -> the OBIS code; null when it is neither. */
export function obisOf(field: string): string | null {
  return P1_FIELDS[field] ?? (OBIS.test(field) ? field : null);
}

/** CRC16 (polynomial 0xA001, start 0) of the telegram from "/" to "!" inclusive, as DSMR 4+ defines it. */
export function crc16(text: string): number {
  let crc = 0;
  for (const b of Buffer.from(text, "latin1")) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >> 1) ^ 0xa001 : crc >> 1;
  }
  return crc;
}

/** The first complete telegram in `buf` ("/" ... "!" and the rest of that line), or null while it isn't complete. Throws on a bad CRC. */
export function findTelegram(buf: string): { telegram: string; rest: string } | null {
  const start = buf.indexOf("/");
  if (start < 0) return null;
  const bang = buf.indexOf("!", start);
  if (bang < 0) return null;
  const eol = buf.indexOf("\n", bang);
  if (eol < 0) return null;
  const telegram = buf.slice(start, bang + 1);
  const crc = buf.slice(bang + 1, eol).trim();
  const rest = buf.slice(eol + 1);
  if (/^[0-9a-f]{4}$/i.test(crc) && crc16(telegram) !== parseInt(crc, 16)) throw Object.assign(new Error("bad CRC"), { rest });
  return { telegram, rest };
}

/** Telegram -> value per OBIS code: the last (...) group of a line, as a number without its unit when it is one ("00.427*kW" is 0.427). */
export function parseTelegram(telegram: string): Map<string, number | string> {
  const lines: string[] = [];
  for (const l of telegram.split(/\r?\n/)) {
    if (l.startsWith("(") && lines.length) lines[lines.length - 1] += l; // DSMR 2/3: the gas value is on the next line
    else lines.push(l);
  }
  const out = new Map<string, number | string>();
  for (const l of lines) {
    const m = /^(\d-\d{1,2}:\d{1,3}\.\d{1,3}\.\d{1,3})((?:\([^)]*\))+)\s*$/.exec(l);
    if (!m) continue;
    const groups = [...m[2]!.matchAll(/\(([^)]*)\)/g)].map((g) => g[1]!);
    const last = groups[groups.length - 1]!;
    const num = /^(-?\d+(?:\.\d+)?)(?:\*\S+)?$/.exec(last);
    out.set(m[1]!, num ? Number(num[1]) : last);
  }
  return out;
}

export interface P1Target {
  host: string; // "ip" or "ip:port" (default 23)
  field: string;
  timeout?: string;
  scale?: number;
}

/** Connect, wait for one valid telegram, close. */
export function readTelegram(host: string, timeoutMs: number): Promise<string> {
  const hp = splitHostPort(/:\d+$/.test(host) ? host : `${host}:23`);
  if (!hp) return Promise.reject(new Error(`P1: "${host}" is not a host or host:port`));
  return new Promise((resolve, reject) => {
    let buf = "";
    let bad = 0;
    let end = false;
    const sock = createConnection({ host: hp.host, port: hp.port });
    const done = (f: () => void) => {
      if (end) return;
      end = true;
      clearTimeout(timer);
      sock.destroy();
      f();
    };
    const timer = setTimeout(
      () => done(() => reject(new Error(`P1 ${host}: no complete telegram in ${timeoutMs} ms${bad ? ` (${bad} with a bad CRC)` : buf ? " (data, but no telegram: wrong port or baud rate?)" : " (nothing received)"}`))),
      timeoutMs,
    );
    sock.on("error", (e) => done(() => reject(new Error(`P1 ${host}: ${e.message}`))));
    sock.on("close", () => done(() => reject(new Error(`P1 ${host}: connection closed before a telegram arrived`))));
    sock.on("data", (d) => {
      buf += d.toString("latin1");
      for (;;) {
        try {
          const f = findTelegram(buf);
          if (!f) return;
          return done(() => resolve(f.telegram));
        } catch (e) {
          bad++;
          buf = (e as { rest: string }).rest; // skip the bad one and wait for the next
        }
      }
    });
  });
}

/** One value of the next telegram, scaled. */
export async function p1Read(t: P1Target, timeoutMs: number): Promise<number | string> {
  const code = obisOf(t.field);
  if (!code) throw new Error(`P1: unknown field "${t.field}"`);
  const values = parseTelegram(await readTelegram(t.host, timeoutMs));
  const v = values.get(code);
  if (v === undefined) throw new Error(`P1 ${t.host}: the telegram has no ${code} (it has ${[...values.keys()].join(", ") || "no values"})`);
  return typeof v === "number" && t.scale !== undefined ? Math.round(v * t.scale * 1e6) / 1e6 : v;
}
