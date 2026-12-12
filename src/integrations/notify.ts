// Push messages: ntfy, Pushover, Telegram (send only), Gotify. Pure body builders + one POST per send.
// Acknowledgment: ntfy gets an http action button that POSTs to our /ack URL, Telegram an inline URL button and
// Gotify a click URL (both open the /ack confirm page); Pushover uses its own emergency priority (receipt + polling).

import { parseDuration, type NotifyPriority, type NotifyTargetConfig, type NtfyButton, type PushoverTarget } from "../core/config";

export type Provider = "ntfy" | "pushover" | "telegram" | "gotify";

export interface NotifyMessage {
  title?: string;
  message: string;
  priority?: NotifyPriority;
  click?: string;
  tags?: string[];
  /** Acknowledge URL (with token) for this target; for Pushover: send as emergency (priority 2) instead. */
  ack?: string | true;
}

export const providerOf = (t: NotifyTargetConfig): Provider =>
  t.ntfy ? "ntfy" : t.pushover ? "pushover" : t.telegram ? "telegram" : "gotify";

const base = (url: string) => url.replace(/\/+$/, "");
const NTFY_LEVEL: Record<NotifyPriority, number> = { low: 2, normal: 3, high: 4, urgent: 5 };
const NTFY_NAMES: Record<string, number> = { min: 1, low: 2, default: 3, high: 4, max: 5, urgent: 5 };
const PUSHOVER_LEVEL: Record<NotifyPriority, number> = { low: -1, normal: 0, high: 1, urgent: 1 };
const GOTIFY_LEVEL: Record<NotifyPriority, number> = { low: 2, normal: 5, high: 8, urgent: 10 };

/** Where and what to POST for a target (no network). Pushover emergency: retry/expire in seconds. */
export function notifyRequest(t: NotifyTargetConfig, m: NotifyMessage): { url: string; headers: Record<string, string>; body: unknown } {
  const json = { "content-type": "application/json" };
  if (t.ntfy) {
    const n = t.ntfy;
    const buttons: NtfyButton[] = [...(n.actions ?? [])];
    if (typeof m.ack === "string") buttons.unshift({ action: "http", label: "Acknowledge", url: m.ack, method: "POST", clear: true });
    const p = m.priority ? NTFY_LEVEL[m.priority] : typeof n.priority === "number" ? n.priority : n.priority ? NTFY_NAMES[n.priority] : undefined;
    const tags = [...(n.tags ?? []), ...(m.tags ?? [])];
    return {
      url: base(n.url ?? "https://ntfy.sh"),
      headers: { ...json, ...(n.token && { authorization: `Bearer ${n.token}` }) },
      body: {
        topic: n.topic,
        message: m.message,
        ...(m.title && { title: m.title }),
        ...(p && { priority: p }),
        ...(tags.length && { tags }),
        ...((m.click ?? n.click) && { click: m.click ?? n.click }),
        ...(buttons.length && { actions: buttons.slice(0, 3) }),
      },
    };
  }
  if (t.pushover) {
    const p = t.pushover;
    const emergency = m.ack !== undefined;
    return {
      url: `${base(p.url ?? "https://api.pushover.net")}/1/messages.json`,
      headers: json,
      body: {
        token: p.token,
        user: p.user,
        message: m.message,
        ...(m.title && { title: m.title }),
        ...(p.device && { device: p.device }),
        ...(p.sound && { sound: p.sound }),
        ...(m.click && { url: m.click }),
        priority: emergency ? 2 : m.priority ? PUSHOVER_LEVEL[m.priority] : 0,
        ...(emergency && {
          retry: Math.round(parseDuration(p.retry ?? "1m")! / 1000),
          expire: Math.round(parseDuration(p.expire ?? "1h")! / 1000),
        }),
      },
    };
  }
  if (t.telegram) {
    const g = t.telegram;
    return {
      url: `${base(g.url ?? "https://api.telegram.org")}/bot${g.token}/sendMessage`,
      headers: json,
      body: {
        chat_id: g.chat,
        text: m.title ? `${m.title}\n${m.message}` : m.message,
        ...(m.priority === "low" && { disable_notification: true }),
        ...(typeof m.ack === "string" && { reply_markup: { inline_keyboard: [[{ text: "Acknowledge", url: m.ack }]] } }),
      },
    };
  }
  const g = t.gotify!;
  const click = typeof m.ack === "string" ? m.ack : m.click;
  return {
    url: `${base(g.url)}/message`,
    headers: { ...json, "x-gotify-key": g.token },
    body: {
      message: typeof m.ack === "string" ? `${m.message}\n\nAcknowledge: ${m.ack}` : m.message,
      ...(m.title && { title: m.title }),
      priority: m.priority ? GOTIFY_LEVEL[m.priority] : (g.priority ?? 5),
      ...(click && { extras: { "client::notification": { click: { url: click } } } }),
    },
  };
}

/** Send one message; returns the Pushover receipt of an emergency message. Errors leave secrets out. */
export async function sendNotify(t: NotifyTargetConfig, m: NotifyMessage, timeoutMs = 10_000, signal?: AbortSignal): Promise<{ receipt?: string }> {
  const req = notifyRequest(t, m);
  const timeout = AbortSignal.timeout(timeoutMs);
  const res = await fetch(req.url, {
    method: "POST",
    headers: req.headers,
    body: JSON.stringify(req.body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${providerOf(t)} -> HTTP ${res.status}${detail(text)}`);
  if (t.pushover && m.ack !== undefined) {
    const receipt = (JSON.parse(text || "{}") as { receipt?: unknown }).receipt;
    if (typeof receipt !== "string") throw new Error("pushover: no receipt for the emergency message");
    return { receipt };
  }
  return {};
}

/** A short error text of the provider's reply (no echo of the request, which holds the token). */
function detail(text: string): string {
  try {
    const j = JSON.parse(text) as { errors?: unknown; description?: unknown; error?: unknown; errorDescription?: unknown };
    const d = j.errors ?? j.description ?? j.errorDescription ?? j.error;
    return d === undefined ? "" : `: ${typeof d === "string" ? d : JSON.stringify(d)}`.slice(0, 200);
  } catch {
    return "";
  }
}

/** Status of a Pushover emergency receipt. */
export async function pushoverReceipt(p: PushoverTarget, receipt: string, timeoutMs = 10_000): Promise<{ acknowledged: boolean; expired: boolean }> {
  const url = `${base(p.url ?? "https://api.pushover.net")}/1/receipts/${encodeURIComponent(receipt)}.json?token=${encodeURIComponent(p.token)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`pushover receipt -> HTTP ${res.status}`);
  const j = (await res.json()) as { acknowledged?: number; expired?: number };
  return { acknowledged: j.acknowledged === 1, expired: j.expired === 1 };
}

/** Stop the retries of a Pushover emergency message (acknowledged elsewhere). */
export async function pushoverCancel(p: PushoverTarget, receipt: string, timeoutMs = 10_000): Promise<void> {
  const url = `${base(p.url ?? "https://api.pushover.net")}/1/receipts/${encodeURIComponent(receipt)}/cancel.json`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: p.token }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`pushover cancel -> HTTP ${res.status}`);
}
