#!/usr/bin/env bun
// knxproj2yaml: ETS project export (.knxproj) -> knx-actions YAML config.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { dptInfo } from "./dpt";
import { diffProject, formatDiff, isEmpty } from "./diff";
import { readProject, type Project } from "./project";
import { toYaml } from "./yaml";

const HELP = `knxproj2yaml - turn an ETS project export into a knx-actions config

Usage:
  knxproj2yaml <project.knxproj> [options]

Options:
  -o, --out <file>      write to a file instead of stdout (refuses to overwrite, see --force)
  -p, --password <pw>   project password (better: env KNXPROJ_PASSWORD, keeps it out of shell history)
      --snippet         only the groupAddresses block, to paste into an existing config
      --host <ip>       IP/hostname of your KNX/IP interface for the starter config
      --only <filter>   keep group addresses whose address starts with it ("1/" or "1/2/") or
                        that sit in a group range with that name (case-insensitive); repeatable
      --entities        only the proposed entities: block (lights, blinds, thermostats, sensors guessed from names and DPTs)
      --list            print a table (address, name, DPT, values) instead of YAML
      --diff <config>   compare the project with the groupAddresses of an existing config (repeat for included
                        files): new, gone (and which rules still use them), renamed, DPT changed, plus a block to paste.
                        Exit code 1 when anything differs
  -f, --force           overwrite --out
  -h, --help

Examples:
  knxproj2yaml house.knxproj -o config/config.yaml --host 192.168.1.10
  KNXPROJ_PASSWORD=secret knxproj2yaml house.knxproj --snippet --only Lighting
  knxproj2yaml house.knxproj --list --only 3/
  knxproj2yaml house.knxproj --diff config/config.yaml --diff config/rules.yaml`;

function main(argv: string[]): number {
  const { values: o, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      out: { type: "string", short: "o" },
      password: { type: "string", short: "p" },
      snippet: { type: "boolean" },
      host: { type: "string" },
      only: { type: "string", multiple: true },
      list: { type: "boolean" },
      diff: { type: "string", multiple: true },
      entities: { type: "boolean" },
      force: { type: "boolean", short: "f" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (o.help || positionals.length !== 1) {
    (o.help ? console.log : console.error)(HELP);
    return o.help ? 0 : 2;
  }
  const file = positionals[0]!;
  if (o.out && existsSync(o.out) && !o.force) {
    console.error(`${o.out} exists: not overwriting your config (use --force, or --snippet to get a block to paste)`);
    return 1;
  }

  const project = filter(readProject(readFileSync(file), o.password ?? process.env.KNXPROJ_PASSWORD), o.only);
  if (o.diff?.length) {
    const config = mergeConfigs(o.diff);
    const d = diffProject(project, config);
    process.stdout.write(formatDiff(d, project, basename(file)));
    return isEmpty(d) ? 0 : 1;
  }
  const text = o.list
    ? table(project)
    : toYaml(project, { snippet: o.snippet, entities: o.entities, source: basename(file), interfaceHost: o.host, date: new Date().toISOString().slice(0, 10) });

  if (o.out) {
    writeFileSync(o.out, text);
    console.error(`wrote ${o.out}: ${project.groupAddresses.length} group addresses from "${project.name}"`);
  } else process.stdout.write(text);
  return 0;
}

/** The config files (the main one and the files it includes) as one mapping: groupAddresses merged, rules appended, other sections kept. */
function mergeConfigs(files: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = { rules: [], groupAddresses: {} };
  for (const f of files) {
    const cfg = Bun.YAML.parse(readFileSync(f, "utf8")) as Record<string, unknown> | null;
    if (!cfg || typeof cfg !== "object") throw new Error(`${f}: not a config (expected a mapping)`);
    for (const [k, v] of Object.entries(cfg)) {
      if (k === "rules" && Array.isArray(v)) (out.rules as unknown[]).push(...v);
      else if (k === "groupAddresses" && v && typeof v === "object") Object.assign(out.groupAddresses as object, v);
      else if (k !== "include") out[k] = v;
    }
    if (cfg.include) console.error(`note: ${f} has "include": pass the included files with another --diff to see their rules`);
  }
  return out;
}

function filter(p: Project, only: string[] | undefined): Project {
  if (!only?.length) return p;
  const f = only.map((x) => x.toLowerCase());
  const keep = p.groupAddresses.filter((g) =>
    f.some((x) => g.ga.startsWith(x) || g.etsAddress.startsWith(x) || g.ranges.some((r) => r.toLowerCase() === x)),
  );
  if (!keep.length) throw new Error(`--only ${only.join(", ")}: no group address matches`);
  return { ...p, groupAddresses: keep };
}

function table(p: Project): string {
  const rows = p.groupAddresses.map((g) => {
    const i = g.dpt ? dptInfo(g.dpt) : undefined;
    return [g.ga, g.name, i?.dpt ?? "-", i ? (i.known ? `${i.name}: ${i.values}` : "not supported") : "no DPT in ETS"];
  });
  const w = [0, 1, 2].map((c) => Math.min(40, Math.max(...rows.map((r) => r[c]!.length), 3)));
  const fmt = (r: string[]) => r.map((x, c) => (c < 3 ? x.padEnd(w[c]!) : x)).join("  ");
  return [fmt(["GA", "NAME", "DPT", "VALUES"]), ...rows.map(fmt)].join("\n") + "\n";
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  console.error(`error: ${e instanceof Error ? e.message : e}`);
  process.exitCode = 1;
}
