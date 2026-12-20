import { describe, expect, test } from "bun:test";
import { checkDraft, handleMcp, redact, type McpDeps } from "./mcp";
import { RuleEngine } from "./engine";
import { parseConfig, validate, type Config } from "./config";
import type { ActionContext } from "./actions";

const TOKEN = "0123456789abcdef0123";
const RAW = `
mcp: { token: "\${MCP_TOKEN}" }
knxInterfaces: [{ name: house, host: 10.0.0.2 }]
groupAddresses:
  1/1/1: { name: Hallway button, dpt: "1.001" }
  1/1/2: { name: Hallway light, dpt: "1.001" }
  2/1/1: { name: Kitchen temperature, dpt: "9.001" }
rules:
  - name: hall
    cooldown: 1h
    when: { type: telegram, ga: 1/1/1, value: true }
    then:
      - { action: write, ga: 1/1/2, value: true }
      - { action: webhook, url: "https://x.example/hook", headers: { authorization: "Bearer inline-secret" } }
  - name: hook
    when: { type: telegram, ga: 1/1/1, value: false }
    then: [{ action: webhook, url: "https://x.example/\${HOOK_ID}" }]
`;

function setup() {
  process.env.MCP_TOKEN = TOKEN;
  process.env.HOOK_ID = "hook-secret-42";
  const cfg = validate({ ...parseConfig(RAW), mcp: { token: TOKEN } } as Config);
  cfg.rules[1]!.then = [{ action: "webhook", url: "https://x.example/hook-secret-42" }]; // as substituteEnv would
  const sent: string[] = [];
  const values: Record<string, unknown> = { "1/1/2": false };
  const ctx: ActionContext = {
    defaultInterface: "house",
    write: async (_i, ga, v) => void sent.push(`write ${ga} ${v}`),
    read: async (_i, ga) => void sent.push(`read ${ga}`),
    waitFor: async () => null,
    publish: async (t) => void sent.push(`mqtt ${t}`),
    state: (_i, ga) => values[ga],
  };
  const engine = new RuleEngine(cfg.rules, ctx);
  const deps: McpDeps = {
    version: "test",
    config: () => cfg,
    rawConfig: () => RAW,
    engine: () => engine,
    status: () => ({ ok: true }),
    interfaces: () => ["house"],
    stateAt: (_i, ga) => (ga in values ? { value: values[ga], at: Date.now() - 5000 } : undefined),
    simulateDeps: () => ({ defaultInterface: "house", waitMs: 200 }),
  };
  return { cfg, engine, deps, sent };
}

const post = (body: unknown, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) =>
  new Request("http://localhost:8080/mcp", { method: "POST", headers: { "content-type": "application/json", host: "localhost:8080", ...headers }, body: JSON.stringify(body) });
let nextId = 1;
async function call(deps: McpDeps, name: string, args: object = {}) {
  const res = await handleMcp(post({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }), deps);
  const j = (await res.json()) as any;
  const text = j.result.content[0].text;
  return { isError: !!j.result.isError, text, data: j.result.isError ? undefined : JSON.parse(text) };
}

