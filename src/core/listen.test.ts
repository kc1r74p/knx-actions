import { describe, expect, test } from "bun:test";
import type { Config } from "./config";
import { validate } from "./config";
import { formatEntry, handleTelegrams, ruleSnippet, TelegramLog } from "./listen";

const cfg = {
  knxInterfaces: [{ name: "house", host: "10.0.0.1" }],
  groupAddresses: { "1/1/5": { name: "Garden light", dpt: "1.001" } },
  listen: { token: "0123456789abcdef0123" },
  rules: [],
} as unknown as Config;
const tel = (ga: string, value: unknown, event = "write") => ({ interface: "house", ga, src: "1.1.20", event, value }) as never;
const req = (q = "", headers: Record<string, string> = {}) => new Request(`http://x/telegrams${q}`, { headers });
const auth = { authorization: "Bearer 0123456789abcdef0123" };

describe("TelegramLog", () => {
  test("names, ids and the ring buffer", () => {
    const l = new TelegramLog(10);
    for (let i = 0; i < 12; i++) l.add(tel("1/1/5", i % 2 === 0), cfg);
    const all = l.list();
    expect(all).toHaveLength(10);
    expect(all[0]!.id).toBe(3);
    expect(all[0]).toMatchObject({ ga: "1/1/5", name: "Garden light", dpt: "1.001", src: "1.1.20" });
    expect(l.list(11).map((e) => e.id)).toEqual([12]);
    l.setKeep(3);
    expect(l.list()).toHaveLength(3);
  });
  test("unknown address has no name", () => {
    const e = new TelegramLog().add(tel("9/9/9", "0a"), cfg);
    expect(e.name).toBeUndefined();
    expect(formatEntry(e)).toContain("(not in groupAddresses)");
  });
});

describe("snippets", () => {
  test("known address: by name, with the value", () => {
    const e = new TelegramLog().add(tel("1/1/5", true), cfg);
    const s = ruleSnippet(e);
    expect(s).toContain("ga: Garden light");
    expect(s).toContain("value: true");
    expect(s).toContain("{{value}}");
  });
  test("unknown address: hint to add it, no value", () => {
    const s = ruleSnippet(new TelegramLog().add(tel("9/9/9", "0a"), cfg));
    expect(s).toContain("not in groupAddresses");
    expect(s).toContain("ga: 9/9/9");
    expect(s).not.toContain("value:");
  });
});

describe("GET /telegrams", () => {
  test("404 without listen, 401 without or with a wrong token, 405 for POST", () => {
    const l = new TelegramLog();
    expect(handleTelegrams(req("", auth), l, { ...cfg, listen: undefined }).status).toBe(404);
    expect(handleTelegrams(req(), l, cfg).status).toBe(401);
    expect(handleTelegrams(req("", { authorization: "Bearer nope" }), l, cfg).status).toBe(401);
    expect(handleTelegrams(new Request("http://x/telegrams", { method: "POST", headers: auth }), l, cfg).status).toBe(405);
  });
  test("recent as JSON, Bearer or ?token=, since", async () => {
    const l = new TelegramLog();
    l.add(tel("1/1/5", true), cfg);
    l.add(tel("1/1/5", false), cfg);
    expect(((await handleTelegrams(req("", auth), l, cfg).json()) as unknown[]).length).toBe(2);
    expect(((await handleTelegrams(req("?token=0123456789abcdef0123&since=1"), l, cfg).json()) as unknown[]).length).toBe(1);
  });
  test("follow: sends the backlog, then new telegrams, and unsubscribes on cancel", async () => {
    const l = new TelegramLog();
    l.add(tel("1/1/5", true), cfg);
    let lifted = false;
    const res = handleTelegrams(req("?follow=1", auth), l, cfg, () => (lifted = true));
    expect(lifted).toBe(true);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    const first = dec.decode((await reader.read()).value);
    expect(first).toContain('"ga":"1/1/5"');
    expect(l.size).toBe(1);
    l.add(tel("1/1/5", false), cfg);
    expect(dec.decode((await reader.read()).value)).toContain('"value":false');
    await reader.cancel();
    expect(l.size).toBe(0);
  });
});

describe("listen config", () => {
  const base = { knxInterfaces: [{ name: "house", host: "10.0.0.1" }], rules: [] };
  const errs = (listen: unknown) => {
    try {
      validate({ ...base, listen } as never);
      return [];
    } catch (e) {
      return (e as Error).message;
    }
  };
  test("token and keep are checked", () => {
    expect(errs({ token: "0123456789abcdef0123", keep: 500 })).toEqual([]);
    expect(String(errs({ token: "short" }))).toContain("listen.token");
    expect(String(errs({ token: "0123456789abcdef0123", keep: 5 }))).toContain("listen.keep");
    expect(String(errs("yes"))).toContain("listen must be a mapping");
  });
});
