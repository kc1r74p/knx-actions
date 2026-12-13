import { describe, expect, test } from "bun:test";
import { parsePayload, topicMatches } from "./mqtt";
import { render, renderString } from "../core/template";
import { RuleEngine } from "../core/engine";
import { validate, type Rule } from "../core/config";
import type { ActionContext } from "../core/actions";

test("topicMatches", () => {
  expect(topicMatches("home/+/set", "home/garden/set")).toBe(true);
  expect(topicMatches("home/+/set", "home/garden/x/set")).toBe(false);
  expect(topicMatches("home/#", "home/a/b/c")).toBe(true);
  expect(topicMatches("home/#", "home")).toBe(true);
  expect(topicMatches("home/a", "home/a/b")).toBe(false);
  expect(topicMatches("#", "anything/at/all")).toBe(true);
});

test("parsePayload", () => {
  expect(parsePayload("true")).toBe(true);
  expect(parsePayload("21.5")).toBe(21.5);
  expect(parsePayload('{"on":1}')).toEqual({ on: 1 });
  expect(parsePayload("ON")).toBe("ON");
});

describe("render", () => {
  const ev = { ga: "1/1/1", value: { red: 255 }, flag: false };
  test("exact placeholder keeps raw type", () => {
    expect(render("{{flag}}", ev)).toBe(false);
    expect(render("{{value}}", ev)).toEqual({ red: 255 });
    expect(render("{{value.red}}", ev)).toBe(255);
  });
  test("interpolation, nesting, missing keys", () => {
    expect(renderString("{{ga}}: {{value}} {{nope}}!", ev)).toBe('1/1/1: {"red":255} !');
    expect(render({ a: ["{{ga}}", 1] }, ev)).toEqual({ a: ["1/1/1", 1] });
  });
});

describe("mqtt rules", () => {
  const calls: unknown[][] = [];
  const ctx: ActionContext = {
    defaultInterface: "house",
    write: async (...a) => void calls.push(["write", ...a]),
    read: async () => {},
    waitFor: async () => null,
    publish: async (...a) => void calls.push(["publish", ...a]),
  };
  const rules: Rule[] = [
    { name: "mqtt->knx", when: { type: "mqtt", topic: "home/+/set" }, then: [{ action: "write", ga: "1/1/2", value: "{{value}}", dpt: "1.001" }] },
    { name: "knx->mqtt", when: { type: "telegram", ga: "2/1/1" }, then: [{ action: "mqtt", topic: "home/temp/{{interface}}", retain: true }] },
  ];
  test("mqtt payload drives a KNX write; telegram publishes to mqtt", async () => {
    const e = new RuleEngine(rules, ctx);
    await e.onMqtt({ topic: "home/garden/set", value: true, payload: "true" });
    await e.onTelegram({ interface: "house", ga: "2/1/1", src: "1.1.5", event: "write", value: 21.5 });
    expect(calls).toEqual([
      ["write", "house", "1/1/2", true, "1.001"],
      ["publish", "home/temp/house", "21.5", { retain: true, qos: undefined }],
    ]);
  });
  test("validate requires mqtt config and wildcard-free action topics", () => {
    const base = { knxInterfaces: [{ name: "house", host: "h" }] };
    expect(() => validate({ ...base, rules })).toThrow(/needs the top-level "mqtt"/);
    expect(() => validate({ ...base, mqtt: { url: "mqtt://broker" }, rules })).not.toThrow();
    expect(() => validate({ ...base, mqtt: { url: "http://broker" }, rules: [] })).toThrow(/mqtt.url/);
    const bad: Rule = { name: "x", when: { type: "schedule", at: "10:00" }, then: [{ action: "mqtt", topic: "a/#" }] };
    expect(() => validate({ ...base, mqtt: { url: "mqtt://b" }, rules: [bad] })).toThrow(/without wildcards/);
  });
});
