import { expect, test } from "bun:test";
import { checkConfig } from "./check";

const ok = `
rules:
  - name: morning
    when: { type: schedule, at: "07:00" }
    then: [{ action: webhook, url: "https://ntfy.sh/\${TOPIC}", body: hi }]
  - name: off
    enabled: false
    when: { type: schedule, at: "08:00" }
    then: [{ action: log, message: x }]
`;

test("valid config: ok with a summary", () => {
  const r = checkConfig(ok, "c.yaml", { TOPIC: "t" });
  expect(r.ok).toBe(true);
  expect(r.errors).toEqual([]);
  expect(r.summary).toEqual(["rules: 1 enabled, 1 disabled (schedule 1)", "KNX: off (no interfaces)"]);
});

test("missing env: error, or only noted with allowMissingEnv", () => {
  expect(checkConfig(ok, "c.yaml", {}).errors).toEqual([expect.stringContaining("environment variable(s) not set: TOPIC")]);
  const r = checkConfig(ok, "c.yaml", {}, { allowMissingEnv: true });
  expect(r.ok).toBe(true);
  expect(r.missingEnv).toEqual(["TOPIC"]);
});

test("all problems at once, one per line", () => {
  const r = checkConfig(
    `rules:\n  - name: a\n    when: { type: schedule, interval: 1m }\n    then: [{ action: log, mesage: x }]\n`,
    "c.yaml",
    {},
  );
  expect(r.ok).toBe(false);
  expect(r.errors).toEqual([
    'rule "a": when: unknown field "interval" (allowed here: type, at, every)',
    'rule "a": then[0]: unknown field "mesage" (did you mean "message"?)',
    expect.stringContaining('rule "a": schedule needs at'),
  ]);
});

test("YAML errors are reported, not thrown", () => {
  const r = checkConfig("rules: [", "c.yaml", {});
  expect(r.ok).toBe(false);
  expect(r.errors.length).toBe(1);
});
