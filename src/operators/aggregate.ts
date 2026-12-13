// Aggregates over several group addresses: min / max / avg / sum of numbers, or count of those that match a value
// (2 of 3 rain sensors). Unknown values are left out; with none known the result is unknown.

export const AGGREGATE_FNS = ["min", "max", "avg", "sum", "count"] as const;
export type AggregateFn = (typeof AGGREGATE_FNS)[number];

export interface AggregateSpec {
  gas: string[];
  group?: string; // instead of gas: a name in groups
  interface?: string;
  fn: AggregateFn;
  match?: unknown; // count: the value that counts (default: true / non-zero)
  value?: unknown;
  above?: number;
  below?: number;
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;

/** The aggregate and how many of the GAs had a known value. `value` undefined: nothing usable known. */
export function aggregate(spec: Pick<AggregateSpec, "gas" | "fn" | "match">, get: (ga: string) => unknown): { value: number | undefined; known: number } {
  const known = spec.gas.map(get).filter((v) => v !== undefined);
  if (!known.length) return { value: undefined, known: 0 };
  if (spec.fn === "count") {
    const hit = (v: unknown) => (spec.match === undefined ? v === true || (typeof v === "number" && v !== 0) : Bun.deepEquals(v, spec.match));
    return { value: known.filter(hit).length, known: known.length };
  }
  const nums = known.filter((v): v is number => typeof v === "number");
  if (!nums.length) return { value: undefined, known: 0 };
  const sum = nums.reduce((a, b) => a + b, 0);
  const value = spec.fn === "min" ? Math.min(...nums) : spec.fn === "max" ? Math.max(...nums) : spec.fn === "sum" ? sum : sum / nums.length;
  return { value: round(value), known: nums.length };
}
