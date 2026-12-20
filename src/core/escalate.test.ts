import { describe, expect, test } from "bun:test";
import { RuleEngine } from "./engine";
import { runAction, type ActionContext } from "./actions";
import { validate, type Action, type Config, type Rule } from "./config";

const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(extra: Partial<ActionContext> = {}) {
  const out: string[] = [];
  let door = true;
  const ctx: ActionContext = {
    defaultInterface: "h",
    write: async (_i, ga, v) => void out.push(`${ga}=${v}`),
    read: async () => {},
    waitFor: async () => null,
    publish: async () => {},
    state: (_i, ga) => (ga === "2/3/1" ? door : undefined),
    ...extra,
  };
  const w = (ga: string): Action[] => [{ action: "write", ga, value: true, dpt: "1.001" }];
  const ladder = (while_: object | undefined, mode: Rule["mode"] = "restart"): Rule => ({
    name: "door",
    mode,
    when: { type: "telegram", ga: "2/3/1", value: true },
    then: [{ action: "escalate", ...(while_ && { while: while_ }), steps: [{ after: "20ms", then: w("9/0/1") }, { after: "60ms", then: w("9/0/2") }, { after: "100ms", then: w("9/0/3") }] } as Action],
  });
  const fire = (e: RuleEngine) => e.onTelegram({ interface: "h", ga: "2/3/1", src: "1.1.1", event: "write", value: true });
  return { out, ctx, ladder, fire, close: () => (door = false) };
}

describe("escalate", () => {
  test("runs every step in order while the condition holds", async () => {
    const { out, ctx, ladder, fire } = setup();
    const e = new RuleEngine([ladder({ state: [{ ga: "2/3/1", value: true }] })], ctx);
    await fire(e);
    expect(out).toEqual(["9/0/1=true", "9/0/2=true", "9/0/3=true"]);
  });

  test("ends when the condition stops holding, and says why in the trace", async () => {
    const { out, ctx, ladder, fire, close } = setup();
    const e = new RuleEngine([ladder({ state: [{ ga: "2/3/1", value: true }] })], ctx);
    const run = fire(e);
    await sleepMs(40); // after the first rung
    close();
    await run;
    expect(out).toEqual(["9/0/1=true"]);
    expect(e.trace.list("door")["door"]!.map((t) => t.result).join("\n")).toMatch(/escalate stopped: state 2\/3\/1 is false/);
  });

  test("without while it always runs to the end", async () => {
    const { out, ctx, ladder, fire, close } = setup();
    const e = new RuleEngine([ladder(undefined)], ctx);
    const run = fire(e);
    close();
    await run;
    expect(out).toHaveLength(3);
  });

  test("a new firing restarts the ladder (mode restart)", async () => {
    const { out, ctx, ladder, fire } = setup();
    const e = new RuleEngine([ladder(undefined)], ctx);
    const first = fire(e);
    await sleepMs(40);
    const second = fire(e);
    await Promise.all([first, second]);
    // first: rung 1 only; second: all three
    expect(out.filter((x) => x === "9/0/1=true")).toHaveLength(2);
    expect(out.filter((x) => x === "9/0/3=true")).toHaveLength(1);
  });

  test("a failing action doesn't stop the later steps; the action fails at the end", async () => {
    const out: string[] = [];
    const ctx: ActionContext = {
      defaultInterface: "h",
      write: async (_i, ga) => {
        if (ga === "9/0/1") throw new Error("bus down");
        out.push(ga);
      },
      read: async () => {},
      waitFor: async () => null,
      publish: async () => {},
    };
    const w = (ga: string): Action[] => [{ action: "write", ga, value: true, dpt: "1.001" }];
    const a: Action = { action: "escalate", steps: [{ after: "0s", then: w("9/0/1") }, { after: "10ms", then: w("9/0/2") }] };
    await expect(runAction(a, ctx)).rejects.toThrow(/1 action\(s\) failed: write: bus down/);
    expect(out).toEqual(["9/0/2"]);
  });

  test("dry run describes the ladder and waits for nothing", async () => {
    const { ctx } = setup({ dryRun: true });
    const a: Action = { action: "escalate", while: { state: [{ ga: "2/3/1", value: true }] }, steps: [{ after: "30m", then: [{ action: "write", ga: "9/0/1", value: true, dpt: "1.001" }] }, { after: "1h", then: [{ action: "log", message: "x" }] }] };
    const t0 = Date.now();
    const r = await runAction(a, ctx);
    expect(Date.now() - t0).toBeLessThan(100);
    expect(r).toBe("dry run: escalate: after 30m: write h 9/0/1 = true; after 1h: (nothing that changes) (while its condition holds)");
  });
});

describe("escalate validation", () => {
  const base = (a: unknown, extra: Partial<Config> = {}): Config =>
    ({
      knxInterfaces: [{ name: "h", host: "1.2.3.4" }],
      groupAddresses: { "2/3/1": { dpt: "1.001", name: "Front door" }, "9/0/1": { dpt: "1.001" } },
      rules: [{ name: "r", when: { type: "telegram", ga: "2/3/1" }, then: [a as Action] }],
      ...extra,
    }) as Config;
  const err = (c: Config) => {
    try {
      validate(c);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  const step = (after: string) => ({ after, then: [{ action: "write", ga: "9/0/1", value: true }] });

  test("valid; group address names work inside while and steps", () => {
    const c = base({ action: "escalate", while: { state: [{ ga: "Front door", value: true }] }, steps: [step("0s"), step("5m")] });
    expect(err(c)).toBe("");
    expect(((c.rules[0]!.then[0] as { while: { state: { ga: string }[] } }).while.state[0]!.ga)).toBe("2/3/1");
  });
  test("errors", () => {
    expect(err(base({ action: "escalate" }))).toMatch(/escalate needs "steps"/);
    expect(err(base({ action: "escalate", steps: [{ then: [] }] }))).toMatch(/step 1: needs "after"/);
    expect(err(base({ action: "escalate", steps: [step("5m"), step("2m")] }))).toMatch(/step 2: "after" must be later/);
    expect(err(base({ action: "escalate", steps: [{ after: "1m" }] }))).toMatch(/step 1: needs "then"/);
    expect(err(base({ action: "escalate", steps: [{ after: "1m", then: [{ action: "write", ga: "7/7/7", value: 1 }] }] }))).toMatch(/7\/7\/7/);
    expect(err(base({ action: "escalate", steps: [step("1m")], while: { seen: [{ ga: "2/3/1", within: "1m" }] } }))).toMatch(/can't use "seen"/);
    expect(err(base({ action: "escalate", steps: [step("1m")], while: { state: [{ ga: "8/8/8", value: true }] } }))).toMatch(/8\/8\/8/);
    expect(err(base({ action: "escalate", steps: [step("1m")], while: 5 }))).toMatch(/while must be a mapping/);
  });
});
