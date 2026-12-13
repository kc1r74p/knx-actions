// Incoming mail for `mail` triggers: a hand-written IMAP4rev1 client (RFC 3501) over node:net / node:tls. One
// connection per watched account + mailbox: implicit TLS (993) or STARTTLS, AUTHENTICATE PLAIN or LOGIN, SELECT,
// then IMAP IDLE (re-issued every 10 minutes, which also keeps NAT entries alive) or polling with NOOP when the
// server can't IDLE. New messages = UIDs above the highest one known; the first connect only remembers that UID
// (the baseline, like rss.ts: old mail never fires), a reconnect picks up what arrived in between. Per message:
// ENVELOPE and the first 16 KB of the text (BODY.PEEK: the message stays unread), decoded by mail.ts.
// Reconnect with backoff 5 s -> 5 min.

import type { Socket } from "node:net";
import type { MailAccountConfig, Rule } from "../core/config";
import { parseDuration } from "../core/config";
import { metrics } from "../core/metrics";
import { log } from "../core/log";
import { bodyText, decodeWords, openSocket, parseHeaders, Reader, resolveServer, snippet, startTls, TimeoutError, type MailServer } from "./mail";

export type ImapValue = string | Buffer | null | ImapValue[];

/** A new message, as the engine gets it. */
export interface MailMessage {
  account: string;
  mailbox: string;
  uid: number;
  from: string; // "Name <address>" or the address
  address: string; // sender address only
  subject: string;
  date: string; // ISO
  text: string; // snippet: whitespace collapsed, at most 500 characters
  body: string; // decoded text (first 16 KB of the message text) for the body filter
}

/** What the rules that fired want done with the message. */
export interface MailFollowUp {
  seen?: boolean;
  moveTo?: string;
}

const BODY_MAX = 16_384;
const MAX_PER_CHECK = 50; // a flood (mail import, mailbox repair) fires for the newest ones only

/** One IMAP response (a line plus its literals) -> tokens. Atoms keep [sections] with spaces: BODY[HEADER.FIELDS (A B)]. */
export function parseImap(buf: Buffer): ImapValue[] {
  let pos = 0;
  const list = (): ImapValue[] => {
    const out: ImapValue[] = [];
    while (pos < buf.length) {
      const c = buf[pos]!;
      if (c === 32 || c === 13 || c === 10) pos++;
      else if (c === 40) {
        pos++;
        out.push(list());
      } else if (c === 41) {
        pos++;
        return out;
      } else if (c === 34) {
        const bytes: number[] = [];
        for (pos++; pos < buf.length && buf[pos] !== 34; pos++) bytes.push(buf[pos] === 92 && pos + 1 < buf.length ? buf[++pos]! : buf[pos]!);
        pos++;
        out.push(Buffer.from(bytes).toString("utf8"));
      } else if (c === 123 && /^\{(\d+)\+?\}\r\n/.test(buf.subarray(pos, pos + 24).toString("latin1"))) {
        const m = /^\{(\d+)\+?\}\r\n/.exec(buf.subarray(pos, pos + 24).toString("latin1"))!;
        pos += m[0].length;
        out.push(Buffer.from(buf.subarray(pos, pos + Number(m[1]))));
        pos += Number(m[1]);
      } else {
        const start = pos;
        let depth = 0;
        for (; pos < buf.length; pos++) {
          const b = buf[pos]!;
          if (b === 91) depth++;
          else if (b === 93) depth = Math.max(0, depth - 1);
          else if (depth === 0 && (b === 32 || b === 40 || b === 41 || b === 13 || b === 10)) break;
        }
        const atom = buf.subarray(start, pos).toString("utf8");
        out.push(atom.toUpperCase() === "NIL" ? null : atom);
      }
    }
    return out;
  };
  return list();
}

const str = (v: ImapValue | undefined): string => (v === null || v === undefined || Array.isArray(v) ? "" : typeof v === "string" ? v : v.toString("utf8"));

