// Shared by smtp.ts and imap.ts: the socket reader (lines and literals, with timeouts), TLS connect/upgrade, and
// the MIME bits: RFC 2047 encoded words, quoted-printable, base64, charsets, addresses, a small body decoder
// (multipart: the first text/plain part, else text/html without tags). Hand-written, no mail library.

import { readFileSync } from "node:fs";
import { connect as netConnect, isIP, type Socket } from "node:net";
import { connect as tlsConnect, type ConnectionOptions } from "node:tls";
import type { MailAccountConfig, MailServerConfig } from "../core/config";
import { parseDuration } from "../core/config";

export type TlsMode = "implicit" | "starttls" | "none";

/** A resolved server: what smtp.ts / imap.ts connect to. */
export interface MailServer {
  host: string;
  port: number;
  tls: TlsMode;
  user?: string;
  password?: string;
  timeoutMs: number;
  /** Extra TLS options (tests: a CA for a local certificate). */
  tlsOptions?: ConnectionOptions;
}

/** Account + server section -> MailServer; the port follows the TLS mode and the other way round. */
export function resolveServer(acc: MailAccountConfig, s: MailServerConfig, kind: "smtp" | "imap"): MailServer {
  const implicitPort = kind === "smtp" ? 465 : 993;
  const plainPort = kind === "smtp" ? 587 : 143;
  const tls: TlsMode = s.tls ?? (s.port === undefined || s.port === implicitPort ? "implicit" : "starttls");
  const port = s.port ?? (tls === "implicit" ? implicitPort : tls === "starttls" ? plainPort : kind === "smtp" ? 25 : 143);
  const user = s.user ?? acc.user;
  const password = s.password ?? acc.password;
  const ca = s.ca ?? acc.ca; // a PEM file; verification stays on, the file only says whom to trust
  return { host: s.host, port, tls, ...(ca !== undefined && { tlsOptions: { ca: readFileSync(ca) } }), ...(user !== undefined && { user }), ...(password !== undefined && { password }), timeoutMs: parseDuration(s.timeout ?? "30s")! };
}

export class TimeoutError extends Error {}

/** Buffers a socket's data; line() and bytes() wait for enough of it. */
export class Reader {
  private buf = Buffer.alloc(0);
  private wake?: () => void;
  private failure?: Error;
  private onData = (d: Buffer) => {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : Buffer.from(d);
    this.wake?.();
  };
  private onError = (e: Error) => {
    this.failure ??= e;
    this.wake?.();
  };
  private onClose = () => {
    this.failure ??= new Error("connection closed");
    this.wake?.();
  };

  constructor(readonly sock: Socket) {
    sock.on("data", this.onData);
    sock.on("error", this.onError);
    sock.on("close", this.onClose);
  }

  /** Stop listening (before a STARTTLS upgrade takes the socket over). */
  detach() {
    this.sock.off("data", this.onData);
    this.sock.off("error", this.onError);
    this.sock.off("close", this.onClose);
  }

  private async until<T>(take: () => T | undefined, timeoutMs: number): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const v = take();
      if (v !== undefined) return v;
      if (this.failure) throw this.failure;
      const left = deadline - Date.now();
      if (left <= 0) throw new TimeoutError("timeout");
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
      this.wake = undefined;
    }
  }

  /** The next line, without CRLF (LF alone is accepted too). */
  line(timeoutMs: number): Promise<Buffer> {
    return this.until(() => {
      const i = this.buf.indexOf(10);
      if (i < 0) return undefined;
      const line = this.buf.subarray(0, i > 0 && this.buf[i - 1] === 13 ? i - 1 : i);
      this.buf = this.buf.subarray(i + 1);
      return Buffer.from(line);
    }, timeoutMs);
  }

  /** Exactly n bytes (an IMAP literal). */
  bytes(n: number, timeoutMs: number): Promise<Buffer> {
    return this.until(() => {
      if (this.buf.length < n) return undefined;
      const out = Buffer.from(this.buf.subarray(0, n));
      this.buf = this.buf.subarray(n);
      return out;
    }, timeoutMs);
  }
}

const servername = (host: string) => (isIP(host) ? undefined : host); // SNI takes names only

/** TCP or implicit TLS connection; rejects on error or timeout. */
export function openSocket(s: MailServer): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const secure = s.tls === "implicit";
    const sock: Socket = secure
      ? tlsConnect({ host: s.host, port: s.port, servername: servername(s.host), ...s.tlsOptions })
      : netConnect({ host: s.host, port: s.port });
    const timer = setTimeout(() => fail(new Error(`connect ${s.host}:${s.port}: timeout`)), s.timeoutMs);
    const fail = (e: Error) => {
      clearTimeout(timer);
      sock.destroy();
      reject(e);
    };
    sock.once("error", fail);
    sock.once(secure ? "secureConnect" : "connect", () => {
      clearTimeout(timer);
      sock.off("error", fail);
      resolve(sock);
    });
  });
}