describe("mcp transport", () => {
  test("off without a token: 404", async () => {
    const { deps, cfg } = setup();
    delete cfg.mcp;
    expect((await handleMcp(post({}), deps)).status).toBe(404);
  });

  test("bearer token required, foreign Origin refused, GET has no stream", async () => {
    const { deps } = setup();
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } };
    expect((await handleMcp(post(init, {}), deps)).status).toBe(401);
    expect((await handleMcp(post(init, { authorization: "Bearer wrong" }), deps)).status).toBe(401);
    expect((await handleMcp(post(init, { authorization: `Bearer ${TOKEN}`, origin: "http://evil.example" }), deps)).status).toBe(403);
    expect((await handleMcp(post(init, { authorization: `Bearer ${TOKEN}`, origin: "http://localhost:8080" }), deps)).status).toBe(200);
    const get = new Request("http://localhost:8080/mcp", { headers: { authorization: `Bearer ${TOKEN}`, host: "localhost:8080" } });
    expect((await handleMcp(get, deps)).status).toBe(405);
  });

  test("initialize negotiates the version; notifications get 202; tools are read-only", async () => {
    const { deps } = setup();
    const r = (await (await handleMcp(post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }), deps)).json()) as any;
    expect(r.result.protocolVersion).toBe("2025-06-18");
    expect(r.result.capabilities.tools).toBeDefined();
    expect(r.result.instructions).toContain("read-only");
    const old = (await (await handleMcp(post({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }), deps)).json()) as any;
    expect(old.result.protocolVersion).toBe("2025-11-25");
    expect((await handleMcp(post({ jsonrpc: "2.0", method: "notifications/initialized" }), deps)).status).toBe(202);
    const list = (await (await handleMcp(post({ jsonrpc: "2.0", id: 3, method: "tools/list" }), deps)).json()) as any;
    expect(list.result.tools.map((t: any) => t.name)).toEqual(["status", "state", "list_rules", "get_rule", "recent", "lint", "validate_rule", "simulate"]);
    expect(list.result.tools.every((t: any) => t.annotations.readOnlyHint === true)).toBe(true);
    const unknown = (await (await handleMcp(post({ jsonrpc: "2.0", id: 4, method: "nope" }), deps)).json()) as any;
    expect(unknown.error.code).toBe(-32601);
  });
});

