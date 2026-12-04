// {{placeholder}} rendering for action fields, filled from the triggering event.
//   "{{value}}"            -> the raw value (keeps type: boolean, number, object)
//   "{{ga}} is {{value}}"  -> string interpolation (objects become JSON)
//   "{{value.red}}"        -> dotted paths into objects
// Objects and arrays are rendered recursively.

const ONE = /^\{\{\s*([\w.]+)\s*\}\}$/;
const ANY = /\{\{\s*([\w.]+)\s*\}\}/g;

function lookup(ev: object | undefined, path: string): unknown {
  let v: unknown = ev;
  for (const k of path.split(".")) v = v == null ? undefined : (v as Record<string, unknown>)[k];
  return v;
}

const str = (v: unknown) => (v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v));

export function render(v: unknown, ev?: object): unknown {
  if (typeof v === "string") {
    const one = ONE.exec(v);
    if (one) return (lookup(ev, one[1]!) ?? "");
    return v.replace(ANY, (_, k) => str(lookup(ev, k)));
  }
  if (Array.isArray(v)) return v.map((x) => render(x, ev));
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, render(x, ev)]));
  }
  return v;
}

/** render() and force a string result (for messages, topics, URLs). */
export const renderString = (s: string, ev?: object) => str(render(s, ev));
