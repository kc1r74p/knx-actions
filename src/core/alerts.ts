// Notify alerts that wait for an acknowledgment (notify action with `ack`). Owned by index.ts: pending alerts
// outlive config reloads (alerts of changed or removed rules are dropped) but not restarts (in memory only).
// One open alert per rule: firing again while it is open sends nothing new, so a sensor repeating "leak" every
// few minutes can't restart the escalation. Ack: the /ack/<id> link (ntfy button, Telegram button, Gotify click),
// Pushover's emergency receipt (polled), or the `ack` action of a rule. Ack/escalate/timeout go to `notify` triggers.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { parseDuration, type Action, type NotifyAck, type NotifyConfig, type NotifyEscalation, type Rule } from "./config";
import { runAction, type ActionContext } from "./actions";
import type { NotifyEvent } from "./events";
import { providerOf, pushoverCancel, pushoverReceipt, sendNotify, type NotifyMessage } from "../integrations/notify";
import { digest, inQuiet, msUntilQuietEnds, passesQuiet, type Held } from "../operators/quiet";
import type { Location } from "../operators/sun";
import { metrics } from "./metrics";
import { log } from "./log";

export interface AlertDeps {
  /** The current runtime's action context (escalation actions run with it). */
  ctx(): ActionContext;
  /** ack / escalate / timeout for the current engine's notify triggers. */
  event(ev: NotifyEvent): void;
  /** Pushover receipt polling interval, default 15 s (Pushover asks for at least 5 s). */
  pollMs?: number;
  /** The clock and the home location, for quiet hours (sun times). */
  now?(): Date;
  location?(): Location | undefined;
}

/** At most this many messages wait per target; the oldest go first. */
const MAX_HELD = 50;

/** A message to send: rendered text, the target names. */
export type Outgoing = Omit<NotifyMessage, "ack"> & { to: string[] };

interface Alert {
  id: string;
  token: string;
  rule: string;
  msg: Outgoing;
  cfg: NotifyConfig; // as it was when the alert was sent
  within: number;
  steps: NotifyEscalation[];
  step: number; // next escalation step
  sentAt: number;
  nextAt: number;
  timer?: ReturnType<typeof setTimeout>;
  sentTo: string[];
  receipts: { target: string; receipt: string }[];
  ac: AbortController; // aborts running escalation actions on ack
}

const iso = (ms: number) => new Date(ms).toISOString();

export class Alerts {
  private open = new Map<string, Alert>();
  private poller?: ReturnType<typeof setInterval>;
  /** Messages waiting for a target's quiet hours to end. Lost on a restart, like open alerts. */
  private held = new Map<string, { msgs: Held[]; cfg: NotifyConfig; timer?: ReturnType<typeof setTimeout> }>();

  constructor(private deps: AlertDeps) {}

  /**
   * Send without ack: every target; throws when any of them failed (after trying all). A target in its quiet hours holds the message
   * (or drops it) unless its priority passes; alerts with an ack always go through (see alert()).
   */
  async send(cfg: NotifyConfig, msg: Outgoing, signal?: AbortSignal): Promise<void> {
    const now = this.deps.now?.() ?? new Date();
    const loc = this.deps.location?.();
    const go: string[] = [];
    for (const name of msg.to) {
      const q = cfg.targets[name]?.quiet;
      if (q && inQuiet(q, now, loc) && !passesQuiet(msg.priority, q.allow)) this.hold(cfg, name, msg, now, loc);
      else go.push(name);
    }
    if (!go.length) return;
    const failed = await this.deliver(cfg, msg, go, undefined, signal);
    if (failed.length) throw new Error(`notify failed: ${failed.join("; ")}`);
  }

  /** Quiet hours: keep the message for the end of the window, or drop it. */
  private hold(cfg: NotifyConfig, target: string, msg: Outgoing, now: Date, loc: Location | undefined) {
    const q = cfg.targets[target]!.quiet!;
    const provider = providerOf(cfg.targets[target]!);
    if (q.drop) {
      metrics.notifications.inc({ target, provider, result: "dropped" });
      log.info(`notify: ${target} is in quiet hours, message dropped`);
      return;
    }
    const h = this.held.get(target) ?? { msgs: [], cfg };
    h.cfg = cfg;
    h.msgs.push({ at: now.getTime(), ...(msg.title && { title: msg.title }), message: msg.message });
    if (h.msgs.length > MAX_HELD) h.msgs.shift();
    if (!h.timer) h.timer = setTimeout(() => void this.release(target), msUntilQuietEnds(q, now, loc));
    this.held.set(target, h);
    metrics.notifications.inc({ target, provider, result: "held" });
    log.info(`notify: ${target} is in quiet hours, message held (${h.msgs.length} waiting)`);
  }

