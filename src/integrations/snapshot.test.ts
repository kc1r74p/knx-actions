import { describe, expect, test } from "bun:test";
import { fetchSnapshot, MAX_SNAPSHOT_BYTES } from "./snapshot";
import { notifyUpload, sendNotify } from "./notify";
import { buildMessage } from "./smtp";
import { runAction, type ActionContext } from "../core/actions";
import { buildRuntime, type Runtime, type Shared } from "../core/runtime";
import { validate, type Config, type NotifyTargetConfig } from "../core/config";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 0xff, 0xd9]);

/** A fake camera: /ok.jpg, /big.jpg, /html, /empty, /slow, and what headers it saw. */
function camera() {
  const seen: Record<string, string>[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: (req) => {
      const u = new URL(req.url);
      seen.push({ path: u.pathname + u.search, auth: req.headers.get("authorization") ?? "" });
      if (u.pathname === "/ok.jpg") return new Response(JPEG, { headers: { "content-type": "image/jpeg" } });
      if (u.pathname === "/ok.png") return new Response(JPEG, { headers: { "content-type": "image/png; charset=binary" } });
      if (u.pathname === "/big.jpg") return new Response(new Uint8Array(MAX_SNAPSHOT_BYTES + 1), { headers: { "content-type": "image/jpeg" } });
      if (u.pathname === "/html") return new Response("<html>login</html>", { headers: { "content-type": "text/html" } });
      if (u.pathname === "/empty") return new Response(new Uint8Array(0), { headers: { "content-type": "image/jpeg" } });
      if (u.pathname === "/slow") return new Promise(() => {});
      return new Response("nope", { status: 404 });
    },
  });
  return { seen, base: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

describe("fetchSnapshot", () => {
  test("a jpeg with the headers of the definition; png with a charset in the type", async () => {
    const c = camera();
    try {
      const img = await fetchSnapshot({ url: "", headers: { Authorization: "Basic abc" } }, `${c.base}/ok.jpg?token=secret`);
      expect(img).toMatchObject({ mime: "image/jpeg", name: "snapshot.jpg" });
      expect([...img.bytes]).toEqual([...JPEG]);
      expect(c.seen[0]).toEqual({ path: "/ok.jpg?token=secret", auth: "Basic abc" });
      expect((await fetchSnapshot({ url: "" }, `${c.base}/ok.png`)).name).toBe("snapshot.png");
    } finally {
      c.stop();
    }
  });
  test("errors say what is wrong and never show the URL's query (it may hold a token)", async () => {
    const c = camera();
    try {
      await expect(fetchSnapshot({ url: "" }, `${c.base}/missing.jpg?token=secret`)).rejects.toThrow(/-> HTTP 404$/);
      await expect(fetchSnapshot({ url: "" }, `${c.base}/html?token=secret`)).rejects.toThrow(/answered text\/html, not a jpeg/);
      await expect(fetchSnapshot({ url: "" }, `${c.base}/big.jpg`)).rejects.toThrow(/the limit is 5 MB/);
      await expect(fetchSnapshot({ url: "" }, `${c.base}/empty`)).rejects.toThrow(/empty picture/);
      await expect(fetchSnapshot({ url: "", timeout: "1s" }, `${c.base}/slow`)).rejects.toThrow(/no answer \(timeout\)/);
      await expect(fetchSnapshot({ url: "" }, "ftp://x/y")).rejects.toThrow(/must start with http/);
      await expect(fetchSnapshot({ url: "" }, "http://127.0.0.1:1/x?token=secret")).rejects.not.toThrow(/secret/);
    } finally {
      c.stop();
    }
  });
});

const image = { bytes: JPEG, mime: "image/jpeg", name: "snapshot.jpg" };

describe("notifyUpload", () => {
  test("ntfy: PUT of the picture with the message in headers; non-ASCII as RFC 2047", () => {
    const t: NotifyTargetConfig = { ntfy: { topic: "house", token: "tk", tags: ["house"] } };
    const r = notifyUpload(t, { title: "Haustür", message: "Jemand klingelt für dich", priority: "high", image, ack: "https://x/ack/1?token=t" });
    expect(r.method).toBe("PUT");
    expect(r.url).toBe("https://ntfy.sh/house");
    expect(r.headers).toMatchObject({ "content-type": "image/jpeg", filename: "snapshot.jpg", priority: "4", tags: "house", authorization: "Bearer tk" });
    expect(r.headers.title).toBe(`=?UTF-8?B?${Buffer.from("Haustür").toString("base64")}?=`);
    expect(r.headers.message).toStartWith("=?UTF-8?B?");
    expect(JSON.parse(r.headers.actions!)[0]).toMatchObject({ action: "http", label: "Acknowledge" });
    expect(r.body).toBe(JPEG);
    expect(notifyUpload(t, { message: "plain", image }).headers.message).toBe("plain");
  });
  test("telegram: sendPhoto with the text as caption; pushover: attachment next to the fields", async () => {
    const tg = notifyUpload({ telegram: { token: "1:a", chat: "42" } }, { title: "Door", message: "x".repeat(2000), priority: "low", image });
    expect(tg.url).toBe("https://api.telegram.org/bot1:a/sendPhoto");
    const f = tg.body as FormData;
    expect(f.get("chat_id")).toBe("42");
    expect((f.get("caption") as string).length).toBe(1024);
    expect(f.get("disable_notification")).toBe("true");
    expect((f.get("photo") as File).name).toBe("snapshot.jpg");
    expect((f.get("photo") as File).type).toBe("image/jpeg");
    expect((f.get("photo") as File).size).toBe(JPEG.length);

    const po = notifyUpload({ pushover: { token: "tok", user: "usr" } }, { title: "Door", message: "hi", image });
    const g = po.body as FormData;
    expect([g.get("token"), g.get("user"), g.get("message"), g.get("title")]).toEqual(["tok", "usr", "hi", "Door"]);
    expect((g.get("attachment") as File).name).toBe("snapshot.jpg");
  });
  test("gotify has no attachments: the message goes without the picture", async () => {
    expect(() => notifyUpload({ gotify: { url: "http://g", token: "t" } }, { message: "x", image })).toThrow(/can't take attachments/);
    const got: string[] = [];
    const server = Bun.serve({ port: 0, fetch: async (req) => (got.push(`${req.method} ${req.headers.get("content-type")}`), new Response("{}")) });
    try {
      await sendNotify({ gotify: { url: `http://127.0.0.1:${server.port}`, token: "t" } }, { message: "x", image });
      expect(got).toEqual(["POST application/json"]);
    } finally {
      server.stop(true);
    }
  });
  test("a real send: the fake ntfy server receives the picture bytes and headers", async () => {
    let got: { method: string; path: string; title: string; filename: string; bytes: number[] } | undefined;
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        got = { method: req.method, path: new URL(req.url).pathname, title: req.headers.get("title") ?? "", filename: req.headers.get("filename") ?? "", bytes: [...new Uint8Array(await req.arrayBuffer())] };
        return new Response("{}");
      },
    });
    try {
      await sendNotify({ ntfy: { topic: "door", url: `http://127.0.0.1:${server.port}` } }, { title: "Door", message: "Someone is there", image });
      expect(got).toEqual({ method: "PUT", path: "/door", title: "Door", filename: "snapshot.jpg", bytes: [...JPEG] });
    } finally {
      server.stop(true);
    }
  });
});