/** Upgrade a plain connection after STARTTLS. */
export function startTls(sock: Socket, s: MailServer): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const t = tlsConnect({ socket: sock, servername: servername(s.host), ...s.tlsOptions });
    const timer = setTimeout(() => fail(new Error("STARTTLS: TLS handshake timeout")), s.timeoutMs);
    const fail = (e: Error) => {
      clearTimeout(timer);
      t.destroy();
      reject(e);
    };
    t.once("error", fail);
    t.once("secureConnect", () => {
      clearTimeout(timer);
      t.off("error", fail);
      resolve(t);
    });
  });
}

// ---- MIME ----

/** Bytes in a charset -> text; unknown charsets fall back to latin1 (never throws). */
export function decodeCharset(bytes: Uint8Array, charset = "utf-8"): string {
  const cs = charset.trim().replace(/^"|"$/g, "").toLowerCase();
  if (/^(us-ascii|ascii|iso-8859-1|latin1|l1)$/.test(cs)) return Buffer.from(bytes).toString("latin1");
  try {
    return new TextDecoder((cs || "utf-8") as "utf-8").decode(bytes);
  } catch {
    return Buffer.from(bytes).toString("latin1");
  }
}

/** Quoted-printable -> bytes. `s` holds one character per byte (latin1). */
export function decodeQP(s: string, header = false): Buffer {
  const t = (header ? s.replace(/_/g, " ") : s).replace(/[ \t]+(?=\r?\n)/g, "").replace(/=\r?\n/g, "");
  const out: number[] = [];
  for (let i = 0; i < t.length; i++) {
    const hex = t[i] === "=" ? t.slice(i + 1, i + 3) : "";
    if (/^[0-9a-f]{2}$/i.test(hex)) {
      out.push(parseInt(hex, 16));
      i += 2;
    } else out.push(t.charCodeAt(i) & 0xff);
  }
  return Buffer.from(out);
}

/** RFC 2047: "=?UTF-8?B?...?= =?ISO-8859-1?Q?...?=" -> text; whitespace between two encoded words is dropped. */
export function decodeWords(s: string): string {
  return s
    .replace(/(\?=)\s+(?==\?)/g, "$1")
    .replace(/=\?([^?\s]+)\?([bq])\?([^?\s]*)\?=/gi, (_, charset: string, enc: string, text: string) => {
      const bytes = enc.toLowerCase() === "b" ? Buffer.from(text, "base64") : decodeQP(text, true);
      return decodeCharset(bytes, charset.replace(/\*.*$/, "")); // "UTF-8*en": language tag
    });
}

/** Header text -> an encoded word (UTF-8, base64) when not plain ASCII; chunks stay within 75 characters. */
export function encodeWord(s: string): string {
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const words: string[] = [];
  let chunk = "";
  for (const ch of s) {
    // 45 bytes -> 60 base64 characters; never split a character
    if (Buffer.byteLength(chunk + ch) > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString("base64")}?=`).join("\r\n ");
}

/** Text -> quoted-printable (UTF-8), CRLF lines, soft breaks at 76 characters. */
export function encodeQP(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const bytes = Buffer.from(line);
      let out = "";
      let cur = "";
      bytes.forEach((b, i) => {
        const last = i === bytes.length - 1;
        const tok = (b >= 33 && b <= 126 && b !== 61) || ((b === 32 || b === 9) && !last) ? String.fromCharCode(b) : `=${b.toString(16).toUpperCase().padStart(2, "0")}`;
        if (cur.length + tok.length > 75) {
          out += `${cur}=\r\n`;
          cur = "";
        }
        cur += tok;
      });
      return out + cur;
    })
    .join("\r\n");
}

/** Base64 in 76-character lines. */
export const encodeBase64 = (text: string) => (Buffer.from(text).toString("base64").match(/.{1,76}/g) ?? []).join("\r\n");

/** "Name <a@example.com>" or "a@example.com" -> parts; undefined when it isn't an address. */
export function parseAddress(s: string): { name?: string; address: string } | undefined {
  const addr = /^[^\s<>@",;]+@[^\s<>@",;]+$/;
  const t = s.trim();
  if (addr.test(t)) return { address: t };
  const m = /^(?:"((?:[^"\\]|\\.)*)"|([^<>"]*?))\s*<([^<>\s]+)>$/.exec(t);
  if (!m || !addr.test(m[3]!)) return undefined;
  const name = (m[1]?.replace(/\\(.)/g, "$1") ?? m[2] ?? "").trim();
  return { ...(name && { name }), address: m[3]! };
}

/** An address for a header: the name quoted or encoded as needed. */
export function formatAddress(a: { name?: string; address: string }): string {
  if (!a.name) return a.address;
  const name = /^[\x20-\x7e]*$/.test(a.name) ? (/^[\w !#$%&'*+\-/=?^`{|}~]*$/.test(a.name) ? a.name : `"${a.name.replace(/["\\]/g, "\\$&")}"`) : encodeWord(a.name);
  return `${name} <${a.address}>`;
}

