// Static checks of a valid config for the classic automation mistakes: rules that fight each other, ping-pong loops,
// copies, and definitions nothing uses. validate() says what is wrong; this says what is probably not what you meant.
// Findings are advice (never an error): `bun run check` prints them, the MCP tool `lint` returns them.

import type { Action, Config, Rule } from "./config";

export interface LintFinding {
  level: "warn" | "info";
  code: "duplicate" | "conflict" | "loop" | "unused-ga" | "disabled";
  rule?: string;
  message: string;
}

const j = (v: unknown) => JSON.stringify(v ?? null);
const isPlaceholder = (v: unknown) => typeof v === "string" && /\{\{.+\}\}/.test(v);

/** The write actions of a rule's own list (not nested ones: a repeat runs the same writes again). */
function writes(actions: Action[]): { ga: string; interface?: string; value: unknown }[] {
  return actions.flatMap((a) => (a.action === "write" && typeof a.ga === "string" ? [{ ga: a.ga, interface: a.interface, value: a.value }] : []));
}

/** Group addresses a rule starts on (telegram trigger), or none. */
function triggerGas(r: Rule): string[] {
  const w = r.when;
  return w.type === "telegram" ? [...(w.ga ? [w.ga] : []), ...(w.gas ?? [])] : [];
}

export function lintConfig(cfg: Config): LintFinding[] {
  const out: LintFinding[] = [];
  const rules = (cfg.rules ?? []).filter((r) => r.enabled !== false);

  // copies, and rules with the same start that write different things to one address
  for (let i = 0; i < rules.length; i++)
    for (let k = i + 1; k < rules.length; k++) {
      const a = rules[i]!;
      const b = rules[k]!;
      if (j(a.when) !== j(b.when) || j(a.if) !== j(b.if)) continue;
      if (j(a.then) === j(b.then)) {
        out.push({ level: "warn", code: "duplicate", rule: a.name, message: `"${a.name}" and "${b.name}" are identical (same trigger, conditions and actions): everything runs twice` });
        continue;
      }
      const wb = writes(b.then);
      for (const x of writes(a.then)) {
        const y = wb.find((w) => w.ga === x.ga && (w.interface ?? "") === (x.interface ?? ""));
        if (y && !isPlaceholder(x.value) && !isPlaceholder(y.value) && j(x.value) !== j(y.value))
          out.push({ level: "warn", code: "conflict", rule: a.name, message: `"${a.name}" and "${b.name}" start on the same event and write ${x.ga} differently (${j(x.value)} vs ${j(y.value)}): the last one wins` });
      }
    }

  // ping-pong: A writes what B listens to and B writes what A listens to, nothing slows them down
  const loose = (r: Rule) => !r.cooldown && (r.when as { value?: unknown }).value === undefined;
  for (let i = 0; i < rules.length; i++)
    for (let k = i + 1; k < rules.length; k++) {
      const a = rules[i]!;
      const b = rules[k]!;
      if (!loose(a) || !loose(b)) continue;
      const ab = writes(a.then).find((w) => triggerGas(b).includes(w.ga));
      const ba = writes(b.then).find((w) => triggerGas(a).includes(w.ga));
      if (ab && ba && a.when.type === "telegram" && b.when.type === "telegram")
        out.push({ level: "warn", code: "loop", rule: a.name, message: `"${a.name}" writes ${ab.ga} which starts "${b.name}", which writes ${ba.ga} which starts "${a.name}": if the writes reach each other (a second interface, MQTT) they ping-pong. Add a cooldown or a value filter` });
    }
  if ((cfg.knxInterfaces ?? []).length > 1)
    for (const r of rules) {
      if (!loose(r)) continue;
      const self = writes(r.then).find((w) => triggerGas(r).includes(w.ga));
      if (self) out.push({ level: "warn", code: "loop", rule: r.name, message: `"${r.name}" writes ${self.ga}, the address it starts on: with more than one interface the write comes back as a new telegram. Add a cooldown, a value filter or the interface` });
    }

  // definitions nothing refers to (names are already resolved to addresses, so one text search finds every use)
  const { groupAddresses, ...rest } = cfg;
  const used = JSON.stringify(rest);
  const unused = Object.keys(groupAddresses ?? {}).filter((ga) => !used.includes(`"${ga}"`));
  if (unused.length)
    out.push({ level: "info", code: "unused-ga", message: `${unused.length} group address(es) in groupAddresses that no rule or section uses: ${unused.slice(0, 15).join(", ")}${unused.length > 15 ? ", ..." : ""} (fine as documentation)` });

  const off = (cfg.rules ?? []).filter((r) => r.enabled === false).map((r) => r.name);
  if (off.length) out.push({ level: "info", code: "disabled", message: `${off.length} disabled rule(s): ${off.join(", ")}` });
  return out;
}
