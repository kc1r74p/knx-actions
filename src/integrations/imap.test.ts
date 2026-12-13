import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";
import { resolveServer } from "./mail";
import { MailFeed, mutf7, parseFetch, parseImap, watchedMailboxes, type MailFollowUp, type MailMessage } from "./imap";
import { RuleEngine } from "../core/engine";
import { validate, type MailAccountConfig, type Rule } from "../core/config";
import type { ActionContext } from "../core/actions";

interface FakeMail {
  uid: number;
  from: [string | null, string, string]; // name, mailbox, host
  subject: string;
  headers: string;
  text: string;
}

/** Scripted IMAP server: a mailbox with messages, optional IDLE, records commands. */
function fakeImap(opts: { idle?: boolean; refuseIdle?: boolean; move?: boolean } = {}) {
  const mails: FakeMail[] = [];
  const commands: string[] = [];
  const clients = new Set<Socket>();
  const idling = new Set<Socket>();
  const lit = (s: string) => `{${Buffer.byteLength(s)}}\r\n${s}`;
  const caps = `IMAP4rev1 AUTH=PLAIN${opts.idle ? " IDLE" : ""}${opts.move ? " MOVE" : ""}`;
  const server: Server = createServer((sock) => {
    clients.add(sock);
    sock.on("close", () => (clients.delete(sock), idling.delete(sock)));
    sock.on("error", () => {});
    let buf = "";
    let authTag: string | undefined;
    let idleTag: string | undefined;
    sock.write("* OK fake IMAP ready\r\n");
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      for (let i = buf.indexOf("\r\n"); i >= 0; i = buf.indexOf("\r\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        commands.push(line);
        if (authTag) {
          sock.write(Buffer.from(line, "base64").toString() === "\0alerts@example.com\0secret" ? `${authTag} OK [CAPABILITY ${caps}] logged in\r\n` : `${authTag} NO wrong password\r\n`);
          authTag = undefined;
          continue;
        }
        if (line === "DONE" && idleTag) {
          idling.delete(sock);
          sock.write(`${idleTag} OK IDLE done\r\n`);
          idleTag = undefined;
          continue;
        }
        const [tag, ...rest] = line.split(" ");
        const cmd = rest.join(" ");
        const verb = (rest[0] === "UID" ? `UID ${rest[1]}` : rest[0]!).toUpperCase();
        const ok = (extra = "") => sock.write(`${extra}${tag} OK done\r\n`);
        if (verb === "CAPABILITY") ok(`* CAPABILITY ${caps}\r\n`);
        else if (verb === "AUTHENTICATE") (authTag = tag), sock.write("+ \r\n");
        else if (verb === "SELECT") ok(`* ${mails.length} EXISTS\r\n* OK [UIDVALIDITY 3] ok\r\n* OK [UIDNEXT ${(mails.at(-1)?.uid ?? 0) + 1}] next\r\n`);
        else if (verb === "UID SEARCH") {
          const from = Number(/UID (\d+):\*/.exec(cmd)?.[1] ?? 1);
          const uids = mails.filter((m) => m.uid >= from).map((m) => m.uid);
          ok(`* SEARCH ${(uids.length ? uids : mails.slice(-1).map((m) => m.uid)).join(" ")}\r\n`); // n:* always includes the highest
        } else if (verb === "UID FETCH") {
          const uid = Number(rest[2]);
          const m = mails.find((x) => x.uid === uid);
          const seq = mails.indexOf(m!) + 1;
          const env = m && `("Sat, 12 Dec 2026 10:00:00 +0000" ${lit(m.subject)} ((${m.from[0] === null ? "NIL" : `"${m.from[0]}"`} NIL "${m.from[1]}" "${m.from[2]}")) NIL NIL NIL NIL NIL NIL "<${uid}@example.com>")`;
          ok(m ? `* ${seq} FETCH (UID ${uid} INTERNALDATE "12-Dec-2026 10:00:00 +0000" ENVELOPE ${env} BODY[HEADER.FIELDS (CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] ${lit(m.headers + "\r\n\r\n")} BODY[TEXT]<0> ${lit(m.text)})\r\n` : "");
        } else if (verb === "IDLE") {
          if (opts.refuseIdle) sock.write(`${tag} BAD IDLE not here\r\n`);
          else (idleTag = tag), idling.add(sock), sock.write("+ idling\r\n");
        } else ok();
      }
    });
  });
  server.listen(0, "127.0.0.1");
  const add = (m: Omit<FakeMail, "uid" | "headers"> & { headers?: string }) => {
    mails.push({ headers: "Content-Type: text/plain; charset=utf-8", ...m, uid: (mails.at(-1)?.uid ?? 0) + 1 });
    for (const c of idling) c.write(`* ${mails.length} EXISTS\r\n`);
  };
  const kick = () => clients.forEach((c) => c.destroy());
  return { server, add, commands, kick, port: () => (server.address() as { port: number }).port, close: () => (kick(), server.close()) };
}

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timeout waiting for condition");
    await Bun.sleep(10);
  }
};

