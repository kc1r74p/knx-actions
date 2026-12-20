// ETS re-import: what changed between the ETS project and the groupAddresses of an existing knx-actions config.
// Pure: a Project and the config's parsed YAML in, a report out. `knxproj2yaml --diff config.yaml project.knxproj`.

import { dptInfo } from "./dpt";
import type { GroupAddress, Project } from "./project";
import { toYaml } from "./yaml";

interface ConfigGa {
  name?: string;
  dpt?: string;
}

export interface Diff {
  added: GroupAddress[]; // in ETS, not in the config
  removed: { ga: string; name?: string; usedBy: string[] }[]; // in the config, not in ETS (usedBy: rules or sections that still refer to it)
  renamed: { ga: string; from?: string; to: string; usedByName: string[] }[]; // another name in ETS (usedByName: rules that refer to the old name)
  dptChanged: { ga: string; name: string; from?: string; to: string }[];
}

export const isEmpty = (d: Diff) => !d.added.length && !d.removed.length && !d.renamed.length && !d.dptChanged.length;

/** Does the DPT of the config cover what ETS says? ETS often knows only the main type ("5"), the config has "5.001". */
const sameDpt = (config: string | undefined, ets: string | undefined) => !ets || (!!config && (config === ets || (!ets.includes(".") && config.startsWith(`${ets}.`))));

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Names of the rules (or sections) whose text mentions `needle` as a whole quoted value: a rule by `ga: 1/2/3` or by
 * `ga: Garden light`. The config is read as parsed data, so formatting doesn't matter.
 */
function usedBy(config: Record<string, unknown>, needle: string, fold = false): string[] {
  const hit = (v: unknown) => JSON.stringify(v).split('"').some((_, i, parts) => i % 2 === 1 && (fold ? norm(parts[i]!) === norm(needle) : parts[i] === needle));
  const rules = Array.isArray(config.rules) ? (config.rules as { name?: string }[]) : [];
  const out = rules.filter((r) => hit(r)).map((r) => `rule "${r.name ?? "?"}"`);
  for (const [k, v] of Object.entries(config)) if (k !== "rules" && k !== "groupAddresses" && hit(v)) out.push(`section ${k}`);
  return out;
}

export function diffProject(p: Project, config: Record<string, unknown>): Diff {
  const have = (config.groupAddresses && typeof config.groupAddresses === "object" ? config.groupAddresses : {}) as Record<string, ConfigGa>;
  const ets = new Map(p.groupAddresses.map((g) => [g.ga, g]));
  const d: Diff = { added: [], removed: [], renamed: [], dptChanged: [] };
  for (const g of p.groupAddresses) {
    const c = have[g.ga];
    if (!c) {
      d.added.push(g);
      continue;
    }
    if (c.name !== undefined && norm(c.name) !== norm(g.name)) d.renamed.push({ ga: g.ga, from: c.name, to: g.name, usedByName: usedBy(config, c.name, true) });
    if (g.dpt && !sameDpt(c.dpt, g.dpt)) d.dptChanged.push({ ga: g.ga, name: g.name, ...(c.dpt !== undefined && { from: c.dpt }), to: dptInfo(g.dpt).dpt });
  }
  for (const [ga, c] of Object.entries(have)) if (!ets.has(ga)) d.removed.push({ ga, ...(c?.name && { name: c.name }), usedBy: usedBy(config, ga) });
  return d;
}

/** The report as text: what changed, what to fix in the rules, and a block to paste for the new and changed addresses. */
export function formatDiff(d: Diff, p: Project, source?: string): string {
  if (isEmpty(d)) return `groupAddresses match ETS project "${p.name}": nothing to change\n`;
  const out: string[] = [`# Differences between the config and ETS project "${p.name}"${source ? ` (${source})` : ""}`];
  const section = (title: string, lines: string[]) => lines.length && out.push("", `${title} (${lines.length}):`, ...lines.map((l) => `  ${l}`));
  section("New in ETS", d.added.map((g) => `${g.ga}  ${g.name}  ${g.dpt ?? "no DPT in ETS"}`));
  section(
    "Gone from ETS (still in the config)",
    d.removed.map((r) => `${r.ga}  ${r.name ?? ""}${r.usedBy.length ? `  !! used by ${r.usedBy.join(", ")}` : "  (no rule uses it)"}`),
  );
  section(
    "Renamed in ETS",
    d.renamed.map((r) => `${r.ga}  "${r.from}" -> "${r.to}"${r.usedByName.length ? `  !! rules refer to the old name: ${r.usedByName.join(", ")}` : ""}`),
  );
  section("DPT changed", d.dptChanged.map((r) => `${r.ga}  ${r.name}  ${r.from ?? "none"} -> ${r.to}`));

  // new and changed addresses as a block to paste (renamed ones too: the name is part of the entry)
  const touched = new Set([...d.added.map((g) => g.ga), ...d.dptChanged.map((x) => x.ga), ...d.renamed.map((x) => x.ga)]);
  const paste = p.groupAddresses.filter((g) => touched.has(g.ga));
  if (paste.length) out.push("", "# Paste into groupAddresses (replaces the entries of changed addresses):", toYaml({ ...p, groupAddresses: paste }, { snippet: true }).trimEnd());
  return out.join("\n") + "\n";
}