/** A FETCH response -> the message (undefined when it isn't one). */
export function parseFetch(resp: Buffer, account: string, mailbox: string): MailMessage | undefined {
  const t = parseImap(resp);
  if (t[0] !== "*" || str(t[2]).toUpperCase() !== "FETCH" || !Array.isArray(t[3])) return undefined;
  const items = t[3];
  const get = (pred: (k: string) => boolean) => {
    for (let i = 0; i + 1 < items.length; i += 2) if (pred(str(items[i]).toUpperCase())) return items[i + 1];
    return undefined;
  };
  const uid = Number(str(get((k) => k === "UID")));
  const env = get((k) => k === "ENVELOPE");
  if (!Number.isInteger(uid) || !Array.isArray(env)) return undefined;
  const sender = Array.isArray(env[2]) && Array.isArray(env[2][0]) ? env[2][0] : [];
  const name = decodeWords(str(sender[0])).trim();
  const address = sender[2] ? `${str(sender[2])}@${str(sender[3])}` : "";
  const raw = get((k) => k.startsWith("BODY[TEXT]"));
  const head = get((k) => k.startsWith("BODY[HEADER"));
  const headers = parseHeaders(Buffer.isBuffer(head) ? head.toString("latin1") : str(head));
  const body = raw === undefined || raw === null || Array.isArray(raw) ? "" : bodyText(headers, Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "latin1"));
  const dateMs = Date.parse(str(env[0])) || Date.parse(str(get((k) => k === "INTERNALDATE")).replace(/^(\d+)-(\w+)-(\d+)/, "$1 $2 $3"));
  return {
    account,
    mailbox,
    uid,
    from: name && address ? `${name} <${address}>` : address || name,
    address,
    subject: decodeWords(str(env[1])).replace(/\s+/g, " ").trim(),
    date: new Date(Number.isNaN(dateMs) ? Date.now() : dateMs).toISOString(),
    text: snippet(body),
    body,
  };
}

/** Mailbox name in modified UTF-7 (RFC 3501 5.1.3): "Rechnungen/Bezahlt", "&AMQ-rger" for "Ärger". */
export function mutf7(s: string): string {
  return s.replace(/&/g, "&-").replace(/[^\x20-\x7e]+/g, (run) => {
    const b = Buffer.alloc(run.length * 2);
    for (let i = 0; i < run.length; i++) b.writeUInt16BE(run.charCodeAt(i), i * 2);
    return `&${b.toString("base64").replace(/=+$/, "").replace(/\//g, ",")}-`;
  });
}

const quote = (s: string) => `"${s.replace(/[\\"]/g, "\\$&")}"`;

/** NO or BAD for a command: the connection itself is fine. */
export class ImapRefused extends Error {}

async function readResponse(r: Reader, timeoutMs: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  for (;;) {
    const line = await r.line(timeoutMs);
    parts.push(line);
    const m = /\{(\d+)\+?\}$/.exec(line.subarray(-24).toString("latin1"));
    if (!m) return Buffer.concat(parts);
    parts.push(Buffer.from("\r\n"), await r.bytes(Number(m[1]), timeoutMs));
  }
}

class ImapClient {
  private n = 0;
  caps = new Set<string>();
  sawExists = false; // an untagged EXISTS arrived during a command: check again before idling

  constructor(
    public sock: Socket,
    public r: Reader,
    private timeoutMs: number,
  ) {}

  nextTag = () => `K${++this.n}`;

  capsFrom(text: string) {
    const m = /\[CAPABILITY ([^\]]*)\]/i.exec(text) ?? /^\* CAPABILITY (.*)$/im.exec(text);
    if (m) this.caps = new Set(m[1]!.trim().toUpperCase().split(/\s+/));
  }

  read = (timeoutMs = this.timeoutMs) => readResponse(this.r, timeoutMs);

  /** Run a command; untagged responses come back, NO/BAD throw ImapRefused. `cont` answers a "+" continuation. */
  async command(cmd: string, cont?: () => string): Promise<Buffer[]> {
    const tag = this.nextTag();
    this.sock.write(`${tag} ${cmd}\r\n`);
    return this.finish(tag, cmd.split(" ").slice(0, cmd.startsWith("UID ") ? 2 : 1).join(" "), cont);
  }

  async finish(tag: string, what: string, cont?: () => string): Promise<Buffer[]> {
    const untagged: Buffer[] = [];
    for (;;) {
      const resp = await this.read();
      const head = resp.subarray(0, 300).toString("utf8");
      if (head.startsWith(`${tag} `)) {
        const m = /^\S+ (OK|NO|BAD)\b ?(.*)/i.exec(head);
        if (m?.[1]!.toUpperCase() === "OK") {
          this.capsFrom(head);
          return untagged;
        }
        throw new ImapRefused(`${what}: ${(m?.[2] ?? head).slice(0, 200)}`);
      }
      if (head.startsWith("+")) {
        if (!cont) throw new Error(`${what}: unexpected continuation`);
        this.sock.write(`${cont()}\r\n`);
        continue;
      }
      if (/^\* BYE\b/i.test(head)) throw new Error(`server closed the connection: ${head.slice(6, 200)}`);
      if (/^\* CAPABILITY\b/i.test(head)) this.capsFrom(head);
      if (/^\* \d+ EXISTS\b/i.test(head)) this.sawExists = true;
      untagged.push(resp);
    }
  }
}

