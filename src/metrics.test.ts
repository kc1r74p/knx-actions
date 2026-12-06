import { expect, test } from "bun:test";
import { Counter, metrics, renderMetrics } from "./metrics";
import { RuleEngine } from "./engine";
import type { ActionContext } from "./actions";
import type { Rule } from "./config";

test("counter renders Prometheus text format with escaped labels", () => {
  const c = new Counter("x_total", "Help text.");
  c.inc({ rule: 'say "hi"\\n' });
  c.inc({ rule: 'say "hi"\\n' }, 2);
  c.inc();
  expect(c.render()).toBe(
    ['# HELP x_total Help text.', "# TYPE x_total counter", 'x_total{rule="say \\"hi\\"\\\\n"} 3', "x_total 1"].join("\n"),
  );
});

test("engine counts fires, cooldown skips and action results", async () => {
  const ctx: ActionContext = {
    defaultInterface: "house",
    write: async () => {
      throw new Error("bus down");
    },
    read: async () => {},
    waitFor: async () => null,
    publish: async () => {},
  };
  const rule: Rule = {
    name: "m-test",
    cooldown: "1h",
    when: { type: "telegram", ga: "9/9/9" },
    then: [{ action: "log", message: "x" }, { action: "write", ga: "9/9/9", value: 1, dpt: "5.010" }],
  };
  const before = {
    fired: metrics.ruleFired.get({ rule: "m-test" }),
    skipped: metrics.ruleSkipped.get({ rule: "m-test", reason: "cooldown" }),
    ok: metrics.actions.get({ action: "log", result: "ok" }),
    err: metrics.actions.get({ action: "write", result: "error" }),
  };
  const e = new RuleEngine([rule], ctx);
  const tg = { interface: "house", ga: "9/9/9", src: "1.1.1", event: "write" as const, value: 1 };
  await e.onTelegram(tg);
  await e.onTelegram(tg); // locked by cooldown

  expect(metrics.ruleFired.get({ rule: "m-test" }) - before.fired).toBe(1);
  expect(metrics.ruleSkipped.get({ rule: "m-test", reason: "cooldown" }) - before.skipped).toBe(1);
  expect(metrics.actions.get({ action: "log", result: "ok" }) - before.ok).toBe(1);
  expect(metrics.actions.get({ action: "write", result: "error" }) - before.err).toBe(1);

  const text = renderMetrics();
  expect(text).toContain('knx_actions_rule_fired_total{rule="m-test"}');
  expect(text).toContain("# TYPE knx_actions_start_time_seconds gauge");
});
