import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkConfig } from "./check";
import { applyIncludes, loadConfig, parseConfig, readRaw } from "./config";

const root = mkdtempSync(join(tmpdir(), "knx-include-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
/** A config folder: path -> content. Returns the path of config.yaml. */
function folder(files: Record<string, string>): string {
  const dir = join(root, `c${++n}`);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return join(dir, "config.yaml");
}
const main = (extra = "") => `knxInterfaces: [{ name: house, host: 10.0.0.2 }]\n${extra}`;
const rule = (name: string, ga = "Button") => `  - name: ${name}\n    when: { type: telegram, ga: ${ga}, value: true }\n    then: [{ action: log, message: ${name} }]\n`;

describe("include", () => {
  test("rules of the included files come after the main file's, in file name order", async () => {
    const p = folder({
      "config.yaml": main("include: [rules/*.yaml]\ngroupAddresses:\n  1/1/1: { name: Button, dpt: \"1.001\" }\nrules:\n" + rule("main")),
      "rules/20-b.yaml": "rules:\n" + rule("b"),
      "rules/10-a.yaml": "rules:\n" + rule("a1") + rule("a2"),
      "rules/readme.txt": "not a rule file",
    });
    const cfg = await loadConfig(p);
    expect(cfg.rules.map((r) => r.name)).toEqual(["main", "a1", "a2", "b"]);
    expect(cfg.include).toEqual(["rules/*.yaml"]);
  });

  test("groupAddresses, groups, entities, variables and appliances merge by key; names and groups work across files", async () => {
    const p = folder({
      "config.yaml": main("include: [addresses.yaml, groups.yaml, rules/lights.yaml]\n"),
      "addresses.yaml": 'groupAddresses:\n  1/1/1: { name: Button, dpt: "1.001" }\n  1/1/2: { name: Kitchen light, dpt: "1.001" }\n  1/4/2: { name: Living room light, dpt: "1.001" }\nvariables:\n  mode: { values: [home, away], default: home }\n',
      "groups.yaml": "groups:\n  all-lights: [Kitchen light, Living room light]\n",
      "rules/lights.yaml": "rules:\n  - name: off\n    when: { type: telegram, ga: Button, value: true }\n    then: [{ action: write, group: all-lights, value: false }]\n",
    });
    const cfg = await loadConfig(p);
    expect(Object.keys(cfg.groupAddresses!)).toEqual(["1/1/1", "1/1/2", "1/4/2"]);
    expect(cfg.variables!.mode).toBeDefined();
    expect((cfg.rules[0]!.when as { ga: string }).ga).toBe("1/1/1");
    expect(cfg.rules[0]!.then.map((a) => (a as { ga: string }).ga)).toEqual(["1/1/2", "1/4/2"]);
  });

  test("a section can be in the main file and an included file, as long as the keys differ", async () => {
    const p = folder({
      "config.yaml": main('include: [more.yaml]\ngroupAddresses:\n  1/1/1: { name: Button, dpt: "1.001" }\nrules:\n' + rule("m")),
      "more.yaml": 'groupAddresses:\n  1/1/2: { name: Lamp, dpt: "1.001" }\nrules:\n' + rule("x", "Lamp"),
    });
    const cfg = await loadConfig(p);
    expect(Object.keys(cfg.groupAddresses!)).toEqual(["1/1/1", "1/1/2"]);
    expect(cfg.rules).toHaveLength(2);
  });

  test("${VAR} in an included file is substituted like in the main file", async () => {
    process.env.KNX_INC_TEST = "https://example.org/hook";
    const p = folder({
      "config.yaml": main("include: [r.yaml]\ngroupAddresses:\n  1/1/1: { name: Button, dpt: \"1.001\" }\n"),
      "r.yaml": 'rules:\n  - name: hook\n    when: { type: telegram, ga: Button }\n    then: [{ action: webhook, url: "${KNX_INC_TEST}" }]\n',
    });
    expect(((await loadConfig(p)).rules[0]!.then[0] as { url: string }).url).toBe("https://example.org/hook");
  });

  test("errors name the file: defined twice, a section that belongs in the main file, include in an include, bad rules", () => {
    const dup = folder({ "config.yaml": main("include: [a.yaml, b.yaml]\n"), "a.yaml": 'groupAddresses:\n  1/1/1: { name: A, dpt: "1.001" }\n', "b.yaml": 'groupAddresses:\n  1/1/1: { name: B, dpt: "1.001" }\n' });
    expect(() => applyIncludes(parseConfig(main("include: [a.yaml, b.yaml]\n")), dup)).toThrow(/groupAddresses\.1\/1\/1 is defined in .*a\.yaml and in .*b\.yaml/);
    const inMain = folder({ "config.yaml": main('include: [a.yaml]\ngroupAddresses:\n  1/1/1: { name: M, dpt: "1.001" }\n'), "a.yaml": 'groupAddresses:\n  1/1/1: { name: A, dpt: "1.001" }\n' });
    expect(() => applyIncludes(parseConfig(main('include: [a.yaml]\ngroupAddresses:\n  1/1/1: { name: M, dpt: "1.001" }\n')), inMain)).toThrow(/is defined in .*config\.yaml and in .*a\.yaml/);
    const other = folder({ "config.yaml": "x", "a.yaml": "mqtt: { url: mqtt://b }\n" });
    expect(() => applyIncludes(parseConfig(main("include: [a.yaml]\n")), other)).toThrow(/a\.yaml: "mqtt" can't be in an included file \(only rules, groupAddresses, groups, entities, variables, appliances/);
    const nested = folder({ "config.yaml": "x", "a.yaml": "include: [b.yaml]\n" });
    expect(() => applyIncludes(parseConfig(main("include: [a.yaml]\n")), nested)).toThrow(/"include" can't be in an included file/);
    const bad = folder({ "config.yaml": "x", "a.yaml": "rules: nope\n" });
    expect(() => applyIncludes(parseConfig(main("include: [a.yaml]\n")), bad)).toThrow(/a\.yaml: rules must be a list/);
    const broken = folder({ "config.yaml": "x", "a.yaml": "rules: [\n" });
    expect(() => applyIncludes(parseConfig(main("include: [a.yaml]\n")), broken)).toThrow(/cannot parse .*a\.yaml/);
  });

  test("a missing file is an error, a pattern that matches nothing is not, the main file never includes itself", async () => {
    const p = folder({ "config.yaml": "x" });
    expect(() => applyIncludes(parseConfig(main("include: [nope.yaml]\n")), p)).toThrow(/include "nope\.yaml": file not found/);
    expect(applyIncludes(parseConfig(main("include: [rules/*.yaml]\n")), p).files).toEqual([p]);
    expect(applyIncludes(parseConfig(main("include: ['*.yaml']\n")), p).files).toEqual([p]); // config.yaml itself is skipped
    expect(() => applyIncludes(parseConfig(main("include: []\n")), p)).toThrow(/include must be a list/);
    expect(() => applyIncludes(parseConfig(main("include: nope\n")), p)).toThrow(/include must be a list/);
  });

  test("readRaw: the main file as is, or the merged config as JSON that changes with any included file", async () => {
    const plain = folder({ "config.yaml": main("rules: []\n") });
    expect((await readRaw(plain)).text).toBe(main("rules: []\n"));
    const p = folder({ "config.yaml": main("include: [r.yaml]\n"), "r.yaml": "rules:\n" + rule("one") });
    const a = await readRaw(p);
    expect(a.files).toHaveLength(2);
    expect(JSON.parse(a.text).rules.map((r: { name: string }) => r.name)).toEqual(["one"]);
    writeFileSync(join(p, "..", "r.yaml"), "rules:\n" + rule("one") + rule("two"));
    const b = await readRaw(p);
    expect(b.text).not.toBe(a.text);
    expect(JSON.parse(b.text).rules).toHaveLength(2);
    writeFileSync(join(p, "..", "r.yaml"), "# a comment only\nrules:\n" + rule("one") + rule("two"));
    expect((await readRaw(p)).text).toBe(b.text); // touched, not changed
  });

  test("bun run check: the included files are read and listed, and a problem in one is reported", () => {
    const p = folder({ "config.yaml": "x", "r.yaml": "rules:\n" + rule("one", "Nothing") });
    const text = main("include: [r.yaml]\ngroupAddresses:\n  1/1/1: { name: Button, dpt: \"1.001\" }\n");
    const r = checkConfig(text, p, {});
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toMatch(/rule "one": when\.ga: "Nothing" is not a group address/);
    expect(r.summary!.at(-1)).toBe("included: 1 file(s): r.yaml");
    writeFileSync(join(p, "..", "r.yaml"), "rules:\n" + rule("one"));
    expect(checkConfig(text, p, {}).ok).toBe(true);
  });
});