export interface MailWatchOptions {
  retryMs?: number; // first reconnect delay, default 5 s (doubles up to 5 min)
  idleMs?: number; // re-issue IDLE after this long, default 10 min
}

/** One account + mailbox: connection, baseline, IDLE or polling. */
export class MailboxWatch {
  connected = false;
  idling = false;
  mode?: "idle" | "poll";
  error?: string;
  lastUid?: number;
  validity?: string;
  lastMessage?: { from: string; subject: string; at: string };
  private sock?: Socket;
  private stopped = false;
  private wake?: () => void;
  private useIdle: boolean;

  constructor(
    readonly account: string,
    readonly mailbox: string,
    private server: MailServer,
    private every: number,
    idle: boolean,
    private onMail: (m: MailMessage) => MailFollowUp,
    private opts: Required<MailWatchOptions>,
  ) {
    this.useIdle = idle;
  }

  private pause(ms: number) {
    return new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      this.wake = () => {
        clearTimeout(t);
        resolve();
      };
    });
  }

  async run() {
    let backoff = this.opts.retryMs;
    while (!this.stopped) {
      try {
        await this.session(() => (backoff = this.opts.retryMs));
      } catch (e) {
        if (this.stopped) break;
        const msg = `imap ${this.server.host} ${this.mailbox}: ${(e as Error).message}`;
        if (this.error !== msg) log.warn(`mail ${this.account}: ${msg}`);
        this.error = msg;
        metrics.mailErrors.inc({ account: this.account, protocol: "imap" });
      }
      this.connected = this.idling = false;
      if (this.stopped) break;
      await this.pause(backoff);
      backoff = Math.min(backoff * 2, 300_000);
    }
  }

  stop() {
    this.stopped = true;
    this.wake?.();
    this.sock?.destroy();
  }

  private async session(onUp: () => void) {
    const s = this.server;
    this.sock = await openSocket(s);
    if (this.stopped) return void this.sock.destroy();
    const c = new ImapClient(this.sock, new Reader(this.sock), s.timeoutMs);
    try {
      const greeting = (await c.read()).toString("utf8");
      if (!/^\* (OK|PREAUTH)\b/i.test(greeting)) throw new Error(`unexpected greeting "${greeting.slice(0, 80)}"`);
      c.capsFrom(greeting);
      if (s.tls === "starttls") {
        if (!c.caps.size) await c.command("CAPABILITY");
        if (!c.caps.has("STARTTLS")) throw new Error("the server doesn't offer STARTTLS");
        await c.command("STARTTLS");
        c.r.detach();
        this.sock = c.sock = await startTls(c.sock, s);
        c.r = new Reader(c.sock);
        c.caps.clear(); // capabilities from before TLS don't count
      }
      if (!/^\* PREAUTH/i.test(greeting)) {
        if (!c.caps.size) await c.command("CAPABILITY");
        const user = s.user ?? "";
        const password = s.password ?? "";
        const plain = c.caps.has("AUTH=PLAIN");
        c.caps.clear();
        if (plain) await c.command("AUTHENTICATE PLAIN", () => Buffer.from(`\0${user}\0${password}`).toString("base64"));
        else await c.command(`LOGIN ${quote(user)} ${quote(password)}`);
      }
      if (!c.caps.size) await c.command("CAPABILITY");

      const sel = (await c.command(`SELECT ${quote(mutf7(this.mailbox))}`)).map((b) => b.toString("latin1")).join("\n");
      const validity = /UIDVALIDITY (\d+)/i.exec(sel)?.[1];
      if (this.lastUid === undefined || validity !== this.validity) {
        const next = Number(/UIDNEXT (\d+)/i.exec(sel)?.[1]);
        this.lastUid = Number.isFinite(next) && next > 0 ? next - 1 : Math.max(0, ...searchUids(await c.command("UID SEARCH ALL")));
        this.validity = validity;
        log.info(`mail ${this.account}: watching ${this.mailbox} for messages after UID ${this.lastUid}`);
      }
      c.sawExists = false;
      this.connected = true;
      this.error = undefined;
      onUp();
      await this.check(c);
      while (!this.stopped) {
        if (c.sawExists) await this.check(c);
        else if (this.useIdle && c.caps.has("IDLE")) {
          try {
            this.mode = "idle";
            await this.idle(c);
            await this.check(c); // after a quiet stretch too: cheap, and catches a missed EXISTS
          } catch (e) {
            if (!(e instanceof ImapRefused)) throw e;
            log.warn(`mail ${this.account}: IDLE refused (${e.message}); polling every ${this.every / 1000}s`);
            this.useIdle = false;
          }
        } else {
          this.mode = "poll";
          await this.pause(this.every);
          if (this.stopped) break;
          await c.command("NOOP");
          await this.check(c);
        }
      }
    } finally {
      c.r.detach();
      c.sock.destroy();
    }
  }

  /** IDLE until new mail or idleMs; true when the server reported new mail. */
  private async idle(c: ImapClient): Promise<boolean> {
    const tag = c.nextTag();
    c.sock.write(`${tag} IDLE\r\n`);
    for (;;) {
      const head = (await c.read()).subarray(0, 300).toString("utf8");
      if (head.startsWith("+")) break;
      if (head.startsWith(`${tag} `)) throw new ImapRefused(`IDLE: ${head.slice(tag.length + 1, 200)}`);
      if (/^\* \d+ EXISTS\b/i.test(head)) c.sawExists = true;
    }
    this.idling = true;
    const until = Date.now() + this.opts.idleMs;
    let news = c.sawExists;
    while (!news && !this.stopped) {
      const left = until - Date.now();
      if (left <= 0) break;
      try {
        const head = (await c.read(left)).subarray(0, 300).toString("utf8");
        if (/^\* \d+ (EXISTS|RECENT)\b/i.test(head)) news = true;
        if (/^\* BYE\b/i.test(head)) throw new Error(`server closed the connection: ${head.slice(6, 200)}`);
      } catch (e) {
        if (e instanceof TimeoutError) break;
        throw e;
      }
    }
    this.idling = false;
    if (this.stopped) return false;
    c.sock.write("DONE\r\n");
    await c.finish(tag, "IDLE"); // no answer within the timeout: the connection is dead, reconnect
    return news;
  }

  /** Fetch messages above lastUid and hand them to the rules. */
  private async check(c: ImapClient) {
    c.sawExists = false;
    const last = this.lastUid ?? 0;
    const uids = searchUids(await c.command(`UID SEARCH UID ${last + 1}:*`)).filter((u) => u > last).sort((a, b) => a - b);
    if (uids.length > MAX_PER_CHECK) {
      log.warn(`mail ${this.account}: ${uids.length} new messages in ${this.mailbox}; only the newest ${MAX_PER_CHECK} are checked`);
      this.lastUid = uids[uids.length - MAX_PER_CHECK - 1];
    }
    for (const uid of uids.slice(-MAX_PER_CHECK)) {
      const resp = await c.command(`UID FETCH ${uid} (UID INTERNALDATE ENVELOPE BODY.PEEK[HEADER.FIELDS (CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] BODY.PEEK[TEXT]<0.${BODY_MAX}>)`);
      this.lastUid = uid;
      const msg = resp.map((r) => parseFetch(r, this.account, this.mailbox)).find((m) => m?.uid === uid);
      if (!msg) continue; // deleted in between
      metrics.mailReceived.inc({ account: this.account });
      this.lastMessage = { from: msg.from, subject: msg.subject, at: new Date().toISOString() };
      const next = this.onMail(msg);
      try {
        if (next.seen) await c.command(`UID STORE ${uid} +FLAGS.SILENT (\\Seen)`);
        if (next.moveTo) await this.move(c, uid, next.moveTo);
      } catch (e) {
        if (!(e instanceof ImapRefused)) throw e;
        log.warn(`mail ${this.account}: message ${uid} in ${this.mailbox}: ${e.message}`);
      }
    }
  }

  private async move(c: ImapClient, uid: number, to: string) {
    const box = quote(mutf7(to));
    if (c.caps.has("MOVE")) return void (await c.command(`UID MOVE ${uid} ${box}`));
    await c.command(`UID COPY ${uid} ${box}`);
    await c.command(`UID STORE ${uid} +FLAGS.SILENT (\\Deleted)`);
    if (c.caps.has("UIDPLUS")) await c.command(`UID EXPUNGE ${uid}`); // plain EXPUNGE would remove other deleted mail too
  }
}

