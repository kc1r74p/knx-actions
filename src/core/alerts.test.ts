import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { Alerts, handleAck } from "./alerts";
import { dryRunText, runAction, type ActionContext } from "./actions";
import { RuleEngine } from "./engine";
import { metrics } from "./metrics";
import { validate, type Action, type Config, type NotifyConfig, type Rule } from "./config";
import type { NotifyEvent } from "./events";

// Fake ntfy / Pushover server; never the real services.
const got: { path: string; body: any }[] = [];
let pushoverAcked = false;
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const text = await req.text();
    got.push({ path: u.pathname, body: text ? JSON.parse(text) : undefined });
    if (u.pathname === "/down") return new Response("nope", { status: 503 });
    if (u.pathname === "/1/messages.json") return Response.json({ status: 1, receipt: "rcpt1" });
    if (u.pathname === "/1/receipts/rcpt1.json") return Response.json({ status: 1, acknowledged: pushoverAcked ? 1 : 0, expired: 0 });
    return Response.json({ ok: true });
  },
});
afterAll(() => server.stop(true));
const base = `http://localhost:${server.port}`;

const cfg: NotifyConfig = {
  ackUrl: "https://knx.example.org/",
  targets: {
    phone: { ntfy: { url: base, topic: "me" } },
    partner: { ntfy: { url: base, topic: "partner" } },
    po: { pushover: { url: base, token: "app", user: "usr" } },
    broken: { ntfy: { url: `${base}/down`, topic: "x" } },
  },
};

let live: Alerts | undefined;
afterEach(() => live?.stop());

/** Alerts + an action context like runtime.ts builds; events and escalation writes recorded. */
function setup(pollMs = 20) {
  const events: NotifyEvent[] = [];
  const writes: unknown[] = [];
  let ctx: ActionContext;
  const alerts = new Alerts({ ctx: () => ctx, event: (ev) => events.push(ev), pollMs });
  ctx = {
    defaultInterface: "house",
    write: async (_i, ga, v) => void writes.push([ga, v]),
    read: async () => {},
    waitFor: async () => null,
    publish: async () => {},
    notify: (msg, ack, rule, signal) => (ack ? alerts.alert(cfg, msg, ack, rule, signal) : alerts.send(cfg, msg, signal)),
    acknowledge: (rule, by) => alerts.ackRule(rule, by),
  };
  live = alerts;
  return { alerts, events, writes, ctx: (rule: string) => ({ ...ctx, rule }) };
}

const ackUrlOf = (body: any) => body.actions[0].url as string;
const post = (url: string, accept = "*/*") => new Request(url.replace("https://knx.example.org", "http://local"), { method: "POST", headers: { accept } });

describe("notify without ack", () => {
  test("sends to all targets, renders placeholders, fails when one target fails", async () => {
    const { ctx } = setup();
    got.length = 0;
    await runAction({ action: "notify", to: ["phone", "partner"], title: "Leak {{ga}}", message: "value {{value}}" }, ctx("r"), { interface: "h", ga: "1/2/3", src: "1.1.1", event: "write", value: true });
    expect(got.map((g) => g.body.topic).sort()).toEqual(["me", "partner"]);
    expect(got[0]!.body).toMatchObject({ title: "Leak 1/2/3", message: "value true" });
    expect(got[0]!.body.actions).toBeUndefined();
    const before = metrics.notifications.get({ target: "broken", provider: "ntfy", result: "error" });
    expect(runAction({ action: "notify", to: ["phone", "broken"], message: "m" }, ctx("r"))).rejects.toThrow(/broken: ntfy -> HTTP 503/);
    await Bun.sleep(50);
    expect(metrics.notifications.get({ target: "broken", provider: "ntfy", result: "error" })).toBe(before + 1);
  });
});