  /** The window ended: one message for everything that waited. */
  private async release(target: string) {
    const h = this.held.get(target);
    if (!h) return;
    this.held.delete(target);
    const failed = await this.deliver(h.cfg, { ...digest(h.msgs), to: [target] }, [target], undefined);
    if (failed.length) log.error(`notify: delivering the ${h.msgs.length} message(s) held for ${target} failed: ${failed.join("; ")}`);
    else log.info(`notify: quiet hours of ${target} are over, ${h.msgs.length} held message(s) sent`);
  }

  /** Messages waiting for quiet hours to end, per target (for /status). */
  waiting(): Record<string, number> {
    return Object.fromEntries([...this.held].map(([t, h]) => [t, h.msgs.length]));
  }

  /**
   * Send and wait for an ack. Returns a note when the rule's alert is already open (nothing sent). Throws when a
   * target failed; the alert stays open and escalates anyway (that is what escalation is for).
   */
  async alert(cfg: NotifyConfig, msg: Outgoing, ack: NotifyAck, rule: string, signal?: AbortSignal): Promise<string | void> {
    const existing = [...this.open.values()].find((a) => a.rule === rule);
    if (existing) {
      log.info(`notify: alert of rule "${rule}" still open (${existing.id}), nothing sent`);
      return `notify: alert ${existing.id} still open, not sent again`;
    }
    if (signal?.aborted) throw new Error("canceled");
    const now = Date.now();
    const a: Alert = {
      id: randomBytes(6).toString("hex"),
      token: randomBytes(16).toString("hex"),
      rule,
      msg,
      cfg,
      within: parseDuration(ack.within)!,
      steps: ack.escalate ?? [],
      step: 0,
      sentAt: now,
      nextAt: now,
      sentTo: [],
      receipts: [],
      ac: new AbortController(),
    };
    this.open.set(a.id, a);
    this.schedule(a);
    log.info(`notify: alert ${a.id} of rule "${rule}" sent to ${msg.to.join(", ")}, ack within ${ack.within}`);
    const failed = await this.deliver(cfg, msg, msg.to, a, signal);
    if (signal?.aborted && this.open.get(a.id) === a) {
      this.close(a, "dropped"); // the rule run was canceled while sending
      throw new Error("canceled");
    }
    if (failed.length) throw new Error(`notify failed: ${failed.join("; ")}`);
  }

  /** Acknowledge via the link: id + token. False when no such open alert (or a wrong token). */
  ackLink(id: string, token: string, by?: string): boolean {
    const a = this.peek(id, token);
    if (!a) return false;
    this.close(a, "ack", by && a.sentTo.includes(by) ? by : "link", "link");
    return true;
  }

  /** The open alert with this id, when the token is right. */
  private peek(id: string, token: string): Alert | undefined {
    const a = this.open.get(id);
    return a && sameToken(token, a.token) ? a : undefined;
  }

  /** Title and message of an open alert (the confirm page), when the token is right. */
  text(id: string, token: string): { title?: string; message: string } | undefined {
    const a = this.peek(id, token);
    return a && { title: a.msg.title, message: a.msg.message };
  }

  /** Acknowledge the open alert(s) of a rule (the ack action); returns how many. */
  ackRule(rule: string, by: string): number {
    const hits = [...this.open.values()].filter((a) => a.rule === rule);
    for (const a of hits) this.close(a, "ack", by, "rule");
    return hits.length;
  }

  /** After a config reload: alerts of rules that changed or are gone are dropped silently. */
  reconcile(before: Rule[], after: Rule[]) {
    const was = new Map(before.map((r) => [r.name, JSON.stringify(r)]));
    const now = new Map(after.map((r) => [r.name, JSON.stringify(r)]));
    for (const a of [...this.open.values()])
      if (!now.has(a.rule) || now.get(a.rule) !== was.get(a.rule)) {
        log.info(`notify: alert ${a.id} dropped (rule "${a.rule}" changed or removed)`);
        this.close(a, "dropped");
      }
  }

