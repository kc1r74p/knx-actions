import { describe, expect, test } from "bun:test";
import { latestTag, newer, parseVersion, TAGS_FEED, UpdateCheck } from "./updates";
import { validate, type Config } from "./config";

// trimmed github.com/<owner>/knx-actions/tags.atom: newest first, titles "vX.Y.Z" or "vX.Y.Z: <commit subject>"
const feed = (titles: string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Tags from knx-actions</title>${titles
    .map((t, i) => `<entry><id>tag:github.com,2008:Repository/1/${i}</id><updated>2026-12-1${9 - i}T00:00:00Z</updated><title>${t}</title></entry>`)
    .join("")}</feed>`;

describe("versions", () => {
  test("parse and compare", () => {
    expect(parseVersion("v0.2.27")).toEqual([0, 2, 27]);
    expect(parseVersion("0.10.1")).toEqual([0, 10, 1]);
    expect(parseVersion("dev")).toBeNull();
    expect(parseVersion("pr-12")).toBeNull();
    expect(newer([0, 2, 10], [0, 2, 9])).toBeGreaterThan(0); // numeric, not text order
    expect(newer([0, 3, 0], [0, 2, 99])).toBeGreaterThan(0);
  });

  test("latest tag of the feed, whatever the order", () => {
    expect(latestTag(feed(["v0.2.27", "v0.2.26: feat(rules): add webhook, rss and departure triggers (#33)", "v0.2.9"]))).toBe("0.2.27");
    expect(latestTag(feed(["v0.2.9", "v0.2.10: fix: something"]))).toBe("0.2.10");
    expect(latestTag(feed(["not a version"]))).toBeUndefined();
  });
});

describe("UpdateCheck", () => {
  const check = (version: string, xml: string | Error) => {
    const urls: string[] = [];
    const c = new UpdateCheck({}, version, {
      fetch: async (url) => {
        urls.push(url);
        if (xml instanceof Error) throw xml;
        return xml;
      },
    });
    return { c, urls };
  };

  test("newer patch: available, not a minor/major step", async () => {
    const { c, urls } = check("0.2.25", feed(["v0.2.27", "v0.2.26"]));
    await c.refresh();
    expect(urls).toEqual([TAGS_FEED]);
    expect(c.status).toMatchObject({ current: "0.2.25", latest: "0.2.27", available: true, major: false });
  });

  test("newer minor: flagged (release notes, bun run check)", async () => {
    const { c } = check("0.2.27", feed(["v0.3.0"]));
    await c.refresh();
    expect(c.status).toMatchObject({ available: true, major: true });
  });

  test("up to date; errors are kept in the status", async () => {
    const up = check("0.2.27", feed(["v0.2.27"]));
    await up.c.refresh();
    expect(up.c.status).toMatchObject({ latest: "0.2.27", available: false });
    const down = check("0.2.27", new Error("HTTP 503"));
    await down.c.refresh();
    expect(down.c.status.error).toBe("HTTP 503");
  });

  test("dev builds don't check", () => {
    const { c, urls } = check("dev", feed(["v0.2.27"]));
    c.start();
    c.stop();
    expect(urls).toEqual([]);
  });

  test("validation", () => {
    const cfg = (updates: unknown) => ({ knxInterfaces: [], updates, rules: [] }) as unknown as Config;
    expect(() => validate(cfg({ check: false }))).not.toThrow();
    expect(() => validate(cfg({ every: "12h" }))).not.toThrow();
    expect(() => validate(cfg({ check: "no" }))).toThrow(/updates.check must be true or false/);
    expect(() => validate(cfg({ every: "5m" }))).toThrow(/at least 1h/);
  });
});
