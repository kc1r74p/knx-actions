import { describe, expect, test } from "bun:test";
import { parseYahoo, quoteUrl, StockFeed } from "./stocks";
import { RuleEngine } from "../core/engine";
import { conditionFailure } from "../operators/conditions";
import { validate, type Config, type Rule } from "../core/config";
import type { ActionContext } from "../core/actions";

const yahoo = (price: number, prev = 100) => ({ chart: { result: [{ meta: { currency: "EUR", symbol: "^GDAXI", regularMarketPrice: price, chartPreviousClose: prev, regularMarketTime: 1796662800 } }], error: null } });

function setup(rules: Rule[], prices: number[]) {
  const out: unknown[] = [];
  let feed: StockFeed | undefined;
  const ctx: ActionContext = {
    defaultInterface: "h", write: async (_i, _g, v) => void out.push(v), read: async () => {}, waitFor: async () => null, publish: async () => {},
    source: (_k, n, f) => feed?.quotes.get(n)?.[f as "price"],
  };
  const e = new RuleEngine(rules, ctx);
  feed = new StockFeed({ symbols: { dax: "^GDAXI" } }, (n, v) => void e.onSource("stock", n, v), { fetch: async () => yahoo(prices.shift()!) });
  return { out, ctx, feed };
}

const say = (text: string) => [{ action: "write" as const, ga: "0/0/1", value: text, dpt: "16.001" }];

describe("stocks", () => {
  test("parser: price, change against the previous close, currency, time", () => {
    expect(parseYahoo(yahoo(97.5))).toEqual({ price: 97.5, change: -2.5, previousClose: 100, currency: "EUR", at: "2026-12-07T17:00:00.000Z" });
    expect(() => parseYahoo({ chart: { result: null, error: { code: "Not Found", description: "No data found, symbol may be delisted" } } })).toThrow(/delisted/);
    expect(() => parseYahoo({ chart: { result: [{ meta: {} }] } })).toThrow(/no price/);
    expect(quoteUrl("^GDAXI")).toBe("https://query1.finance.yahoo.com/v8/finance/chart/%5EGDAXI?range=1d&interval=1d");
  });

  test("below: fires when the price enters the range; placeholders; if.stock", async () => {
    const { out, ctx, feed } = setup([{ name: "dip", when: { type: "stock", symbol: "dax", below: 95 }, then: say("{{symbol}} {{value}} {{currency}}") }], [99, 96, 94, 93, 97, 94]);
    for (let i = 0; i < 6; i++) await feed.refresh();
    await Bun.sleep(1);
    expect(out).toEqual(["^GDAXI 94 EUR", "^GDAXI 94 EUR"]);
    expect(conditionFailure({ stock: [{ symbol: "dax", field: "change", above: 0 }] }, new Date(), undefined, undefined, undefined, undefined, { source: ctx.source })).toBe("stock dax change is -6 (want > 0)");
  });

  test("drop in percent within a window, counting restarts after firing", async () => {
    const { out, feed } = setup([{ name: "crash", when: { type: "stock", symbol: "dax", drop: "5%", within: "1h" }, then: say("{{changePercent}}") }], [100, 98, 96, 94.5, 94, 90]);
    for (let i = 0; i < 6; i++) await feed.refresh();
    await Bun.sleep(1);
    // 100 → 94.5 = -5.5 %: fires; then 94.5 → 90 = -4.76 %: not yet
    expect(out).toEqual([-5.5]);
  });

  test("rise in absolute units on the change field", async () => {
    const { out, feed } = setup([{ name: "up", when: { type: "stock", symbol: "dax", field: "change", rise: 2, within: "1h" }, then: say("{{change}}") }], [100, 101, 102.5]);
    for (let i = 0; i < 3; i++) await feed.refresh();
    await Bun.sleep(1);
    expect(out).toEqual([2.5]);
  });

  test("validation", () => {
    const stocks = { symbols: { dax: "^GDAXI" } };
    const cfg = (rule: object, s: object = stocks) => ({ knxInterfaces: [], stocks: s, rules: [{ name: "r", then: [], ...rule }] }) as unknown as Config;
    expect(() => validate(cfg({ when: { type: "stock", symbol: "dax", drop: "3%", within: "1d" }, if: { stock: [{ symbol: "dax", field: "change", below: -1 }] } }))).not.toThrow();
    expect(() => validate(cfg({ when: { type: "stock", symbol: "dax", above: 26000, for: "15m" } }))).not.toThrow();
    expect(() => validate(cfg({ when: { type: "stock", symbol: "sap", above: 1 } }))).toThrow(/unknown symbol "sap"/);
    expect(() => validate(cfg({ when: { type: "stock", symbol: "dax" } }))).toThrow(/needs value, above, below, rise or drop/);
    expect(() => validate(cfg({ when: { type: "stock", symbol: "dax", drop: "x%", within: "1h" } }))).toThrow(/percentage/);
    expect(() => validate(cfg({ when: { type: "stock", symbol: "dax", drop: 5 } }))).toThrow(/within/);
    expect(() => validate(cfg({ when: { type: "stock", symbol: "dax", drop: 5, within: "1h", below: 3 } }))).toThrow(/can't be combined/);
    expect(() => validate(cfg({ when: { type: "schedule", at: "07:00" } }, { symbols: {} }))).toThrow(/at least one symbol/);
    expect(() => validate(cfg({ when: { type: "schedule", at: "07:00" } }, { symbols: { dax: "^GDAXI" }, every: "10s" }))).toThrow(/at least 1m/);
  });
});