const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((f) => f()));

function watch(fake: ReturnType<typeof fakeImap>, imap: Partial<MailAccountConfig["imap"]> = {}, rules: Rule[] = [{ name: "r", when: { type: "mail" }, then: [] }], follow: MailFollowUp = {}) {
  const got: MailMessage[] = [];
  const mail = { home: { user: "alerts@example.com", password: "secret", imap: { host: "127.0.0.1", port: fake.port(), tls: "none" as const, ...imap } } };
  const feed = new MailFeed(mail, rules, (m) => (got.push(m), follow), { retryMs: 30, idleMs: 60_000 });
  feed.start();
  stops.push(() => feed.stop(), () => fake.close());
  return { got, feed };
}

describe("IMAP parsing", () => {
  test("tokens: lists, quoted with escapes, literals, NIL, atoms with [sections]", () => {
    const t = parseImap(Buffer.from('* 1 FETCH (UID 7 X "a \\"q\\"" NIL BODY[HEADER.FIELDS (A B)] {5}\r\nhe)lo (1 2))'));
    expect(t.slice(0, 3)).toEqual(["*", "1", "FETCH"]);
    const l = t[3] as unknown[];
    expect(l.slice(0, 6)).toEqual(["UID", "7", "X", 'a "q"', null, "BODY[HEADER.FIELDS (A B)]"]);
    expect((l[6] as Buffer).toString()).toBe("he)lo");
    expect(l[7]).toEqual(["1", "2"]);
  });
  test("FETCH -> message: encoded subject and sender name, decoded body", () => {
    const body = "Ihr Paket ist =C3=BCbermorgen da.\r\n";
    const hdr = "Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n";
    const resp = Buffer.from(`* 3 FETCH (UID 9 ENVELOPE ("Sat, 12 Dec 2026 10:00:00 +0000" "=?UTF-8?Q?Zustellung_=E2=9C=93?=" (("=?ISO-8859-1?Q?P=E4ckchen?=" NIL "noreply" "example.com")) NIL NIL NIL NIL NIL NIL NIL) BODY[HEADER.FIELDS (CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] {${hdr.length}}\r\n${hdr} BODY[TEXT]<0> {${body.length}}\r\n${body})`, "latin1");
    const m = parseFetch(resp, "home", "INBOX")!;
    expect(m).toMatchObject({ uid: 9, from: "Päckchen <noreply@example.com>", address: "noreply@example.com", subject: "Zustellung ✓", date: "2026-12-12T10:00:00.000Z", text: "Ihr Paket ist übermorgen da." });
  });
  test("modified UTF-7 mailbox names", () => {
    expect(mutf7("Archive")).toBe("Archive");
    expect(mutf7("Ärger & Co")).toBe("&AMQ-rger &- Co");
  });
  test("watched mailboxes: per account, INBOX by default, disabled rules ignored", () => {
    const mail = { a: { imap: { host: "h" } }, b: { smtp: { host: "s" } } } as Record<string, MailAccountConfig>;
    const r = (name: string, when: object, enabled = true) => ({ name, enabled, when, then: [] }) as unknown as Rule;
    expect(watchedMailboxes(mail, [r("1", { type: "mail" }), r("2", { type: "mail", mailbox: "inbox" }), r("3", { type: "mail", mailbox: "Alarm" }), r("4", { type: "mail", mailbox: "Off" }, false)])).toEqual([
      ["a", "INBOX"],
      ["a", "Alarm"],
    ]);
  });
});

