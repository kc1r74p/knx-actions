// Quotes for stocks, indices, ETFs, currencies and crypto from Yahoo Finance's chart endpoint (no key needed;
// unofficial, so it can change or rate-limit). Prices are delayed by up to ~15 minutes depending on the exchange.

import { parseDuration, type StocksConfig } from "../core/config";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

export interface Quote {
  price: number;
  change?: number; // % against the previous close
  previousClose?: number;
  currency?: string;
  at?: string; // ISO time of the last trade
}

/** Yahoo symbols: AAPL, SAP.DE, ^GDAXI (DAX), ^GSPC (S&P 500), EURUSD=X, BTC-EUR. */
export function quoteUrl(symbol: string): string {
  return `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=1d`;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Yahoo chart JSON: chart.result[0].meta.{regularMarketPrice, chartPreviousClose, currency, regularMarketTime}. */
export function parseYahoo(j: any): Quote {
  const err = j?.chart?.error;
  if (err) throw new Error(String(err.description ?? err.code ?? "error"));
  const m = j?.chart?.result?.[0]?.meta;
  const price = m?.regularMarketPrice;
  if (typeof price !== "number" || !Number.isFinite(price)) throw new Error("no price");
  const prev = typeof m.chartPreviousClose === "number" && m.chartPreviousClose > 0 ? m.chartPreviousClose : typeof m.previousClose === "number" && m.previousClose > 0 ? m.previousClose : undefined;
  return {
    price,
    ...(prev !== undefined && { change: r2(((price - prev) / prev) * 100), previousClose: prev }),
    ...(typeof m.currency === "string" && { currency: m.currency }),
    ...(typeof m.regularMarketTime === "number" && { at: new Date(m.regularMarketTime * 1000).toISOString() }),
  };
}

export interface StockIO {
  fetch(url: string): Promise<unknown>;
}

const defaultIO: StockIO = {
  async fetch(url) {
    // Yahoo answers 429 to clients without a browser-like User-Agent
    const res = await fetch(url, { headers: { accept: "application/json", "user-agent": "Mozilla/5.0 (compatible; knx-actions)" }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },
};

/** Polls all symbols every `every`; hands each quote to `onUpdate` (RuleEngine.onSource). */
export class StockFeed {
  readonly quotes = new Map<string, Quote>();
  private errors = new Map<string, string>();
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(
    readonly cfg: StocksConfig,
    private onUpdate: (name: string, values: Record<string, unknown>) => void,
    private io: StockIO = defaultIO,
  ) {}

  async refresh() {
    for (const [name, symbol] of Object.entries(this.cfg.symbols)) {
      try {
        const q = parseYahoo(await this.io.fetch(quoteUrl(symbol)));
        this.quotes.set(name, q);
        this.errors.delete(name);
        metrics.stockFetches.inc({ symbol: name, result: "ok" });
        this.onUpdate(name, { ...q, symbol });
      } catch (e) {
        const msg = (e as Error).message;
        if (this.errors.get(name) !== msg) log.warn(`stock ${name} (${symbol}): ${msg}`);
        this.errors.set(name, msg);
        metrics.stockFetches.inc({ symbol: name, result: "error" });
      }
    }
  }

  start() {
    const every = parseDuration(this.cfg.every ?? "5m")!;
    const tick = async () => {
      await this.refresh();
      if (!this.stopped) this.timer = setTimeout(tick, every);
    };
    void tick();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  status() {
    return Object.fromEntries(Object.keys(this.cfg.symbols).map((n) => [n, { symbol: this.cfg.symbols[n], ...this.quotes.get(n), ...(this.errors.has(n) && { error: this.errors.get(n) }) }]));
  }
}
