// Group address names in the config: `ga: Kitchen light` instead of `ga: 1/1/2`, using the `name` of a groupAddresses entry.
// resolveNames() runs first in validate() and rewrites each name to its address in every place the config takes a group address, so
// everything after it (validation, the engine, the bus) only ever sees addresses. It walks the known places only (triggers, conditions,
// actions, appliances, the grid, the power limit, history, entities): never a free-form payload such as a webhook body.

import type { Config } from "./config-types";

const GROUP_ADDR = /^\d{1,2}\/\d{1,2}\/\d{1,3}$/;
const isPlaceholder = (v: string) => /\{\{.+\}\}/.test(v);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/** Edit distance, for "did you mean". */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length]![b.length]!;
}

/** Resolves the names of one config; collects what it can't resolve. */
class Names {
  private byName = new Map<string, string[]>(); // normalized name -> addresses
  private exact = new Map<string, string[]>(); // as written
  private shown = new Map<string, string>(); // normalized name -> the name as written (for "did you mean")
  readonly errors: string[] = [];

  constructor(gas: unknown) {
    if (!isObj(gas)) return;
    for (const [ga, g] of Object.entries(gas)) {
      if (!isObj(g) || typeof g.name !== "string" || !g.name.trim()) continue;
      for (const [map, key] of [[this.byName, norm(g.name)], [this.exact, g.name.trim()]] as const) map.set(key, [...(map.get(key) ?? []), ga]);
      this.shown.set(norm(g.name), g.name.trim());
    }
  }

  /** The address for a name (or the value itself when it already is an address or a placeholder); undefined plus an error otherwise. */
  resolve(v: string, at: string): string {
    const t = v.trim();
    if (GROUP_ADDR.test(t) || isPlaceholder(t)) return v;
    const hit = this.exact.get(t) ?? this.byName.get(norm(t));
    if (hit?.length === 1) return hit[0]!;
    if (hit && hit.length > 1) {
      this.errors.push(`${at}: "${v}" is the name of ${hit.length} group addresses (${hit.join(", ")}): use the address`);
      return v;
    }
    const near = [...this.byName.keys()].map((n) => [n, distance(norm(t), n)] as const).sort((a, b) => a[1] - b[1])[0];
    const hint = near && near[1] <= Math.max(2, Math.ceil(norm(t).length / 3)) ? `, did you mean "${this.shown.get(near[0])}"?` : "";
    this.errors.push(`${at}: "${v}" is not a group address like 1/1/2 and no groupAddresses entry has that name${hint}`);
    return v;
  }

  /** o[key] when it is a string. */
  field(o: unknown, key: string, at: string) {
    if (isObj(o) && typeof o[key] === "string") o[key] = this.resolve(o[key] as string, `${at}.${key}`);
  }

  list(o: unknown, key: string, at: string) {
    if (isObj(o) && Array.isArray(o[key])) o[key] = (o[key] as unknown[]).map((x, i) => (typeof x === "string" ? this.resolve(x, `${at}.${key}[${i}]`) : x));
  }
}

/** Triggers: the address fields of each type. */
function trigger(n: Names, w: unknown, at: string) {
  if (!isObj(w)) return;
  n.field(w, "ga", at); // telegram, silent, anomaly (a HistorySource)
  n.list(w, "gas", at); // aggregate
  if (isObj(w.since)) n.field(w.since, "ga", `${at}.since`);
  if (Array.isArray(w.steps)) w.steps.forEach((s, i) => {
    n.field(s, "ga", `${at}.steps[${i}]`);
    if (isObj(s)) conditions(n, s.not, `${at}.steps[${i}].not`);
  });
}

/** Conditions (if): state, seen, aggregate, history, anomaly, and any / not blocks. */
function conditions(n: Names, c: unknown, at: string) {
  if (!isObj(c)) return;
  for (const k of ["state", "seen", "history", "anomaly"] as const) if (Array.isArray(c[k])) (c[k] as unknown[]).forEach((x, i) => n.field(x, "ga", `${at}.${k}[${i}]`));
  if (Array.isArray(c.compare)) c.compare.forEach((x, i) => isObj(x) && isObj(x.inputs) && inputs(n, x.inputs, `${at}.compare[${i}].inputs`));
  if (Array.isArray(c.climate)) c.climate.forEach((x, i) => (["temperature", "humidity", "surface"] as const).forEach((k) => n.field(x, k, `${at}.climate[${i}]`)));
  if (Array.isArray(c.aggregate)) c.aggregate.forEach((x, i) => n.list(x, "gas", `${at}.aggregate[${i}]`));
  if (Array.isArray(c.any)) c.any.forEach((b, i) => conditions(n, b, `${at}.any[${i}]`));
  conditions(n, c.not, `${at}.not`);
}

