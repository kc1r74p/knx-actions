// A small, safe formula evaluator for `derived` values: numbers, names, + - * / % ^ ( ) and a few functions. A hand-written
// parser, no eval and no Function: the config can only compute, never run code. Pure.

export type Node =
  | { t: "num"; v: number }
  | { t: "var"; name: string }
  | { t: "neg"; a: Node }
  | { t: "bin"; op: "+" | "-" | "*" | "/" | "%" | "^"; a: Node; b: Node }
  | { t: "call"; fn: string; args: Node[] };

/** name -> [fewest, most] arguments; most = Infinity for lists. */
export const FUNCTIONS: Record<string, [number, number]> = {
  min: [1, Infinity],
  max: [1, Infinity],
  avg: [1, Infinity],
  sum: [1, Infinity],
  abs: [1, 1],
  sqrt: [1, 1],
  floor: [1, 1],
  ceil: [1, 1],
  round: [1, 2], // round(x) or round(x, digits)
  pow: [2, 2],
  clamp: [3, 3], // clamp(x, lo, hi)
};

const MAX_LENGTH = 300;
const MAX_DEPTH = 40;

export function parseExpr(text: string): Node {
  if (typeof text !== "string" || !text.trim()) throw new Error("the formula is empty");
  if (text.length > MAX_LENGTH) throw new Error(`the formula is longer than ${MAX_LENGTH} characters`);
  const toks: string[] = [];
  const re = /\s*(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+|[A-Za-z_][A-Za-z0-9_]*|[-+*/%^(),])/y;
  let at = 0;
  while (at < text.length) {
    if (/^\s*$/.test(text.slice(at))) break;
    re.lastIndex = at;
    const m = re.exec(text);
    if (!m) throw new Error(`unexpected "${text.slice(at).trim()[0]}" at position ${at + (text.slice(at).length - text.slice(at).trimStart().length) + 1}`);
    toks.push(m[1]!);
    at = re.lastIndex;
  }
  let i = 0;
  const peek = () => toks[i];
  const take = (want?: string) => {
    const t = toks[i++];
    if (want !== undefined && t !== want) throw new Error(`expected "${want}"${t === undefined ? " at the end of the formula" : ` but found "${t}"`}`);
    return t;
  };
  const expr = (depth: number): Node => {
    if (depth > MAX_DEPTH) throw new Error("the formula is nested too deeply");
    let a = term(depth);
    while (peek() === "+" || peek() === "-") a = { t: "bin", op: take() as "+" | "-", a, b: term(depth) };
    return a;
  };
  const term = (depth: number): Node => {
    let a = unary(depth);
    while (peek() === "*" || peek() === "/" || peek() === "%") a = { t: "bin", op: take() as "*" | "/" | "%", a, b: unary(depth) };
    return a;
  };
  // unary minus binds looser than ^, like in maths: -2 ^ 2 = -4; the exponent may have its own sign: 2 ^ -1
  const power = (depth: number): Node => {
    const a = primary(depth);
    if (peek() === "^") {
      take();
      return { t: "bin", op: "^", a, b: unary(depth) }; // right to left: 2^3^2 = 2^9
    }
    return a;
  };
  const unary = (depth: number): Node => {
    if (peek() === "-") {
      take();
      return { t: "neg", a: unary(depth) };
    }
    if (peek() === "+") {
      take();
      return unary(depth);
    }
    return power(depth);
  };
  const primary = (depth: number): Node => {
    const t = take();
    if (t === undefined) throw new Error("the formula ends too early");
    if (t === "(") {
      const e = expr(depth + 1);
      take(")");
      return e;
    }
    if (/^[\d.]/.test(t)) {
      const v = Number(t);
      if (!Number.isFinite(v)) throw new Error(`"${t}" is not a number`);
      return { t: "num", v };
    }
    if (/^[A-Za-z_]/.test(t)) {
      if (peek() !== "(") return { t: "var", name: t };
      take("(");
      const args: Node[] = [];
      if (peek() !== ")") {
        args.push(expr(depth + 1));
        while (peek() === ",") {
          take();
          args.push(expr(depth + 1));
        }
      }
      take(")");
      const spec = FUNCTIONS[t];
      if (!spec) throw new Error(`unknown function ${t}() (${Object.keys(FUNCTIONS).join(", ")})`);
      if (args.length < spec[0] || args.length > spec[1]) throw new Error(`${t}() takes ${spec[0] === spec[1] ? spec[0] : spec[1] === Infinity ? `at least ${spec[0]}` : `${spec[0]} to ${spec[1]}`} argument(s), got ${args.length}`);
      return { t: "call", fn: t, args };
    }
    throw new Error(`unexpected "${t}"`);
  };
  const tree = expr(0);
  if (i < toks.length) throw new Error(`unexpected "${toks[i]}"`);
  return tree;
}

/** The names a formula uses. */
export function exprNames(n: Node, out = new Set<string>()): Set<string> {
  if (n.t === "var") out.add(n.name);
  else if (n.t === "neg") exprNames(n.a, out);
  else if (n.t === "bin") (exprNames(n.a, out), exprNames(n.b, out));
  else if (n.t === "call") for (const a of n.args) exprNames(a, out);
  return out;
}

/** The value of a formula, or undefined when a name has no value, or the result isn't a finite number (x / 0, sqrt(-1)). */
export function evalExpr(n: Node, vars: Record<string, number | undefined>): number | undefined {
  const go = (n: Node): number | undefined => {
    switch (n.t) {
      case "num":
        return n.v;
      case "var":
        return vars[n.name];
      case "neg": {
        const a = go(n.a);
        return a === undefined ? undefined : -a;
      }
      case "bin": {
        const a = go(n.a);
        const b = go(n.b);
        if (a === undefined || b === undefined) return undefined;
        switch (n.op) {
          case "+":
            return a + b;
          case "-":
            return a - b;
          case "*":
            return a * b;
          case "/":
            return b === 0 ? undefined : a / b;
          case "%":
            return b === 0 ? undefined : a % b;
          case "^":
            return a ** b;
        }
        return undefined;
      }
      case "call": {
        const args = n.args.map(go);
        if (args.some((x) => x === undefined)) return undefined;
        const v = args as number[];
        switch (n.fn) {
          case "min":
            return Math.min(...v);
          case "max":
            return Math.max(...v);
          case "avg":
            return v.reduce((s, x) => s + x, 0) / v.length;
          case "sum":
            return v.reduce((s, x) => s + x, 0);
          case "abs":
            return Math.abs(v[0]!);
          case "sqrt":
            return Math.sqrt(v[0]!);
          case "floor":
            return Math.floor(v[0]!);
          case "ceil":
            return Math.ceil(v[0]!);
          case "round": {
            const f = 10 ** (v[1] ?? 0);
            return Math.round(v[0]! * f) / f;
          }
          case "pow":
            return v[0]! ** v[1]!;
          case "clamp":
            return Math.min(Math.max(v[0]!, v[1]!), v[2]!);
        }
        return undefined;
      }
    }
  };
  const r = go(n);
  return r !== undefined && Number.isFinite(r) ? r : undefined;
}