describe("IMAP watch", () => {
  test("first connect is the baseline; IDLE reports new mail; mark seen and move", async () => {
    const fake = fakeImap({ idle: true, move: true });
    fake.add({ from: [null, "old", "example.com"], subject: "old mail", text: "old" });
    const { got, feed } = watch(fake, {}, undefined, { seen: true, moveTo: "Done" });
    await until(() => feed.status().home?.INBOX?.mode === "idle");
    expect(got).toEqual([]);
    fake.add({ from: ["Parcel Service", "noreply", "example.com"], subject: "Out for delivery", text: "Your parcel arrives today." });
    await until(() => fake.commands.some((c) => c.includes("UID MOVE")));
    expect(got.map((m) => [m.uid, m.from, m.subject, m.text])).toEqual([[2, "Parcel Service <noreply@example.com>", "Out for delivery", "Your parcel arrives today."]]);
    expect(fake.commands.some((c) => /UID STORE 2 \+FLAGS\.SILENT \(\\Seen\)/.test(c))).toBe(true);
    expect(fake.commands.some((c) => c.endsWith('UID MOVE 2 "Done"'))).toBe(true);
    expect(fake.commands.some((c) => c.includes("BODY.PEEK[TEXT]<0.16384>"))).toBe(true);
    expect(fake.commands.some((c) => c.includes("secret"))).toBe(false); // AUTHENTICATE PLAIN: base64 on its own line
  });
  test("no IDLE: polls every `every`", async () => {
    const fake = fakeImap();
    const { got, feed } = watch(fake, { every: "50ms" });
    await until(() => feed.status().home?.INBOX?.mode === "poll");
    fake.add({ from: [null, "alarm", "example.com"], subject: "ALARM zone 3", text: "Burglary" });
    await until(() => got.length === 1);
    expect(fake.commands.some((c) => c.endsWith("NOOP"))).toBe(true);
    expect(fake.commands.some((c) => c.endsWith("IDLE"))).toBe(false);
  });
  test("IDLE refused: falls back to polling", async () => {
    const fake = fakeImap({ idle: true, refuseIdle: true });
    const { got, feed } = watch(fake, { every: "50ms" });
    await until(() => feed.status().home?.INBOX?.mode === "poll");
    fake.add({ from: [null, "x", "example.com"], subject: "s", text: "t" });
    await until(() => got.length === 1);
  });
  test("reconnect: mail that arrived while disconnected still fires (no new baseline)", async () => {
    const fake = fakeImap({ idle: true });
    const { got, feed } = watch(fake);
    await until(() => feed.status().home?.INBOX?.mode === "idle");
    fake.kick();
    fake.add({ from: [null, "x", "example.com"], subject: "while away", text: "t" });
    await until(() => got.length === 1);
    expect(got[0]!.subject).toBe("while away");
    expect(feed.status().home?.INBOX?.connected).toBe(true);
  });
  test("wrong password: error in status, retried", async () => {
    const fake = fakeImap({ idle: true });
    const mail = { home: { user: "alerts@example.com", password: "wrong", imap: { host: "127.0.0.1", port: fake.port(), tls: "none" as const } } };
    const feed = new MailFeed(mail, [{ name: "r", when: { type: "mail" }, then: [] }], () => ({}), { retryMs: 30 });
    feed.start();
    stops.push(() => feed.stop(), () => fake.close());
    await until(() => !!feed.status().home?.INBOX?.error);
    expect(String(feed.status().home!.INBOX!.error)).toMatch(/AUTHENTICATE: wrong password/);
    await until(() => fake.commands.filter((c) => c.endsWith("AUTHENTICATE PLAIN")).length >= 2);
  });
});