describe("notify with ack", () => {
  test("ack link: GET shows a confirm page only, POST acknowledges and stops escalation", async () => {
    const { alerts, events, ctx } = setup();
    got.length = 0;
    await runAction({ action: "notify", to: "phone", title: "Water <leak>", message: "Basement", ack: { within: "80ms", escalate: [{ to: "partner" }] } }, ctx("leak"));
    expect(got).toHaveLength(1);
    const link = ackUrlOf(got[0]!.body);
    expect(link).toMatch(/^https:\/\/knx\.example\.org\/ack\/[0-9a-f]{12}\?token=[0-9a-f]{32}&by=phone$/);
    const id = /ack\/(\w+)/.exec(link)![1]!;
    expect(alerts.status()).toMatchObject([{ id, rule: "leak", title: "Water <leak>", sentTo: ["phone"], escalated: 0, steps: 1, next: "escalate" }]);

    const page = handleAck(new Request(link.replace("https://knx.example.org", "http://local")), id, alerts);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Water &#60;leak&#62;");
    expect(html).toContain('<form method="post">');
    expect(alerts.size).toBe(1); // GET (link previews) doesn't acknowledge

    expect(handleAck(post(link.replace(/token=\w+/, "token=" + "0".repeat(32))), id, alerts).status).toBe(404);
    const res = handleAck(post(link), id, alerts);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(alerts.size).toBe(0);
    expect(events).toEqual([{ kind: "notify", event: "ack", rule: "leak", id, title: "Water <leak>", message: "Basement", by: "phone", step: 0 }]);
    expect(handleAck(post(link), id, alerts).status).toBe(404); // only once
    await Bun.sleep(120);
    expect(got).toHaveLength(1); // no escalation after the ack
  });

  test("escalation: partner after within, then actions, timeout after the last step", async () => {
    const { alerts, events, writes, ctx } = setup();
    got.length = 0;
    const a: Action = {
      action: "notify",
      to: "phone",
      message: "Leak",
      ack: { within: "60ms", escalate: [{ to: "partner" }, { then: [{ action: "write", ga: "1/1/1", value: true, dpt: "1.001" }] }] },
    };
    await runAction(a, ctx("leak"));
    await Bun.sleep(90);
    expect(got.map((g) => g.body.topic)).toEqual(["me", "partner"]);
    expect(events.map((e) => [e.event, e.step, e.to])).toEqual([["escalate", 1, "partner"]]);
    await Bun.sleep(60);
    expect(writes).toEqual([["1/1/1", true]]);
    await Bun.sleep(70);
    expect(events.map((e) => e.event)).toEqual(["escalate", "escalate", "timeout"]);
    expect(alerts.size).toBe(0);
  });

  test("one open alert per rule; the ack action acknowledges it and aborts escalation actions", async () => {
    const { alerts, events, writes, ctx } = setup();
    got.length = 0;
    const a: Action = {
      action: "notify",
      to: "phone",
      message: "Leak",
      ack: { within: "10s", escalate: [{ after: "30ms", then: [{ action: "repeat", times: 50, every: "20ms", then: [{ action: "write", ga: "1/1/1", value: true, dpt: "1.001" }] }] }] },
    };
    await runAction(a, ctx("leak"));
    expect(await runAction(a, ctx("leak"))).toMatch(/still open/);
    expect(got).toHaveLength(1);
    await Bun.sleep(80); // blinking
    expect(writes.length).toBeGreaterThan(0);
    await runAction({ action: "ack", rule: "leak" }, ctx("door opened"));
    const n = writes.length;
    await Bun.sleep(60);
    expect(writes.length).toBe(n); // stopped
    expect(alerts.size).toBe(0);
    expect(events.at(-1)).toMatchObject({ event: "ack", by: "door opened" });
  });

  test("pushover: emergency message, acknowledged through the polled receipt; others cancel it", async () => {
    const { alerts, events, ctx } = setup(20);
    got.length = 0;
    pushoverAcked = false;
    await runAction({ action: "notify", to: "po", message: "Leak", ack: { within: "10s" } }, ctx("leak"));
    expect(got[0]!.body).toMatchObject({ priority: 2, retry: 60, expire: 3600 });
    await Bun.sleep(50);
    expect(alerts.size).toBe(1);
    pushoverAcked = true;
    await Bun.sleep(60);
    expect(alerts.size).toBe(0);
    expect(events.at(-1)).toMatchObject({ event: "ack", by: "po" });

    pushoverAcked = false;
    await runAction({ action: "notify", to: "po", message: "Again", ack: { within: "10s" } }, ctx("leak"));
    got.length = 0;
    alerts.ackRule("leak", "test");
    await Bun.sleep(30);
    expect(got.some((g) => g.path === "/1/receipts/rcpt1/cancel.json")).toBe(true);
  });

  test("reload: alerts of changed rules are dropped, unchanged ones stay", async () => {
    const { alerts, events, ctx } = setup();
    const rule = (name: string, message: string): Rule => ({ name, when: { type: "webhook", hook: "x" }, then: [{ action: "notify", to: "phone", message, ack: { within: "10s" } }] });
    await runAction({ action: "notify", to: "phone", message: "a", ack: { within: "10s" } }, ctx("a"));
    await runAction({ action: "notify", to: "phone", message: "b", ack: { within: "10s" } }, ctx("b"));
    alerts.reconcile([rule("a", "a"), rule("b", "b")], [rule("a", "a"), rule("b", "changed")]);
    expect(alerts.status().map((s) => s.rule)).toEqual(["a"]);
    expect(events).toEqual([]); // dropped silently
  });

  test("dry run describes the notify without sending", async () => {
    const a: Action = { action: "notify", to: ["phone", "po"], title: "Leak", message: "at {{value}}", ack: { within: "5m", escalate: [{ to: "partner" }] } };
    const { ctx } = setup();
    expect(dryRunText(a, ctx("r"), { topic: "t", value: 3, payload: "3" })).toBe('notify phone, po: "Leak: at 3" (ack within 5m, 1 escalation step(s))');
    got.length = 0;
    expect(await runAction(a, { ...ctx("r"), dryRun: true })).toMatch(/^dry run: notify/);
    expect(got).toHaveLength(0);
  });
});