  /** Open alerts, for /status. */
  status() {
    return [...this.open.values()].map((a) => ({
      id: a.id,
      rule: a.rule,
      ...(a.msg.title && { title: a.msg.title }),
      sentAt: iso(a.sentAt),
      sentTo: a.sentTo,
      escalated: a.step,
      steps: a.steps.length,
      next: a.step < a.steps.length ? "escalate" : "timeout",
      nextAt: iso(a.nextAt),
    }));
  }

  get size() {
    return this.open.size;
  }

  /** Shutdown: timers stop, escalation actions are aborted. */
  stop() {
    for (const a of this.open.values()) {
      clearTimeout(a.timer);
      a.ac.abort();
    }
    this.open.clear();
    for (const h of this.held.values()) clearTimeout(h.timer);
    this.held.clear();
    clearInterval(this.poller);
    this.poller = undefined;
  }

  private ev(a: Alert, event: NotifyEvent["event"], extra: Partial<NotifyEvent> = {}): NotifyEvent {
    return { kind: "notify", event, rule: a.rule, id: a.id, ...(a.msg.title && { title: a.msg.title }), message: a.msg.message, ...extra };
  }

  /** Wait for the next escalation step, or the timeout after the last one. */
  private schedule(a: Alert) {
    const wait = parseDuration(a.steps[a.step]?.after ?? "") ?? a.within;
    a.nextAt = Date.now() + wait;
    a.timer = setTimeout(() => this.next(a), wait);
  }

  private next(a: Alert) {
    if (this.open.get(a.id) !== a) return;
    const st = a.steps[a.step];
    if (!st) return this.close(a, "timeout");
    a.step++;
    metrics.alertEscalations.inc({ rule: a.rule });
    const to = st.to === undefined ? [] : [st.to].flat();
    log.warn(`notify: alert ${a.id} of rule "${a.rule}" not acknowledged, escalation step ${a.step}/${a.steps.length}${to.length ? ` to ${to.join(", ")}` : ""}`);
    const ev = this.ev(a, "escalate", { step: a.step, ...(to.length && { to: to.join(", ") }) });
    this.deps.event(ev);
    this.schedule(a);
    if (to.length)
      void this.deliver(a.cfg, a.msg, to, a, a.ac.signal).then((failed) => {
        if (failed.length) log.error(`notify: escalation of alert ${a.id} failed: ${failed.join("; ")}`);
      });
    if (st.then) void this.runActions(a, st.then, ev);
  }

  private async runActions(a: Alert, actions: Action[], ev: NotifyEvent) {
    const ctx = { ...this.deps.ctx(), rule: a.rule };
    for (const x of actions) {
      if (a.ac.signal.aborted) return;
      try {
        await runAction(x, ctx, ev, a.ac.signal);
        metrics.actions.inc({ action: x.action, result: "ok" });
      } catch (e) {
        if (a.ac.signal.aborted) return; // acknowledged while waiting: not an error
        metrics.actions.inc({ action: x.action, result: "error" });
        log.error(`notify: escalation action ${x.action} of rule "${a.rule}" failed: ${(e as Error).message}`);
      }
    }
  }

  private close(a: Alert, why: "ack" | "timeout" | "dropped", by?: string, via?: "link" | "pushover" | "rule") {
    if (this.open.get(a.id) !== a) return;
    this.open.delete(a.id);
    clearTimeout(a.timer);
    a.ac.abort(); // stops escalation actions still running (a blinking light)
    // ack elsewhere / dropped: stop Pushover's repeats; on timeout they go on until their own expire
    if (why !== "timeout")
      for (const r of a.receipts) {
        const p = a.cfg.targets[r.target]?.pushover;
        if (p) pushoverCancel(p, r.receipt).catch((e) => log.warn(`notify: canceling pushover receipt failed: ${(e as Error).message}`));
      }
    if (!this.open.size || ![...this.open.values()].some((x) => x.receipts.length)) {
      clearInterval(this.poller);
      this.poller = undefined;
    }
    if (why === "dropped") return;
    if (why === "ack") {
      metrics.alertAcks.inc({ rule: a.rule, via: via ?? "link" });
      log.info(`notify: alert ${a.id} of rule "${a.rule}" acknowledged by ${by}`);
      this.deps.event(this.ev(a, "ack", { by, step: a.step }));
    } else {
      metrics.alertTimeouts.inc({ rule: a.rule });
      log.warn(`notify: alert ${a.id} of rule "${a.rule}" timed out without acknowledgment`);
      this.deps.event(this.ev(a, "timeout", { step: a.step }));
    }
  }

