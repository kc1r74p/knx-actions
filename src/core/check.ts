// Config check without starting anything: `bun run check [file]` (check-cli.ts). Same steps as loadConfig()
// (YAML, ${VAR} substitution, defaults, validate()), but returns all problems instead of throwing.

import { dirname, relative, resolve } from "node:path";
import { lintConfig } from "./lint";
import { applyIncludes, parseConfig, substituteEnv, validate, type Config } from "./config";

export interface CheckResult {
  ok: boolean;
  errors: string[];
  /** ${VAR} names not set in the environment (an error unless allowMissingEnv). */
  missingEnv: string[];
  /** Advice about a valid config (rules that fight each other, loops, unused definitions); never makes it fail. */
  warnings?: string[];
  /** Short overview of what the config contains, when it parsed. */
  summary?: string[];
}

export function checkConfig(text: string, path: string, env: Record<string, string | undefined>, opts: { allowMissingEnv?: boolean } = {}): CheckResult {
  let cfg: Config;
  let included: string[] = [];
  const missing = new Set<string>();
  try {
    const { config: raw, files } = applyIncludes(parseConfig(text, path), path);
    included = files.slice(1).map((f) => relative(dirname(resolve(path)), f).replaceAll("\\", "/"));
    substituteEnv(raw, env, missing);
    // allowed missing variables become "<NAME>" (padded to 32: token length rules), not "", so required fields still pass
    const filled = opts.allowMissingEnv ? { ...env, ...Object.fromEntries([...missing].map((n) => [n, `<${n}>`.padEnd(32, ".")])) } : env;
    cfg = substituteEnv(raw, filled);
  } catch (e) {
    return { ok: false, errors: [(e as Error).message], missingEnv: [] };
  }
  const missingEnv = [...missing].sort();
  const errors = missingEnv.length && !opts.allowMissingEnv ? [`environment variable(s) not set: ${missingEnv.join(", ")} (--allow-missing-env to check anyway)`] : [];
  cfg.rules ??= [];
  cfg.knxInterfaces ??= [];
  try {
    validate(cfg);
  } catch (e) {
    const msg = (e as Error).message;
    errors.push(...(msg.startsWith("Invalid config:\n") ? msg.split("\n  - ").slice(1) : [msg]));
  }
  const warnings = errors.length ? [] : lintConfig(cfg).map((f) => `${f.level}: ${f.message}`);
  return { ok: errors.length === 0, errors, missingEnv, ...(warnings.length && { warnings }), summary: [...summarize(cfg), ...(included.length ? [`included: ${included.length} file(s): ${included.join(", ")}`] : [])] };
}

function summarize(cfg: Config): string[] {
  const rules = Array.isArray(cfg.rules) ? cfg.rules : [];
  const enabled = rules.filter((r) => r?.enabled !== false);
  const byTrigger = new Map<string, number>();
  for (const r of enabled) byTrigger.set(String(r?.when?.type), (byTrigger.get(String(r?.when?.type)) ?? 0) + 1);
  const triggers = [...byTrigger].sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t} ${n}`);
  const skip = new Set(["rules", "knxInterfaces", "vars", "groupAddresses"]);
  const sections = Object.keys(cfg).filter((k) => !skip.has(k));
  const ifaces = Array.isArray(cfg.knxInterfaces) ? cfg.knxInterfaces.length : 0;
  return [
    `rules: ${enabled.length} enabled${rules.length > enabled.length ? `, ${rules.length - enabled.length} disabled` : ""}${triggers.length ? ` (${triggers.join(", ")})` : ""}`,
    `KNX: ${ifaces ? `${ifaces} interface(s), ${Object.keys(cfg.groupAddresses ?? {}).length} group addresses` : "off (no interfaces)"}`,
    ...(sections.length ? [`sections: ${sections.join(", ")}`] : []),
  ];
}
