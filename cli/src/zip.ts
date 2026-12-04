// Minimal ZIP reader: stored/deflated entries, PKWARE "ZipCrypto" (ETS4/ETS5 project passwords) and
// WinZip AES (ETS6). Uses only node:zlib and node:crypto. No ZIP64 (ETS archives don't need it).

import { createCipheriv, createHmac, pbkdf2Sync, timingSafeEqual } from "node:crypto";
import { inflateRawSync } from "node:zlib";

export interface ZipEntry {
  name: string;
  method: number; // 0 stored, 8 deflate, 99 = AES wrapper (real method in aes.method)
  flags: number;
  crc: number;
  compressedSize: number;
  size: number;
  offset: number; // local header
  dosTime: number;
  aes?: { strength: 1 | 2 | 3; method: number; version: number };
  encrypted: boolean;
}

export class PasswordError extends Error {}

export class Zip {
  readonly entries: ZipEntry[] = [];

  constructor(private readonly buf: Buffer) {
    const eocd = findEocd(buf);
    const count = buf.readUInt16LE(eocd + 10);
    let p = buf.readUInt32LE(eocd + 16);
    if (p === 0xffffffff) throw new Error("ZIP64 archives are not supported");
    for (let n = 0; n < count; n++) {
      if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("corrupt ZIP: bad central directory");
      const flags = buf.readUInt16LE(p + 8);
      const nameLen = buf.readUInt16LE(p + 28);
      const extraLen = buf.readUInt16LE(p + 30);
      const commentLen = buf.readUInt16LE(p + 32);
      const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
      const extra = buf.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen);
      this.entries.push({
        name,
        flags,
        method: buf.readUInt16LE(p + 10),
        dosTime: buf.readUInt16LE(p + 12),
        crc: buf.readUInt32LE(p + 16),
        compressedSize: buf.readUInt32LE(p + 20),
        size: buf.readUInt32LE(p + 24),
        offset: buf.readUInt32LE(p + 42),
        encrypted: (flags & 1) === 1,
        aes: aesExtra(extra),
      });
      p += 46 + nameLen + extraLen + commentLen;
    }
  }

  /** Case-insensitive lookup ("Project.xml" in ETS4, "project.xml" later). */
  get(name: string): ZipEntry | undefined {
    const n = name.toLowerCase();
    return this.entries.find((e) => e.name.toLowerCase() === n);
  }

  /**
   * Entry contents. Encrypted entries try each password in turn; a wrong one is detected by the
   * AES verifier/HMAC or the ZipCrypto check byte + CRC. Throws PasswordError if none fits.
   */
  read(entry: ZipEntry, passwords: string[] = []): Buffer {
    const b = this.buf;
    const local = entry.offset;
    if (b.readUInt32LE(local) !== 0x04034b50) throw new Error(`corrupt ZIP: bad local header for ${entry.name}`);
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const data = b.subarray(start, start + entry.compressedSize);
    if (!entry.encrypted) return finish(entry, entry.method, data);
    if (!passwords.length) throw new PasswordError(`${entry.name} is password protected`);
    for (const pw of passwords) {
      const out = entry.aes ? aesDecrypt(entry, data, pw) : zipCryptoDecrypt(entry, data, pw);
      if (!out) continue;
      try {
        return finish(entry, entry.aes ? entry.aes.method : entry.method, out);
      } catch {
        // check byte matched by chance (1/256) but inflate/CRC failed: wrong password
      }
    }
    throw new PasswordError(`wrong password for ${entry.name}`);
  }
}

function findEocd(buf: Buffer): number {
  for (let p = buf.length - 22; p >= Math.max(0, buf.length - 22 - 0xffff); p--) {
    if (buf.readUInt32LE(p) === 0x06054b50) return p;
  }
  throw new Error("not a ZIP file (a .knxproj is a ZIP export from ETS)");
}

function aesExtra(extra: Buffer): ZipEntry["aes"] {
  for (let p = 0; p + 4 <= extra.length; ) {
    const id = extra.readUInt16LE(p);
    const len = extra.readUInt16LE(p + 2);
    if (id === 0x9901 && len >= 7) {
      return { version: extra.readUInt16LE(p + 4), strength: extra[p + 8] as 1 | 2 | 3, method: extra.readUInt16LE(p + 9) };
    }
    p += 4 + len;
  }
  return undefined;
}

