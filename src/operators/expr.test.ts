import { describe, expect, test } from "bun:test";
import { evalExpr, exprNames, parseExpr } from "./expr";

const ev = (s: string, vars: Record<string, number | undefined> = {}) => evalExpr(parseExpr(s), vars);

describe("expr", () => {
  test("arithmetic, precedence, unary minus, right-associative power", () => {
    expect(ev("1 + 2 * 3")).toBe(7);
    expect(ev("(1 + 2) * 3")).toBe(9);
    expect(ev("10 - 4 - 3")).toBe(3);
    expect(ev("2 ^ 3 ^ 2")).toBe(512);
    expect(ev("-2 ^ 2")).toBe(-4);
    expect(ev("- -3")).toBe(3);
    expect(ev("7 % 4")).toBe(3);
    expect(ev("1.5e2 + .5")).toBe(150.5);
  });
  test("names and functions", () => {
    const v = { import: 800, export: 300, t: 21.4 };
    expect(ev("import - export", v)).toBe(500);
    expect(ev("round(t * 1.8 + 32, 1)", v)).toBe(70.5);
    expect(ev("max(import, export, 1000)", v)).toBe(1000);
    expect(ev("avg(import, export)", v)).toBe(550);
    expect(ev("clamp(import / 10, 0, 50)", v)).toBe(50);
    expect(ev("abs(export - import) + sqrt(16) + floor(1.9) + ceil(1.1) + pow(2, 3) + sum(1, 2)", v)).toBe(500 + 4 + 1 + 2 + 8 + 3);
    expect([...exprNames(parseExpr("import - max(export, 1) * pi"))].sort()).toEqual(["export", "import", "pi"]);
  });
  test("unknown inputs and impossible results give undefined", () => {
    expect(ev("a + 1", { a: undefined })).toBeUndefined();
    expect(ev("a + 1")).toBeUndefined();
    expect(ev("1 / a", { a: 0 })).toBeUndefined();
    expect(ev("sqrt(a)", { a: -1 })).toBeUndefined();
    expect(ev("10 ^ 1000")).toBeUndefined();
  });
  test("errors say what is wrong", () => {
    expect(() => parseExpr("")).toThrow(/empty/);
    expect(() => parseExpr("1 +")).toThrow(/ends too early/);
    expect(() => parseExpr("(1 + 2")).toThrow(/expected "\)"/);
    expect(() => parseExpr("1 2")).toThrow(/unexpected "2"/);
    expect(() => parseExpr("1 $ 2")).toThrow(/unexpected "\$" at position 3/);
    expect(() => parseExpr("foo(1)")).toThrow(/unknown function foo\(\)/);
    expect(() => parseExpr("pow(1)")).toThrow(/pow\(\) takes 2 argument/);
    expect(() => parseExpr("max()")).toThrow(/takes at least 1/);
    expect(() => parseExpr("x".repeat(301))).toThrow(/longer than/);
    expect(() => parseExpr("(".repeat(50) + "1" + ")".repeat(50))).toThrow(/nested too deeply/);
  });
  test("it can't run code", () => {
    for (const s of ["process.exit(1)", "constructor", "__proto__", "this", "a.b", "a['b']", "`x`", "1; 2"]) {
      let r: number | undefined | "error";
      try {
        r = evalExpr(parseExpr(s), {});
      } catch {
        r = "error";
      }
      expect(r === "error" || r === undefined).toBe(true);
    }
    // a name that is on Object.prototype is just an unknown name
    expect(ev("constructor", {})).toBeUndefined();
  });
});
