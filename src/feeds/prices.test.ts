import { describe, expect, test } from "bun:test";
import { bestBlock, fetchPrices, parseAwattar, parseEnergyCharts, parseNordpool, parseOctopus, parseTibber, PriceFeed, slotAt, windowAt, withEnds, type PriceSlot } from "./prices";
import { RuleEngine } from "../core/engine";
import { validate, type Config, type Rule } from "../core/config";
import type { ActionContext } from "../core/actions";

const H = 3_600_000;
const day = new Date(2026, 11, 7); // local midnight
const at = (h: number, m = 0, d = 0) => new Date(2026, 11, 7 + d, h, m);
/** Hourly slots from local midnight with the given prices. */
const hourly = (prices: number[], from = day.getTime()): PriceSlot[] => prices.map((price, i) => ({ start: from + i * H, end: from + (i + 1) * H, price }));

describe("parsers", () => {
  test("energy-charts: EUR/MWh -> per kWh, 15-min slots, nulls skipped", () => {
    const t0 = 1_800_000_000;
    const s = parseEnergyCharts({ unix_seconds: [t0, t0 + 900, t0 + 1800, t0 + 2700], price: [100, null, 80.5, -10] });
    expect(s).toEqual([
      { start: t0 * 1000, end: (t0 + 1800) * 1000, price: 0.1 }, // gap: ends at the next known start
      { start: (t0 + 1800) * 1000, end: (t0 + 2700) * 1000, price: 0.0805 },
      { start: (t0 + 2700) * 1000, end: (t0 + 3600) * 1000, price: -0.01 },
    ]);
    expect(parseEnergyCharts({})).toEqual([]);
  });
  test("aWATTar", () => {
    expect(parseAwattar({ data: [{ start_timestamp: 2 * H, end_timestamp: 3 * H, marketprice: 120 }, { start_timestamp: H, end_timestamp: 2 * H, marketprice: 90 }] })).toEqual([
      { start: H, end: 2 * H, price: 0.09 },
      { start: 2 * H, end: 3 * H, price: 0.12 },
    ]);
  });
  test("Tibber: first home, today + tomorrow, errors thrown", () => {
    const j = {
      data: { viewer: { homes: [{ currentSubscription: { priceInfo: { today: [{ total: 0.3, startsAt: "2026-12-07T00:00:00.000+01:00" }], tomorrow: [{ total: 0.25, startsAt: "2026-12-07T01:00:00.000+01:00" }] } } }] } },
    };
    const s = parseTibber(j);
    expect(s.map((x) => x.price)).toEqual([0.3, 0.25]);
    expect(s[0]!.end - s[0]!.start).toBe(H);
    expect(() => parseTibber({ errors: [{ message: "invalid token" }] })).toThrow(/invalid token/);
  });
  test("Nord Pool: EUR/MWh -> per kWh, one area, other areas and bad rows skipped", () => {
    const j = {
      multiAreaEntries: [
        { deliveryStart: "2026-12-07T01:00:00Z", deliveryEnd: "2026-12-07T01:15:00Z", entryPerArea: { SE3: 80, SE4: 99 } },
        { deliveryStart: "2026-12-07T00:45:00Z", deliveryEnd: "2026-12-07T01:00:00Z", entryPerArea: { SE3: -12.5 } },
        { deliveryStart: "2026-12-07T01:15:00Z", deliveryEnd: "2026-12-07T01:30:00Z", entryPerArea: { SE4: 5 } },
      ],
    };
    expect(parseNordpool(j, "se3")).toEqual([
      { start: Date.parse("2026-12-07T00:45:00Z"), end: Date.parse("2026-12-07T01:00:00Z"), price: -0.0125 },
      { start: Date.parse("2026-12-07T01:00:00Z"), end: Date.parse("2026-12-07T01:15:00Z"), price: 0.08 },
    ]);
    expect(parseNordpool({}, "SE3")).toEqual([]);
  });
  test("Octopus Agile: pence incl. VAT -> pounds per kWh", () => {
    const s = parseOctopus({ results: [{ value_inc_vat: 24.15, valid_from: "2026-12-07T00:30:00Z", valid_to: "2026-12-07T01:00:00Z" }, { value_inc_vat: -3.2, valid_from: "2026-12-07T00:00:00Z", valid_to: "2026-12-07T00:30:00Z" }] });
    expect(s.map((x) => x.price)).toEqual([-0.032, 0.2415]);
    expect(s[0]!.end).toBe(s[1]!.start);
  });
  test("withEnds caps a slot at one hour (missing data stays a gap)", () => {
    expect(withEnds([{ start: 0, price: 1 }, { start: 5 * H, price: 2 }])[0]).toEqual({ start: 0, end: H, price: 1 });
  });
});