describe("mcp tools", () => {
  test("state: names, DPTs, known and unknown values, query", async () => {
    const { deps } = setup();
    const all = (await call(deps, "state")).data.groupAddresses;
    expect(all).toHaveLength(3);
    expect(all.find((g: any) => g.ga === "1/1/2")).toMatchObject({ name: "Hallway light", value: false, ageSeconds: 5 });
    expect(all.find((g: any) => g.ga === "2/1/1").value).toBe("unknown");
    expect((await call(deps, "state", { query: "KITCHEN" })).data.groupAddresses.map((g: any) => g.ga)).toEqual(["2/1/1"]);
  });

  test("rules are shown as written: ${VAR} kept, inline secrets hidden", async () => {
    const { deps } = setup();
    const hook = (await call(deps, "get_rule", { name: "hook" })).data.rule;
    expect(hook.then[0].url).toBe("https://x.example/${HOOK_ID}");
    const hall = (await call(deps, "get_rule", { name: "hall" })).text;
    expect(hall).not.toContain("inline-secret");
    expect((await call(deps, "get_rule", { name: "nope" })).isError).toBe(true);
    expect(redact({ password: "x", key: "${K}", name: "n", secure: { tunnelPassword: "y" } })).toEqual({ password: "***", key: "${K}", name: "n", secure: { tunnelPassword: "***" } });
  });

  test("get_rule and recent explain what happened", async () => {
    const { deps, engine } = setup();
    await engine.onTelegram({ interface: "house", ga: "1/1/1", src: "1.1.5", event: "write", value: true });
    const r = (await call(deps, "get_rule", { name: "hall" })).data;
    expect(r.trace.map((t: any) => t.result)).toContain("fired");
    expect(r.lastFired).toBeDefined();
    expect(r.cooldownLeftSeconds).toBeGreaterThan(3500);
    const rules = (await call(deps, "list_rules")).data;
    expect(rules[0]).toMatchObject({ name: "hall", when: { type: "telegram", ga: "1/1/1" } });
    expect((await call(deps, "recent")).data.some((e: any) => e.rule === "hall" && e.result === "fired")).toBe(true);
  });

  test("lint: static findings, rules that never fired", async () => {
    const { deps, engine } = setup();
    const before = (await call(deps, "lint")).data;
    expect(before.neverFired).toContain("hall");
    expect(Array.isArray(before.findings)).toBe(true);
    await engine.onTelegram({ interface: "house", ga: "1/1/1", src: "1.1.5", event: "write", value: true });
    expect((await call(deps, "lint")).data.neverFired).not.toContain("hall");
  });

  test("validate_rule: ok, replaces, errors", async () => {
    const { deps } = setup();
    const ok = (await call(deps, "validate_rule", { yaml: "name: night\nwhen: { type: schedule, at: '22:00' }\nthen: [{ action: write, ga: 1/1/2, value: false }]" })).data;
    expect(ok).toEqual({ ok: true, added: ["night"] });
    const rep = (await call(deps, "validate_rule", { yaml: "- name: hall\n  when: { type: telegram, ga: 1/1/1 }\n  then: []" })).data;
    expect(rep).toEqual({ ok: true, replaces: ["hall"] });
    const bad = (await call(deps, "validate_rule", { yaml: "name: x\nwhen: { type: schedule, at: '25:00' }\nthen: [{ action: write, ga: 9/9/9, value: 1 }]" })).data;
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("9/9/9");
    expect((await call(deps, "validate_rule", { yaml: "name: x\nwhen: { type: telegram, ga: 1/1/1 }\nthen: [{ action: write, ga: 1/1/2, value: {{value}} }]" })).data.error).toContain("unquoted");
    expect((await call(deps, "validate_rule", { yaml: "name: [" })).data.error).toContain("YAML");
  });

  test("simulate runs on a copy: nothing sent, live trace and cooldown untouched, live state used", async () => {
    const { deps, engine, sent } = setup();
    const press = { ga: "1/1/1", value: true };
    const s1 = (await call(deps, "simulate", { event: press })).data;
    expect(s1.trace.hall.map((t: any) => t.result)).toEqual(["fired", "dry run: write house 1/1/2 = true", "dry run: webhook POST https://x.example/hook"]);
    expect(JSON.stringify(s1)).not.toContain("inline-secret");
    expect(sent).toEqual([]);
    expect(engine.trace.list()).toEqual({});
    expect(engine.locks()).toEqual({});
    // after a real press the copy sees the live cooldown
    await engine.onTelegram({ interface: "house", ga: "1/1/1", src: "1.1.5", event: "write", value: true });
    const s2 = (await call(deps, "simulate", { event: press })).data;
    expect(s2.trace.hall[0].result).toMatch(/^skipped: cooldown/);
    expect((await call(deps, "simulate", { event: { ga: "7/7/7", value: 1 } })).data.note).toContain("no rule");
    expect((await call(deps, "simulate", { event: { nonsense: 1 } })).isError).toBe(true);
  });

  test("simulate with draft rules", async () => {
    const { deps, sent } = setup();
    const yaml = "name: dim\nwhen: { type: telegram, ga: 1/1/1, value: true }\nif: { state: [{ ga: 1/1/2, value: false }] }\nthen: [{ action: write, ga: 1/1/2, value: true }]";
    const r = (await call(deps, "simulate", { event: { ga: "1/1/1", value: true }, rules_yaml: yaml })).data;
    expect(r.trace.dim.map((t: any) => t.result)).toEqual(["fired", "dry run: write house 1/1/2 = true"]);
    expect((await call(deps, "simulate", { event: { ga: "1/1/1", value: true }, rules_yaml: "name: x" })).data.ok).toBe(false);
    expect(sent).toEqual([]);
  });

  test("environment values never reach the assistant: ${NAME} instead", async () => {
    const { deps } = setup();
    const r = await call(deps, "simulate", { event: { ga: "1/1/1", value: false } });
    expect(r.text).not.toContain("hook-secret-42");
    expect(r.data.trace.hook.map((t: any) => t.result)).toContain("dry run: webhook POST https://x.example/${HOOK_ID}");
    deps.status = () => ({ mqtt: { url: `mqtt://user:${TOKEN}@broker` } });
    expect((await call(deps, "status")).data.mqtt.url).toBe("mqtt://user:${MCP_TOKEN}@broker");
  });
});

describe("checkDraft", () => {
  test("checkDraft accepts a pasted rules: block", () => {
    const { cfg } = setup();
    const r = checkDraft("rules:\n  - name: a\n    when: { type: schedule, at: '07:00' }\n    then: []", cfg);
    expect("rules" in r && r.added).toEqual(["a"]);
  });
});
