import { afterAll, describe, expect, test } from "bun:test";
import { createServer, type Socket } from "node:net";
import { bodyText, decodeQP, decodeWords, encodeQP, encodeWord, parseAddress, recipients, rfc5322Date, snippet } from "./mail";
import { buildMessage, dotStuff, sendSmtp } from "./smtp";
import { runAction, type ActionContext } from "../core/actions";
import { validate } from "../core/config";

describe("MIME codecs", () => {
  test("encoded words: B and Q, charsets, adjacent words joined", () => {
    expect(decodeWords("=?UTF-8?B?UGFrZXQg4pyT?=")).toBe("Paket ✓");
    expect(decodeWords("=?ISO-8859-1?Q?Gr=FC=DFe_aus_K=F6ln?=")).toBe("Grüße aus Köln");
    expect(decodeWords("=?utf-8?q?Out_for?= =?utf-8?q?_delivery?= today")).toBe("Out for delivery today");
    expect(decodeWords("plain text")).toBe("plain text");
  });
  test("encodeWord round trip; ASCII stays plain; long text split without breaking characters", () => {
    expect(encodeWord("Alarm")).toBe("Alarm");
    const long = "Wärmepumpe Störung ✓ ".repeat(8);
    const enc = encodeWord(long);
    expect(enc.split("\r\n ").every((w) => w.length <= 75)).toBe(true);
    expect(decodeWords(enc.replace(/\r\n /g, " "))).toBe(long);
  });
  test("quoted-printable: soft breaks, =XX, trailing space, round trip", () => {
    expect(decodeQP("caf=C3=A9 =\r\nau lait").toString("utf8")).toBe("café au lait");
    const text = `Grüße\n${"x".repeat(200)}\nend with space \n=sign`;
    const qp = encodeQP(text);
    expect(qp.split("\r\n").every((l) => l.length <= 76)).toBe(true);
    expect(qp).toContain("space=20");
    expect(decodeQP(qp).toString("utf8").replace(/\r\n/g, "\n")).toBe(text);
  });
  test("body: base64, quoted-printable latin1, multipart prefers text/plain, html stripped", () => {
    expect(bodyText({ "content-type": "text/plain; charset=utf-8", "content-transfer-encoding": "base64" }, Buffer.from(Buffer.from("Hallo Wörld").toString("base64")))).toBe("Hallo Wörld");
    expect(bodyText({ "content-type": 'text/plain; charset="iso-8859-1"', "content-transfer-encoding": "quoted-printable" }, Buffer.from("Z=E4hler"))).toBe("Zähler");
    const multi = ["--b1", "Content-Type: text/html", "", "<p>html</p>", "--b1", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: quoted-printable", "", "pl=C3=A4in", "--b1--", ""].join("\r\n");
    expect(bodyText({ "content-type": 'multipart/alternative; boundary="b1"' }, Buffer.from(multi))).toBe("pläin");
    const html = ["--x", "Content-Type: text/html; charset=utf-8", "", "<style>p{}</style><p>Your parcel&nbsp;is <b>out for delivery</b></p>", "--x--"].join("\r\n");
    expect(snippet(bodyText({ "content-type": "multipart/mixed; boundary=x" }, Buffer.from(html)))).toBe("Your parcel is out for delivery");
  });
  test("addresses and recipients", () => {
    expect(parseAddress("KNX <alerts@example.com>")).toEqual({ name: "KNX", address: "alerts@example.com" });
    expect(parseAddress('"Doe, Jane" <jane@example.org>')).toEqual({ name: "Doe, Jane", address: "jane@example.org" });
    expect(parseAddress("not an address")).toBeUndefined();
    expect(recipients(["a@example.com, B <b@example.com>", "c@example.org"]).map((r) => r.address)).toEqual(["a@example.com", "b@example.com", "c@example.org"]);
    expect(() => recipients("a@example.com\r\nBcc: x@example.org")).toThrow(/not an email address/);
  });
  test("RFC 5322 date", () => {
    expect(rfc5322Date(new Date(2026, 11, 12, 9, 5, 7))).toMatch(/^Sat, 12 Dec 2026 09:05:07 [+-]\d{4}$/);
  });
});

describe("message", () => {
  test("headers, encoded subject, quoted-printable body, no header injection", () => {
    const msg = buildMessage({ from: "Haus <haus@example.com>", to: [{ address: "a@example.org" }], subject: "Störung\r\nBcc: x@example.org", text: "Line 1\nLine 2 ✓" });
    const [head, body] = msg.split("\r\n\r\n");
    expect(head).toContain("From: Haus <haus@example.com>");
    expect(head).toContain("To: a@example.org");
    expect(head).toMatch(/^Subject: =\?UTF-8\?B\?/m);
    expect(head).not.toMatch(/^Bcc:/m);
    expect(head).toMatch(/^Message-ID: <[^@>]+@example\.com>$/m);
    expect(head).toContain("Content-Transfer-Encoding: quoted-printable");
    expect(decodeQP(body!).toString("utf8")).toBe("Line 1\r\nLine 2 ✓");
  });
  test("mostly non-Latin text goes base64", () => {
    expect(buildMessage({ from: "a@example.com", to: [{ address: "b@example.com" }], subject: "s", text: "Привет мир" })).toContain("Content-Transfer-Encoding: base64");
  });
  test("dot-stuffing", () => {
    expect(dotStuff(".start\r\nmid\r\n.\r\n..two")).toBe("..start\r\nmid\r\n..\r\n...two");
  });
});

/** Scripted SMTP server: records commands and the DATA block. */
function fakeSmtp(opts: { auth?: string; rejectRcpt?: string } = {}) {
  const seen: { commands: string[]; data: string } = { commands: [], data: "" };
  const server = createServer((sock: Socket) => {
    let buf = "";
    let inData = false;
    let login = 0;
    sock.write("220 mail.example.com ESMTP\r\n");
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      for (;;) {
        if (inData) {
          const end = buf.indexOf("\r\n.\r\n");
          if (end < 0) return;
          seen.data = buf.slice(0, end);
          buf = buf.slice(end + 5);
          inData = false;
          sock.write("250 2.0.0 queued\r\n");
          continue;
        }
        const i = buf.indexOf("\r\n");
        if (i < 0) return;
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        seen.commands.push(line);
        const verb = line.split(" ")[0]!.toUpperCase();
        if (login === 1) (login = 2), sock.write("334 UGFzc3dvcmQ6\r\n");
        else if (login === 2) (login = 0), sock.write("235 ok\r\n");
        else if (verb === "EHLO") sock.write(`250-mail.example.com\r\n250-SIZE 1000000\r\n250 AUTH ${opts.auth ?? "PLAIN LOGIN"}\r\n`);
        else if (verb === "AUTH" && line.includes("LOGIN")) (login = 1), sock.write("334 VXNlcm5hbWU6\r\n");
        else if (verb === "AUTH") sock.write("235 2.7.0 ok\r\n");
        else if (verb === "MAIL") sock.write("250 ok\r\n");
        else if (verb === "RCPT") sock.write(opts.rejectRcpt && line.includes(opts.rejectRcpt) ? "550 5.1.1 no such user\r\n" : "250 ok\r\n");
        else if (verb === "DATA") (inData = true), sock.write("354 go ahead\r\n");
        else if (verb === "QUIT") sock.end("221 bye\r\n");
        else sock.write("500 what\r\n");
      }
    });
  });
  server.listen(0, "127.0.0.1");
  const port = () => (server.address() as { port: number }).port;
  return { seen, server, port };
}

