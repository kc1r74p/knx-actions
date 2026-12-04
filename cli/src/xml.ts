// Minimal XML reader for ETS project files: elements, attributes, entities. No text nodes, no namespaces
// (prefixes are kept in the tag name). Enough for 0.xml / project.xml, which carry everything in attributes.

export interface XmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (e[0] === "#") return String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENTITIES[e] ?? m;
  });
}

const ATTR = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;

export function parseXml(text: string): XmlNode {
  const root: XmlNode = { tag: "#document", attrs: {}, children: [] };
  const stack: XmlNode[] = [root];
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; // BOM
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    if (lt < 0) break;
    if (text.startsWith("<!--", lt)) {
      i = end(text, "-->", lt) + 3;
    } else if (text.startsWith("<![CDATA[", lt)) {
      i = end(text, "]]>", lt) + 3;
    } else if (text.startsWith("<?", lt)) {
      i = end(text, "?>", lt) + 2;
    } else if (text.startsWith("<!", lt)) {
      i = end(text, ">", lt) + 1; // DOCTYPE (no internal subsets in ETS files)
    } else if (text[lt + 1] === "/") {
      const gt = end(text, ">", lt);
      const tag = text.slice(lt + 2, gt).trim();
      const open = stack.pop();
      if (!open || open.tag !== tag) throw new Error(`XML: unexpected </${tag}> at offset ${lt}`);
      i = gt + 1;
    } else {
      const gt = tagEnd(text, lt);
      let body = text.slice(lt + 1, gt);
      const selfClosing = body.endsWith("/");
      if (selfClosing) body = body.slice(0, -1);
      const m = /^[^\s/>]+/.exec(body);
      if (!m) throw new Error(`XML: bad tag at offset ${lt}`);
      const node: XmlNode = { tag: m[0], attrs: {}, children: [] };
      for (const a of body.slice(m[0].length).matchAll(ATTR)) node.attrs[a[1]!] = decodeEntities(a[3] ?? a[4] ?? "");
      stack[stack.length - 1]!.children.push(node);
      if (!selfClosing) stack.push(node);
      i = gt + 1;
    }
  }
  if (stack.length > 1) throw new Error(`XML: <${stack[stack.length - 1]!.tag}> not closed`);
  return root;
}

function end(text: string, token: string, from: number): number {
  const at = text.indexOf(token, from);
  if (at < 0) throw new Error(`XML: missing "${token}" after offset ${from}`);
  return at;
}

/** Index of the ">" closing a start tag, skipping ">" inside quoted attribute values. */
function tagEnd(text: string, from: number): number {
  let quote = "";
  for (let i = from + 1; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ">") return i;
  }
  throw new Error(`XML: unterminated tag at offset ${from}`);
}

/**
 * Attributes of every start tag named `tag`, without building a tree. For the big manufacturer
 * application files (several MB) where only a few element types matter.
 */
export function* scanTags(text: string, tag: string): Generator<Record<string, string>> {
  const re = new RegExp(`<${tag}\\s([^>]*)>`, "g");
  for (const m of text.matchAll(re)) {
    const attrs: Record<string, string> = {};
    for (const a of m[1]!.matchAll(ATTR)) attrs[a[1]!] = decodeEntities(a[3] ?? a[4] ?? "");
    yield attrs;
  }
}

/** Depth-first search for elements with this tag. */
export function findAll(node: XmlNode, tag: string, out: XmlNode[] = []): XmlNode[] {
  for (const c of node.children) {
    if (c.tag === tag) out.push(c);
    findAll(c, tag, out);
  }
  return out;
}

export function find(node: XmlNode, tag: string): XmlNode | undefined {
  for (const c of node.children) {
    if (c.tag === tag) return c;
    const hit = find(c, tag);
    if (hit) return hit;
  }
  return undefined;
}