function finish(entry: ZipEntry, method: number, data: Buffer): Buffer {
  let out: Buffer;
  if (method === 0) out = Buffer.from(data);
  else if (method === 8) out = inflateRawSync(data);
  else throw new Error(`${entry.name}: unsupported compression method ${method}`);
  // AE-2 stores no CRC (crc = 0); the HMAC already authenticated the data
  if (!(entry.aes && entry.aes.version === 2) && crc32(out) !== entry.crc) throw new Error(`${entry.name}: CRC mismatch`);
  return out;
}

// --- CRC32 (also the ZipCrypto key schedule) ---

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

const crcByte = (crc: number, b: number) => (CRC_TABLE[(crc ^ b) & 0xff]! ^ (crc >>> 8)) >>> 0;

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = crcByte(c, data[i]!);
  return (c ^ 0xffffffff) >>> 0;
}

// --- PKWARE traditional encryption ---

export class ZipCryptoKeys {
  k0 = 0x12345678;
  k1 = 0x23456789;
  k2 = 0x34567890;
  constructor(password: Uint8Array) {
    for (const b of password) this.update(b);
  }
  update(b: number) {
    this.k0 = crcByte(this.k0, b);
    this.k1 = (Math.imul((this.k1 + (this.k0 & 0xff)) >>> 0, 134775813) + 1) >>> 0;
    this.k2 = crcByte(this.k2, this.k1 >>> 24);
  }
  stream(): number {
    const t = (this.k2 | 2) & 0xffff;
    return (Math.imul(t, t ^ 1) >>> 8) & 0xff;
  }
  decryptByte(c: number): number {
    const p = c ^ this.stream();
    this.update(p);
    return p;
  }
}

function zipCryptoDecrypt(entry: ZipEntry, data: Buffer, password: string): Buffer | undefined {
  if (data.length < 12) return undefined;
  const keys = new ZipCryptoKeys(Buffer.from(password, "utf8"));
  let last = 0;
  for (let i = 0; i < 12; i++) last = keys.decryptByte(data[i]!);
  // check byte: high byte of the CRC, or of the DOS time when sizes/CRC come in a data descriptor (flag bit 3)
  const check = entry.flags & 8 ? (entry.dosTime >>> 8) & 0xff : entry.crc >>> 24;
  if (last !== check) return undefined;
  const out = Buffer.allocUnsafe(data.length - 12);
  for (let i = 12; i < data.length; i++) out[i - 12] = keys.decryptByte(data[i]!);
  return out;
}

// --- WinZip AES (AE-1/AE-2): PBKDF2-SHA1 keys, AES-CTR with little-endian counter, HMAC-SHA1 (10 bytes) ---

function aesDecrypt(entry: ZipEntry, data: Buffer, password: string): Buffer | undefined {
  const keyLen = { 1: 16, 2: 24, 3: 32 }[entry.aes!.strength];
  if (!keyLen) throw new Error(`${entry.name}: unknown AES strength`);
  const saltLen = keyLen / 2;
  const salt = data.subarray(0, saltLen);
  const verifier = data.subarray(saltLen, saltLen + 2);
  const body = data.subarray(saltLen + 2, data.length - 10);
  const mac = data.subarray(data.length - 10);
  const dk = pbkdf2Sync(Buffer.from(password, "utf8"), salt, 1000, keyLen * 2 + 2, "sha1");
  if (!dk.subarray(keyLen * 2).equals(verifier)) return undefined;
  const hmac = createHmac("sha1", dk.subarray(keyLen, keyLen * 2)).update(body).digest().subarray(0, 10);
  if (!timingSafeEqual(hmac, mac)) return undefined;
  return aesCtrLE(dk.subarray(0, keyLen), body);
}

/** WinZip's CTR mode: 16-byte little-endian counter starting at 1 (Node's aes-ctr counts big-endian). */
export function aesCtrLE(key: Buffer, data: Buffer): Buffer {
  const blocks = Math.ceil(data.length / 16);
  const counters = Buffer.alloc(blocks * 16);
  for (let i = 0; i < blocks; i++) {
    // counter = i + 1 as a 128-bit little-endian integer; 2^32 blocks (64 GiB) would be needed to carry past 4 bytes
    counters.writeUInt32LE((i + 1) >>> 0, i * 16);
  }
  const ecb = createCipheriv(`aes-${key.length * 8}-ecb`, key, null).setAutoPadding(false);
  const stream = Buffer.concat([ecb.update(counters), ecb.final()]);
  const out = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[i]! ^ stream[i]!;
  return out;
}