describe("SMTP client", () => {
  const plain = fakeSmtp();
  const login = fakeSmtp({ auth: "LOGIN" });
  const reject = fakeSmtp({ rejectRcpt: "nobody@" });
  afterAll(() => [plain, login, reject].forEach((s) => s.server.close()));
  const server = (port: number) => ({ host: "127.0.0.1", port, tls: "none" as const, user: "haus@example.com", password: "secret", timeoutMs: 3000 });

  test("EHLO, AUTH PLAIN, envelope for every recipient, dot-stuffed DATA", async () => {
    await sendSmtp(server(plain.port()), { from: "Haus <haus@example.com>", to: [{ address: "a@example.org" }, { name: "B", address: "b@example.org" }], subject: "Test", text: "hello\n.hidden line\nbye" });
    const c = plain.seen.commands;
    expect(c[0]).toMatch(/^EHLO \[127\.0\.0\.1\]$/);
    expect(c[1]).toBe(`AUTH PLAIN ${Buffer.from("\0haus@example.com\0secret").toString("base64")}`);
    expect(c.slice(2, 6)).toEqual(["MAIL FROM:<haus@example.com>", "RCPT TO:<a@example.org>", "RCPT TO:<b@example.org>", "DATA"]);
    expect(c.at(-1)).toBe("QUIT");
    expect(plain.seen.data).toContain("\r\n..hidden line\r\n");
    expect(plain.seen.data).toContain("To: a@example.org, B <b@example.org>");
  });
  test("AUTH LOGIN when PLAIN isn't offered", async () => {
    await sendSmtp(server(login.port()), { from: "haus@example.com", to: [{ address: "a@example.org" }], subject: "x", text: "y" });
    expect(login.seen.commands.slice(1, 4)).toEqual(["AUTH LOGIN", Buffer.from("haus@example.com").toString("base64"), Buffer.from("secret").toString("base64")]);
  });
  test("a refused recipient fails with the server's reply, without the password", async () => {
    const err = await sendSmtp(server(reject.port()), { from: "haus@example.com", to: [{ address: "nobody@example.org" }], subject: "x", text: "y" }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/RCPT TO nobody@example.org: 550 5\.1\.1/);
    expect((err as Error).message).not.toContain("secret");
  });
  test("STARTTLS required but not offered: refuses to send in the clear", async () => {
    const err = await sendSmtp({ ...server(plain.port()), tls: "starttls" }, { from: "haus@example.com", to: [{ address: "a@example.org" }], subject: "x", text: "y" }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/doesn't offer STARTTLS/);
  });
  test("connect timeout / refused port fails", async () => {
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const port = (closed.address() as { port: number }).port;
    closed.close();
    await expect(sendSmtp({ ...server(port), timeoutMs: 1000 }, { from: "haus@example.com", to: [{ address: "a@example.org" }], subject: "x", text: "y" })).rejects.toThrow();
  });
});

describe("email action", () => {
  const sent: unknown[] = [];
  const ctx: ActionContext = { defaultInterface: "h", write: async () => {}, read: async () => {}, waitFor: async () => null, publish: async () => {}, sendMail: async (account, m) => void sent.push({ account, ...m }) };
  test("placeholders in to/subject/body", async () => {
    await runAction({ action: "email", to: "{{who}}, b@example.org", subject: "Alarm {{zone}}", body: "Zone {{zone}} at {{time}}" }, ctx, { kind: "variable", name: "x", value: 1, who: "a@example.org", zone: "garage", time: "12:00" } as never);
    expect(sent[0]).toEqual({ account: undefined, to: [{ address: "a@example.org" }, { address: "b@example.org" }], subject: "Alarm garage", text: "Zone garage at 12:00" });
  });
  test("dry run describes it without sending", async () => {
    sent.length = 0;
    const r = await runAction({ action: "email", account: "home", to: ["a@example.org"], subject: "Hi {{name}}" }, { ...ctx, dryRun: true }, { kind: "variable", name: "x", value: 1 } as never);
    expect(r).toBe("dry run: email via home to a@example.org: Hi x");
    expect(sent).toEqual([]);
  });
  test("validation", () => {
    const mail = { home: { user: "haus@example.com", password: "p", smtp: { host: "smtp.example.com" } }, other: { user: "o@example.com", imap: { host: "imap.example.com" } } };
    const v = (then: object, extra: object = {}) => () => validate({ knxInterfaces: [], mail, ...extra, rules: [{ name: "r", when: { type: "schedule", at: "10:00" }, then: [then] }] } as never);
    expect(v({ action: "email", to: "a@example.org", subject: "s" })).not.toThrow();
    expect(v({ action: "email", to: "{{to}}", subject: "s" })).not.toThrow();
    expect(v({ action: "email", to: "not-an-address", subject: "s" })).toThrow(/not an address/);
    expect(v({ action: "email", to: "a@example.org" })).toThrow(/needs "subject"/);
    expect(v({ action: "email", account: "other", to: "a@example.org", subject: "s" })).toThrow(/has no smtp section/);
    expect(v({ action: "email", to: "a@example.org", subject: "s" }, { mail: undefined })).toThrow(/needs the top-level "mail"/);
    expect(() => validate({ knxInterfaces: [], mail: { x: { user: "u@example.com", password: "p", smtp: { host: "h", tls: "none" } } }, rules: [] } as never)).toThrow(/unencrypted/);
    expect(() => validate({ knxInterfaces: [], mail: { x: { user: "u", smtp: { host: "h" } } }, rules: [] } as never)).toThrow(/needs a sender/);
  });
});