describe("bestBlock", () => {
  const s = hourly([5, 4, 3, 9, 1, 1, 8, 2]);
  test("cheapest and most expensive stretch, weighted average", () => {
    expect(bestBlock(s, day.getTime(), day.getTime() + 8 * H, 2 * H, "cheapest")).toEqual({ start: day.getTime() + 4 * H, end: day.getTime() + 6 * H, average: 1 });
    expect(bestBlock(s, day.getTime(), day.getTime() + 8 * H, 3 * H, "expensive")).toEqual({ start: day.getTime() + H, end: day.getTime() + 4 * H, average: 5.33333 }); // 4,3,9
  });
  test("stays inside the window and needs full coverage", () => {
    expect(bestBlock(s, day.getTime(), day.getTime() + 4 * H, 2 * H, "cheapest")!.start).toBe(day.getTime() + H); // 4,3
    expect(bestBlock(s, day.getTime() + 7 * H, day.getTime() + 10 * H, 2 * H, "cheapest")).toBeNull(); // only one hour known
    const gap = [...hourly([1]), ...hourly([1], day.getTime() + 2 * H)];
    expect(bestBlock(gap, day.getTime(), day.getTime() + 3 * H, 2 * H, "cheapest")).toBeNull();
  });
  test("15-minute slots, block of 30 minutes", () => {
    const q = [0.3, 0.1, 0.2, 0.4].map((price, i) => ({ start: i * 900_000, end: (i + 1) * 900_000, price }));
    expect(bestBlock(q, 0, H, 1_800_000, "cheapest")).toEqual({ start: 900_000, end: 2_700_000, average: 0.15 });
  });
});

describe("windowAt", () => {
  test("plain, wrapping, whole day, outside", () => {
    expect(windowAt(at(12), ["10:00", "14:00"])).toEqual({ from: at(10).getTime(), to: at(14).getTime() });
    expect(windowAt(at(9), ["10:00", "14:00"])).toBeNull();
    expect(windowAt(at(20), ["18:00", "07:00"])).toEqual({ from: at(18).getTime(), to: at(7, 0, 1).getTime() });
    expect(windowAt(at(3), ["18:00", "07:00"])).toEqual({ from: at(18, 0, -1).getTime(), to: at(7).getTime() });
    expect(windowAt(at(12), ["18:00", "07:00"])).toBeNull();
    expect(windowAt(at(12), undefined)).toEqual({ from: at(0).getTime(), to: at(0, 0, 1).getTime() });
  });
});

function engine(rules: Rule[], slots: PriceSlot[]) {
  const writes: unknown[] = [];
  const ctx: ActionContext = {
    defaultInterface: "house",
    write: async (_i, ga, value) => void writes.push([ga, value]),
    read: async () => {},
    waitFor: async () => null,
    publish: async () => {},
    prices: () => slots,
  };
  return { e: new RuleEngine(rules, ctx), writes };
}
const w = (value: unknown) => [{ action: "write" as const, ga: "1/1/1", value, dpt: "1.001" }];