function searchUids(resp: Buffer[]): number[] {
  return resp.flatMap((b) => {
    const m = /^\* SEARCH\b(.*)$/i.exec(b.toString("latin1"));
    return m ? m[1]!.trim().split(/\s+/).filter(Boolean).map(Number).filter(Number.isInteger) : [];
  });
}

const inbox = (m: string | undefined) => (!m || m.toUpperCase() === "INBOX" ? "INBOX" : m);

/** Account + mailbox pairs that enabled mail rules watch. */
export function watchedMailboxes(mail: Record<string, MailAccountConfig>, rules: Rule[]): [string, string][] {
  const withImap = Object.keys(mail).filter((n) => mail[n]!.imap);
  const out = new Map<string, [string, string]>();
  for (const r of rules) {
    if (r.enabled === false || r.when.type !== "mail") continue;
    const account = r.when.account ?? (withImap.length === 1 ? withImap[0]! : undefined);
    if (account === undefined || !mail[account]?.imap) continue;
    const box = inbox(r.when.mailbox);
    out.set(`${account}\n${box}`, [account, box]);
  }
  return [...out.values()];
}

export interface MailboxStatus {
  connected: boolean;
  mode?: "idle" | "poll";
  lastUid?: number;
  lastMessage?: { from: string; subject: string; at: string };
  error?: string;
}

