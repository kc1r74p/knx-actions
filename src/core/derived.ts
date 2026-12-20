// Derived values (top-level `derived`): a formula over group addresses, weather fields, variables and other derived
// values, computed when something asks (the `derived` trigger polls it, `if.derived` and {{placeholders}} read it).
// Examples: net power = import - export, a heat pump's COP = heat / electricity, delta-T = flow - return.

import type { DerivedConfig, DerivedInput } from "./config";
import { evalExpr, parseExpr, type Node } from "../operators/expr";

export interface DerivedSources {
  state?(iface: string, ga: string): unknown;
  defaultInterface: string;
  weather?(field: string): number | undefined;
  variable?(name: string): unknown;
}

/** A value as a number: numbers, booleans (true is 1) and numeric text; anything else is unknown. */
export function asNumber(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

/** The evaluator of a `derived` section: parses each formula once; `value(name)` is the number now, or undefined while an input is unknown. */
export class Derived {
  private trees = new Map<string, Node>();
  private adhoc = new Map<string, Node>(); // formulas of if.compare, parsed once

  constructor(
    private cfg: Record<string, DerivedConfig>,
    private src: DerivedSources,
  ) {
    for (const [name, d] of Object.entries(cfg)) this.trees.set(name, parseExpr(d.expr));
  }

  get names(): string[] {
    return Object.keys(this.cfg);
  }

  private input(i: DerivedInput, depth: number): number | undefined {
    if (typeof i === "string") return asNumber(this.src.state?.(this.src.defaultInterface, i));
    if ("ga" in i) return asNumber(this.src.state?.(i.interface ?? this.src.defaultInterface, i.ga));
    if ("weather" in i) return asNumber(this.src.weather?.(i.weather));
    if ("variable" in i) return asNumber(this.src.variable?.(i.variable));
    return this.value(i.derived, depth + 1);
  }

  value(name: string, depth = 0): number | undefined {
    const tree = this.trees.get(name);
    const d = this.cfg[name];
    if (!tree || !d) return undefined;
    return this.run(tree, d, depth);
  }

  /** A formula that has no name (if.compare): the same inputs and rounding as a derived value. */
  evaluate(d: DerivedConfig): number | undefined {
    let tree = this.adhoc.get(d.expr);
    if (!tree) {
      try {
        tree = parseExpr(d.expr);
      } catch {
        return undefined; // refused at validation
      }
      this.adhoc.set(d.expr, tree);
    }
    return this.run(tree, d, 0);
  }

  private run(tree: Node, d: DerivedConfig, depth: number): number | undefined {
    if (depth > 10) return undefined; // a cycle is refused at validation; this is only a guard
    const vars: Record<string, number | undefined> = {};
    for (const [k, i] of Object.entries(d.inputs ?? {})) vars[k] = this.input(i, depth);
    const v = evalExpr(tree, vars);
    if (v === undefined) return undefined;
    const f = 10 ** (d.round ?? 6);
    return Math.round(v * f) / f;
  }

  /** All values now (for /status); unknown ones left out. */
  values(): Record<string, number> {
    return Object.fromEntries(this.names.flatMap((n) => {
      const v = this.value(n);
      return v === undefined ? [] : [[n, v]];
    }));
  }
}
