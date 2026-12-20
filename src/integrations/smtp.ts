// Outgoing mail for the `email` action: a hand-written SMTP client (RFC 5321) over node:net / node:tls. Implicit TLS
// (465) or STARTTLS (587), AUTH PLAIN or LOGIN, one short connection per message. The message is text/plain UTF-8,
// quoted-printable (base64 when mostly non-Latin), with an encoded-word subject and the usual RFC 5322 headers.

import { randomBytes } from "node:crypto";
import { isIP, type Socket } from "node:net";
import type { MailAccountConfig } from "../core/config";
import { metrics } from "../core/metrics";
import { log } from "../core/log";
import { encodeBase64, encodeQP, encodeWord, formatAddress, openSocket, parseAddress, Reader, resolveServer, rfc5322Date, startTls, type MailServer } from "./mail";

export interface OutgoingMail {
  from: string; // "Name <a@example.com>" or an address
  to: { name?: string; address: string }[];
  subject: string;
  text: string;
  date?: Date;
  /** Files to send along (a camera picture): the message becomes multipart/mixed. */
  attachments?: { name: string; mime: string; bytes: Uint8Array }[];
}

const clean = (s: string) => s.replace(/[\r\n]+/g, " "); // no header injection through templates

/** The message as sent after DATA (CRLF lines, before dot-stuffing). */
export function buildMessage(m: OutgoingMail): string {
  const from = parseAddress(m.from);
  if (!from) throw new Error(`email: sender "${m.from}" is not an address`);
  const domain = from.address.split("@")[1]!;
  const nonLatin = [...m.text].filter((c) => c.codePointAt(0)! > 0xff).length;
  const base64 = nonLatin > m.text.length / 3;
  const top = [
    `From: ${formatAddress(from)}`,
    `To: ${m.to.map(formatAddress).join(", ")}`,
    `Subject: ${encodeWord(clean(m.subject))}`,
    `Date: ${rfc5322Date(m.date ?? new Date())}`,
    `Message-ID: <${Date.now().toString(36)}.${randomBytes(8).toString("hex")}@${domain}>`,
    "MIME-Version: 1.0",
  ];
  const textPart = [`Content-Type: text/plain; charset=utf-8`, `Content-Transfer-Encoding: ${base64 ? "base64" : "quoted-printable"}`];
  const body = base64 ? encodeBase64(m.text) : encodeQP(m.text);
  if (!m.attachments?.length) return `${[...top, ...textPart].join("\r\n")}\r\n\r\n${body}`;
  const boundary = `knx-actions-${randomBytes(12).toString("hex")}`; // random: it can't appear in the base64 of a picture
  const parts = [
    `--${boundary}\r\n${textPart.join("\r\n")}\r\n\r\n${body}`,
    ...m.attachments.map((a) => {
      const name = clean(a.name).replace(/["\\]/g, "_");
      const data = (Buffer.from(a.bytes).toString("base64").match(/.{1,76}/g) ?? []).join("\r\n");
      return `--${boundary}\r\nContent-Type: ${a.mime}; name="${name}"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="${name}"\r\n\r\n${data}`;
    }),
  ];
  return `${[...top, `Content-Type: multipart/mixed; boundary="${boundary}"`].join("\r\n")}\r\n\r\n${parts.join("\r\n")}\r\n--${boundary}--`;
}

/** A line starting with "." gets a second one (RFC 5321 4.5.2); the end marker is added by the caller. */
export const dotStuff = (data: string) => data.replace(/(^|\r\n)\./g, "$1..");

interface Reply {
  code: number;
  lines: string[];
}

async function reply(r: Reader, timeoutMs: number): Promise<Reply> {
  const lines: string[] = [];
  for (;;) {
    const l = (await r.line(timeoutMs)).toString("utf8");
    const m = /^(\d{3})([ -]?)(.*)$/.exec(l);
    if (!m) throw new Error(`smtp: unexpected reply "${l.slice(0, 80)}"`);
    lines.push(m[3]!);
    if (m[2] !== "-") return { code: Number(m[1]), lines };
  }
}

/** Send one message. Throws with the server's reply on a refusal (no secrets in the message). */
export async function sendSmtp(s: MailServer, m: OutgoingMail): Promise<void> {
  const from = parseAddress(m.from)!;
  const data = buildMessage(m); // before connecting: a bad sender fails without a connection
  let sock: Socket = await openSocket(s);
  let r = new Reader(sock);
  const cmd = async (line: string | null, ok: number[], what: string) => {
    if (line !== null) sock.write(`${line}\r\n`);
    const rep = await reply(r, s.timeoutMs).catch((e: Error) => {
      throw new Error(`smtp ${s.host} ${what}: ${e.message}`);
    });
    if (!ok.includes(rep.code)) throw new Error(`smtp ${s.host} ${what}: ${rep.code} ${rep.lines.join(" ").slice(0, 200)}`);
    return rep;
  };
  try {
    await cmd(null, [220], "greeting");
    const local = (sock.localAddress ?? "127.0.0.1").replace(/^::ffff:/, "");
    const ehlo = `EHLO [${isIP(local) === 6 ? `IPv6:${local}` : local}]`; // address literal: no host name to leak or get wrong
    let ext = (await cmd(ehlo, [250], "EHLO")).lines;
    if (s.tls === "starttls") {
      if (!ext.some((l) => /^STARTTLS\b/i.test(l))) throw new Error(`smtp ${s.host}: the server doesn't offer STARTTLS`);
      await cmd("STARTTLS", [220], "STARTTLS");
      r.detach();
      sock = await startTls(sock, s);
      r = new Reader(sock);
      ext = (await cmd(ehlo, [250], "EHLO")).lines;
    }
    if (s.user !== undefined) {
      const mechs = (ext.find((l) => /^AUTH[ =]/i.test(l)) ?? "").toUpperCase().split(/[ =]+/).slice(1);
      const b64 = (x: string) => Buffer.from(x).toString("base64");
      if (mechs.includes("LOGIN") && !mechs.includes("PLAIN")) {
        await cmd("AUTH LOGIN", [334], "AUTH LOGIN");
        await cmd(b64(s.user), [334], "AUTH LOGIN");
        await cmd(b64(s.password ?? ""), [235], "AUTH LOGIN");
      } else await cmd(`AUTH PLAIN ${b64(`\0${s.user}\0${s.password ?? ""}`)}`, [235], "AUTH PLAIN");
    }
    await cmd(`MAIL FROM:<${from.address}>`, [250], "MAIL FROM");
    for (const t of m.to) await cmd(`RCPT TO:<${t.address}>`, [250, 251], `RCPT TO ${t.address}`);
    await cmd("DATA", [354], "DATA");
    sock.write(`${dotStuff(data)}\r\n.\r\n`);
    await cmd(null, [250], "end of data");
    sock.write("QUIT\r\n");
    await reply(r, 2000).catch(() => {}); // the message is accepted; a missing 221 doesn't matter
  } finally {
    r.detach();
    sock.destroy();
  }
}

/** The account an email action uses: the named one, else the only one with smtp. */
export function smtpAccount(mail: Record<string, MailAccountConfig> | undefined, account?: string): [string, MailAccountConfig] {
  const withSmtp = Object.entries(mail ?? {}).filter(([, a]) => a.smtp);
  const hit = account !== undefined ? withSmtp.find(([n]) => n === account) : withSmtp.length === 1 ? withSmtp[0] : undefined;
  if (!hit) throw new Error(account !== undefined ? `email: mail account "${account}" has no smtp` : "email: no (single) mail account with smtp");
  return hit;
}

/** email action: resolve the account, send, count. */
export async function sendMail(mail: Record<string, MailAccountConfig> | undefined, account: string | undefined, m: Omit<OutgoingMail, "from">): Promise<void> {
  const [name, acc] = smtpAccount(mail, account);
  try {
    await sendSmtp(resolveServer(acc, acc.smtp!, "smtp"), { ...m, from: acc.from ?? acc.user ?? "" });
    metrics.mailSent.inc({ account: name, result: "ok" });
    log.info(`email via ${name} to ${m.to.map((t) => t.address).join(", ")}: ${clean(m.subject)}`);
  } catch (e) {
    metrics.mailSent.inc({ account: name, result: "error" });
    if (!/: \d{3} /.test((e as Error).message)) metrics.mailErrors.inc({ account: name, protocol: "smtp" }); // not a refusal: connect, TLS, timeout
    throw e;
  }
}
