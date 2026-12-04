// Test helper: write small ZIPs (stored/deflated, optionally ZipCrypto or WinZip AES-256 encrypted),
// so tests build their own .knxproj fixtures instead of shipping ETS exports.

import { createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { aesCtrLE, crc32, ZipCryptoKeys } from "./zip";

export interface FileSpec {
  name: string;
  data: string | Buffer;
  encrypt?: { password: string; method: "zipcrypto" | "aes" };
  deflate?: boolean;
}

export function makeZip(files: FileSpec[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const raw = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data);
    const crc = crc32(raw);
    let method = f.deflate === false ? 0 : 8;
    let payload: Buffer = method === 8 ? deflateRawSync(raw) : raw;
    let extra = Buffer.alloc(0);
    let storedCrc = crc;
    if (f.encrypt?.method === "zipcrypto") {
      const keys = new ZipCryptoKeys(Buffer.from(f.encrypt.password));
      const header = randomBytes(12);
      header[11] = crc >>> 24;
      payload = Buffer.from([...header, ...payload].map((p) => {
        const c = p ^ keys.stream();
        keys.update(p);
        return c;
      }));
    } else if (f.encrypt?.method === "aes") {
      const salt = randomBytes(16);
      const dk = pbkdf2Sync(Buffer.from(f.encrypt.password), salt, 1000, 66, "sha1");
      const enc = aesCtrLE(dk.subarray(0, 32), payload);
      const mac = createHmac("sha1", dk.subarray(32, 64)).update(enc).digest().subarray(0, 10);
      payload = Buffer.concat([salt, dk.subarray(64), enc, mac]);
      extra = Buffer.alloc(11);
      extra.writeUInt16LE(0x9901, 0);
      extra.writeUInt16LE(7, 2);
      extra.writeUInt16LE(2, 4); // AE-2: no CRC
      extra.write("AE", 6, "latin1");
      extra[8] = 3; // AES-256
      extra.writeUInt16LE(method, 9);
      method = 99;
      storedCrc = 0;
    }
    const name = Buffer.from(f.name);
    const flags = f.encrypt ? 1 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(storedCrc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(extra.length, 28);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(storedCrc, 16);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(extra.length, 30);
    cd.writeUInt32LE(offset, 42);
    const chunk = Buffer.concat([local, name, extra, payload]);
    locals.push(chunk);
    central.push(Buffer.concat([cd, name, extra]));
    offset += chunk.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}
