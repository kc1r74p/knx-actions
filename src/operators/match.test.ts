import { describe, expect, test } from "bun:test";
import { matchesMqtt } from "./match";
import { validate } from "../core/config";

// MQTT trigger `path`: match one field of a JSON payload (Zigbee2MQTT, Shelly, Tasmota publish objects).
describe("mqtt trigger path", () => {
  const msg = (value: unknown) => ({ topic: "zigbee2mqtt/hall_button", value, payload: JSON.stringify(value) });

  test("matches a field, ignores the rest of the object", () => {
    const t = { type: "mqtt" as const, topic: "zigbee2mqtt/+", path: "action", value: "single" };
    expect(matchesMqtt(t, msg({ action: "single", battery: 97, linkquality: 120 }))).toBe(true);
    expect(matchesMqtt(t, msg({ action: "double", battery: 97 }))).toBe(false);
    expect(matchesMqtt(t, msg({ battery: 97 }))).toBe(false); // field missing: no match
    expect(matchesMqtt(t, msg("single"))).toBe(false);
  });

  test("dotted paths and numeric comparisons", () => {
    const t = { type: "mqtt" as const, topic: "#", path: "sensor.temperature", above: 26 };
    expect(matchesMqtt(t, msg({ sensor: { temperature: 27.5 } }))).toBe(true);
    expect(matchesMqtt(t, msg({ sensor: { temperature: 21 } }))).toBe(false);
  });

  test("without path: whole payload as before", () => {
    expect(matchesMqtt({ type: "mqtt", topic: "#", value: { a: 1 } }, msg({ a: 1 }))).toBe(true);
    expect(matchesMqtt({ type: "mqtt", topic: "#", value: 1 }, msg({ a: 1 }))).toBe(false);
  });

  test("validation", () => {
    const cfg = (path: unknown) => ({
      knxInterfaces: [{ name: "h", host: "h" }],
      mqtt: { url: "mqtt://x" },
      rules: [{ name: "r", when: { type: "mqtt" as const, topic: "a", path: path as string }, then: [{ action: "log" as const, message: "x" }] }],
    });
    expect(() => validate(cfg("state.temperature"))).not.toThrow();
    expect(() => validate(cfg("bad path"))).toThrow(/dotted path/);
  });
});
