import { describe, expect, test } from "bun:test";
import { itemMatches, parseFeed, RssFeed, text } from "./rss";
import { RuleEngine } from "../core/engine";
import { validate, type Config, type Rule } from "../core/config";
import type { ActionContext } from "../core/actions";

const rss = (items: string[]) => `<?xml version="1.0"?><rss version="2.0"><channel><title>News</title>${items.join("")}</channel></rss>`;
const item = (id: string, title: string, extra = "") => `<item><guid isPermaLink="false">${id}</guid><title>${title}</title>${extra}</item>`;

describe("rss parser", () => {
  test("RSS 2.0: CDATA, entities, encoded HTML in the description, date", () => {
    const [i] = parseFeed(
      rss([
        `<item><title><![CDATA[Power outage & repairs]]></title><link>https://example.org/a</link>` +
          `<description>&lt;p&gt;Tonight &amp;amp; tomorrow&lt;/p&gt;</description><pubDate>Fri, 11 Dec 2026 18:00:00 +0100</pubDate>` +
          `<guid>https://example.org/a</guid></item>`,
      ]),
    );
    expect(i).toEqual({ id: "https://example.org/a", title: "Power outage & repairs", link: "https://example.org/a", summary: "Tonight & tomorrow", published: "2026-12-11T17:00:00.000Z" });
  });

  test("Atom: alternate link, id, updated, summary with HTML", () => {
    const xml = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title type="html">v1.2.0</title>` +
      `<link rel="self" href="https://x/self"/><link rel="alternate" type="text/html" href="https://x/releases/v1.2.0"/>` +
      `<id>tag:x,2026:1</id><updated>2026-12-10T08:00:00Z</updated><content type="html"><![CDATA[<b>Fixes</b> and more]]></content></entry></feed>`;
    expect(parseFeed(xml)).toEqual([{ id: "tag:x,2026:1", title: "v1.2.0", link: "https://x/releases/v1.2.0", summary: "Fixes and more", published: "2026-12-10T08:00:00.000Z" }]);
  });

  test("id falls back to link, then title; not a feed throws", () => {
    expect(parseFeed(rss([`<item><title>A</title><link>https://l</link></item>`, `<item><title>B</title></item>`])).map((i) => i.id)).toEqual(["https://l", "B"]);
    expect(() => parseFeed("<html><body>nope</body></html>")).toThrow(/not an RSS or Atom feed/);
    expect(text("a &#252; &#x1F600; &unknown; b")).toBe("a ü 😀 &unknown; b");
  });

  test("match: text in title or summary, case-insensitive", () => {
    expect(itemMatches({ id: "1", title: "Planned OUTAGE", summary: "x" }, "outage")).toBe(true);
    expect(itemMatches({ id: "1", title: "x", summary: "storm warning" }, "Storm")).toBe(true);
    expect(itemMatches({ id: "1", title: "x" }, "storm")).toBe(false);
    expect(itemMatches({ id: "1", title: "x" })).toBe(true);
  });
});

describe("rss feed and trigger", () => {
  function setup(rules: Rule[], docs: string[]) {
    const out: unknown[] = [];
    const ctx: ActionContext = { defaultInterface: "h", write: async (_i, _g, v) => void out.push(v), read: async () => {}, waitFor: async () => null, publish: async () => {} };
    const e = new RuleEngine(rules, ctx);
    const feed = new RssFeed({ news: { url: "https://example.org/feed" } }, (f, items) => void e.onRss(f, items), { fetch: async () => docs.shift()! });
    return { out, feed };
  }
  const say = (text: string) => [{ action: "write" as const, ga: "0/0/1", value: text, dpt: "16.001" }];

  test("first fetch is the baseline; new items fire oldest first; an item seen before doesn't fire again", async () => {
    const { out, feed } = setup(
      [{ name: "news", when: { type: "rss", feed: "news" }, then: say("{{title}}") }],
      [rss([item("1", "one")]), rss([item("3", "three"), item("2", "two"), item("1", "one")]), rss([item("3", "three"), item("2", "two")]), rss([item("1", "one"), item("3", "three")])],
    );
    for (let i = 0; i < 4; i++) await feed.refresh("news");
    await Bun.sleep(1);
    expect(out).toEqual(["two", "three"]);
  });

  test("match filters; placeholders link and feed", async () => {
    const { out, feed } = setup(
      [{ name: "outage", when: { type: "rss", feed: "news", match: "outage" }, then: say("{{feed}}: {{title}} {{link}}") }],
      [rss([]), rss([item("a", "Weather"), item("b", "Outage Mitte", "<link>https://o</link>")])],
    );
    await feed.refresh("news");
    await feed.refresh("news");
    await Bun.sleep(1);
    expect(out).toEqual(["news: Outage Mitte https://o"]);
  });

  test("validation", () => {
    const cfg = (rule: object, rss: object = { news: { url: "https://example.org/feed" } }) => ({ knxInterfaces: [], rss, rules: [{ name: "r", then: [], ...rule }] }) as unknown as Config;
    expect(() => validate(cfg({ when: { type: "rss", feed: "news", match: "outage" } }))).not.toThrow();
    expect(() => validate(cfg({ when: { type: "rss", feed: "blog" } }))).toThrow(/unknown feed "blog"/);
    expect(() => validate(cfg({ when: { type: "schedule", at: "07:00" } }, { news: { url: "ftp://x" } }))).toThrow(/http\(s\) URL/);
    expect(() => validate(cfg({ when: { type: "schedule", at: "07:00" } }, { news: { url: "https://x", every: "1m" } }))).toThrow(/at least 5m/);
    expect(() => validate({ knxInterfaces: [], rules: [{ name: "r", when: { type: "rss", feed: "news" }, then: [] }] } as unknown as Config)).toThrow(/needs the top-level "rss"/);
  });
});
