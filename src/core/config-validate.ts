// validate(): every config error is caught here at startup. The passes are in config-validate-{sections,rules,conditions,actions}.ts.
import { resolveNames } from "./config-names";
import { expandGroups } from "./config-groups";
import { expandScripts } from "./config-scripts";
import { usesCircadian } from "../operators/circadian";
import { DEFS,ROOT,type KeyNode } from "./config-keys";
import { type Config } from "./config-types";
import { checkCircadian,isMapping } from "./config-validate-util";
import { validationContext } from "./config-validate-context";
import { checkSections } from "./config-validate-sections";
import { checkRules } from "./config-validate-rules";

export function validate(cfg: Config): Config {
  const errs: string[] = unknownFields(cfg);
  errs.push(...expandScripts(cfg)); // `call` -> the script's actions, so everything below sees plain actions
  errs.push(...resolveNames(cfg)); // group address names -> addresses, everything below sees addresses
  errs.push(...expandGroups(cfg)); // groups -> single addresses (writes, state conditions) or gas lists
  if ((cfg as unknown as Record<string, unknown>).interfaces !== undefined) errs.push('"interfaces" was renamed to "knxInterfaces": rename the top-level key');
  if (cfg.dryRun !== undefined && typeof cfg.dryRun !== "boolean") errs.push("dryRun must be true or false");
  if (cfg.timezone !== undefined) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: cfg.timezone });
    } catch {
      errs.push(`timezone: unknown IANA zone "${cfg.timezone}"`);
    }
  }
  if (cfg.location) {
    const { latitude: lat, longitude: lng } = cfg.location;
    if (typeof lat !== "number" || lat < -90 || lat > 90) errs.push("location.latitude must be a number between -90 and 90");
    if (typeof lng !== "number" || lng < -180 || lng > 180) errs.push("location.longitude must be a number between -180 and 180");
  }
  if (cfg.circadian !== undefined) checkCircadian(cfg, (m) => errs.push(`circadian: ${m}`));
  else if (!cfg.location && (cfg.rules ?? []).some((r) => usesCircadian(r?.then)))
    errs.push("{{circadian.*}} placeholders need location: { latitude, longitude }");
  if (cfg.mcp !== undefined) {
    if (!cfg.mcp || typeof cfg.mcp !== "object" || Array.isArray(cfg.mcp)) errs.push("mcp must be a mapping with token");
    else {
      const extra = Object.keys(cfg.mcp).filter((k) => k !== "token");
      if (extra.length) errs.push(`mcp: unknown field(s) ${extra.join(", ")}`);
      if (typeof cfg.mcp.token !== "string" || cfg.mcp.token.length < 16) errs.push('mcp.token must be a string of at least 16 characters (e.g. token: "${MCP_TOKEN}", generate one with: openssl rand -hex 32)');
    }
  }
  if (cfg.listen !== undefined) {
    const l = cfg.listen;
    if (!l || typeof l !== "object" || Array.isArray(l)) errs.push("listen must be a mapping with token");
    else {
      if (typeof l.token !== "string" || l.token.length < 16) errs.push('listen.token must be a string of at least 16 characters (e.g. token: "${LISTEN_TOKEN}", generate one with: openssl rand -hex 32)');
      if (l.keep !== undefined && (!Number.isInteger(l.keep) || l.keep < 10 || l.keep > 1000)) errs.push("listen.keep must be a whole number from 10 to 1000");
    }
  }
  if (cfg.knxInterfaces !== undefined && !Array.isArray(cfg.knxInterfaces)) errs.push("knxInterfaces must be a list (leave it out to run without KNX)");
  const v = validationContext(cfg, errs);
  checkSections(v);
  checkRules(v);
  if (errs.length) throw new Error("Invalid config:\n  - " + errs.join("\n  - "));
  return cfg;
}

/** Edit distance with swapped neighbors as one edit ("dtp" -> "dpt"), for "did you mean" (short strings only). */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i ? (j ? 0 : i) : j)));
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  return d[a.length]![b.length]!;
}

const resolveKeys = (n: KeyNode): KeyNode => (n?.ref ? resolveKeys(DEFS[n.ref] ?? null) : n);

/**
 * Fields the config types don't have (config-keys.ts is generated from them): a typo or a field of another
 * trigger/action would otherwise be ignored without a word. Near misses get a "did you mean".
 */
export function unknownFields(cfg: unknown): string[] {
  const errs: string[] = [];
  // label: `rule "name"` inside a rule; path: the field path below it
  const walk = (value: unknown, node: KeyNode, label: string, path: string) => {
    const n = resolveKeys(node);
    if (!n) return;
    if (Array.isArray(value)) {
      const items = node?.items !== undefined ? node.items : n.items;
      value.forEach((v, i) => {
        if (label === "" && path === "rules" && isMapping(v) && typeof v.name === "string") walk(v, items ?? null, `rule "${v.name}"`, "");
        else walk(v, items ?? null, label, `${path}[${i}]`);
      });
      return;
    }
    if (!isMapping(value)) return;
    if (n.tag) {
      const tag = value[n.tag];
      const variant = typeof tag === "string" && Object.hasOwn(n.variants ?? {}, tag) ? n.variants![tag] : undefined;
      if (variant !== undefined) return walk(value, variant, label, path);
      const where = [label, path].filter(Boolean).join(": ") || "top level";
      const names = Object.keys(n.variants ?? {});
      if (tag === undefined) return void errs.push(`${where}: needs "${n.tag}" (${names.join(", ")})`);
      const near = names.filter((v) => distance(v, String(tag).toLowerCase()) <= Math.max(1, Math.min(2, Math.floor(v.length / 3))));
      errs.push(`${where}: unknown ${n.tag} "${String(tag)}" (${near.length ? `did you mean ${near.map((v) => `"${v}"`).join(" or ")}?` : `one of: ${names.join(", ")}`})`);
      return;
    }
    const sub = (k: string) => (path ? `${path}.${k}` : k);
    if (n.values) {
      for (const [k, v] of Object.entries(value)) walk(v, n.values, label, sub(k));
      return;
    }
    if (!n.keys) return;
    const allowed = Object.keys(n.keys);
    for (const [k, v] of Object.entries(value)) {
      if (Object.hasOwn(n.keys, k)) {
        walk(v, n.keys[k]!, label, sub(k));
        continue;
      }
      const key = k.toLowerCase();
      const near = allowed.filter((a) => {
        const name = a.toLowerCase();
        return distance(name, key) <= Math.max(1, Math.min(2, Math.floor(name.length / 3))) || (key.length >= 3 && name.startsWith(key));
      });
      const hint = near.length
        ? `did you mean ${near.map((a) => `"${a}"`).join(" or ")}?`
        : allowed.length <= 15
          ? `allowed here: ${allowed.join(", ")}`
          : "see docs/ for the fields";
      const where = [label, path].filter(Boolean).join(": ") || "top level";
      errs.push(`${where}: unknown field "${k}" (${hint})`);
    }
  };
  walk(cfg, ROOT, "", "");
  return errs;
}
