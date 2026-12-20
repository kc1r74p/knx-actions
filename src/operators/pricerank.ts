// Where the current price stands among the known prices of the next hours ("in the cheapest 30 % of the next 24 h").
// Pure: slots in, numbers out.

export interface RankSlot {
  start: number; // epoch ms
  end: number;
  price: number;
}

export interface PriceRank {
  price: number;
  /** % of the window's time that is cheaper / dearer than now (0 = the cheapest price of the window). */
  cheaper: number;
  dearer: number;
  /** ms of the window with known prices. */
  covered: number;
}

/**
 * Rank of the price at `now` among the slots of [now, now + span). Time-weighted, so hourly and quarter-hour slots
 * mix. Unknown (undefined) without a slot for now, or when prices are known for less than half of the window
 * (a rank over the last two hours of today would say nothing).
 */
export function priceRank(slots: RankSlot[], now: number, span: number): PriceRank | undefined {
  const cur = slots.find((s) => s.start <= now && now < s.end);
  if (!cur) return undefined;
  const to = now + span;
  let covered = 0;
  let cheaper = 0;
  let dearer = 0;
  for (const s of slots) {
    const len = Math.min(s.end, to) - Math.max(s.start, now);
    if (len <= 0) continue;
    covered += len;
    if (s.price < cur.price) cheaper += len;
    else if (s.price > cur.price) dearer += len;
  }
  if (covered < span / 2) return undefined;
  return { price: cur.price, cheaper: Math.round((cheaper / covered) * 1000) / 10, dearer: Math.round((dearer / covered) * 1000) / 10, covered };
}
