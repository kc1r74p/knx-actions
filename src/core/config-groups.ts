// Groups of group addresses: `groups: { all-lights: [Kitchen light, Living room light, 1/5/1] }`, used as `group: all-lights`.
// expandGroups() runs in validate() right after resolveNames() and rewrites every use into things the engine already knows:
//   write / read   group: g             -> one action per member (verify can't be used: a status address belongs to one address)
//   telegram       group: g             -> gas: [members] (fires on a telegram of any member)
//   aggregate      group: g             -> gas: [members] (trigger and if.aggregate)
//   if.state       group: g             -> one state condition per member (all must hold), or with match: any an if.any block
// So nothing after it knows about groups, and the trace shows the single writes.

import type { Config } from "./config-types";

const GROUP_ADDR = /^\d{1,2}\/\d{1,2}\/\d{1,3}$/;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Expands the group uses of one config in place. Returns the problems. */
export function expandGroups(cfg: Config): string[] {
  const errs: string[] = [];
  const groups = new Map<string, string[]>();
  const raw = cfg.groups as unknown;
  if (raw !== undefined) {
    if (!isObj(raw)) errs.push("groups must be a mapping like { all-lights: [Kitchen light, 1/5/1] }");
    else
      for (const [name, list] of Object.entries(raw)) {
        if (!Array.isArray(list) || !list.length || !list.every((x) => typeof x === "string" && GROUP_ADDR.test(x))) {
          errs.push(`groups.${name} must be a list of at least one group address (or the name of a groupAddresses entry)`);
          continue;
        }
        const twice = list.filter((x, i) => list.indexOf(x) !== i);
        if (twice.length) errs.push(`groups.${name}: ${[...new Set(twice)].join(", ")} is listed twice`);
        groups.set(name, list as string[]);
      }
  }
  const members = (name: unknown, at: string): string[] | undefined => {
    if (typeof name !== "string" || !name.trim()) return void errs.push(`${at}: group must be a name from groups`);
    const g = groups.get(name);
    if (!g) errs.push(`${at}: unknown group "${name}" (groups has: ${[...groups.keys()].join(", ") || "none"})`);
    return g;
  };

  /** A list of actions with the write / read group uses expanded; nested actions (then, onFail, escalation) too. */
  const actions = (list: unknown, at: string): unknown => {
    if (!Array.isArray(list)) return list;
    return list.flatMap((a, i) => {
      if (!isObj(a)) return [a];
      const here = `${at}[${i}]`;
      if (isObj(a.verify) && Array.isArray(a.verify.onFail)) a.verify.onFail = actions(a.verify.onFail, `${here}.verify.onFail`);
      if (Array.isArray(a.then)) a.then = actions(a.then, `${here}.then`);
      if (a.action === "escalate" && Array.isArray(a.steps)) a.steps.forEach((s, j) => isObj(s) && Array.isArray(s.then) && (s.then = actions(s.then, `${here}.steps[${j}].then`)));
      if (isObj(a.ack) && Array.isArray(a.ack.escalate))
        a.ack.escalate.forEach((s, j) => {
          if (isObj(s) && Array.isArray(s.then)) s.then = actions(s.then, `${here}.ack.escalate[${j}].then`);
        });
      if (a.group === undefined) return [a];
      if (a.action !== "write" && a.action !== "read") return [a]; // the unknown-field check names it
      const g = members(a.group, here);
      if (!g) return [a];
      if (a.ga !== undefined) {
        errs.push(`${here}: give ga or group, not both`);
        return [a];
      }
      if (a.verify !== undefined) {
        errs.push(`${here}: verify can't be used with a group (a status address belongs to one address): write the addresses one by one, or give ga`);
        return [a];
      }
      const { group: _group, ...rest } = a;
      return g.map((ga) => ({ ...rest, ga }));
    });
  };

  /** `group` of an aggregate spec (trigger or if.aggregate entry) becomes its gas list. */
  const aggregate = (a: unknown, at: string) => {
    if (!isObj(a) || a.group === undefined) return;
    const g = members(a.group, at);
    if (a.gas !== undefined) return void errs.push(`${at}: give gas or group, not both`);
    if (g) {
      a.gas = [...g];
      delete a.group;
    }
  };

  const conditions = (c: unknown, at: string) => {
    if (!isObj(c)) return;
    if (Array.isArray(c.any)) c.any.forEach((b, i) => conditions(b, `${at}.any[${i}]`));
    conditions(c.not, `${at}.not`);
    if (Array.isArray(c.aggregate)) c.aggregate.forEach((a, i) => aggregate(a, `${at}.aggregate[${i}]`));
    if (!Array.isArray(c.state)) return;
    const all: unknown[] = [];
    const anyOf: unknown[][] = [];
    c.state.forEach((e, i) => {
      const here = `${at}.state[${i}]`;
      if (!isObj(e)) return void all.push(e);
      if (e.group === undefined) {
        if (e.match !== undefined) errs.push(`${here}: match only works with group`);
        return void all.push(e);
      }
      const g = members(e.group, here);
      if (!g) return void all.push(e);
      if (e.ga !== undefined) {
        errs.push(`${here}: give ga or group, not both`);
        return void all.push(e);
      }
      if (e.match !== undefined && e.match !== "all" && e.match !== "any") {
        errs.push(`${here}: match must be all or any`);
        return void all.push(e);
      }
      const { group: _group, match, ...rest } = e;
      const each = g.map((ga) => ({ ...rest, ga }));
      if (match === "any") anyOf.push(each.map((s) => ({ state: [s] })));
      else all.push(...each);
    });
    if (all.length) c.state = all;
    else delete c.state;
    if (anyOf.length) {
      if (anyOf.length > 1 || c.any !== undefined) errs.push(`${at}: match: any needs its own if block (one per block, and not next to an if.any): put it inside any: [ ... ] or not: { ... }`);
      else c.any = anyOf[0];
    }
  };

  const trigger = (w: unknown, at: string) => {
    if (!isObj(w)) return;
    if (w.type === "telegram" && w.group !== undefined) {
      const g = members(w.group, at);
      if (w.ga !== undefined || w.gas !== undefined) errs.push(`${at}: give ga, gas or group, one of them`);
      else if (g) {
        w.gas = [...g];
        delete w.group;
      }
    }
    if (w.type === "aggregate") aggregate(w, at);
    if (w.type === "sequence" && Array.isArray(w.steps)) w.steps.forEach((s, i) => isObj(s) && conditions(s.not, `${at}.steps[${i}].not`));
  };

  if (Array.isArray(cfg.rules))
    cfg.rules.forEach((r, i) => {
      if (!isObj(r)) return;
      const at = `rule ${JSON.stringify(typeof r.name === "string" ? r.name : i)}`;
      trigger(r.when, `${at}: when`);
      conditions(r.if, `${at}: if`);
      r.then = actions(r.then, `${at}: then`) as typeof r.then;
    });
  return errs;
}
