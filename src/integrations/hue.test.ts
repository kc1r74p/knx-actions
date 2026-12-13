import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { clearHueCache, hueBase, hueBody, huePair, kelvinToMirek, rgbToXy } from "./hue";
import { runAction, type ActionContext } from "../core/actions";
import { RuleEngine } from "../core/engine";
import type { KnxTelegram } from "../core/events";
import { validate, type HueAction, type Rule } from "../core/config";

// Fake Hue bridge (CLIP v2 shape), over plain http so no certificate is needed in tests.
const RES: Record<string, any[]> = {
  light: [
    { id: "l1", metadata: { name: "Kitchen" }, on: { on: false } },
    { id: "l2", metadata: { name: "Desk" }, on: { on: true } },
  ],
  room: [
    { id: "r1", metadata: { name: "Living room" }, services: [{ rid: "g1", rtype: "grouped_light" }] },
    { id: "r2", metadata: { name: "Bedroom" }, services: [{ rid: "g2", rtype: "grouped_light" }] },
  ],
  zone: [{ id: "z1", metadata: { name: "Downstairs" }, services: [{ rid: "g3", rtype: "grouped_light" }] }],
  scene: [
    { id: "s1", metadata: { name: "Relax" }, group: { rid: "r1", rtype: "room" } },
    { id: "s2", metadata: { name: "Relax" }, group: { rid: "r2", rtype: "room" } },
    { id: "s3", metadata: { name: "Movie" }, group: { rid: "r1", rtype: "room" } },
  ],
  grouped_light: [{ id: "g1", on: { on: true } }],
};
const puts: { path: string; body: any }[] = [];
let lists = 0;
let pairCalls = 0;
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/api" && req.method === "POST") {
      return Response.json(++pairCalls < 2 ? [{ error: { type: 101, description: "link button not pressed" } }] : [{ success: { username: "new-key" } }]);
    }
    if (req.headers.get("hue-application-key") !== "k") return Response.json({ errors: [{ description: "unauthorized user" }] }, { status: 403 });
    const [, , , , type, id] = path.split("/"); // /clip/v2/resource/<type>[/<id>]
    if (req.method === "PUT") {
      puts.push({ path, body: await req.json() });
      return Response.json({ data: [{ rid: id }], errors: [] });
    }
    if (!id) lists++;
    const data = (RES[type!] ?? []).filter((x) => !id || x.id === id);
    return Response.json({ data, errors: [] });
  },
});
afterAll(() => server.stop(true));
const BRIDGE = `http://localhost:${server.port}`;
beforeEach(() => {
  puts.length = 0;
  clearHueCache();
});

const ctx: ActionContext = { defaultInterface: "house", write: async () => {}, read: async () => {}, waitFor: async () => null, publish: async () => {} };
const h = (a: Omit<HueAction, "action" | "bridge" | "key">): HueAction => ({ action: "hue", bridge: BRIDGE, key: "k", ...a });
const tg = (ga: string, value: unknown): KnxTelegram => ({ interface: "house", ga, src: "1.1.9", event: "write", value });

describe("mapping", () => {
  test("friendly fields -> CLIP v2 body", () => {
    expect(hueBody(h({ light: "x", on: true, brightness: 40, kelvin: 2700, transition: "2s" }))).toEqual({
      on: { on: true },
      dimming: { brightness: 40 },
      color_temperature: { mirek: 370 },
      dynamics: { duration: 2000 },
    });
    expect(hueBody(h({ light: "x", brightness: 0 }))).toEqual({ on: { on: false } });
    expect(hueBody(h({ light: "x", brightness: 60, on: false }))).toEqual({ on: { on: false }, dimming: { brightness: 60 } });
    expect(hueBody(h({ light: "x", on: "toggle" }), true)).toEqual({ on: { on: false } });
    expect(hueBody(h({ scene: "Relax", transition: 0.5, brightness: 30 }))).toEqual({ recall: { action: "active", duration: 500, dimming: { brightness: 30 } } });
    expect(hueBody(h({ light: "x", on: true, state: { on: { on: false }, effects: { effect: "candle" } } }))).toEqual({ on: { on: false }, effects: { effect: "candle" } });
  });
  test("color math", () => {
    expect(rgbToXy([255, 255, 255])).toEqual({ x: 0.3227, y: 0.329 });
    expect(rgbToXy([255, 0, 0])).toEqual({ x: 0.7006, y: 0.2993 });
    expect(rgbToXy([0, 0, 0])).toEqual({ x: 0.3127, y: 0.329 });
    expect(kelvinToMirek(6500)).toBe(154);
    expect(kelvinToMirek(1000)).toBe(500); // clamped to the lamp range
    expect(hueBase("192.168.1.20")).toBe("https://192.168.1.20");
    expect(hueBase("http://x:8080/")).toBe("http://x:8080");
  });
});

