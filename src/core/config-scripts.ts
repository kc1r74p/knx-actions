// Scripts: named lists of actions, used from any rule with `call`. expandScripts() runs first in validate() and replaces every
// `call` by the script's actions (with its parameters filled in), so the engine, the dry run and the trace only see plain actions:
//   scripts:
//     alarm: [ { action: say, ... }, { action: notify, ... } ]                  # a plain list: no parameters
//     flash:                                                                      # with parameters
//       params: [light]                                                           # required; a mapping gives defaults: { light: null, times: 3 } (null = required)
//       then: [ { action: write, ga: "{{light}}", value: true }, ... ]
//   then: [ { action: call, script: flash, with: { light: Hall light } } ]
// Only the declared parameters are replaced (`{{light}}`); every other {{placeholder}} stays for the run, like in a rule.

import type { Config } from "./config-types";

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const MAX_DEPTH = 8;

interface Script {
  params: Map<string, { required: boolean; default?: unknown }>;
  then: unknown[];
}

/** `{{name}}` of the given parameters replaced in a copy of `v`; a string that is exactly one placeholder keeps the value's type. */
export function substitute(v: unknown, values: Map<string, unknown>): unknown {
  if (typeof v === "string") {
    const one = /^\{\{\s*([\w-]+)\s*\}\}$/.exec(v);
    if (one && values.has(one[1]!)) return values.get(one[1]!);
    return v.replace(/\{\{\s*([\w-]+)\s*\}\}/g, (m, k: string) => (values.has(k) ? String(values.get(k)) : m));
  }
  if (Array.isArray(v)) return v.map((x) => substitute(x, values));
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substitute(x, values)]));
  return v;
}

/** Expands the `call` actions of one config in place. Returns the problems. */
export function expandScripts(cfg: Config): string[] {
  const errs: string[] = [];
  const raw = (cfg as unknown as { scripts?: unknown }).scripts;
  const scripts = new Map<string, Script>();
  if (raw !== undefined) {
    if (!isObj(raw) || !Object.keys(raw).length) errs.push("scripts must be a mapping of names to lists of actions, like { alarm: [ { action: say, ... } ] }");
    else
      for (const [name, def] of Object.entries(raw)) {
        if (!/^[A-Za-z_][\w-]*$/.test(name)) errs.push(`scripts.${name}: the name must be letters, digits, _ or -`);
        const list = Array.isArray(def) ? def : isObj(def) ? def.then : undefined;
        if (!Array.isArray(list) || !list.length || !list.every((a) => isObj(a) && typeof a.action === "string")) {
          errs.push(`scripts.${name} must be a list of actions, or { params, then: [ actions ] }`);
          continue;
        }
        const params = new Map<string, { required: boolean; default?: unknown }>();
        if (isObj(def) && def.params !== undefined) {
          for (const k of Object.keys(def)) if (k !== "params" && k !== "then") errs.push(`scripts.${name}: unknown field "${k}" (params, then)`);
          const p = def.params;
          if (Array.isArray(p) && p.every((x) => typeof x === "string" && /^[\w-]+$/.test(x))) for (const x of p as string[]) params.set(x, { required: true });
          else if (isObj(p) && Object.keys(p).every((x) => /^[\w-]+$/.test(x))) for (const [x, d] of Object.entries(p)) params.set(x, d === null || d === undefined ? { required: true } : { required: false, default: d }); // null = no default: required
          else errs.push(`scripts.${name}: params must be a list of names, or a mapping of names to defaults`);
        } else if (isObj(def)) for (const k of Object.keys(def)) if (k !== "then") errs.push(`scripts.${name}: unknown field "${k}" (params, then)`);
        scripts.set(name, { params, then: list });
      }
  }

  /** A list of actions with every call inlined. */
  const actions = (list: unknown, at: string, stack: string[]): unknown => {
    if (!Array.isArray(list)) return list;
    return list.flatMap((a, i) => {
      if (!isObj(a)) return [a];
      const here = `${at}[${i}]`;
      if (a.action !== "call") return [nested(a, here, stack)];
      for (const k of Object.keys(a)) if (!["action", "script", "with"].includes(k)) errs.push(`${here}: call has an unknown field "${k}" (script, with)`);
      const name = a.script;
      if (typeof name !== "string" || !scripts.has(name)) {
        errs.push(`${here}: call: unknown script ${JSON.stringify(name)} (scripts has: ${[...scripts.keys()].join(", ") || "none"})`);
        return [];
      }
      if (stack.includes(name)) {
        errs.push(`${here}: scripts call each other in a circle (${[...stack, name].join(" -> ")})`);
        return [];
      }
      if (stack.length >= MAX_DEPTH) {
        errs.push(`${here}: scripts are nested more than ${MAX_DEPTH} deep`);
        return [];
      }
      const s = scripts.get(name)!;
      const given = isObj(a.with) ? a.with : a.with === undefined ? {} : undefined;
      if (!given) {
        errs.push(`${here}: call with must be a mapping of parameter values`);
        return [];
      }
      for (const k of Object.keys(given)) if (!s.params.has(k)) errs.push(`${here}: script "${name}" has no parameter "${k}"${s.params.size ? ` (it has: ${[...s.params.keys()].join(", ")})` : " (it takes none)"}`);
      const values = new Map<string, unknown>();
      for (const [k, p] of s.params) {
        if (k in given) values.set(k, given[k]);
        else if (p.required) errs.push(`${here}: script "${name}" needs the parameter "${k}"`);
        else values.set(k, p.default);
      }
      const body = substitute(structuredClone(s.then), values) as unknown[];
      return actions(body, `${here} (script "${name}")`, [...stack, name]) as unknown[];
    });
  };

  /** The lists nested in one action: repeat, escalate steps, verify.onFail, ack.escalate. */
  const nested = (a: Record<string, unknown>, here: string, stack: string[]): Record<string, unknown> => {
    if (isObj(a.verify) && Array.isArray(a.verify.onFail)) a.verify.onFail = actions(a.verify.onFail, `${here}.verify.onFail`, stack);
    if (Array.isArray(a.then)) a.then = actions(a.then, `${here}.then`, stack);
    if (a.action === "escalate" && Array.isArray(a.steps)) a.steps.forEach((s, j) => isObj(s) && Array.isArray(s.then) && (s.then = actions(s.then, `${here}.steps[${j}].then`, stack)));
    if (isObj(a.ack) && Array.isArray(a.ack.escalate)) a.ack.escalate.forEach((s, j) => isObj(s) && Array.isArray(s.then) && (s.then = actions(s.then, `${here}.ack.escalate[${j}].then`, stack)));
    return a;
  };

  if (Array.isArray(cfg.rules))
    cfg.rules.forEach((r, i) => {
      if (!isObj(r)) return;
      const at = `rule ${JSON.stringify(typeof r.name === "string" ? r.name : i)}: then`;
      r.then = actions(r.then, at, []) as typeof r.then;
    });
  // scripts that call scripts, even unused ones, are checked for circles and unknown names too
  for (const [name, s] of scripts) actions(structuredClone(s.then), `scripts.${name}`, [name]);
  return errs;
}
