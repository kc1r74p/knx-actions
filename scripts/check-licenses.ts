// Fails if any production dependency (transitively) has a license not on the allowlist.
// The project is MIT: only permissive licenses are allowed. Run: bun run licenses

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ALLOWED = new Set(["MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "0BSD", "Apache-2.0", "BlueOak-1.0.0", "Unlicense", "CC0-1.0"]);

/**
 * Packages whose package.json lacks a license field, checked by hand against their LICENSE file.
 * Keyed by name@version so an upgrade forces a re-check.
 */
const VERIFIED: Record<string, string> = {
  "suncalc@2.1.4": "BSD-2-Clause", // LICENSE file: standard 2-clause BSD text, (c) 2026 Volodymyr Agafonkin
};

const seen = new Map<string, string>(); // package dir -> "name@version license"
const bad: string[] = [];

function licenseOf(pkg: any): string {
  const l = pkg.license ?? pkg.licenses;
  if (typeof l === "string") return l;
  if (Array.isArray(l)) return l.map((x) => x.type ?? x).join(" OR ");
  return l?.type ?? "UNKNOWN";
}

/** SPDX "A OR B" passes if any part is allowed; "A AND B" needs all. */
function allowed(expr: string): boolean {
  const e = expr.replace(/[()]/g, "");
  if (e.includes(" OR ")) return e.split(" OR ").some((x) => allowed(x.trim()));
  if (e.includes(" AND ")) return e.split(" AND ").every((x) => allowed(x.trim()));
  return ALLOWED.has(e.trim());
}

function visit(name: string, from: string) {
  // node resolution: walk up from the requiring package
  let dir = from;
  let pj = "";
  for (;;) {
    pj = join(dir, "node_modules", name, "package.json");
    if (existsSync(pj)) break;
    const up = dirname(dir);
    if (up === dir) return; // optional dep not installed on this platform
    dir = up;
  }
  const pkgDir = dirname(pj);
  if (seen.has(pkgDir)) return;
  const pkg = JSON.parse(readFileSync(pj, "utf8"));
  const lic = VERIFIED[`${pkg.name}@${pkg.version}`] ?? licenseOf(pkg);
  seen.set(pkgDir, `${pkg.name}@${pkg.version} ${lic}`);
  if (!allowed(lic)) bad.push(`${pkg.name}@${pkg.version}: ${lic}`);
  for (const d of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) visit(d, pkgDir);
}

// the server and the standalone CLI (cli/, has its own package.json)
for (const dir of [process.cwd(), join(process.cwd(), "cli")]) {
  if (!existsSync(join(dir, "package.json"))) continue;
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  for (const d of Object.keys(pkg.dependencies ?? {})) visit(d, dir);
}

const counts: Record<string, number> = {};
for (const v of seen.values()) {
  const l = v.slice(v.indexOf(" ") + 1);
  counts[l] = (counts[l] ?? 0) + 1;
}
console.log(`${seen.size} production packages:`, counts);
if (bad.length) {
  console.error("Not on the license allowlist:\n  " + bad.join("\n  "));
  process.exit(1);
}
console.log("all licenses OK");
