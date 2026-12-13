import type { Config } from "./config-types";
import { validate } from "./config-validate";

// Loading a config: YAML/JSON parsing, ${VAR} substitution, defaults, validate(). The shape is in config-types.ts and the checks
// in config-validate.ts; both are re-exported here, so import everything from "./config".
export * from "./config-types";
export { NOTIFY_PROVIDERS, rateAmount, unknownFields, validate } from "./config-validate";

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
    throw new Error(`Invalid config: cannot parse ${path}: ${(e as Error).message}`);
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

export async function loadConfig(path: string): Promise<Config> {
  const missing = new Set<string>();
  const cfg = substituteEnv(parseConfig(await Bun.file(path).text(), path), process.env, missing);
  if (missing.size) throw new Error(`Invalid config: environment variable(s) not set: ${[...missing].join(", ")}`);
  cfg.rules ??= [];
  cfg.knxInterfaces ??= []; // no KNX: everything else still runs
  validate(cfg);
  // Bun re-reads TZ at runtime, so all Date local-time getters follow the config from here on.
  if (cfg.timezone) process.env.TZ = cfg.timezone;
  return cfg;
}