describe("email attachment", () => {
  const m = { from: "House <h@example.com>", to: [{ address: "a@example.com" }], subject: "Door", text: "Someone is at the door", date: new Date(0) };
  test("without attachments the message is unchanged (text/plain)", () => {
    const s = buildMessage(m);
    expect(s).toContain("Content-Type: text/plain; charset=utf-8");
    expect(s).not.toContain("multipart");
  });
  test("with a picture: multipart/mixed, the text first, then the base64 file", () => {
    const s = buildMessage({ ...m, attachments: [{ name: 'snap"shot.jpg', mime: "image/jpeg", bytes: JPEG }] });
    const boundary = /boundary="([^"]+)"/.exec(s)![1]!;
    expect(s).toContain("Content-Type: multipart/mixed");
    const parts = s.split(`--${boundary}`);
    expect(parts[0]).toContain("MIME-Version: 1.0");
    expect(parts[1]).toContain("text/plain");
    expect(parts[1]).toContain("Someone is at the door");
    expect(parts[2]).toContain('Content-Type: image/jpeg; name="snap_shot.jpg"');
    expect(parts[2]).toContain("Content-Transfer-Encoding: base64");
    expect(parts[2]).toContain(Buffer.from(JPEG).toString("base64"));
    expect(s.endsWith(`--${boundary}--`)).toBe(true);
    expect(s).not.toContain("\n\n"); // CRLF only
  });
});

