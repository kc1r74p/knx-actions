// Day-ahead electricity prices: energy-charts (Fraunhofer ISE, free, many EU bidding zones), aWATTar (DE/AT, free),
// Nord Pool (Nordics and Baltics, free), Octopus Agile (UK, free) or Tibber (your tariff incl. fees, needs a token). Pure helpers pick the cheapest / most expensive block of time;
// `PriceFeed` keeps the slots fresh. Prices are per kWh (EUR/MWh sources divided by 1000).

import { parseDuration, type PricesConfig, type RenewablesConfig } from "../core/config";
import { resolveTime, type Location } from "../operators/sun";
import { metrics } from "../core/metrics";
import { log } from "../core/log";
import { getJson, PeriodicFeed } from "./feed-base";

export interface PriceSlot {
  start: number; // epoch ms
  end: number;
  price: number; // per kWh
}

export interface PriceBlock {
  start: number;
  end: number;
  average: number;
}

const HOUR = 3_600_000;

/** Points with a start -> slots; a slot ends where the next one starts (the last one: same length as the one before). */
export function withEnds(points: { start: number; price: number }[]): PriceSlot[] {
  const p = points.filter((x) => Number.isFinite(x.start) && Number.isFinite(x.price)).sort((a, b) => a.start - b.start);
  return p.map((x, i) => {
    const next = p[i + 1]?.start;
    const len = next !== undefined ? next - x.start : i > 0 ? x.start - p[i - 1]!.start : HOUR;
    return { start: x.start, end: x.start + Math.min(len, HOUR), price: x.price };
  });
}

/** energy-charts /price: { unix_seconds: [...], price: [...] } in EUR/MWh. */
export function parseEnergyCharts(j: any): PriceSlot[] {
  const t: unknown[] = Array.isArray(j?.unix_seconds) ? j.unix_seconds : [];
  const p: unknown[] = Array.isArray(j?.price) ? j.price : [];
  return withEnds(
    t.flatMap((s, i) => (typeof s === "number" && typeof p[i] === "number" ? [{ start: s * 1000, price: (p[i] as number) / 1000 }] : [])),
  );
}

/** aWATTar /v1/marketdata: { data: [{ start_timestamp, end_timestamp, marketprice }] } in EUR/MWh. */
export function parseAwattar(j: any): PriceSlot[] {
  const d: any[] = Array.isArray(j?.data) ? j.data : [];
  return d
    .filter((x) => typeof x?.start_timestamp === "number" && typeof x?.end_timestamp === "number" && typeof x?.marketprice === "number")
    .map((x) => ({ start: x.start_timestamp, end: x.end_timestamp, price: x.marketprice / 1000 }))
    .sort((a, b) => a.start - b.start);
}

/**
 * Nord Pool day-ahead: { multiAreaEntries: [{ deliveryStart, deliveryEnd, entryPerArea: { SE3: 45.2 } }] } in currency/MWh.
 * Slots without a price for `area` are skipped.
 */
export function parseNordpool(j: any, area: string): PriceSlot[] {
  const e: any[] = Array.isArray(j?.multiAreaEntries) ? j.multiAreaEntries : [];
  const want = area.toUpperCase();
  return e
    .map((x) => {
      const per = x?.entryPerArea ?? {};
      const key = Object.keys(per).find((k) => k.toUpperCase() === want);
      return { start: Date.parse(x?.deliveryStart), end: Date.parse(x?.deliveryEnd), price: key === undefined ? NaN : per[key] / 1000 };
    })
    .filter((x) => Number.isFinite(x.start) && Number.isFinite(x.end) && typeof x.price === "number" && Number.isFinite(x.price))
    .sort((a, b) => a.start - b.start);
}

/** Octopus Agile standard-unit-rates: { results: [{ value_inc_vat (pence per kWh), valid_from, valid_to }] } -> pounds per kWh incl. VAT. */
export function parseOctopus(j: any): PriceSlot[] {
  const r: any[] = Array.isArray(j?.results) ? j.results : [];
  return r
    .map((x) => ({ start: Date.parse(x?.valid_from), end: Date.parse(x?.valid_to), price: typeof x?.value_inc_vat === "number" ? Math.round(x.value_inc_vat * 1e3) / 1e5 : NaN }))
    .filter((x) => Number.isFinite(x.start) && Number.isFinite(x.end) && Number.isFinite(x.price))
    .sort((a, b) => a.start - b.start);
}

