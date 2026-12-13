// Builds src/core/config-keys.ts (the field names validate() accepts) from the Config type in
// src/core/config-types.ts, with the TypeScript compiler (dev dependency, never loaded at runtime).
// Run `bun run config-keys` after changing a config type; config-keys.test.ts fails when it is stale.

import ts from "typescript";
import type { KeyNode } from "../src/core/config-keys.ts";

const ROOT = `${import.meta.dir}/..`;
export const OUT = `${ROOT}/src/core/config-keys.ts`;

export function buildSchema(): { root: KeyNode; defs: Record<string, KeyNode> } {
  const file = `${ROOT}/src/core/config-types.ts`.replaceAll("\\", "/");
  const program = ts.createProgram([file], { strict: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, allowImportingTsExtensions: true, noEmit: true });
  const checker = program.getTypeChecker();
  const src = program.getSourceFile(file)!;
  const configDecl = src.statements.find((s): s is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(s) && s.name.text === "Config")!;
  const defs: Record<string, KeyNode> = {};
  const named = new Map<ts.Type, string>(); // interface -> def name (also stops recursion)

  const isObject = (t: ts.Type) => !!(t.flags & ts.TypeFlags.Object) || !!(t.flags & ts.TypeFlags.Intersection);
  /** String literal values of a type ("a" or "a" | "b"); empty if it is not only string literals. */
  const literals = (t: ts.Type): string[] => {
    const parts = t.isUnion() ? t.types : [t];
    return parts.every((p) => p.isStringLiteral()) ? parts.map((p) => (p as ts.StringLiteralType).value) : [];
  };
  const tagValues = (m: ts.Type, name: string) => {
    const p = checker.getPropertyOfType(m, name);
    return p ? literals(checker.getNonNullableType(checker.getTypeOfSymbol(p))) : [];
  };

  /** The property every member has with its own string literal(s) (type, action), if any. */
  function discriminant(members: ts.Type[]): string | undefined {
    if (members.length < 2) return;
    return checker.getPropertiesOfType(members[0]!).map((p) => p.name).find((name) => {
      const values = members.map((m) => tagValues(m, name));
      const all = values.flat();
      return values.every((v) => v.length) && new Set(all).size === all.length;
    });
  }

  function objectNode(t: ts.Type): KeyNode {
    const props = checker.getPropertiesOfType(t);
    const index = checker.getIndexInfoOfType(t, ts.IndexKind.String);
    if (!props.length) return index ? { values: node(index.type) } : null;
    const keys: Record<string, KeyNode> = {};
    for (const p of props) keys[p.name] = node(checker.getNonNullableType(checker.getTypeOfSymbol(p)));
    return { keys };
  }

  const visiting = new Set<ts.Type>();
  const hasObject = (t: ts.Type) => (t.isUnion() ? t.types.some(isObject) : isObject(t));
  /** Interfaces and named unions (Action, Trigger) become DEFS entries: shorter output, and recursion stops. */
  function defName(t: ts.Type) {
    const sym = t.aliasSymbol ?? (t.isUnion() ? undefined : t.getSymbol());
    if (!sym || sym.name.startsWith("__") || ["Record", "Omit", "Pick", "Partial", "Array"].includes(sym.name)) return;
    return hasObject(t) ? sym.name : undefined;
  }

  function object(t: ts.Type): KeyNode {
    if (checker.getSignaturesOfType(t, ts.SignatureKind.Call).length) return null;
    return objectNode(t);
  }

  function node(t: ts.Type): KeyNode {
    if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return null;
    const name = defName(t);
    if (name) {
      let def = named.get(t);
      if (!def) {
        def = defs[name] === undefined ? name : `${name}_${Object.keys(defs).length}`;
        named.set(t, def);
        defs[def] = null; // placeholder while recursing
        defs[def] = build(t);
      }
      return { ref: def };
    }
    if (checker.isArrayType(t)) return build(t); // its element type stops recursion
    if (visiting.has(t)) return null; // anonymous object inside itself
    visiting.add(t);
    try {
      return build(t);
    } finally {
      visiting.delete(t);
    }
  }

  function build(t: ts.Type): KeyNode {
    if (checker.isArrayType(t) || checker.isTupleType(t)) {
      const el = checker.getTypeArguments(t as ts.TypeReference);
      return { items: el.length === 1 ? node(el[0]!) : null }; // tuples: not checked
    }
    if (t.isUnion() && !(t.flags & ts.TypeFlags.Boolean)) {
      const parts = t.types.filter((m) => !(m.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)));
      if (parts.some((m) => m.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))) return null;
      const objects = parts.filter((m) => isObject(m) && !checker.isArrayType(m) && !checker.isTupleType(m));
      const arrays = parts.filter((m) => checker.isArrayType(m) || checker.isTupleType(m));
      const out: Exclude<KeyNode, null> = {};
      if (arrays.length === 1) Object.assign(out, node(arrays[0]!));
      else if (arrays.length > 1) out.items = null;
      // a free-form mapping among the members (Record<string, ...>): any field goes
      if (objects.some((m) => !checker.getPropertiesOfType(m).length && checker.getIndexInfoOfType(m, ts.IndexKind.String))) return null;
      const tag = discriminant(objects);
      if (tag) {
        out.tag = tag;
        out.variants = {};
        for (const m of objects) for (const v of tagValues(m, tag)) out.variants[v] = node(m);
      } else if (objects.length === 1) Object.assign(out, node(objects[0]!));
      else if (objects.length > 1) {
        // no tag: any member's field is allowed
        const keys: Record<string, KeyNode> = {};
        for (const m of objects) for (const p of checker.getPropertiesOfType(m)) keys[p.name] ??= node(checker.getNonNullableType(checker.getTypeOfSymbol(p)));
        out.keys = keys;
      }
      return Object.keys(out).length ? out : null;
    }
    if (isObject(t)) return object(t);
    return null; // string, number, boolean, literals
  }

  const root = objectNode(checker.getTypeAtLocation(configDecl.name));
  return { root, defs };
}

export function render(s: ReturnType<typeof buildSchema>) {
  return `// Generated by scripts/gen-config-keys.ts from the types in config-types.ts: \`bun run config-keys\`. Do not edit.
// The field names validate() accepts; unknown ones are config errors (typos, fields of another trigger).

/** null: not checked (free-form, or a plain value). */
export type KeyNode = null | {
  keys?: Record<string, KeyNode>; // mapping with these fields
  values?: KeyNode; // mapping with free keys (group addresses, monitors, ...), each value like this
  items?: KeyNode; // list, each item like this
  tag?: string; // field that picks the variant (when.type, then.action)
  variants?: Record<string, KeyNode>;
  ref?: string; // see DEFS
};

export const ROOT: KeyNode = ${JSON.stringify(s.root)};

export const DEFS: Record<string, KeyNode> = ${JSON.stringify(s.defs, null, 1)};
`;
}

if (import.meta.main) {
  await Bun.write(OUT, render(buildSchema()));
  console.log(`wrote ${OUT}`);
}
