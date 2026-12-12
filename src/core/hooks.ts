// Incoming webhooks: POST /hooks/<name> with the hook's token fires its `webhook` rules (RuleEngine.onWebhook).
// Token: "Authorization: Bearer <token>" or "?token=<token>" (for services that can't set headers; URLs end up in
// logs, so prefer the header). POST by default: link previews and prefetching would trigger a GET by accident;
// `get: true` on a hook also takes GET (door intercoms like Akuvox or DoorBird call plain URLs, no body).

import { timingSafeEqual } from "node:crypto";
import type { Config } from "./config";
import { metrics } from "./metrics";
import { log } from "./log";

const MAX_BODY = 64 * 1024;

export interface WebhookDeps {
  config(): Config;
  fire(hook: string, body: unknown, query: Record<string, string>): void;
}

function sameToken(got: string, want: string): boolean {
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** JSON, form fields (as an object) or text; undefined for an empty body. */
export function parseBody(raw: string, contentType: string): unknown {
  if (!raw.trim()) return undefined;
  if (/json/i.test(contentType) || /^\s*[[{]/.test(raw)) {
    try {
      return JSON.parse(raw);
    } catch {
      if (/json/i.test(contentType)) throw new Error("body is not valid JSON");
    }
  }
  if (/x-www-form-urlencoded/i.test(contentType)) return Object.fromEntries(new URLSearchParams(raw));
  return raw;
}

export async function handleWebhook(req: Request, name: string, deps: WebhookDeps): Promise<Response> {
  // unknown hook and wrong token look the same from outside: no probing for hook names
  const hook = Object.hasOwn(deps.config().webhooks ?? {}, name) ? deps.config().webhooks![name] : undefined;
  const reply = (status: number, result: string, error?: string) => {
    metrics.webhookCalls.inc({ hook: hook ? name : "", result }); // made-up names don't create metric series
    return Response.json(error ? { error } : { ok: true }, { status });
  };
  const url = new URL(req.url);
  const auth = req.headers.get("authorization") ?? "";
  const token = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() ?? url.searchParams.get("token") ?? "";
  if (!hook) return reply(401, "not_found", "unauthorized");
  if (!token || !sameToken(token, hook.token)) return reply(401, "unauthorized", "unauthorized");
  if (req.method !== "POST" && !(req.method === "GET" && hook.get === true)) {
    metrics.webhookCalls.inc({ hook: name, result: "bad_request" });
    return Response.json({ error: "POST only (set get: true on the hook to allow GET)" }, { status: 405, headers: { allow: hook.get ? "GET, POST" : "POST" } });
  }
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return reply(413, "bad_request", "body too large (64 KB max)");
  let body: unknown;
  try {
    const raw = await req.text();
    if (raw.length > MAX_BODY) return reply(413, "bad_request", "body too large (64 KB max)");
    body = parseBody(raw, req.headers.get("content-type") ?? "");
  } catch (e) {
    return reply(400, "bad_request", (e as Error).message);
  }
  const query = Object.fromEntries([...url.searchParams].filter(([k]) => k !== "token"));
  log.info(`webhook ${name}`);
  deps.fire(name, body, query); // rules run in the background: the caller gets 202 right away
  return reply(202, "ok");
}
