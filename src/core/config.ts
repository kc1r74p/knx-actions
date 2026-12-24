import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { Config } from "./config-types";
import { validate } from "./config-validate";

// Loading a config: YAML/JSON parsing, ${VAR} substitution, defaults, validate(). The shape is in config-types.ts and the checks
// in config-validate.ts; both are re-exported here, so import everything from "./config".
export * from "./config-types";
export { unknownFields, validate } from "./config-validate";
export { NOTIFY_PROVIDERS, rateAmount } from "./config-validate-util";

/**
 * Replace ${VAR} in every string of the config with the environment variable, so secrets
 * (passwords, tokens) can stay out of the file. "$${" escapes to a literal "${".
 */
export function substituteEnv<T>(v: T, env: Record<string, string | undefined>, missing: Set<string> = new Set()): T {
  if (typeof v === "string")
    return v.replace(/\$(\$)?\{(\w+)\}/g, (m, esc, name) => {
      if (esc) return m.slice(1);
      const val = env[name];
      if (val === undefined) missing.add(name);
      return val ?? "";
    }) as T;
  if (Array.isArray(v)) return v.map((x) => substituteEnv(x, env, missing)) as T;
  if (v && typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substituteEnv(x, env, missing)])) as T;
  return v;
}

/** Parse config text: YAML (.yaml/.yml, default) or JSON (.json). */
export function parseConfig(text: string, path = "config.yaml"): Config {
  let raw: unknown;
  try {
    raw = /\.json$/i.test(path) ? JSON.parse(text) : Bun.YAML.parse(text);
  } catch (e) {
    // Bun 1.5+ refuses an unquoted `{{x}}` / `${X}` in a flow mapping outright (older Bun parsed it into a bogus key)
    const hint = !/\.json$/i.test(path) && /\{\{|\$\{/.test(text) ? ". If the file has {{placeholder}} or ${VAR}: quote values with braces, e.g. value: \"{{value}}\", host: \"${WLED_HOST}\"" : "";
    throw new Error(`Invalid config: cannot parse ${path}: ${(e as Error).message}${hint}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`Invalid config: ${path} must contain a mapping (key: value pairs)`);
  const unquoted = findUnquotedPlaceholders(raw);
  if (unquoted.length)
    throw new Error(
      `Invalid config: unquoted {{placeholder}} or \${VAR} at ${unquoted.join(", ")}. ` +
        `In YAML, quote values with braces: value: "{{value}}", host: "\${WLED_HOST}"`,
    );
  return raw as Config;
}

/** YAML reads an unquoted {{value}} as a nested map {"[object Object]": null}; find those spots. */
export function findUnquotedPlaceholders(v: unknown, path = ""): string[] {
  if (Array.isArray(v)) return v.flatMap((x, i) => findUnquotedPlaceholders(x, `${path}[${i}]`));
  if (!v || typeof v !== "object") return [];
  const out: string[] = [];
  for (const [k, x] of Object.entries(v)) {
    if (k === "[object Object]") out.push(path || "(top level)");
    else out.push(...findUnquotedPlaceholders(x, path ? `${path}.${k}` : k));
  }
  return out;
}

/** Sections an included file may hold besides `rules`: name -> config maps, merged by key. Everything else belongs in the main file. */
export const INCLUDE_MERGE = ["groupAddresses", "groups", "entities", "variables", "appliances", "scripts"] as const;

const WILDCARD = /[*?[{]/;

/**
 * Pulls in the files of `include: [rules/*.yaml, groups.yaml]` (relative to the main file; a pattern's files in name order). Their `rules`
 * are appended to the main file's, and the sections in INCLUDE_MERGE are merged by key; a key defined twice is an error that names both
 * files. Included files can't include others or hold other sections. Returns the merged config and the files read (the main file first).
 */
export function applyIncludes(raw: Config, path: string): { config: Config; files: string[] } {
  const patterns = (raw as { include?: unknown }).include;
  if (patterns === undefined) return { config: raw, files: [path] };
  if (!Array.isArray(patterns) || !patterns.length || !patterns.every((p) => typeof p === "string" && p.trim()))
    throw new Error("Invalid config: include must be a list of file names or patterns, like include: [rules/*.yaml, groups.yaml]");
  const main = resolve(path);
  const dir = dirname(main);
  const files: string[] = [];
  for (const p of patterns as string[]) {
    const pat = p.trim().replaceAll("\\", "/");
    let hits: string[];
    if (WILDCARD.test(pat)) {
      const abs = isAbsolute(pat);
      const glob = new Bun.Glob(abs ? pat.slice(pat.lastIndexOf("/") + 1) : pat);
      hits = [...glob.scanSync({ cwd: abs ? dirname(pat) : dir, absolute: true, onlyFiles: true })].map((f) => resolve(f)).sort();
    } else {
      const f = resolve(dir, pat);
      if (!existsSync(f)) throw new Error(`Invalid config: include "${p}": file not found (${f})`);
      hits = [f];
    }
    for (const f of hits) if (f !== main && !files.includes(f)) files.push(f);
  }
  const merged: Record<string, unknown> = { ...(raw as unknown as Record<string, unknown>) };
  const origin = new Map<string, string>(); // "groupAddresses.1/1/2" -> the file that defined it
  for (const key of INCLUDE_MERGE) for (const k of Object.keys((raw as unknown as Record<string, Record<string, unknown>>)[key] ?? {})) origin.set(`${key}.${k}`, path);
  for (const file of files) {
    const inc = parseConfig(readFileSync(file, "utf8"), file) as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(inc)) {
      if (key === "rules") {
        if (!Array.isArray(value)) throw new Error(`Invalid config: ${file}: rules must be a list`);
        merged.rules = [...(Array.isArray(merged.rules) ? merged.rules : []), ...value];
      } else if ((INCLUDE_MERGE as readonly string[]).includes(key)) {
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid config: ${file}: ${key} must be a mapping`);
        const into = { ...((merged[key] as Record<string, unknown> | undefined) ?? {}) };
        for (const [k, v] of Object.entries(value)) {
          const first = origin.get(`${key}.${k}`);
          if (first) throw new Error(`Invalid config: ${key}.${k} is defined in ${first} and in ${file}`);
          origin.set(`${key}.${k}`, file);
          into[k] = v;
        }
        merged[key] = into;
      } else
        throw new Error(
          `Invalid config: ${file}: "${key}" can't be in an included file (only rules, ${INCLUDE_MERGE.join(", ")}; everything else, and include itself, belongs in the main file)`,
        );
    }
  }
  return { config: merged as unknown as Config, files: [path, ...files] };
}

/**
 * The raw config as text, before ${VAR} substitution: the main file as it is, or with `include` the merged config as JSON (YAML reads it too).
 * Used to see whether a reload has anything new, and by the MCP server to show rules as written.
 */
export async function readRaw(path: string): Promise<{ text: string; files: string[] }> {
  const text = await Bun.file(path).text();
  const raw = parseConfig(text, path);
  if ((raw as { include?: unknown }).include === undefined) return { text, files: [path] };
  const { config, files } = applyIncludes(raw, path);
  return { text: JSON.stringify(config), files };
}

export async function loadConfig(path: string): Promise<Config> {
  const missing = new Set<string>();
  const cfg = substituteEnv(applyIncludes(parseConfig(await Bun.file(path).text(), path), path).config, process.env, missing);
  if (missing.size) throw new Error(`Invalid config: environment variable(s) not set: ${[...missing].join(", ")}`);
  cfg.rules ??= [];
  cfg.knxInterfaces ??= []; // no KNX: everything else still runs
  validate(cfg);
  // Bun re-reads TZ at runtime, so all Date local-time getters follow the config from here on.
  if (cfg.timezone) process.env.TZ = cfg.timezone;
  return cfg;
}
