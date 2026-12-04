// What a group address "says": DPT name + the values knx-actions sees for it (= knxultimate's decoding),
// taken from knxultimate's own DPT table so the hints match the server exactly.

import { dpts } from "knxultimate/build/dptlib/index.js";

interface Sub {
  name?: string;
  desc?: string;
  unit?: string;
  enc?: Record<number, string>;
  range?: unknown[];
  scalar_range?: unknown[];
}
interface Base {
  bitlength: number;
  valuetype: string;
  range?: unknown[];
  desc?: string;
  help?: string;
}
interface Dpt {
  basetype: Base;
  subtypes?: Record<string, Sub>;
}

export interface DptInfo {
  dpt: string; // normalized "9.001" (main-only input resolved to the default subtype)
  name: string; // "Temperature (°C)"
  values: string; // "number, °C, -273..670760" / "false = Off, true = On"
  known: boolean; // knxultimate can encode/decode it (otherwise knx-actions can't use it)
}

/** Payload shapes knxultimate uses for composite DPTs (its help texts are Node-RED flavoured). */
const SHAPES: Record<string, string> = {
  "2": "{ priority: false, data: true }",
  "3.007": "{ decr_incr: 1, data: 5 } (1 = brighter, 0 = darker, data 1..7 = step, 0 = stop)",
  "3.008": "{ decr_incr: 1, data: 5 } (1 = down, 0 = up, data 1..7 = step, 0 = stop)",
  "3": "{ decr_incr: 1, data: 5 }",
  "10": "time of day (Date)",
  "11": "date (Date)",
  "19": "date + time (Date)",
  "17": "number 0..63 (scene 1 in ETS = 0 on the bus)",
  "18": "{ save_recall: 0, scenenumber: 2 } (0 = recall, 1 = save; scene 1 in ETS = 0)",
  "26": "{ info: false, scenenumber: 0 }",
};

const table = dpts as unknown as Record<string, Dpt>;

export function dptInfo(dpt: string): DptInfo {
  const [main, sub] = dpt.split(".");
  const t = table[`DPT${main}`];
  if (!t) return { dpt, name: `DPT ${dpt}`, values: "not supported by knxultimate", known: false };
  const subKey = sub ?? defaultSub(t);
  const s = subKey ? t.subtypes?.[subKey] : undefined;
  const full = subKey ? `${main}.${subKey}` : main!;
  const name = s?.name ?? t.basetype.desc ?? `DPT ${full}`;
  return { dpt: full, name, values: describe(full, main!, t, s), known: !sub || !!s };
}

/** ETS sometimes only knows "DPT-5": take the lowest subtype (5.001, 9.001, ...), like ETS's default. */
function defaultSub(t: Dpt): string | undefined {
  return Object.keys(t.subtypes ?? {}).sort()[0];
}

function describe(full: string, main: string, t: Dpt, s: Sub | undefined): string {
  const shape = SHAPES[full] ?? SHAPES[main];
  if (shape) return shape;
  const b = t.basetype;
  if (b.bitlength === 1 && s?.enc) return `false = ${s.enc[0]}, true = ${s.enc[1]}`;
  if (s?.enc && Object.keys(s.enc).length) {
    const e = Object.entries(s.enc);
    return e.slice(0, 8).map(([k, v]) => `${k} = ${v}`).join(", ") + (e.length > 8 ? ", ..." : "");
  }
  if (main === "16" || main === "28") return `text, up to ${main === "16" ? 14 : "n"} characters`;
  if (main === "4") return "one character";
  if (b.valuetype === "composite" || !isNumeric(b, s)) {
    const ex = helpExample(b.help);
    return ex ? `e.g. ${ex}` : (s?.desc ?? b.desc ?? "see knxultimate docs");
  }
  const parts = ["number"];
  if (s?.unit) parts.push(s.unit);
  const r = range(s?.scalar_range) ?? range(s?.range) ?? range(b.range);
  if (r) parts.push(r);
  return parts.join(", ");
}

function isNumeric(b: Base, s: Sub | undefined): boolean {
  const ex = helpExample(b.help);
  return !ex || /^-?[\d.]+n?$/.test(ex) || !!s?.unit || !!range(b.range);
}

function range(r: unknown[] | undefined): string | undefined {
  if (!r || r.length < 2 || typeof r[0] !== "number" || typeof r[1] !== "number") return undefined;
  const f = (n: number) => (Math.abs(n) > 1e9 ? n.toExponential(1) : String(n));
  return `${f(r[0])}..${f(r[1])}`;
}

/** First "payload = ..." from knxultimate's help snippet, whitespace collapsed. */
function helpExample(help: string | undefined): string | undefined {
  const m = help && /payload\s*=\s*(\{[\s\S]*?\}|[^;\n]+)/.exec(help);
  if (!m || /new Date/.test(m[1]!)) return undefined;
  return m[1]!.replace(/\s+/g, " ").replace(/\{ ?/, "{ ").replace(/ ?\}$/, " }").trim();
}
