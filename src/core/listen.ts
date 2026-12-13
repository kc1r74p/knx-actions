// Listen mode: the last telegrams on the bus, with address names and values, to look at while commissioning
// ("press the switch now": which address is it, and what would a rule for it look like).
//   GET /telegrams?token=...[&since=<id>]   the recent ones as JSON
//   GET /telegrams?token=...&follow=1       the same as a live stream (server-sent events)
// Only on with the top-level `listen.token`: telegrams show what happens in the house.

import type { KnxTelegram } from "./events";
import type { Config } from "./config";
import { sameToken } from "./hooks";

export interface TelegramEntry {
  id: number;
  at: string;
  interface: string;
  ga: string;
  name?: string;
  src: string;
  event: string;
  value: unknown;
  dpt?: string;
}

/** Ring buffer of recent telegrams, with subscribers for the live stream. */
export class TelegramLog {
  private entries: TelegramEntry[] = [];
  private next = 1;
  private subs = new Set<(e: TelegramEntry) => void>();

  constructor(private keep = 200) {}

  setKeep(n: number) {
    this.keep = n;
    if (this.entries.length > n) this.entries.splice(0, this.entries.length - n);
  }

  add(t: KnxTelegram, cfg: Config, now = new Date()): TelegramEntry {
    const ga = cfg.groupAddresses?.[t.ga];
    const e: TelegramEntry = { id: this.next++, at: now.toISOString(), interface: t.interface, ga: t.ga, ...(ga?.name && { name: ga.name }), src: t.src, event: t.event, value: t.value, ...(ga?.dpt && { dpt: ga.dpt }) };
    this.entries.push(e);
    if (this.entries.length > this.keep) this.entries.shift();
    for (const s of this.subs) s(e);
    return e;
  }

  /** Entries after `since` (an id), oldest first. */
  list(since = 0): TelegramEntry[] {
    return this.entries.filter((e) => e.id > since);
  }

  subscribe(fn: (e: TelegramEntry) => void): () => void {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  get size() {
    return this.subs.size;
  }
}

/** One readable line: `21:04:11  1/1/5  Garden light  write  true  (from 1.1.20)`. */
export function formatEntry(e: TelegramEntry): string {
  const time = e.at.slice(11, 19);
  const value = typeof e.value === "string" ? e.value : JSON.stringify(e.value);
  return `${time}  ${e.ga.padEnd(8)} ${(e.name ?? "(not in groupAddresses)").padEnd(28)} ${e.event.padEnd(8)} ${value}  (from ${e.src}${e.dpt ? `, ${e.dpt}` : ""})`;
}

/** A rule to start from, for the telegram that just came in. */
export function ruleSnippet(e: TelegramEntry): string {
  const ga = e.name ?? e.ga;
  const when = [`type: telegram`, `ga: ${/[:#]/.test(ga) ? JSON.stringify(ga) : ga}`, ...(e.event === "write" && e.value !== undefined && !(typeof e.value === "string" && /^[0-9a-f]+$/i.test(e.value) && !e.dpt) ? [`value: ${typeof e.value === "string" ? JSON.stringify(e.value) : JSON.stringify(e.value)}`] : [])];
  const lines = [`- name: ${e.name ? `${e.name} changed` : `Telegram ${e.ga}`}`, `  when: { ${when.join(", ")} }`, `  then:`, `    - { action: log, message: "${e.name ?? e.ga} is {{value}}" }`];
  if (!e.name) lines.unshift(`# ${e.ga} is not in groupAddresses yet: add it with its DPT so the value is decoded`);
  return lines.join("\n");
}

const unauthorized = () => Response.json({ error: "unauthorized: send Authorization: Bearer <listen.token> or ?token=" }, { status: 401, headers: { "www-authenticate": "Bearer" } });

/** GET /telegrams. `setNoTimeout` lifts the server's idle timeout for the live stream. */
export function handleTelegrams(req: Request, log: TelegramLog, cfg: Config, setNoTimeout?: () => void): Response {
  const want = cfg.listen?.token;
  if (!want) return Response.json({ error: "listen is not configured" }, { status: 404 });
  if (req.method !== "GET") return Response.json({ error: "GET only" }, { status: 405 });
  const q = new URL(req.url).searchParams;
  const got = /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? q.get("token") ?? "";
  if (!sameToken(got, want)) return unauthorized();
  const since = Number(q.get("since") ?? 0);
  const from = Number.isFinite(since) ? since : 0;
  if (q.get("follow") === null) return Response.json(log.list(from));
  setNoTimeout?.();
  const enc = new TextEncoder();
  let off = () => {};
  let beat: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      const send = (e: TelegramEntry) => c.enqueue(enc.encode(`id: ${e.id}\ndata: ${JSON.stringify(e)}\n\n`));
      for (const e of log.list(from)) send(e);
      off = log.subscribe(send);
      beat = setInterval(() => c.enqueue(enc.encode(": keepalive\n\n")), 15_000);
    },
    cancel() {
      off();
      clearInterval(beat);
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" } });
}
