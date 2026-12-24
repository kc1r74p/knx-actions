// Builds src/core/config-keys.ts (the field names validate() accepts) from the Config type in
// src/core/config-types.ts, with the TypeScript compiler (dev dependency, never loaded at runtime).
// Run `bun run config-keys` after changing a config type; config-keys.test.ts fails when it is stale.

import { API, IndexKind, SignatureKind, TypeFlags, type Symbol as Sym, type Type, type TypeReference } from "typescript/async"; // not /sync: Bun on Linux lacks what its pipe needs
import type { InterfaceDeclaration, Node } from "typescript/ast";
import { isInterfaceDeclaration, isTypeAliasDeclaration, isUnionTypeNode } from "typescript/ast/is";
import type { KeyNode } from "../src/core/config-keys.ts";

const ROOT = `${import.meta.dir}/..`;
export const OUT = `${ROOT}/src/core/config-keys.ts`;

export async function buildSchema(): Promise<{ root: KeyNode; defs: Record<string, KeyNode> }> {
  const api = new API(); // the compiler runs as a child process
  try {
    return await readSchema(api);
  } finally {
    await api.close();
  }
}

async function readSchema(api: API): Promise<{ root: KeyNode; defs: Record<string, KeyNode> }> {
  const file = `${ROOT}/src/core/config-types.ts`.replaceAll("\\", "/");
  // the project of tsconfig.json that holds the file: its checker reads the types with the repo's strict settings
  const project = (await (await api.createSnapshot({ openFiles: [file] })).getDefaultProjectForFile(file))!;
  const { program, checker } = project;
  const src = (await program.getSourceFile(file))!;
  const configDecl = src.statements.find((s): s is InterfaceDeclaration => isInterfaceDeclaration(s) && s.name.text === "Config")!;
  const defs: Record<string, KeyNode> = {};
  const named = new Map<number, string>(); // type id -> def name (also stops recursion)
  const members = async (t: Type): Promise<readonly Type[]> => (t.isUnionType() ? await t.getTypes() : [t]);
  const isArray = async (t: Type) => (await checker.isArrayType(t)) || (await checker.isTupleType(t));
  const typeOf = async (p: Sym) => checker.getNonNullableType((await checker.getTypeOfSymbol(p))!);

  const isObject = (t: Type) => !!(t.flags & TypeFlags.Object) || !!(t.flags & TypeFlags.Intersection);
  /** String literal values of a type ("a" or "a" | "b"); empty if it is not only string literals. */
  const literals = async (t: Type): Promise<string[]> => {
    const parts = await members(t);
    return parts.every((p) => p.isStringLiteralType()) ? parts.map((p) => (p as Type & { value: string }).value) : [];
  };
  const tagValues = async (m: Type, name: string) => {
    const p = await checker.getPropertyOfType(m, name);
    return p ? literals(await typeOf(p)) : [];
  };

  /** The property every member has with its own string literal(s) (type, action), if any. */
  async function discriminant(types: readonly Type[]): Promise<string | undefined> {
    if (types.length < 2) return;
    for (const { name } of await checker.getPropertiesOfType(types[0]!)) {
      const values: string[][] = [];
      for (const m of types) values.push(await tagValues(m, name));
      if (values.every((v) => v.length) && new Set(values.flat()).size === values.flat().length) return name;
    }
  }

  /**
   * The tag values in the order the named union is written (`Action = | write | read | ...`): the compiler orders union
   * members its own way, and error messages list the values ("one of: ...").
   */
  async function written(t: Type, tag: string): Promise<string[]> {
    const decl = (await (await t.getAliasSymbol())?.declarations[0]?.resolve()) as Node | undefined;
    if (!decl || !isTypeAliasDeclaration(decl) || !isUnionTypeNode(decl.type)) return [];
    const out: string[] = [];
    for (const n of decl.type.types) for (const m of await members((await checker.getTypeAtLocation(n))!)) out.push(...(await tagValues(m, tag)));
    return out;
  }

  async function objectNode(t: Type): Promise<KeyNode> {
    const props = await checker.getPropertiesOfType(t);
    const index = await checker.getIndexInfoOfType(t, IndexKind.String);
    if (!props.length) return index ? { values: await node(index.valueType) } : null;
    const keys: Record<string, KeyNode> = {};
    for (const p of props) keys[p.name] = await node(await typeOf(p));
    return { keys };
  }

  const visiting = new Set<number>();
  const hasObject = async (t: Type) => (await members(t)).some(isObject);
  /** Interfaces and named unions (Action, Trigger) become DEFS entries: shorter output, and recursion stops. */
  async function defName(t: Type) {
    const sym = (await t.getAliasSymbol()) ?? (t.isUnionType() ? undefined : await t.getSymbol());
    if (!sym || sym.name.startsWith("__") || ["Record", "Omit", "Pick", "Partial", "Array"].includes(sym.name)) return;
    return (await hasObject(t)) ? sym.name : undefined;
  }

  async function object(t: Type): Promise<KeyNode> {
    if ((await checker.getSignaturesOfType(t, SignatureKind.Call)).length) return null;
    return objectNode(t);
  }

  async function node(t: Type): Promise<KeyNode> {
    if (t.flags & (TypeFlags.Any | TypeFlags.Unknown)) return null;
    const name = await defName(t);
    if (name) {
      let def = named.get(t.id);
      if (!def) {
        def = defs[name] === undefined ? name : `${name}_${Object.keys(defs).length}`;
        named.set(t.id, def);
        defs[def] = null; // placeholder while recursing
        defs[def] = await build(t);
      }
      return { ref: def };
    }
    if (await checker.isArrayType(t)) return build(t); // its element type stops recursion
    if (visiting.has(t.id)) return null; // anonymous object inside itself
    visiting.add(t.id);
    try {
      return await build(t);
    } finally {
      visiting.delete(t.id);
    }
  }

  async function build(t: Type): Promise<KeyNode> {
    if (await isArray(t)) {
      const el = await checker.getTypeArguments(t as TypeReference);
      return { items: el.length === 1 ? await node(el[0]!) : null }; // tuples: not checked
    }
    if (t.isUnionType() && !(t.flags & TypeFlags.Boolean)) {
      const parts = (await t.getTypes()).filter((m) => !(m.flags & (TypeFlags.Undefined | TypeFlags.Null)));
      if (parts.some((m) => m.flags & (TypeFlags.Any | TypeFlags.Unknown))) return null;
      const objects: Type[] = [];
      const arrays: Type[] = [];
      for (const m of parts) {
        if (await isArray(m)) arrays.push(m);
        else if (isObject(m)) objects.push(m);
      }
      const out: Exclude<KeyNode, null> = {};
      if (arrays.length === 1) Object.assign(out, await node(arrays[0]!));
      else if (arrays.length > 1) out.items = null;
      // a free-form mapping among the members (Record<string, ...>): any field goes
      for (const m of objects) if (!(await checker.getPropertiesOfType(m)).length && (await checker.getIndexInfoOfType(m, IndexKind.String))) return null;
      const tag = await discriminant(objects);
      if (tag) {
        out.tag = tag;
        out.variants = {};
        const order = await written(t, tag);
        const all: [string, Type][] = [];
        for (const m of objects) for (const v of await tagValues(m, tag)) all.push([v, m]);
        for (const [v, m] of all.sort(([a], [b]) => order.indexOf(a) - order.indexOf(b))) out.variants[v] = await node(m);
      } else if (objects.length === 1) Object.assign(out, await node(objects[0]!));
      else if (objects.length > 1) {
        // no tag: any member's field is allowed
        const keys: Record<string, KeyNode> = {};
        for (const m of objects) for (const p of await checker.getPropertiesOfType(m)) keys[p.name] ??= await node(await typeOf(p));
        out.keys = keys;
      }
      return Object.keys(out).length ? out : null;
    }
    if (isObject(t)) return object(t);
    return null; // string, number, boolean, literals
  }

  const root = await objectNode((await checker.getTypeAtLocation(configDecl.name))!);
  return { root, defs };
}

export function render(s: Awaited<ReturnType<typeof buildSchema>>) {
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
  await Bun.write(OUT, render(await buildSchema()));
  console.log(`wrote ${OUT}`);
}