export const TIBBER_QUERY =
  "{ viewer { homes { currentSubscription { priceInfo { today { total startsAt } tomorrow { total startsAt } } } } } }";

/** Tibber GraphQL priceInfo of the first home: total (incl. fees and VAT) per kWh in the tariff's currency. */
export function parseTibber(j: any): PriceSlot[] {
  if (Array.isArray(j?.errors) && j.errors.length) throw new Error(`tibber: ${j.errors[0]?.message ?? "error"}`);
  const info = j?.data?.viewer?.homes?.[0]?.currentSubscription?.priceInfo;
  const pts = [...(info?.today ?? []), ...(info?.tomorrow ?? [])];
  return withEnds(pts.map((x: any) => ({ start: Date.parse(x?.startsAt), price: x?.total })));
}

/** The slot covering t, or undefined. */
export function slotAt(slots: PriceSlot[], t: number): PriceSlot | undefined {
  return slots.find((s) => s.start <= t && t < s.end);
}

/**
 * Cheapest (or most expensive) stretch of `dur` ms inside [from, to), starting at a slot boundary and fully covered
 * by known prices. Average weighted by time. Null when no such stretch is known (yet).
 */
export function bestBlock(slots: PriceSlot[], from: number, to: number, dur: number, mode: "cheapest" | "expensive"): PriceBlock | null {
  let best: PriceBlock | null = null;
  for (const s of slots) {
    const start = s.start;
    const end = start + dur;
    if (start < from || end > to) continue;
    let covered = start;
    let sum = 0;
    for (const x of slots) {
      if (x.end <= covered || x.start >= end) continue;
      if (x.start > covered) break; // gap: unknown prices in the stretch
      const until = Math.min(x.end, end);
      sum += x.price * (until - covered);
      covered = until;
      if (covered >= end) break;
    }
    if (covered < end) continue;
    const average = Math.round((sum / dur) * 1e5) / 1e5;
    if (!best || (mode === "cheapest" ? average < best.average : average > best.average)) best = { start, end, average };
  }
  return best;
}

/**
 * The occurrence of the daily window `within` that contains `now` (epoch ms bounds), or null outside it.
 * ["18:00", "07:00"] wraps midnight; equal times mean 24 hours; no window means the calendar day.
 */
export function windowAt(now: Date, within: [string, string] | undefined, loc?: Location): { from: number; to: number } | null {
  const at = (day: number, min: number) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + day);
    d.setMinutes(min);
    return d.getTime();
  };
  const [fs, ts] = within ?? ["00:00", "00:00"];
  const f = resolveTime(fs, now, loc);
  const t = resolveTime(ts, now, loc);
  if (f === null || t === null) return null;
  const cur = now.getHours() * 60 + now.getMinutes();
  if (f < t) return cur >= f && cur < t ? { from: at(0, f), to: at(0, t) } : null;
  // wraps midnight (or 24 h when equal)
  return cur >= f ? { from: at(0, f), to: at(1, t) } : cur < t ? { from: at(-1, f), to: at(0, t) } : null;
}

export interface PriceIO {
  fetch(url: string, init?: RequestInit): Promise<unknown>;
}