/** A list of recipients ("a@example.com, B <b@example.com>" or several entries) -> addresses; throws on a bad one. */
export function recipients(v: unknown): { name?: string; address: string }[] {
  const list = (Array.isArray(v) ? v : [v]).flatMap((x) => String(x ?? "").split(/[,;](?=(?:[^"]*"[^"]*")*[^"]*$)/));
  const out = list
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const a = parseAddress(x.replace(/[\r\n]/g, " "));
      if (!a) throw new Error(`email: "${x}" is not an email address`);
      return a;
    });
  if (!out.length) throw new Error("email: no recipient");
  return out;
}

const pad = (n: number) => String(n).padStart(2, "0");
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** RFC 5322 date in local time: "Sat, 12 Dec 2026 11:23:50 +0100". */
export function rfc5322Date(d: Date): string {
  const off = -d.getTimezoneOffset();
  const zone = `${off < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(off) / 60))}${pad(Math.abs(off) % 60)}`;
  return `${DAYS[d.getDay()]}, ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${zone}`;
}

/** Header block -> lower-case name -> value (unfolded; the first of repeated headers wins). */
export function parseHeaders(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of block.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const m = /^([!-9;-~]+):\s*(.*)$/.exec(line);
    if (m && !(m[1]!.toLowerCase() in out)) out[m[1]!.toLowerCase()] = m[2]!.trim();
  }
  return out;
}

/** "text/plain; charset=utf-8; format=flowed" -> type + parameters (lower-case names). */
export function contentType(v: string | undefined): { type: string; params: Record<string, string> } {
  const [type, ...rest] = (v ?? "text/plain").split(";");
  const params: Record<string, string> = {};
  for (const p of rest) {
    const m = /^\s*([\w*-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s;]*))/.exec(p);
    if (m) params[m[1]!.toLowerCase()] = m[2]?.replace(/\\(.)/g, "$1") ?? m[3] ?? "";
  }
  return { type: (type ?? "").trim().toLowerCase() || "text/plain", params };
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** HTML -> text: no style/script, tags become spaces, entities decoded. */
export function htmlText(html: string): string {
  return html
    .replace(/<(style|script|head)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
        return Number.isFinite(n) && n <= 0x10ffff ? String.fromCodePoint(n) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    });
}

/** One body part (raw bytes as latin1 text) with its headers -> text. */
function decodePart(headers: Record<string, string>, raw: string, depth = 0): { text: string; html: boolean } | undefined {
  const ct = contentType(headers["content-type"]);
  if (ct.type.startsWith("multipart/") && ct.params.boundary && depth < 5) {
    const b = ct.params.boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const end = new RegExp(`(?:^|\\r?\\n)--${b}--`).exec(raw);
    const parts = (end ? raw.slice(0, end.index) : raw).split(new RegExp(`(?:^|\\r?\\n)--${b}[ \\t]*(?:\\r?\\n|$)`)); // no epilogue
    let html: { text: string; html: boolean } | undefined;
    for (const p of parts.slice(1)) {
      const split = /\r?\n\r?\n/.exec(p);
      const h = parseHeaders(split ? p.slice(0, split.index) : p);
      const body = split ? p.slice(split.index + split[0].length) : "";
      if (/^attachment/i.test(h["content-disposition"] ?? "")) continue;
      const got = decodePart(h, body, depth + 1);
      if (got && !got.html) return got;
      html ??= got;
    }
    return html;
  }
  if (ct.type !== "text/plain" && ct.type !== "text/html") return undefined;
  const enc = (headers["content-transfer-encoding"] ?? "").toLowerCase().trim();
  const bytes = enc === "base64" ? Buffer.from(raw.replace(/[^A-Za-z0-9+/=]/g, ""), "base64") : enc === "quoted-printable" ? decodeQP(raw) : Buffer.from(raw, "latin1");
  const text = decodeCharset(bytes, ct.params.charset ?? "utf-8");
  return ct.type === "text/html" ? { text: htmlText(text), html: true } : { text, html: false };
}

/** A message body (raw bytes) with its top-level headers -> readable text (empty when there is none). */
export function bodyText(headers: Record<string, string>, raw: Uint8Array): string {
  return (decodePart(headers, Buffer.from(raw).toString("latin1"))?.text ?? "").replace(/\r\n/g, "\n");
}

/** Whitespace collapsed, at most `max` characters ("…" when cut). */
export function snippet(text: string, max = 500): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}
