// RSS 2.0 and Atom feeds: new items fire `rss` triggers (RuleEngine.onRss). The first fetch of a feed is the
// baseline. A small tolerant extractor, not a full XML parser: items/entries with title, link, id, summary, date.

import { parseDuration, type RssFeedConfig } from "../core/config";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

export interface RssItem {
  id: string; // guid / id, else link, else title
  title: string;
  link?: string;
  summary?: string; // tags removed, at most 500 characters
  published?: string; // ISO
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return Number.isFinite(n) && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
const TAG = /<\/?[a-z][^>]*>/gi;

/** Text of an element: CDATA unwrapped, tags removed, entities decoded, whitespace collapsed. Entity-encoded HTML
 * (common in RSS descriptions) is HTML with entities of its own: its tags go, and it is decoded once more. */
export function text(s: string): string {
  let t = decode(s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]*>/g, " "));
  if (/<\/?[a-z][^>]*>/i.test(t)) t = decode(t.replace(TAG, " ")); // no .test() on the /g regex: it keeps state
  return t.replace(/\s+/g, " ").trim();
}

/** Inner XML of the first <tag> (namespace prefix allowed: <dc:date>), or undefined. */
function inner(xml: string, tag: string): string | undefined {
  const m = new RegExp(`<(?:[\\w-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>`, "i").exec(xml);
  return m?.[1];
}

function iso(s: string | undefined): string | undefined {
  if (!s) return undefined;
  const t = Date.parse(text(s));
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

/** Items of an RSS 2.0 (<item>) or Atom (<entry>) document, in feed order. */
export function parseFeed(xml: string): RssItem[] {
  if (!/<(rss|feed|rdf:RDF)[\s>]/i.test(xml)) throw new Error("not an RSS or Atom feed");
  const blocks = [...xml.matchAll(/<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi)].map((m) => m[2]!);
  return blocks.map((b) => {
    const title = text(inner(b, "title") ?? "");
    // Atom: <link href="..."/> (rel="alternate" or none); RSS: <link>url</link>
    const atomLink = /<link\b(?=[^>]*\bhref="([^"]+)")(?![^>]*\brel="(?!alternate)[^"]*")[^>]*>/i.exec(b)?.[1];
    const link = atomLink ? text(atomLink) : text(inner(b, "link") ?? "") || undefined;
    const summaryRaw = inner(b, "description") ?? inner(b, "summary") ?? inner(b, "content");
    const summary = summaryRaw ? text(summaryRaw).slice(0, 500) : undefined;
    const id = text(inner(b, "guid") ?? inner(b, "id") ?? "") || link || title;
    const published = iso(inner(b, "pubDate") ?? inner(b, "published") ?? inner(b, "updated") ?? inner(b, "date"));
    return { id, title, ...(link && { link }), ...(summary && { summary }), ...(published && { published }) };
  });
}

/** Does an item match an rss trigger's `match` (text in title or summary, case-insensitive)? */
export const itemMatches = (item: RssItem, match?: string) => !match || `${item.title} ${item.summary ?? ""}`.toLowerCase().includes(match.toLowerCase());

export interface RssIO {
  fetch(url: string): Promise<string>;
}

const defaultIO: RssIO = {
  async fetch(url) {
    const res = await fetch(url, { headers: { accept: "application/rss+xml, application/atom+xml, application/xml, text/xml" }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  },
};

const SEEN_MAX = 1000; // ids kept per feed, so an item that drops out and comes back doesn't fire again

/** One loop per feed; new items (not seen before) go to `onItems`. */
export class RssFeed {
  private seen = new Map<string, Set<string>>();
  private last = new Map<string, { items: number; latest?: string; at: string }>();
  private errors = new Map<string, string>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private stopped = false;

  constructor(
    readonly cfg: Record<string, RssFeedConfig>,
    private onItems: (feed: string, items: RssItem[]) => void,
    private io: RssIO = defaultIO,
  ) {}

  async refresh(name: string) {
    const f = this.cfg[name]!;
    try {
      const items = parseFeed(await this.io.fetch(f.url));
      const seen = this.seen.get(name);
      const fresh = seen ? items.filter((i) => !seen.has(i.id)) : [];
      const next = new Set([...items.map((i) => i.id), ...(seen ?? [])].slice(0, SEEN_MAX));
      this.seen.set(name, next);
      this.last.set(name, { items: items.length, latest: items[0]?.title, at: new Date().toISOString() });
      this.errors.delete(name);
      metrics.rssFetches.inc({ feed: name, result: "ok" });
      if (fresh.length) this.onItems(name, fresh.reverse()); // oldest first
    } catch (e) {
      const msg = (e as Error).message;
      if (this.errors.get(name) !== msg) log.warn(`rss ${name}: ${msg}`);
      this.errors.set(name, msg);
      metrics.rssFetches.inc({ feed: name, result: "error" });
    }
  }

  start() {
    for (const name of Object.keys(this.cfg)) {
      const every = parseDuration(this.cfg[name]!.every ?? "15m")!;
      const tick = async () => {
        await this.refresh(name);
        if (!this.stopped) this.timers.set(name, setTimeout(tick, every));
      };
      void tick();
    }
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
  }

  status() {
    return Object.fromEntries(Object.keys(this.cfg).map((n) => [n, { url: this.cfg[n]!.url, ...this.last.get(n), ...(this.errors.has(n) && { error: this.errors.get(n) }) }]));
  }
}