// The README examples, run for real against the fake bridge.
describe("README examples", () => {
  async function fire(rules: Rule[], t: KnxTelegram) {
    puts.length = 0;
    await new RuleEngine(rules, ctx).onTelegram(t);
    return puts;
  }

  test("switch a light by name (case-insensitive)", async () => {
    const rules: Rule[] = [{ name: "on/off", when: { type: "telegram", ga: "6/0/1" }, then: [h({ light: "kitchen", on: "{{value}}" })] }];
    expect(await fire(rules, tg("6/0/1", true))).toEqual([{ path: "/clip/v2/resource/light/l1", body: { on: { on: true } } }]);
  });

  test("KNX dimmer (DPT 5.001) -> room brightness", async () => {
    const rules: Rule[] = [{ name: "dim", when: { type: "telegram", ga: "6/0/2" }, then: [h({ room: "Living room", brightness: "{{value}}", transition: 0.4 })] }];
    expect(await fire(rules, tg("6/0/2", 55))).toEqual([
      { path: "/clip/v2/resource/grouped_light/g1", body: { on: { on: true }, dimming: { brightness: 55 }, dynamics: { duration: 400 } } },
    ]);
  });

  test("KNX scene -> Hue scene in a room; same name elsewhere needs the room", async () => {
    await runAction(h({ scene: "Relax", room: "Bedroom" }), ctx);
    await runAction(h({ zone: "Downstairs", color: "#ff0000" }), ctx);
    expect(puts).toEqual([
      { path: "/clip/v2/resource/scene/s2", body: { recall: { action: "active" } } },
      { path: "/clip/v2/resource/grouped_light/g3", body: { color: { xy: { x: 0.7006, y: 0.2993 } } } },
    ]);
    await expect(runAction(h({ scene: "Relax" }), ctx)).rejects.toThrow(/several rooms/);
  });

  test("toggle reads the current state first", async () => {
    await runAction(h({ room: "Living room", on: "toggle" }), ctx); // g1 is on
    await runAction(h({ light: "Kitchen", on: "toggle" }), ctx); // l1 is off
    expect(puts.map((p) => p.body)).toEqual([{ on: { on: false } }, { on: { on: true } }]);
  });
});

describe("lookup and errors", () => {
  test("names are cached; an unknown name refreshes once, then lists what the bridge knows", async () => {
    lists = 0;
    await runAction(h({ light: "Desk", on: true }), ctx);
    await runAction(h({ light: "Desk", on: false }), ctx);
    expect(lists).toBe(4); // light, room, zone, scene: once
    await expect(runAction(h({ light: "Hallway", on: true }), ctx)).rejects.toThrow(/no light "Hallway".*known: "Kitchen", "Desk"/);
    expect(lists).toBe(8); // refreshed once before giving up
  });
  test("wrong key", async () => {
    await expect(runAction({ ...h({ light: "Desk", on: true }), key: "nope" }, ctx)).rejects.toThrow(/wrong or missing key/);
  });
  test("pairing: waits for the link button", async () => {
    expect(await huePair(BRIDGE)).toBeUndefined();
    expect(await huePair(BRIDGE)).toBe("new-key");
  });
});

describe("validation", () => {
  const cfg = (then: HueAction[]) => ({
    knxInterfaces: [{ name: "house", host: "h" }],
    rules: [{ name: "r", when: { type: "schedule" as const, at: "10:00" }, then }],
  });
  test("valid, including placeholders", () => {
    expect(() => validate(cfg([h({ light: "Desk", on: true, brightness: 80, kelvin: 3000, transition: 1 })]))).not.toThrow();
    expect(() => validate(cfg([h({ room: "{{value}}", brightness: "{{value}}" })]))).not.toThrow();
    expect(() => validate(cfg([h({ scene: "Relax", room: "Bedroom", brightness: 50 })]))).not.toThrow();
  });
  test("mistakes", () => {
    expect(() => validate(cfg([{ action: "hue", key: "k", light: "x", on: true } as HueAction]))).toThrow(/needs "bridge"/);
    expect(() => validate(cfg([{ action: "hue", bridge: "b", light: "x", on: true } as HueAction]))).toThrow(/needs "key"/);
    expect(() => validate(cfg([h({ on: true })]))).toThrow(/exactly one of: light, room, zone/);
    expect(() => validate(cfg([h({ light: "a", room: "b", on: true })]))).toThrow(/exactly one/);
    expect(() => validate(cfg([h({ light: "a" })]))).toThrow(/at least one/);
    expect(() => validate(cfg([h({ scene: "s", color: "#ffffff" })]))).toThrow(/can't be combined with scene/);
    expect(() => validate(cfg([h({ light: "a", brightness: 254 })]))).toThrow(/0-100/);
    expect(() => validate(cfg([h({ light: "a", kelvin: 9000 })]))).toThrow(/2000-6500/);
    expect(() => validate(cfg([h({ light: "a", color: "#fff", kelvin: 3000 })]))).toThrow(/color or kelvin/);
  });
});
