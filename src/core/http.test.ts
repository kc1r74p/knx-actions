import { afterAll, describe, expect, test } from "bun:test";
import { readRoutes, type HttpDeps } from "./http";
import { History } from "./history";

const history = new History(":memory:");
history.configure({ record: [{ ga: "1/2/3" }] }, {});
const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
  history.stop();
});

function serve(over: Partial<HttpDeps> = {}) {
  const deps: HttpDeps = {
    historyToken: () => undefined,
    history: () => history,
    status: () => ({ version: "x" }),
    metrics: () => "m 1\n",
    trace: (rule) => ({ rule: rule ?? null }),
    simulate: async (b) => (b === 1 ? { error: "bad" } : { ok: true }),
    ...over,
  };
  const s = Bun.serve({ port: 0, routes: readRoutes(deps), fetch: () => new Response("not found", { status: 404 }) });
  servers.push(s);
  return (path: string, init?: RequestInit) => fetch(`http://localhost:${s.port}${path}`, init);
}

const HTTP = "http-token-0123456789";
const HIST = "history-token-012345";
const bearer = (t: string) => ({ headers: { authorization: `Bearer ${t}` } });
const GUARDED = ["/status", "/trace", "/metrics", "/history"];

describe("http routes", () => {
  test("without http.token the read endpoints are open", async () => {
    const get = serve();
    for (const p of ["/healthz", ...GUARDED]) expect((await get(p)).status).toBe(200);
    expect((await get("/trace?rule=r").then((r) => r.json())) as unknown).toEqual({ rule: "r" });
  });

  test("with http.token they need it (header or ?token=), /healthz stays open", async () => {
    const get = serve({ token: HTTP });
    expect((await get("/healthz")).status).toBe(200);
    for (const p of GUARDED) {
      expect((await get(p)).status).toBe(401);
      expect((await get(p, bearer("wrong"))).status).toBe(401);
      expect((await get(p, bearer(HTTP))).status).toBe(200);
      expect((await get(`${p}?token=${HTTP}`)).status).toBe(200);
    }
    expect((await get("/simulate", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await get("/simulate", { method: "POST", body: "{}", ...bearer(HTTP) })).status).toBe(200);
  });

  test("history.token guards /history; http.token opens it too", async () => {
    const own = serve({ historyToken: () => HIST });
    expect((await own("/history")).status).toBe(401);
    expect((await own("/history", bearer(HIST))).status).toBe(200);
    expect((await own("/status")).status).toBe(200);
    const both = serve({ token: HTTP, historyToken: () => HIST });
    expect((await both("/history", bearer(HTTP))).status).toBe(200);
    expect((await both("/history", bearer(HIST))).status).toBe(200);
    expect((await both("/status", bearer(HIST))).status).toBe(401);
  });

  test("status codes of /simulate and /history", async () => {
    const get = serve();
    expect((await get("/simulate", { method: "POST", body: "nope" })).status).toBe(400);
    expect((await get("/simulate", { method: "POST", body: "1" })).status).toBe(400);
    expect((await get("/history?key=ga:1/2/3&window=x")).status).toBe(400);
    expect((await get("/history?key=ga:1/2/3&window=30d&bucket=1s")).status).toBe(400);
    expect((await get("/history?key=ga:1/2/3")).status).toBe(200);
    expect((await serve({ history: () => undefined })("/history")).status).toBe(404);
  });
});