describe("price triggers", () => {
  const slots = hourly([5, 4, 3, 9, 1, 1, 8, 2, ...Array(16).fill(6)]);

  test("cheapest block fires once at its start and at its end", async () => {
    const { e, writes } = engine(
      [
        { name: "on", when: { type: "price", cheapest: "2h" }, then: w(true) },
        { name: "off", when: { type: "price", cheapest: "2h", event: "end" }, then: w(false) },
      ],
      slots,
    );
    for (let m = 0; m < 8 * 60; m++) await e.onTick(new Date(day.getTime() + m * 60_000));
    expect(writes).toEqual([["1/1/1", true], ["1/1/1", false]]);
    expect(e.trace.list("on").on!.at(-1)!.result).toBe("fired");
    expect(e.tracking().on!.priceBlock).toMatchObject({ average: 1 });
  });

  test("start fires late inside the block (e.g. after a restart), but only once", async () => {
    const { e, writes } = engine([{ name: "on", when: { type: "price", cheapest: "2h" }, then: w(true) }], slots);
    await e.onTick(at(5, 10));
    await e.onTick(at(5, 11));
    expect(writes).toEqual([["1/1/1", true]]);
  });

  test("the block is fixed once started, even if cheaper prices arrive later", async () => {
    const known = hourly([5, 1, 1, 9]); // only 4 hours known so far
    const { e, writes } = engine([{ name: "on", when: { type: "price", cheapest: "1h", within: ["00:00", "08:00"] }, then: w(true) }], known);
    await e.onTick(at(1, 0));
    known.push(...hourly([0.5, 0.5], day.getTime() + 4 * H));
    await e.onTick(at(4, 0));
    expect(writes).toEqual([["1/1/1", true]]);
  });

  test("below: fires when a slot enters the range, end when it leaves", async () => {
    const { e, writes } = engine(
      [
        { name: "cheap", when: { type: "price", below: 2 }, then: w(true) },
        { name: "dear", when: { type: "price", below: 2, event: "end" }, then: w(false) },
      ],
      slots,
    );
    for (let m = 0; m < 8 * 60; m++) await e.onTick(new Date(day.getTime() + m * 60_000));
    expect(writes).toEqual([["1/1/1", true], ["1/1/1", false]]); // 04:00 in, 06:00 out (07:00 = 2 is not below 2)
  });

  test("if.price uses the current slot; unknown never matches", async () => {
    const { e, writes } = engine([{ name: "s", when: { type: "schedule", at: "04:30" }, if: { price: { below: 2 } }, then: w(true) }], slots);
    await e.onTick(at(4, 30));
    expect(writes).toEqual([["1/1/1", true]]);
    const none = engine([{ name: "s", when: { type: "schedule", at: "04:30" }, if: { price: { below: 2 } }, then: w(true) }], []);
    await none.e.onTick(at(4, 30));
    expect(none.writes).toEqual([]);
    expect(none.e.trace.list("s").s![0]!.result).toBe("skipped: price unknown");
  });
});

describe("PriceFeed", () => {
  test("URLs per source; merge replaces from the first new slot on", async () => {
    const urls: string[] = [];
    const io = { fetch: async (url: string, init?: RequestInit) => (urls.push(`${init?.method ?? "GET"} ${url}`), { unix_seconds: [], price: [], data: [] }) };
    await fetchPrices({ source: "energy-charts", zone: "DE-LU" }, io, at(12));
    await fetchPrices({ source: "awattar", zone: "at" }, io, at(12));
    expect(urls[0]).toBe("GET https://api.energy-charts.info/price?bzn=DE-LU&start=2026-12-07&end=2026-12-09");
    expect(urls[1]).toBe(`GET https://api.awattar.at/v1/marketdata?start=${day.getTime()}&end=${at(0, 0, 2).getTime()}`);

    const f = new PriceFeed({ source: "awattar" });
    const now = day.getTime() + 12 * H;
    f.merge(hourly([1, 1, 1]), now);
    f.merge(hourly([2, 2], day.getTime() + H), now);
    expect(f.slots.map((s) => s.price)).toEqual([1, 2, 2]);
    expect(slotAt(f.slots, day.getTime() + 90 * 60_000)?.price).toBe(2);
  });
  test("tibber posts the query with the token", async () => {
    let sent: RequestInit | undefined;
    await fetchPrices({ source: "tibber", token: "t0k" }, { fetch: async (_u, init) => ((sent = init), { data: {} }) });
    expect(sent!.method).toBe("POST");
    expect((sent!.headers as Record<string, string>).authorization).toBe("Bearer t0k");
  });
  test("nordpool: asks today and tomorrow for the area; no answer for tomorrow yet is fine", async () => {
    const urls: string[] = [];
    const today = { multiAreaEntries: [{ deliveryStart: "2026-12-07T00:00:00Z", deliveryEnd: "2026-12-07T00:15:00Z", entryPerArea: { SE3: 100 } }] };
    const s = await fetchPrices({ source: "nordpool", zone: "se3", currency: "SEK" }, {
      fetch: async (u) => {
        urls.push(u);
        if (urls.length === 2) throw new Error("HTTP 204");
        return today;
      },
    }, at(12));
    expect(s.map((x) => x.price)).toEqual([0.1]);
    expect(urls[0]).toContain("date=2026-12-07");
    expect(urls[0]).toContain("deliveryArea=SE3");
    expect(urls[0]).toContain("currency=SEK");
    expect(urls[1]).toContain("date=2026-12-08");
  });
  test("octopus: product and region in the URL", async () => {
    let url = "";
    await fetchPrices({ source: "octopus", zone: "c" }, { fetch: async (u) => ((url = u), { results: [] }) }, at(12));
    expect(url).toContain("/products/AGILE-24-10-01/electricity-tariffs/E-1R-AGILE-24-10-01-C/standard-unit-rates/");
    await fetchPrices({ source: "octopus", zone: "A", product: "AGILE-25-01-01" }, { fetch: async (u) => ((url = u), { results: [] }) }, at(12));
    expect(url).toContain("E-1R-AGILE-25-01-01-A");
  });
});

