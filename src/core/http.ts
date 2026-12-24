// The HTTP routes. Here: what http.token protects (/status, /trace, /simulate, /metrics, /history) and /healthz.
// The other routes check their own secret; index.ts hands their handlers in, so this file needs no integration.

import { parseDuration } from "./config";
import { sameToken } from "./hooks";
import type { History } from "./history";

export interface HttpDeps {
  /** http.token (a restart field). Unset: the read endpoints are open. */
  token?: string;
  /** history.token of the running config: accepted on /history, and then required there. */
  historyToken(): string | undefined;
  history(): History | undefined;
  status(): unknown;
  metrics(): string;
  trace(rule?: string): unknown;
  simulate(body: unknown): Promise<object>;
}

/** Bearer header or ?token= matches one of the tokens. */
function allowed(req: Request, tokens: (string | undefined)[]): boolean {
  const got = /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? new URL(req.url).searchParams.get("token") ?? "";
  return tokens.some((t) => !!t && sameToken(got, t));
}

const unauthorized = (name: string) =>
  Response.json({ error: `unauthorized: send Authorization: Bearer <${name}> or ?token=` }, { status: 401, headers: { "www-authenticate": "Bearer" } });

function historyResponse(req: Request, deps: HttpDeps): Response {
  const own = deps.historyToken();
  // history.token or http.token opens it; open only when neither is set
  if ((own || deps.token) && !allowed(req, [own, deps.token])) return unauthorized(own ? "history.token" : "http.token");
  const history = deps.history();
  if (!history) return Response.json({ error: "history is not configured" }, { status: 404 });
  const q = new URL(req.url).searchParams;
  const key = q.get("key");
  if (!key) return Response.json(history.status());
  const window = parseDuration(q.get("window") ?? "24h");
  const bucket = q.get("bucket") === null ? undefined : parseDuration(q.get("bucket")!);
  if (!window || bucket === null || (bucket !== undefined && bucket < 1000)) return Response.json({ error: 'window and bucket must be durations like "24h" and "1h"' }, { status: 400 });
  if (bucket !== undefined && window / bucket > 10_000) return Response.json({ error: "too many buckets (at most 10000): use a larger bucket" }, { status: 400 });
  const to = Date.now();
  const from = to - window;
  return Response.json({
    key,
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    stats: history.stats(key, from, to) ?? null,
    ...(bucket !== undefined && { series: history.series(key, from, to, bucket).map((b) => ({ ...b, t: new Date(b.t).toISOString() })) }),
  });
}

export function readRoutes(deps: HttpDeps) {
  const guard = (handler: (req: Request) => Response | Promise<Response>) => (req: Request) =>
    deps.token && !allowed(req, [deps.token]) ? unauthorized("http.token") : handler(req);
  return {
    "/healthz": new Response("ok"),
    "/metrics": guard(() => new Response(deps.metrics(), { headers: { "content-type": "text/plain; version=0.0.4" } })),
    "/trace": guard((req) => Response.json(deps.trace(new URL(req.url).searchParams.get("rule") ?? undefined))),
    "/simulate": {
      // feed a made-up event to a dry-run copy of the rules: nothing is sent, also outside dry run
      POST: guard(async (req) => {
        let b: unknown;
        try {
          b = await req.json();
        } catch {
          return Response.json({ error: "body must be JSON" }, { status: 400 });
        }
        const res = await deps.simulate(b);
        return Response.json(res, { status: "error" in res ? 400 : 200 });
      }),
    },
    "/status": guard(() => Response.json(deps.status())),
    // recorded values: /history lists the keys, /history?key=ga:1/2/3&window=24h[&bucket=1h] gives stats (+ series)
    "/history": (req: Request) => historyResponse(req, deps),
  };
}