/** The inputs of a formula (derived value or if.compare): a group address as a plain string or { ga }. */
function inputs(n: Names, inp: Record<string, unknown>, at: string) {
  for (const [k, i] of Object.entries(inp)) {
    if (typeof i === "string") n.field(inp, k, at);
    else if (isObj(i)) n.field(i, "ga", `${at}.${k}`);
  }
}

function derived(n: Names, d: unknown, at: string) {
  if (!isObj(d)) return;
  for (const [name, def] of Object.entries(d)) if (isObj(def) && isObj(def.inputs)) inputs(n, def.inputs, `${at}.${name}.inputs`);
}

/** Actions: write / read, the verify status address, and the actions nested in then, onFail and ack.escalate. */
function actions(n: Names, list: unknown, at: string) {
  if (!Array.isArray(list)) return;
  list.forEach((a, i) => {
    if (!isObj(a)) return;
    const here = `${at}[${i}]`;
    if (a.action === "write" || a.action === "read" || a.action === "fade") n.field(a, "ga", here);
    if (a.action === "fade") n.field(a, "state", here); // its status address
    if (isObj(a.verify)) {
      n.field(a.verify, "ga", `${here}.verify`); // a write's status object
      actions(n, a.verify.onFail, `${here}.verify.onFail`);
    }
    actions(n, a.then, `${here}.then`); // repeat
    if (a.action === "escalate") {
      if (Array.isArray(a.steps)) a.steps.forEach((s, j) => isObj(s) && actions(n, s.then, `${here}.steps[${j}].then`));
      conditions(n, a.while, `${here}.while`);
    }
    if (isObj(a.ack) && Array.isArray(a.ack.escalate)) a.ack.escalate.forEach((s, j) => isObj(s) && actions(n, s.then, `${here}.ack.escalate[${j}].then`));
  });
}

/** `command` / `state` pairs and single fields of an entity. */
function entity(n: Names, e: unknown, at: string) {
  if (!isObj(e)) return;
  for (const k of ["command", "state", "move", "stop", "temperature", "active"]) n.field(e, k, at);
  for (const k of ["brightness", "colorTemp", "position", "setpoint", "enable", "preset"]) {
    n.field(e[k], "command", `${at}.${k}`);
    n.field(e[k], "state", `${at}.${k}`);
  }
}

/**
 * Rewrites group address names to addresses, in place. Returns the problems: an unknown name (with a "did you mean"), or a name
 * that several group addresses share.
 */
export function resolveNames(cfg: Config): string[] {
  const n = new Names(cfg.groupAddresses);
  if (Array.isArray(cfg.rules))
    cfg.rules.forEach((r, i) => {
      if (!isObj(r)) return;
      const at = `rule ${JSON.stringify(typeof r.name === "string" ? r.name : i)}`;
      trigger(n, r.when, `${at}: when`);
      conditions(n, r.if, `${at}: if`);
      actions(n, r.then, `${at}: then`);
    });
  for (const [name, a] of Object.entries(isObj(cfg.appliances) ? cfg.appliances : {})) {
    n.field(a, "ga", `appliances.${name}`);
    if (isObj(a) && isObj(a.reset)) n.field(a.reset, "ga", `appliances.${name}.reset`);
  }
  for (const [id, m] of Object.entries(isObj(cfg.maintenance) ? cfg.maintenance : {})) n.field(m, "ga", `maintenance.${id}`);
  if (isObj(cfg.grid) && Array.isArray(cfg.grid.checks)) cfg.grid.checks.forEach((c, i) => n.field(c, "ga", `grid.checks[${i}]`));
  derived(n, cfg.derived, "derived");
  n.field(cfg.powerLimit, "ga", "powerLimit");
  if (isObj(cfg.history) && Array.isArray(cfg.history.record)) cfg.history.record.forEach((s, i) => n.field(s, "ga", `history.record[${i}]`));
  for (const [id, e] of Object.entries(isObj(cfg.entities) ? cfg.entities : {})) entity(n, e, `entities.${id}`);
  for (const name of Object.keys(isObj(cfg.groups) ? cfg.groups : {})) n.list(cfg.groups, name, "groups"); // the members of a group
  return n.errors;
}