/** All watched mailboxes; new messages go to `onMail` (RuleEngine.onMail), which says what to do with them. */
export class MailFeed {
  readonly watches: MailboxWatch[];
  /** Compared on a reload: same accounts and mailboxes = keep the connections. */
  readonly key: string;

  constructor(mail: Record<string, MailAccountConfig>, rules: Rule[], onMail: (m: MailMessage) => MailFollowUp, opts: MailWatchOptions & { server?: (s: MailServer) => MailServer } = {}) {
    const o = { retryMs: opts.retryMs ?? 5000, idleMs: opts.idleMs ?? 600_000 };
    const boxes = watchedMailboxes(mail, rules);
    this.key = JSON.stringify([mail, boxes]);
    this.watches = boxes.map(([account, box]) => {
      const acc = mail[account]!;
      const server = resolveServer(acc, acc.imap!, "imap");
      return new MailboxWatch(account, box, opts.server ? opts.server(server) : server, parseDuration(acc.imap!.every ?? "1m")!, acc.imap!.idle !== false, onMail, o);
    });
  }

  start() {
    for (const w of this.watches) void w.run();
  }

  stop() {
    for (const w of this.watches) w.stop();
  }

  connected(): [string, string, boolean][] {
    return this.watches.map((w) => [w.account, w.mailbox, w.connected]);
  }

  status() {
    const out: Record<string, Record<string, MailboxStatus>> = {};
    for (const w of this.watches)
      (out[w.account] ??= {})[w.mailbox] = {
        connected: w.connected,
        ...(w.connected && w.mode && { mode: w.mode }),
        ...(w.lastUid !== undefined && { lastUid: w.lastUid }),
        ...(w.lastMessage && { lastMessage: w.lastMessage }),
        ...(w.error && { error: w.error }),
      };
    return out;
  }
}