describe("mail rules", () => {
  const msg = (over: Partial<MailMessage> = {}): MailMessage => ({ account: "home", mailbox: "INBOX", uid: 1, from: "Parcel <noreply@example.com>", address: "noreply@example.com", subject: "Your parcel is out for delivery", date: "2026-12-12T10:00:00.000Z", text: "Arrives 10-12", body: "Arrives 10-12 today", ...over });
  function engine(rules: Rule[], dryRun = false) {
    const out: unknown[] = [];
    const ctx: ActionContext = { defaultInterface: "h", write: async (_i, _g, v) => void out.push(v), read: async () => {}, waitFor: async () => null, publish: async () => {}, dryRun };
    return { e: new RuleEngine(rules, ctx), out };
  }
  const say = (text: string) => [{ action: "write" as const, ga: "0/0/1", value: text, dpt: "16.001" }];

  test("filters: substring (case-insensitive) and /regex/; placeholders; follow-up of fired rules", async () => {
    const { e, out } = engine([
      { name: "parcel", when: { type: "mail", from: "noreply@example", subject: "OUT FOR DELIVERY", markSeen: true }, then: say("{{subject}} / {{text}}") },
      { name: "alarm", when: { type: "mail", subject: "/^alarm zone \\d+$/i", moveTo: "Alarm" }, then: say("{{from}}") },
      { name: "body", when: { type: "mail", body: "/today$/" }, then: say("body {{date}}") },
      { name: "other box", when: { type: "mail", mailbox: "Invoices" }, then: say("no") },
    ]);
    const r = e.onMail(msg());
    await r.done;
    expect(r).toMatchObject({ seen: true });
    expect(r.moveTo).toBeUndefined();
    expect(out).toEqual(["Your parcel is out for delivery / Arrives 10-12", "body 2026-12-12T10:00:00.000Z"]);
    out.length = 0;
    const a = e.onMail(msg({ subject: "Alarm Zone 3", from: "Alarm <alarm@example.org>", body: "x" }));
    await a.done;
    expect(a.moveTo).toBe("Alarm");
    expect(out).toEqual(["Alarm <alarm@example.org>"]);
  });
  test("dry run: actions described, the message isn't touched", async () => {
    const { e } = engine([{ name: "p", when: { type: "mail", markSeen: true, moveTo: "Done" }, then: [{ action: "log", message: "x" }] }], true);
    const r = e.onMail(msg());
    await r.done;
    expect(r.seen).toBeUndefined();
    expect(r.moveTo).toBeUndefined();
  });
  test("validation", () => {
    const mail = { home: { user: "alerts@example.com", password: "p", imap: { host: "imap.example.com" } }, out: { user: "o@example.com", password: "p", smtp: { host: "smtp.example.com" } } };
    const v = (when: object, extra: object = {}) => () => validate({ knxInterfaces: [], mail, ...extra, rules: [{ name: "r", when, then: [{ action: "log", message: "x" }] }] } as never);
    expect(v({ type: "mail", subject: "parcel", from: "/@example\\.com$/", markSeen: true, moveTo: "Done" })).not.toThrow();
    expect(v({ type: "mail", subject: "/[unclosed/" })).toThrow(/mail subject is not a valid regex/);
    expect(v({ type: "mail", account: "out" })).toThrow(/has no imap section/);
    expect(v({ type: "mail", account: "nope" })).toThrow(/unknown mail account "nope"/);
    expect(v({ type: "mail", moveTo: "INBOX" })).toThrow(/watched mailbox itself/);
    expect(v({ type: "mail" }, { mail: { ...mail, two: { user: "t@example.com", password: "p", imap: { host: "h" } } } })).toThrow(/needs "account": one of home, two/);
    expect(v({ type: "mail" }, { mail: { home: { user: "u", imap: { host: "h", every: "1s" } } } })).toThrow(/every must be a duration of at least 10s/);
  });
});

describe("mail ca option", () => {
  const dir = mkdtempSync(join(tmpdir(), "knx-ca-"));
  const pem = join(dir, "ca.pem");
  // public test certificate text is not needed: only the "BEGIN CERTIFICATE" marker is checked at startup
  writeFileSync(pem, "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n");
  const base = { mail: { home: { user: "a@example.com", password: "x", imap: { host: "imap.example.com" } } } };
  const errs = (mail: unknown): string[] => {
    try {
      validate({ knxInterfaces: [], rules: [], ...base, mail } as never);
      return [];
    } catch (e) {
      return (e as Error).message.split("\n").filter((l) => l.includes(".ca"));
    }
  };

  test("resolveServer passes the CA on; the server one wins; no ca = defaults", () => {
    const acc = { user: "a@b.c", ca: pem, imap: { host: "h" }, smtp: { host: "h", ca: pem } } as MailAccountConfig;
    expect(resolveServer(acc, acc.imap!, "imap").tlsOptions?.ca).toBeDefined();
    expect(resolveServer({ imap: { host: "h" } } as MailAccountConfig, { host: "h" }, "imap").tlsOptions).toBeUndefined();
    expect(JSON.stringify(resolveServer(acc, acc.smtp!, "smtp").tlsOptions)).not.toContain("rejectUnauthorized");
  });
  test("validate: readable PEM file required, per account and per server", () => {
    expect(errs({ home: { ...base.mail.home, ca: pem } })).toEqual([]);
    expect(errs({ home: { ...base.mail.home, imap: { host: "h", ca: pem } } })).toEqual([]);
    expect(errs({ home: { ...base.mail.home, ca: join(dir, "missing.pem") } })[0]).toContain("can't be read");
    expect(errs({ home: { ...base.mail.home, imap: { host: "h", ca: 5 } } })[0]).toContain("path of a PEM file");
    writeFileSync(join(dir, "bad.pem"), "nope");
    expect(errs({ home: { ...base.mail.home, ca: join(dir, "bad.pem") } })[0]).toContain("no PEM certificate");
  });
});