describe("notify trigger", () => {
  test("fires on the alert's event for its rule", async () => {
    const writes: unknown[] = [];
    const ctx = { write: async (...a: unknown[]) => void writes.push(a), read: async () => {}, waitFor: async () => null, publish: async () => {}, defaultInterface: "house" };
    const rules: Rule[] = [
      { name: "acked", when: { type: "notify", rule: "leak" }, then: [{ action: "write", ga: "1/1/1", value: false, dpt: "1.001" }] },
      { name: "gave up", when: { type: "notify", event: "timeout" }, then: [{ action: "write", ga: "1/1/2", value: "{{rule}}", dpt: "16.001" }] },
    ];
    const e = new RuleEngine(rules, ctx);
    await e.onNotify({ kind: "notify", event: "ack", rule: "other", id: "1", message: "m" });
    await e.onNotify({ kind: "notify", event: "ack", rule: "leak", id: "2", message: "m" });
    await e.onNotify({ kind: "notify", event: "timeout", rule: "leak", id: "3", message: "m" });
    expect(writes).toEqual([
      ["house", "1/1/1", false, "1.001"],
      ["house", "1/1/2", "leak", "16.001"],
    ]);
  });
});

describe("notify config", () => {
  const base = (extra: Partial<Config> = {}, then: Action[] = []): Config =>
    ({
      knxInterfaces: [],
      notify: { targets: { phone: { ntfy: { topic: "alerts_x1" } }, po: { pushover: { token: "a", user: "u" } } } },
      rules: [{ name: "leak", when: { type: "webhook", hook: "h" }, then }],
      webhooks: { h: { token: "0123456789abcdef" } },
      ...extra,
    }) as Config;
  const errors = (c: Config) => {
    try {
      validate(c);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };

  test("valid: pushover ack needs no ackUrl; ntfy ack does", () => {
    expect(errors(base({}, [{ action: "notify", to: "po", message: "m", ack: { within: "5m" } }]))).toBe("");
    expect(errors(base({}, [{ action: "notify", to: "po", message: "m", ack: { within: "5m", escalate: [{ to: "phone" }] } }]))).toContain("needs notify.ackUrl");
  });

  test("unknown target, provider count, bad within, ack of a rule without ack, notify trigger", () => {
    const c = base({}, [{ action: "notify", to: "nobody", message: "m", ack: { within: "1s", escalate: [{ to: "phone", then: [] } as never] } }]);
    (c.notify!.targets as Record<string, unknown>).two = { ntfy: { topic: "a" }, gotify: { url: "https://g.example.org", token: "t" } };
    c.rules.push({ name: "door", when: { type: "notify", rule: "nope" }, then: [{ action: "ack", rule: "door" }] });
    const msg = errors(c);
    expect(msg).toContain('unknown target "nobody"');
    expect(msg).toContain("notify.targets.two needs exactly one provider");
    expect(msg).toContain("ack.within must be a duration of at least 10s");
    expect(msg).toContain("ack.escalate[0] needs to (targets) or then (actions), one of them");
    expect(msg).toContain('rule "door" has no notify action with ack');
    expect(msg).toContain('notify trigger: rule "nope" has no notify action with ack');
  });

  test("unknown fields are refused", () => {
    const c = base({}, [{ action: "notify", to: "phone", message: "m", sound: "x" } as never]);
    expect(errors(c)).toContain('unknown field "sound"');
  });
});
