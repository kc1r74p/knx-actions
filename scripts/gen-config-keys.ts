// Builds src/core/config-keys.ts (the field names validate() accepts) from the Config type in
// src/core/config-types.ts, with the TypeScript compiler (dev dependency, never loaded at runtime).
// Run `bun run config-keys` after changing a config type; config-keys.test.ts fails when it is stale.

import { API, IndexKind, SignatureKind, TypeFlags, type Type, type TypeReference } from "typescript/sync";
import type { InterfaceDeclaration, Node } from "typescript/ast";
import { isInterfaceDeclaration, isTypeAliasDeclaration, isUnionTypeNode } from "typescript/ast/is";
import type { KeyNode } from "../src/core/config-keys.ts";

const ROOT = `${import.meta.dir}/..`;
export const OUT = `${ROOT}/src/core/config-keys.ts`;

export function buildSchema(): { root: KeyNode; defs: Record<string, KeyNode> } {
  const api = new API(); // the compiler runs as a child process
  try {
    return readSchema(api);
  } finally {
    api.close();
  }
}

function readSchema(api: API): { root: KeyNode; defs: Record<string, KeyNode> } {
  const file = `${ROOT}/src/core/config-types.ts`.replaceAll("\\", "/");
  // the project of tsconfig.json that holds the file: its checker reads the types with the repo's strict settings
  const project = api.createSnapshot({ openFiles: [file] }).getDefaultProjectForFile(file)!;
  const { program, checker } = project;
  const src = program.getSourceFile(file)!;
  const configDecl = src.statements.find((s): s is InterfaceDeclaration => isInterfaceDeclaration(s) && s.name.text === "Config")!;
  const defs: Record<string, KeyNode> = {};
  const named = new Map<number, string>(); // type id -> def name (also stops recursion)
  const members = (t: Type) => (t.isUnionType() ? t.getTypes() : [t]);

  const isObject = (t: Type) => !!(t.flags & TypeFlags.Object) || !!(t.flags & TypeFlags.Intersection);
  /** String literal values of a type ("a" or "a" | "b"); empty if it is not only string literals. */
  const literals = (t: Type): string[] => {
    const parts = members(t);
    return parts.every((p) => p.isStringLiteralType()) ? parts.map((p) => (p as Type & { value: string }).value) : [];
  };
  const tagValues = (m: Type, name: string) => {
    const p = checker.getPropertyOfType(m, name);
    return p ? literals(checker.getNonNullableType(checker.getTypeOfSymbol(p)!)) : [];
  };

  /** The property every member has with its own string literal(s) (type, action), if any. */
  function discriminant(types: readonly Type[]): string | undefined {
    if (types.length < 2) return;
    return checker.getPropertiesOfType(types[0]!).map((p) => p.name).find((name) => {
      const values = types.map((m) => tagValues(m, name));
      const all = values.flat();
      return values.every((v) => v.length) && new Set(all).size === all.length;
    });
  }

  /**
   * The tag values in the order the named union is written (`Action = | write | read | ...`): the compiler orders union
   * members its own way, and error messages list the values ("one of: ...").
   */
  function written(t: Type, tag: string): string[] {
    const decl = t.getAliasSymbol()?.declarations[0]?.resolve() as Node | undefined;
    if (!decl || !isTypeAliasDeclaration(decl) || !isUnionTypeNode(decl.type)) return [];
    return decl.type.types.flatMap((n) => members(checker.getTypeAtLocation(n)!).flatMap((m) => tagValues(m, tag)));
  }

  function objectNode(t: Type): KeyNode {
    const props = checker.getPropertiesOfType(t);
    const index = checker.getIndexInfoOfType(t, IndexKind.String);
    if (!props.length) return index ? { values: node(index.valueType) } : null;
    const keys: Record<string, KeyNode> = {};
    for (const p of props) keys[p.name] = node(checker.getNonNullableType(checker.getTypeOfSymbol(p)!));
    return { keys };
  }

  const visiting = new Set<number>();
  const hasObject = (t: Type) => members(t).some(isObject);
  /** Interfaces and named unions (Action, Trigger) become DEFS entries: shorter output, and recursion stops. */
  function defName(t: Type) {
    const sym = t.getAliasSymbol() ?? (t.isUnionType() ? undefined : t.getSymbol());
    if (!sym || sym.name.startsWith("__") || ["Record", "Omit", "Pick", "Partial", "Array"].includes(sym.name)) return;
    return hasObject(t) ? sym.name : undefined;
  }

  function object(t: Type): KeyNode {
    if (checker.getSignaturesOfType(t, SignatureKind.Call).length) return null;
    return objectNode(t);
  }

  function node(t: Type): KeyNode {
    if (t.flags & (TypeFlags.Any | TypeFlags.Unknown)) return null;
    const name = defName(t);
    if (name) {
      let def = named.get(t.id);
      if (!def) {
        def = defs[name] === undefined ? name : `${name}_${Object.keys(defs).length}`;
        named.set(t.id, def);
        defs[def] = null; // placeholder while recursing
        defs[def] = build(t);
      }
      return { ref: def };
    }
    if (checker.isArrayType(t)) return build(t); // its element type stops recursion
    if (visiting.has(t.id)) return null; // anonymous object inside itself
    visiting.add(t.id);
    try {
      return build(t);
    } finally {
      visiting.delete(t.id);
    }
  }

  function build(t: Type): KeyNode {
    if (checker.isArrayType(t) || checker.isTupleType(t)) {
      const el = checker.getTypeArguments(t as TypeReference);
      return { items: el.length === 1 ? node(el[0]!) : null }; // tuples: not checked
    }
    if (t.isUnionType() && !(t.flags & TypeFlags.Boolean)) {
      const parts = t.getTypes().filter((m) => !(m.flags & (TypeFlags.Undefined | TypeFlags.Null)));
      if (parts.some((m) => m.flags & (TypeFlags.Any | TypeFlags.Unknown))) return null;
      const objects = parts.filter((m) => isObject(m) && !checker.isArrayType(m) && !checker.isTupleType(m));
      const arrays = parts.filter((m) => checker.isArrayType(m) || checker.isTupleType(m));
      const out: Exclude<KeyNode, null> = {};
      if (arrays.length === 1) Object.assign(out, node(arrays[0]!));
      else if (arrays.length > 1) out.items = null;
      // a free-form mapping among the members (Record<string, ...>): any field goes
      if (objects.some((m) => !checker.getPropertiesOfType(m).length && checker.getIndexInfoOfType(m, IndexKind.String))) return null;
      const tag = discriminant(objects);
      if (tag) {
        out.tag = tag;
        const order = written(t, tag);
        const all = objects.flatMap((m) => tagValues(m, tag).map((v) => [v, m] as const));
        out.variants = {};
        for (const [v, m] of all.sort(([a], [b]) => order.indexOf(a) - order.indexOf(b))) out.variants[v] = node(m);
      } else if (objects.length === 1) Object.assign(out, node(objects[0]!));
      else if (objects.length > 1) {
        // no tag: any member's field is allowed
        const keys: Record<string, KeyNode> = {};
        for (const m of objects) for (const p of checker.getPropertiesOfType(m)) keys[p.name] ??= node(checker.getNonNullableType(checker.getTypeOfSymbol(p)!));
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
