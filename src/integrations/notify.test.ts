import { afterAll, describe, expect, test } from "bun:test";
import { notifyRequest, pushoverCancel, pushoverReceipt, sendNotify } from "./notify";

// Fake provider: records requests, answers like ntfy / Pushover / Telegram / Gotify. Never the real services.
const got: { method: string; path: string; headers: Record<string, string>; body: any }[] = [];
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const text = await req.text();
    got.push({ method: req.method, path: u.pathname + u.search, headers: Object.fromEntries(req.headers), body: text ? JSON.parse(text) : undefined });
    if (u.pathname.includes("fail")) return Response.json({ errors: ["user key is invalid"] }, { status: 400 });
    if (u.pathname === "/1/messages.json") return Response.json({ status: 1, receipt: "r123" });
    if (u.pathname.startsWith("/1/receipts/r123.json")) return Response.json({ status: 1, acknowledged: 1, expired: 0 });
    return Response.json({ ok: true });
  },
});
afterAll(() => server.stop(true));
const base = `http://localhost:${server.port}`;

describe("notify request bodies", () => {
  test("ntfy: JSON publish with priority, tags, click, ack button first", () => {
    const r = notifyRequest(
      { ntfy: { topic: "alerts", token: "tk_secret", priority: "high", tags: ["droplet"], actions: [{ action: "view", label: "Camera", url: "https://cam.example.org" }] } },
      { title: "Leak", message: "Basement", priority: "urgent", tags: ["warning"], ack: "https://knx.example.org/ack/abc?token=t" },
    );
    expect(r.url).toBe("https://ntfy.sh");
    expect(r.headers.authorization).toBe("Bearer tk_secret");
    expect(r.body).toEqual({
      topic: "alerts",
      message: "Basement",
      title: "Leak",
      priority: 5,
      tags: ["droplet", "warning"],
      actions: [
        { action: "http", label: "Acknowledge", url: "https://knx.example.org/ack/abc?token=t", method: "POST", clear: true },
        { action: "view", label: "Camera", url: "https://cam.example.org" },
      ],
    });
    expect((notifyRequest({ ntfy: { topic: "a", priority: 2 } }, { message: "x" }).body as any).priority).toBe(2);
  });

  test("pushover: emergency priority 2 with retry/expire when ack is wanted", () => {
    const r = notifyRequest({ pushover: { token: "app", user: "usr", retry: "30s", expire: "2h" } }, { message: "m", ack: true });
    expect(r.url).toBe("https://api.pushover.net/1/messages.json");
    expect(r.body).toMatchObject({ token: "app", user: "usr", message: "m", priority: 2, retry: 30, expire: 7200 });
    expect((notifyRequest({ pushover: { token: "a", user: "u" } }, { message: "m", priority: "low" }).body as any).priority).toBe(-1);
  });

  test("telegram: title on the first line, URL button for ack, low = silent", () => {
    const r = notifyRequest({ telegram: { token: "123:abc", chat: -100 } }, { title: "T", message: "m", priority: "low", ack: "https://x.org/ack/1?token=t" });
    expect(r.url).toBe("https://api.telegram.org/bot123:abc/sendMessage");
    expect(r.body).toEqual({
      chat_id: -100,
      text: "T\nm",
      disable_notification: true,
      reply_markup: { inline_keyboard: [[{ text: "Acknowledge", url: "https://x.org/ack/1?token=t" }]] },
    });
  });

  test("gotify: key header, priority, click URL (the ack page with ack)", () => {
    const r = notifyRequest({ gotify: { url: "https://push.example.org/", token: "gk", priority: 7 } }, { message: "m", ack: "https://x.org/ack/1" });
    expect(r.url).toBe("https://push.example.org/message");
    expect(r.headers["x-gotify-key"]).toBe("gk");
    expect(r.body).toMatchObject({ priority: 7, extras: { "client::notification": { click: { url: "https://x.org/ack/1" } } } });
  });
});

describe("sendNotify against a fake server", () => {
  test("ntfy posts JSON to the server root", async () => {
    got.length = 0;
    await sendNotify({ ntfy: { url: base, topic: "t1" } }, { message: "hello" });
    expect(got[0]).toMatchObject({ method: "POST", path: "/", body: { topic: "t1", message: "hello" } });
  });

  test("pushover emergency returns the receipt; receipt and cancel", async () => {
    const p = { token: "app", user: "usr", url: base };
    expect(await sendNotify({ pushover: p }, { message: "m", ack: true })).toEqual({ receipt: "r123" });
    expect(await pushoverReceipt(p, "r123")).toEqual({ acknowledged: true, expired: false });
    got.length = 0;
    await pushoverCancel(p, "r123");
    expect(got[0]).toMatchObject({ method: "POST", path: "/1/receipts/r123/cancel.json", body: { token: "app" } });
  });

  test("an error names the provider's reason, not the token", async () => {
    const err = await sendNotify({ telegram: { token: "SECRET", chat: 1, url: `${base}/fail` } }, { message: "m" }).catch((e) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('telegram -> HTTP 400: ["user key is invalid"]');
    expect((err as Error).message).not.toContain("SECRET");
  });
});
