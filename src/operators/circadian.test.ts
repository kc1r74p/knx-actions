import { describe, expect, test } from "bun:test";
import { circadian, inWindow, kelvinToHex } from "./circadian";
import { runAction, type ActionContext } from "../core/actions";
import { validate, type Config } from "../core/config";

process.env.TZ = "Europe/Berlin";
const berlin = { latitude: 52.52, longitude: 13.405 };
const svalbard = { latitude: 78.22, longitude: 15.65 };
const at = (mo: number, d: number, h: number, m = 0) => new Date(2026, mo, d, h, m);

describe("circadian curve", () => {
  test("rises until solar noon, falls after", () => {
    // solar noon in Berlin at midsummer is around 13:07 CEST
    const k = (h: number, m = 0) => circadian(at(5, 21, h, m), berlin).kelvin;
    const morning = [5, 7, 9, 11, 12].map((h) => k(h));
    const evening = [14, 16, 18, 20].map((h) => k(h));
    for (let i = 1; i < morning.length; i++) expect(morning[i]!).toBeGreaterThan(morning[i - 1]!);
    for (let i = 1; i < evening.length; i++) expect(evening[i]!).toBeLessThan(evening[i - 1]!);
    expect(k(13, 7)).toBeGreaterThanOrEqual(5490);
    expect(circadian(at(5, 21, 13, 7), berlin).percent).toBe(100);
  });
  test("night: minimum kelvin and brightness, full brightness by day", () => {
    const night = circadian(at(5, 21, 1), berlin);
    expect(night).toMatchObject({ kelvin: 2200, brightness: 20, percent: 0, sleep: false, mired: 455 });
    expect(circadian(at(5, 21, 10), berlin).brightness).toBe(100);
  });
  test("brightness fades through civil twilight", () => {
    // midsummer sunset 21:33, dusk ~22:20
    const b = (h: number, m: number) => circadian(at(5, 21, h, m), berlin).brightness;
    expect(b(21, 0)).toBe(100);
    expect(b(21, 55)).toBeLessThan(100);
    expect(b(21, 55)).toBeGreaterThan(20);
    expect(b(23, 0)).toBe(20);
  });
  test("custom range", () => {
    const s = { minKelvin: 2700, maxKelvin: 4000, minBrightness: 5, maxBrightness: 80 };
    expect(circadian(at(0, 10, 2), berlin, s)).toMatchObject({ kelvin: 2700, brightness: 5 });
    expect(circadian(at(5, 21, 13, 7), berlin, s).brightness).toBe(80);
    expect(circadian(at(5, 21, 13, 7), berlin, s).kelvin).toBeGreaterThan(3990);
  });
  test("sleep window holds the minimum, also across midnight", () => {
    const s = { sleep: ["12:00", "13:00"] as [string, string] };
    expect(circadian(at(5, 21, 12, 30), berlin, s)).toMatchObject({ kelvin: 2200, brightness: 20, sleep: true });
    expect(circadian(at(5, 21, 13, 0), berlin, s).sleep).toBe(false);
    expect(inWindow(["22:30", "06:30"], at(0, 1, 23), berlin)).toBe(true);
    expect(inWindow(["22:30", "06:30"], at(0, 1, 6, 29), berlin)).toBe(true);
    expect(inWindow(["22:30", "06:30"], at(0, 1, 6, 30), berlin)).toBe(false);
    // a sun time that doesn't occur (polar night) never matches
    expect(inWindow(["sunset", "sunrise"], at(11, 21, 12), svalbard)).toBe(false);
  });
  test("polar night: no sunrise, stays at the minimum kelvin", () => {
    for (const h of [0, 6, 12, 18]) expect(circadian(at(11, 21, h), svalbard).kelvin).toBe(2200);
  });
  test("polar day: no sunset, still a full cycle from the midnight sun to noon", () => {
    const k = (h: number) => circadian(at(5, 21, h), svalbard);
    expect(k(1).kelvin).toBeLessThan(2300);
    expect(k(13).kelvin).toBeGreaterThan(5400);
    expect(k(1).brightness).toBe(100); // sun is up: use sleep for dim nights
  });
  test("kelvinToHex", () => {
    expect(kelvinToHex(6600)).toBe("#ffffff");
    expect(kelvinToHex(2200)).toMatch(/^#ff[0-9a-f]{4}$/);
    const blue = (k: number) => parseInt(kelvinToHex(k).slice(5), 16);
    expect(blue(2700)).toBeGreaterThan(blue(2200));
  });
});

describe("{{circadian.*}} in actions", () => {
  const values = { kelvin: 3000, mired: 333, brightness: 60, color: "#ffb46b", percent: 25, cct: 80, sleep: false };
  const fakeCtx = () => {
    const writes: unknown[] = [];
    const ctx: ActionContext = {
      defaultInterface: "main",
      write: async (_i, ga, value) => void writes.push([ga, value]),
      read: async () => {},
      waitFor: async () => null,
      publish: async () => {},
      circadian: () => values,
    };
    return { ctx, writes };
  };
  test("exact placeholder keeps the number (DPT 7.600 / 5.001)", async () => {
    const { ctx, writes } = fakeCtx();
    await runAction({ action: "write", ga: "1/2/3", value: "{{circadian.kelvin}}" }, ctx);
    await runAction({ action: "write", ga: "1/2/4", value: "{{ circadian.brightness }}" }, ctx);
    expect(writes).toEqual([["1/2/3", 3000], ["1/2/4", 60]]);
  });
  test("added on top of the trigger event, other placeholders stay", async () => {
    const { ctx, writes } = fakeCtx();
    const ev = { interface: "main", ga: "0/0/1", value: true, src: "1.1.1", event: "GroupValue_Write", ts: 0 } as never;
    await runAction({ action: "write", ga: "1/2/3", value: "{{value}}" }, ctx, ev);
    await runAction({ action: "write", ga: "1/2/5", value: "{{circadian.mired}}" }, ctx, ev);
    expect(writes).toEqual([["1/2/3", true], ["1/2/5", 333]]);
  });
  test("dry run shows the values", async () => {
    const { ctx } = fakeCtx();
    const text = await runAction({ action: "wled", host: "10.0.0.9", color: "{{circadian.color}}", brightness: "{{circadian.brightness}}" }, { ...ctx, dryRun: true });
    expect(text).toContain('"bri":153');
    expect(text).toContain("[255,180,107]");
  });
});

describe("sleep with own values and cct", () => {
  test("object form: own kelvin and brightness, defaults stay the minimum", () => {
    const win = { from: "12:00", to: "13:00" };
    expect(circadian(at(5, 21, 12, 30), berlin, { sleep: { ...win, kelvin: 1800, brightness: 5 } })).toMatchObject({ kelvin: 1800, brightness: 5, sleep: true });
    expect(circadian(at(5, 21, 12, 30), berlin, { sleep: win })).toMatchObject({ kelvin: 2200, brightness: 20, sleep: true });
    expect(circadian(at(5, 21, 13, 0), berlin, { sleep: { ...win, kelvin: 1800 } }).kelvin).toBeGreaterThan(2200);
    expect(circadian(at(5, 21, 12, 30), berlin, { sleep: ["12:00", "13:00"] })).toMatchObject({ kelvin: 2200, sleep: true });
  });
  test("cct spreads kelvin over minKelvin..maxKelvin, 0 warm, 255 cold", () => {
    expect(circadian(at(12, 21, 1, 0), berlin).cct).toBe(0);
    expect(circadian(at(6, 21, 13, 30), berlin).cct).toBeGreaterThan(250);
    const mid = circadian(at(5, 21, 9, 0), berlin);
    expect(mid.cct).toBe(Math.round((255 * (mid.kelvin - 2200)) / 3300));
    expect(circadian(at(5, 21, 12, 30), berlin, { sleep: { from: "12:00", to: "13:00", kelvin: 1800 } }).cct).toBe(0);
  });
  test("wled accepts {{circadian.cct}} as seg cct", async () => {
    const text = await runAction({ action: "wled", host: "10.0.0.9", cct: "{{circadian.cct}}" }, { defaultInterface: "m", write: async () => {}, read: async () => {}, waitFor: async () => null, publish: async () => {}, circadian: () => ({ kelvin: 3000, mired: 333, brightness: 60, color: "#ffb46b", percent: 25, cct: 80, sleep: false }), dryRun: true });
    expect(text).toContain('"cct":80');
  });
  test("validate", () => {
    const e = (sleep: unknown) => {
      try {
        validate({ knxInterfaces: [], location: berlin, circadian: { sleep }, rules: [] } as never);
        return "";
      } catch (x) {
        return (x as Error).message;
      }
    };
    expect(e({ from: "22:30", to: "06:30", kelvin: 1800, brightness: 5 })).toBe("");
    expect(e({ from: "22:30" })).toContain("sleep must be");
    expect(e({ from: "22:30", to: "06:30", kelvin: 50 })).toContain("sleep.kelvin");
    expect(e({ from: "22:30", to: "06:30", brightness: 101 })).toContain("sleep.brightness");
    expect(e({ from: "22:30", to: "06:30", dim: 1 })).toContain("dim");
  });
});

describe("validate circadian", () => {
  const base = (extra: Partial<Config>): Config =>
    ({ knxInterfaces: [], rules: [{ name: "r", when: { type: "schedule", every: "5m" }, then: [{ action: "log", message: "{{circadian.kelvin}} K" }] }], ...extra }) as Config;
  const errors = (c: Config) => {
    try {
      validate(c);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  test("placeholder needs location", () => {
    expect(errors(base({}))).toContain("{{circadian.*}} placeholders need location");
    expect(errors(base({ location: berlin }))).toBe("");
  });
  test("section is checked", () => {
    expect(errors(base({ location: berlin, circadian: { minKelvin: 2700, maxKelvin: 6500, sleep: ["22:30", "sunrise"] } }))).toBe("");
    expect(errors(base({ circadian: {} }))).toContain("circadian: needs location");
    expect(errors(base({ location: berlin, circadian: { minKelvin: 5000, maxKelvin: 3000 } }))).toContain("minKelvin (5000) is above maxKelvin");
    expect(errors(base({ location: berlin, circadian: { maxBrightness: 120 } }))).toContain("maxBrightness must be a number 0-100");
    expect(errors(base({ location: berlin, circadian: { sleep: ["22:30"] as never } }))).toContain("sleep must be");
    expect(errors(base({ location: berlin, circadian: { sleep: ["25:00", "06:00"] } }))).toContain("sleep:");
    expect(errors(base({ location: berlin, circadian: { warm: 1 } as never }))).toContain("warm");
  });
});
