// The layers of src/, as a test. See docs/overview.md ("The core and the extras") and CLAUDE.md ("Layers").
//
//   operators/   pure logic, no IO
//   core/        the engine, config, actions, the wiring (runtime.ts, config-validate*.ts) and index.ts
//   integrations/, feeds/, monitors/   the extras: each talks to the outside world and reports through callbacks
//
// An extra never reaches into the engine, and the engine barely knows the extras. The lists below are the exceptions that exist TODAY:
// a new import across a layer fails until it is added here on purpose (with a reason in the PR), and an entry whose import
// is gone fails too, so the lists only shrink. Imports that are only types don't couple at runtime and are not counted.

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";

const SRC = import.meta.dir;
const EXTRAS = ["integrations", "feeds", "monitors"];

interface Edge {
  from: string; // "core/engine.ts" (relative to src/)
  to: string;
  type: boolean; // import type / export type
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return f.endsWith(".ts") && !f.endsWith(".test.ts") ? [p] : [];
  });
}
const rel = (p: string) => relative(SRC, p).replaceAll("\\", "/");
const layer = (p: string) => (p.includes("/") ? p.split("/")[0]! : "index");

const files = sourceFiles(SRC).map(rel);
const edges: Edge[] = files.flatMap((from) => {
  const text = readFileSync(join(SRC, from), "utf8");
  const out: Edge[] = [];
  for (const m of text.matchAll(/\b(?:import|export)(\s+type)?\s*(?:\{[^}]*\}|\*(?:\s+as\s+\w+)?|\w+)\s*from\s*"(\.[^"]+)"/g)) {
    const base = normalize(join(dirname(from), m[2]!)).replaceAll("\\", "/");
    const to = existsSync(join(SRC, `${base}.ts`)) ? `${base}.ts` : base;
    out.push({ from, to, type: !!m[1] });
  }
  return out;
});
const values = edges.filter((e) => !e.type);
const key = (e: { from: string; to: string }) => `${e.from} -> ${e.to}`;

/** Fails with the edges that are not allowed, and with the allowed ones that no longer exist. */
function check(what: string, found: string[], allowed: string[]) {
  const unknown = found.filter((k) => !allowed.includes(k));
  const stale = allowed.filter((k) => !found.includes(k));
  expect({ [`${what}: new, not in the list (move the shared code down a layer, or add it here with a reason)`]: unknown }).toEqual({
    [`${what}: new, not in the list (move the shared code down a layer, or add it here with a reason)`]: [],
  });
  expect({ [`${what}: in the list but gone (remove it)`]: stale }).toEqual({ [`${what}: in the list but gone (remove it)`]: [] });
}

// Core modules an extra may use: they are the shared vocabulary, never the engine.
const CORE_FOR_EXTRAS = ["core/config.ts", "core/config-types.ts", "core/events.ts", "core/log.ts", "core/metrics.ts", "core/template.ts"];

describe("layers", () => {
  test("the scan sees the code", () => {
    expect(files.length).toBeGreaterThan(60);
    expect(edges.length).toBeGreaterThan(300);
  });

  test("extras use the core's shared vocabulary only, never the engine, the actions or the runtime", () => {
    const found = edges
      .filter((e) => EXTRAS.includes(layer(e.from)) && layer(e.to) === "core" && !CORE_FOR_EXTRAS.includes(e.to))
      .map(key);
    check("extras -> core", found, ["integrations/owntracks.ts -> core/hooks.ts"]); // the OwnTracks HTTP endpoint reuses the webhook helpers
  });

  test("the extras don't depend on each other across layers (values)", () => {
    const found = values.filter((e) => EXTRAS.includes(layer(e.from)) && EXTRAS.includes(layer(e.to)) && layer(e.from) !== layer(e.to)).map(key);
    check("extra -> extra", found, [
      "integrations/owntracks.ts -> feeds/aircraft.ts", // distanceM()
      "monitors/appliance.ts -> integrations/modbus.ts", // polled power
      "monitors/appliance.ts -> integrations/mqtt.ts",
      "monitors/grid.ts -> integrations/modbus.ts",
      "monitors/presence.ts -> integrations/routers.ts", // routers are presence sources
      "monitors/presence.ts -> integrations/wol.ts", // reachability probes
    ]);
  });

  test("operators are pure: no IO, and no values from the extras beyond these", () => {
    const ops = files.filter((f) => layer(f) === "operators");
    for (const f of ops) {
      const text = readFileSync(join(SRC, f), "utf8");
      expect({ file: f, io: [...text.matchAll(/from "node:(\w+)"|\bfetch\(|\bsetTimeout\(|\bsetInterval\(/g)].map((m) => m[0]) }).toEqual({ file: f, io: [] });
    }
    const found = values.filter((e) => layer(e.from) === "operators" && (EXTRAS.includes(layer(e.to)) || (layer(e.to) === "core" && !["core/config.ts", "core/config-types.ts", "core/events.ts", "core/template.ts"].includes(e.to)))).map(key);
    check("operators -> outside", found, [
      "operators/conditions.ts -> feeds/calendar.ts", // expand() occurrences
      "operators/conditions.ts -> feeds/holidays.ts",
      "operators/match.ts -> feeds/warnings.ts", // severityRank()
    ]);
  });

  test("the engine and the actions know the extras only through a few pure helpers", () => {
    // runtime.ts and config-validate*.ts are the wiring: they may import anything. Everything else in core/ is listed here.
    const wiring = (f: string) => f === "core/runtime.ts" || /^core\/config-validate(-\w+)?\.ts$/.test(f);
    const found = values.filter((e) => layer(e.from) === "core" && EXTRAS.includes(layer(e.to)) && !wiring(e.from)).map(key);
    check("core -> extras", found, [
      "core/actions.ts -> integrations/hue.ts", // actions that call a device
      "core/actions.ts -> integrations/mail.ts",
      "core/actions.ts -> integrations/modbus.ts",
      "core/actions.ts -> integrations/wled.ts",
      "core/actions.ts -> integrations/wol.ts",
      "core/alerts.ts -> integrations/notify.ts",
      "core/engine-base.ts -> feeds/prices.ts",
      "core/engine-timed.ts -> feeds/calendar.ts",
      "core/engine-timed.ts -> feeds/holidays.ts",
      "core/engine-timed.ts -> feeds/prices.ts",
      "core/engine.ts -> feeds/aircraft.ts", // matching helpers that should move to operators/ over time
      "core/engine.ts -> feeds/rss.ts",
      "core/engine.ts -> integrations/callmonitor.ts",
      "core/engine.ts -> integrations/onvif.ts",
      "core/trace.ts -> integrations/callmonitor.ts",
      "core/updates.ts -> feeds/rss.ts",
    ]);
  });

  test("nothing imports index.ts, and the pure core modules don't import the wiring", () => {
    expect(edges.filter((e) => e.to === "index.ts").map(key)).toEqual([]);
    expect(edges.filter((e) => ["core/engine.ts", "core/actions.ts", "core/template.ts", "core/trace.ts"].includes(e.from) && ["core/runtime.ts", "core/simulate.ts", "core/mcp.ts"].includes(e.to)).map(key)).toEqual([]);
  });
});