describe("validation", () => {
  const base = (extra: Partial<Config>, rules: unknown[] = []) =>
    ({ knxInterfaces: [{ name: "house", host: "10.0.0.1" }], groupAddresses: { "1/1/1": { dpt: "1.001" } }, rules, ...extra }) as Config;
  const rule = (when: object, iff?: object) => ({ name: "r", when, ...(iff && { if: iff }), then: [{ action: "log", message: "x" }] });
  test("prices config", () => {
    expect(() => validate(base({ prices: { source: "energy-charts", zone: "DE-LU" } }))).not.toThrow();
    expect(() => validate(base({ prices: { source: "energy-charts" } as never }))).toThrow(/zone is required/);
    expect(() => validate(base({ prices: { source: "tibber" } }))).toThrow(/token is required/);
    expect(() => validate(base({ prices: { source: "entsoe" } as never }))).toThrow(/prices.source/);
    expect(() => validate(base({ prices: { source: "awattar", every: "1m" } }))).toThrow(/at least 5m/);
    expect(() => validate(base({ prices: { source: "nordpool", zone: "SE3", currency: "SEK" } }))).not.toThrow();
    expect(() => validate(base({ prices: { source: "nordpool" } }))).toThrow(/zone is required for nordpool/);
    expect(() => validate(base({ prices: { source: "nordpool", zone: "SE3", currency: "kr" } }))).toThrow(/currency/);
    expect(() => validate(base({ prices: { source: "energy-charts", zone: "DE-LU", currency: "EUR" } }))).toThrow(/only works with nordpool/);
    expect(() => validate(base({ prices: { source: "octopus", zone: "C" } }))).not.toThrow();
    expect(() => validate(base({ prices: { source: "octopus", zone: "I" } }))).toThrow(/region letter/);
    expect(() => validate(base({ prices: { source: "octopus" } }))).toThrow(/region letter/);
    expect(() => validate(base({ prices: { source: "awattar", product: "X" } }))).toThrow(/only works with octopus/);
  });
  test("price trigger and if.price", () => {
    const p = { prices: { source: "awattar" as const } };
    expect(() => validate(base(p, [rule({ type: "price", cheapest: "3h", within: ["18:00", "07:00"], event: "end" })]))).not.toThrow();
    expect(() => validate(base(p, [rule({ type: "price", below: 0.1 }, { price: { below: 0.2 } })]))).not.toThrow();
    expect(() => validate(base({}, [rule({ type: "price", below: 0.1 })]))).toThrow(/needs the top-level "prices"/);
    expect(() => validate(base(p, [rule({ type: "price", cheapest: "3h", below: 1 })]))).toThrow(/needs one of/);
    expect(() => validate(base(p, [rule({ type: "price" })]))).toThrow(/needs one of/);
    expect(() => validate(base(p, [rule({ type: "price", cheapest: "5m" })]))).toThrow(/15m to 24h/);
    expect(() => validate(base(p, [rule({ type: "price", below: 1, within: ["1:00", "2:00"] })]))).toThrow(/within only works/);
    expect(() => validate(base(p, [rule({ type: "price", cheapest: "1h", event: "middle" })]))).toThrow(/start or end/);
    expect(() => validate(base(p, [rule({ type: "schedule", at: "10:00" }, { price: {} })]))).toThrow(/if.price needs below, above, cheapest or expensive/);
  });
});