describe("attach on notify and email", () => {
  const base = (over: Partial<ActionContext> = {}) => {
    const sent: { msg: { message: string; image?: unknown }; }[] = [];
    const mails: { text: string; attachments?: unknown[] }[] = [];
    const ctx: ActionContext = {
      defaultInterface: "h",
      write: async () => {},
      read: async () => {},
      waitFor: async () => null,
      publish: async () => {},
      notify: async (msg) => void sent.push({ msg }),
      sendMail: async (_a, m) => void mails.push(m),
      snapshot: async (name, t) => (name === "door" ? { ...image, name: `door-${(t as { id?: string })?.id ?? "x"}.jpg` } : Promise.reject(new Error("camera offline"))),
      ...over,
    };
    return { ctx, sent, mails };
  };
  test("the picture goes with the message", async () => {
    const { ctx, sent, mails } = base();
    await runAction({ action: "notify", to: "phone", message: "Ring", attach: "door" }, ctx, { id: "7" } as never);
    expect(sent[0]!.msg).toMatchObject({ message: "Ring", image: { name: "door-7.jpg" } });
    await runAction({ action: "email", to: "a@example.com", subject: "Ring", body: "Someone", attach: "door" }, ctx);
    expect(mails[0]).toMatchObject({ text: "Someone", attachments: [{ name: "door-x.jpg" }] });
  });
  test("a failing camera never stops the message: it says so in the text and the trace note", async () => {
    const { ctx, sent, mails } = base();
    const r1 = await runAction({ action: "notify", to: "phone", message: "Ring", attach: "cam2" }, ctx);
    expect(sent[0]!.msg.message).toBe("Ring\n(no snapshot: camera offline)");
    expect(sent[0]!.msg.image).toBeUndefined();
    expect(r1).toBe("notify sent without the snapshot: camera offline");
    const r2 = await runAction({ action: "email", to: "a@example.com", subject: "Ring", body: "Someone", attach: "cam2" }, ctx);
    expect(mails[0]!.text).toBe("Someone\n\n(no snapshot: camera offline)");
    expect(mails[0]!.attachments).toBeUndefined();
    expect(r2).toBe("email sent without the snapshot: camera offline");
    const { ctx: none } = base({ snapshot: undefined });
    expect(await runAction({ action: "notify", to: "p", message: "m", attach: "door" }, none)).toBe("notify sent without the snapshot: snapshots are not configured");
  });
  test("a dry run fetches nothing", async () => {
    let fetched = 0;
    const { ctx } = base({ dryRun: true, snapshot: async () => (fetched++, image) });
    expect(await runAction({ action: "notify", to: "phone", message: "Ring", attach: "door" }, ctx)).toBe('dry run: notify phone: "Ring" + snapshot door');
    expect(await runAction({ action: "email", to: "a@example.com", subject: "Ring", attach: "door" }, ctx)).toBe("dry run: email to a@example.com: Ring + snapshot door");
    expect(fetched).toBe(0);
  });
});

describe("runtime wiring and validation", () => {
  test("the runtime gives actions the snapshot fetcher (URL placeholders filled from the event) and the mail sender", async () => {
    const c = camera();
    try {
      let rt!: Runtime;
      const shared: Shared = { hub: { defaultInterface: "h", write: async () => {}, read: async () => {}, waitFor: async () => null, state: () => undefined, stateAt: () => undefined }, paused: new Set(), current: () => rt.engine };
      rt = buildRuntime({ knxInterfaces: [{ name: "h", host: "10.0.0.1" }], rules: [], mail: { home: { user: "a@b.c", smtp: { host: "127.0.0.1" } } } as never, snapshots: { door: { url: `${c.base}/{{id}}.jpg` } } }, shared);
      expect(typeof rt.ctx.sendMail).toBe("function"); // the email action works in a running server
      const img = await rt.ctx.snapshot!("door", { id: "ok" } as never);
      expect(img.mime).toBe("image/jpeg");
      expect(c.seen[0]!.path).toBe("/ok.jpg");
      await expect(rt.ctx.snapshot!("nope")).rejects.toThrow(/no snapshot "nope"/);
    } finally {
      c.stop();
    }
  });

  const cfg = (extra: Partial<Config>, then: object = { action: "notify", to: "phone", message: "x", attach: "door" }): Config =>
    ({ knxInterfaces: [], notify: { targets: { phone: { ntfy: { topic: "t" } } } }, mail: { home: { user: "a@b.c", smtp: { host: "h" } } }, rules: [{ name: "r", when: { type: "schedule", at: "10:00" }, then: [then] }], ...extra }) as Config;
  const err = (c: Config) => {
    try {
      validate(c);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  test("snapshots section and attach", () => {
    expect(err(cfg({ snapshots: { door: { url: "http://frigate:5000/api/door/latest.jpg", headers: { Authorization: "Basic x" }, timeout: "5s" } } }))).toBe("");
    expect(err(cfg({ snapshots: { door: { url: "http://f/{{id}}.jpg" } } }, { action: "email", to: "a@example.com", subject: "s", attach: "door" }))).toBe("");
    expect(err(cfg({}))).toMatch(/attach needs the top-level "snapshots"/);
    expect(err(cfg({ snapshots: { cam: { url: "http://f/x.jpg" } } }))).toMatch(/unknown snapshot "door" \(snapshots has: cam\)/);
    expect(err(cfg({ snapshots: { door: { url: "rtsp://cam/stream" } } }))).toMatch(/snapshots\.door: url must start with http/);
    expect(err(cfg({ snapshots: { door: { url: "http://x", timeout: "never" } } }))).toMatch(/timeout must be a duration/);
    expect(err(cfg({ snapshots: { door: { url: "http://x", headers: "x" as never } } }))).toMatch(/headers must be a mapping/);
    expect(err(cfg({ snapshots: { door: { url: "http://x", extra: 1 } as never } }))).toMatch(/unknown field/);
    expect(err(cfg({ snapshots: {} }))).toMatch(/snapshots must be a mapping/);
    expect(err(cfg({ snapshots: { door: { url: "http://x" } } }, { action: "notify", to: "phone", message: "x", attach: "{{name}}" }))).toMatch(/attach must be a name of snapshots/);
  });
});