  /** Send to targets in parallel; returns the failures. With an alert: ack links / Pushover receipts. */
  private async deliver(cfg: NotifyConfig, msg: Outgoing, to: string[], a: Alert | undefined, signal?: AbortSignal): Promise<string[]> {
    const timeoutMs = parseDuration(cfg.timeout ?? "10s")!;
    const results = await Promise.all(
      to.map(async (name) => {
        const t = cfg.targets[name];
        if (!t) return `${name}: unknown target`;
        const provider = providerOf(t);
        let ack: string | true | undefined;
        if (a) ack = provider === "pushover" ? true : cfg.ackUrl ? ackLink(cfg.ackUrl, a, name) : undefined;
        try {
          const { receipt } = await sendNotify(t, { ...msg, ...(ack !== undefined && { ack }) }, timeoutMs, signal);
          metrics.notifications.inc({ target: name, provider, result: "ok" });
          if (a) {
            if (!a.sentTo.includes(name)) a.sentTo.push(name);
            if (receipt) this.watch(a, name, receipt);
          }
          return null;
        } catch (e) {
          if (signal?.aborted) return null;
          metrics.notifications.inc({ target: name, provider, result: "error" });
          return `${name}: ${(e as Error).message}`;
        }
      }),
    );
    return results.filter((r): r is string => r !== null);
  }

  /** Poll a Pushover emergency receipt until it is acknowledged (or the alert closes). */
  private watch(a: Alert, target: string, receipt: string) {
    if (this.open.get(a.id) !== a) {
      // closed while sending: stop the new message's repeats too
      const p = a.cfg.targets[target]?.pushover;
      if (p) pushoverCancel(p, receipt).catch(() => {});
      return;
    }
    a.receipts.push({ target, receipt });
    this.poller ??= setInterval(() => void this.poll(), this.deps.pollMs ?? 15_000);
  }

  private async poll() {
    for (const a of [...this.open.values()])
      for (const r of [...a.receipts]) {
        const p = a.cfg.targets[r.target]?.pushover;
        if (!p) continue;
        try {
          const s = await pushoverReceipt(p, r.receipt);
          if (s.acknowledged) {
            this.close(a, "ack", r.target, "pushover");
            break;
          }
          if (s.expired) a.receipts = a.receipts.filter((x) => x !== r);
        } catch (e) {
          log.warn(`notify: pushover receipt check failed: ${(e as Error).message}`);
        }
      }
  }
}

function sameToken(got: string, want: string): boolean {
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function ackLink(ackUrl: string, a: { id: string; token: string }, by: string): string {
  return `${ackUrl.replace(/\/+$/, "")}/ack/${a.id}?token=${a.token}&by=${encodeURIComponent(by)}`;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (status: number, body: string) =>
  new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>knx-actions</title></head><body style="font-family:sans-serif;max-width:30em;margin:2em auto;padding:0 1em">${body}</body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } },
  );

/**
 * /ack/<id>?token=...: POST acknowledges (ntfy http button). GET only shows a confirm page with a button that
 * POSTs: link previews and prefetching (Telegram, Gotify, mail scanners) must not acknowledge by accident.
 */
export function handleAck(req: Request, id: string, alerts: Alerts | undefined): Response {
  const url = new URL(req.url);
  const auth = req.headers.get("authorization") ?? "";
  const token = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() ?? url.searchParams.get("token") ?? "";
  const by = url.searchParams.get("by") ?? undefined;
  const html = /text\/html/i.test(req.headers.get("accept") ?? "");
  const gone = () =>
    html || req.method === "GET"
      ? page(404, "<h1>Not open</h1><p>This alert was already acknowledged, timed out, or the link is wrong.</p>")
      : Response.json({ error: "no such open alert" }, { status: 404 });
  if (req.method === "GET") {
    const m = token ? alerts?.text(id, token) : undefined;
    if (!m) return gone();
    return page(
      200,
      `<h1>${esc(m.title ?? "Alert")}</h1><p>${esc(m.message)}</p><form method="post"><button style="font-size:1.4em;padding:.5em 1em">Acknowledge</button></form>`,
    );
  }
  if (req.method !== "POST") return Response.json({ error: "GET or POST" }, { status: 405, headers: { allow: "GET, POST" } });
  if (!alerts || !token || !alerts.ackLink(id, token, by)) return gone();
  return html ? page(200, "<h1>Acknowledged</h1><p>Escalation stopped.</p>") : Response.json({ ok: true });
}