const defaultIO: PriceIO = {
  fetch: (url, init) => getJson(url, { timeoutMs: 20_000, name: "host", init }),
};

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Fetch today's and tomorrow's prices from the configured source. */
export async function fetchPrices(cfg: PricesConfig, io: PriceIO = defaultIO, now = new Date()): Promise<PriceSlot[]> {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const after = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 2);
  switch (cfg.source) {
    case "energy-charts": {
      const q = new URLSearchParams({ bzn: cfg.zone!, start: ymd(today), end: ymd(after) });
      return parseEnergyCharts(await io.fetch(`https://api.energy-charts.info/price?${q}`));
    }
    case "awattar": {
      const tld = (cfg.zone ?? "de").toLowerCase() === "at" ? "at" : "de";
      return parseAwattar(await io.fetch(`https://api.awattar.${tld}/v1/marketdata?start=${today.getTime()}&end=${after.getTime()}`));
    }
    case "nordpool": {
      const get = (d: Date) =>
        io.fetch(`https://dataportal-api.nordpoolgroup.com/api/DayAheadPrices?${new URLSearchParams({ date: ymd(d), market: "DayAhead", deliveryArea: cfg.zone!.toUpperCase(), currency: cfg.currency ?? "EUR" })}`);
      const next = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
      const first = parseNordpool(await get(today), cfg.zone!);
      // tomorrow is published around 13:00 CET; before that Nord Pool answers 204 (no body), which isn't an error
      const second = await get(next).then((j) => parseNordpool(j, cfg.zone!), () => [] as PriceSlot[]);
      return [...first, ...second];
    }
    case "octopus": {
      const product = cfg.product ?? "AGILE-24-10-01";
      const q = new URLSearchParams({ period_from: today.toISOString(), period_to: after.toISOString(), page_size: "200" });
      return parseOctopus(await io.fetch(`https://api.octopus.energy/v1/products/${product}/electricity-tariffs/E-1R-${product}-${cfg.zone!.toUpperCase()}/standard-unit-rates/?${q}`));
    }
    case "tibber":
      return parseTibber(
        await io.fetch("https://api.tibber.com/v1-beta/gql", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${cfg.token}` },
          body: JSON.stringify({ query: TIBBER_QUERY }),
        }),
      );
  }
}

const RETRY_MS = 5 * 60_000;
const KEEP_MS = 48 * HOUR;

/**
 * Keeps time slots of values fresh (prices, renewable share): fetch at start and every `every`, retry after 5 min
 * on failure. New slots replace known ones from their first start on; slots older than 48 h are dropped.
 */
export class SlotFeed extends PeriodicFeed {
  slots: PriceSlot[] = [];
  protected at?: string;
  protected error?: string;

  constructor(
    private label: string,
    private every: string,
    private fetchSlots: () => Promise<PriceSlot[]>,
    private counter: { inc(l: Record<string, string>): void },
  ) {
    super();
  }

  merge(fresh: PriceSlot[], now = Date.now()) {
    const first = fresh[0]?.start ?? Infinity;
    this.slots = [...this.slots.filter((s) => s.start < first && s.end > now - KEEP_MS), ...fresh];
  }

  async refresh(): Promise<boolean> {
    try {
      const fresh = await this.fetchSlots();
      if (!fresh.length) throw new Error("no values in the response");
      this.merge(fresh);
      this.at = new Date().toISOString();
      this.error = undefined;
      this.counter.inc({ result: "ok" });
      return true;
    } catch (e) {
      this.error = (e as Error).message;
      this.counter.inc({ result: "error" });
      log.warn(`${this.label}: fetch failed: ${this.error}`);
      return false;
    }
  }

  /** After a failed refresh (it returns false) the next try comes sooner. */
  protected delay(ok: unknown) {
    const every = parseDuration(this.every)!;
    return ok ? every : Math.min(every, RETRY_MS);
  }

  current(now = Date.now()) {
    return slotAt(this.slots, now)?.price;
  }

  status(now = Date.now()) {
    const last = this.slots[this.slots.length - 1];
    return { current: this.current(now), knownUntil: last && new Date(last.end).toISOString(), at: this.at, ...(this.error && { error: this.error }) };
  }
}

export class PriceFeed extends SlotFeed {
  constructor(
    readonly cfg: PricesConfig,
    io: PriceIO = defaultIO,
  ) {
    super(`prices (${cfg.source})`, cfg.every ?? "1h", () => fetchPrices(cfg, io), metrics.priceFetches);
  }

  override status(now = Date.now()) {
    return { source: this.cfg.source, ...(this.cfg.zone && { zone: this.cfg.zone }), ...super.status(now) };
  }
}

/** energy-charts /signal: { unix_seconds, share (% renewable), signal } -> slots whose "price" is the share. */
export function parseSignal(j: any): PriceSlot[] {
  const t: unknown[] = Array.isArray(j?.unix_seconds) ? j.unix_seconds : [];
  const p: unknown[] = Array.isArray(j?.share) ? j.share : [];
  return withEnds(t.flatMap((s, i) => (typeof s === "number" && typeof p[i] === "number" ? [{ start: s * 1000, price: p[i] as number }] : [])));
}

/** Renewable share of the public grid per 15 minutes (today, forecast), from energy-charts. */
export class RenewableFeed extends SlotFeed {
  constructor(
    readonly cfg: RenewablesConfig,
    io: PriceIO = defaultIO,
  ) {
    super(`renewables (${cfg.country})`, cfg.every ?? "15m", async () => parseSignal(await io.fetch(`https://api.energy-charts.info/signal?country=${encodeURIComponent(cfg.country)}`)), metrics.renewableFetches);
  }

  override status(now = Date.now()) {
    return { country: this.cfg.country, ...super.status(now) };
  }
}
