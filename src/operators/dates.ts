// Date conditions: months (with wrapping ranges like "nov..mar"), a date range ("12-01" to "01-06", wraps New Year)
// and meteorological seasons (flipped for the southern hemisphere). All in local time.

export const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"] as const;
export const SEASONS = ["winter", "spring", "summer", "autumn"] as const;
export type Season = (typeof SEASONS)[number];

/** "nov" -> [11], "nov..mar" -> [11, 12, 1, 2, 3]; null if malformed. Months are 1-12. */
export function parseMonths(spec: string): number[] | null {
  if (typeof spec !== "string") return null;
  const [a, b, ...rest] = spec.trim().toLowerCase().split("..");
  const from = MONTHS.indexOf(a as (typeof MONTHS)[number]) + 1;
  if (!from || rest.length) return null;
  if (b === undefined) return [from];
  const to = MONTHS.indexOf(b as (typeof MONTHS)[number]) + 1;
  if (!to) return null;
  const out: number[] = [];
  for (let m = from; ; m = (m % 12) + 1) {
    out.push(m);
    if (m === to) return out;
  }
}

/** "12-24" -> 1224; null if not a valid month-day. */
export function parseMonthDay(s: string): number | null {
  const m = typeof s === "string" ? /^(\d{1,2})-(\d{1,2})$/.exec(s.trim()) : null;
  if (!m) return null;
  const [mo, d] = [Number(m[1]), Number(m[2])];
  if (mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(2024, mo, 0)).getUTCDate()) return null; // 2024: allow 02-29
  return mo * 100 + d;
}

/** Is `now` within [from, to] (inclusive, month-days; wraps New Year when from > to)? */
export function inDateRange(range: [string, string], now: Date): boolean {
  const from = parseMonthDay(range[0])!;
  const to = parseMonthDay(range[1])!;
  const cur = (now.getMonth() + 1) * 100 + now.getDate();
  return from <= to ? cur >= from && cur <= to : cur >= from || cur <= to;
}

/** Meteorological season: winter = Dec-Feb in the north, Jun-Aug in the south (negative latitude). */
export function seasonOf(now: Date, latitude = 0): Season {
  const m = now.getMonth(); // 0-11
  const north = SEASONS[Math.floor(((m + 1) % 12) / 3)]!; // Dec, Jan, Feb -> 0 winter
  return latitude < 0 ? SEASONS[(SEASONS.indexOf(north) + 2) % 4]! : north;
}
