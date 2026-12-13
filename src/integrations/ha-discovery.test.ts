import { describe, expect, test } from "bun:test";
import { validate, type Config } from "../core/config";
import type { KnxTelegram } from "../core/events";
import { buildEntities, discoveryOptions, entityTopics, HaDiscovery } from "./ha-discovery";

const GAS = Object.fromEntries(
  ["2/2/1", "2/2/9", "2/2/10", "2/2/11", "2/2/12", "2/2/21", "2/2/31", "2/2/41", "1/1/2", "1/1/12", "4/1/1", "4/1/2", "4/1/5", "4/1/6", "3/1/1", "3/1/2", "3/1/3", "3/1/4", "2/1/1", "8/0/4", "5/1/1"].map((ga) => [ga, { dpt: "1.001" }]),
);

const cfg = (entities: Record<string, unknown>, extra: object = {}) =>
  ({ knxInterfaces: [{ name: "house", host: "10.0.0.2" }], mqtt: { url: "mqtt://b", discovery: {} }, groupAddresses: GAS, entities, rules: [], ...extra }) as unknown as Config;

const light = { type: "light", name: "Kitchen light", area: "Kitchen", command: "1/1/2", state: "1/1/12", brightness: { command: "4/1/1", state: "4/1/2" }, colorTemp: { command: "4/1/5", state: "4/1/6" } };
const blinds = { type: "cover", name: "Living blinds", move: "3/1/1", stop: "3/1/2", position: { command: "3/1/3", state: "3/1/4" } };

const climate = { type: "climate", name: "Living room heating", area: "Living room", setpoint: { command: "2/2/11", state: "2/2/12" }, temperature: "2/2/21", enable: { command: "2/2/9", state: "2/2/10" }, preset: { command: "2/2/1", state: "2/2/31" }, active: "2/2/41" };

const tele = (ga: string, value: unknown, event = "write"): KnxTelegram => ({ interface: "house", ga, value, event, src: "1.1.1" }) as unknown as KnxTelegram;

describe("buildEntities", () => {
  test("a light: discovery payload, topics, and device named like the entity", () => {
    const b = buildEntities(cfg({ kitchen_light: light }));
    expect(b.configs).toHaveLength(1);
    const c = b.configs[0]!;
    expect(c.topic).toBe("homeassistant/light/knx-actions/kitchen_light/config");
    expect(c.payload).toMatchObject({
      name: null,
      unique_id: "knx-actions_kitchen_light",
      availability_topic: "knx-actions/status",
      command_topic: "knx-actions/kitchen_light/set",
      state_topic: "knx-actions/kitchen_light/state",
      brightness_command_topic: "knx-actions/kitchen_light/brightness/set",
      brightness_scale: 100,
      color_temp_kelvin: true,
      min_color_temp_kelvin: 2200,
      max_color_temp_kelvin: 6500,
      device: { identifiers: ["knx-actions_kitchen_light"], name: "Kitchen light", suggested_area: "Kitchen" },
    });
    expect(entityTopics(cfg({ kitchen_light: light }))).toEqual(["knx-actions/kitchen_light/set", "knx-actions/kitchen_light/brightness/set", "knx-actions/kitchen_light/color_temp/set"]);
  });

  test("commands: ON/OFF, brightness and color temperature become bus writes", () => {
    const b = buildEntities(cfg({ kitchen_light: light }));
    const h = (t: string, p: string) => b.commands.get(`knx-actions/kitchen_light/${t}`)!.handle(p);
    expect(h("set", "ON")).toEqual({ ga: "1/1/2", value: true });
    expect(h("set", "off")).toEqual({ ga: "1/1/2", value: false });
    expect(h("set", "TOGGLE")).toBeUndefined();
    expect(h("brightness/set", "42")).toEqual({ ga: "4/1/1", value: 42 });
    expect(h("brightness/set", "250")).toBeUndefined();
    expect(h("color_temp/set", "2700")).toEqual({ ga: "4/1/5", value: 2700 });
  });

  test("states: bus values turn into the texts HA wants", () => {
    const b = buildEntities(cfg({ kitchen_light: light }));
    const out = (ga: string, v: unknown) => b.states.get(`house|${ga}`)!.map((s) => [s.topic, s.convert(v)]);
    expect(out("1/1/12", true)).toEqual([["knx-actions/kitchen_light/state", "ON"]]);
    expect(out("1/1/12", false)).toEqual([["knx-actions/kitchen_light/state", "OFF"]]);
    expect(out("4/1/2", 55.4)).toEqual([["knx-actions/kitchen_light/brightness/state", "55"]]);
    expect(out("4/1/6", 2700)).toEqual([["knx-actions/kitchen_light/color_temp/state", "2700"]]);
  });

  test("without a state GA the command is echoed as the state", () => {
    const b = buildEntities(cfg({ lamp: { type: "light", name: "Lamp", command: "1/1/2", brightness: { command: "4/1/1" } } }));
    expect(b.commands.get("knx-actions/lamp/set")!.handle("ON")).toEqual({ ga: "1/1/2", value: true, echo: { topic: "knx-actions/lamp/state", text: "ON" } });
    expect(b.commands.get("knx-actions/lamp/brightness/set")!.handle("30")).toMatchObject({ echo: { topic: "knx-actions/lamp/brightness/state", text: "30" } });
  });

  test("a cover: up/down/stop, position inverted (KNX 0 % = open)", () => {
    const b = buildEntities(cfg({ blinds }));
    expect(b.configs[0]!.payload).toMatchObject({ payload_stop: "STOP", position_topic: "knx-actions/blinds/position", set_position_topic: "knx-actions/blinds/position/set", position_open: 100, position_closed: 0 });
    const set = b.commands.get("knx-actions/blinds/set")!;
    expect(set.handle("CLOSE")).toEqual({ ga: "3/1/1", value: true }); // DPT 1.008: true = down
    expect(set.handle("OPEN")).toEqual({ ga: "3/1/1", value: false });
    expect(set.handle("STOP")).toEqual({ ga: "3/1/2", value: true });
    expect(b.commands.get("knx-actions/blinds/position/set")!.handle("30")).toEqual({ ga: "3/1/3", value: 70 }); // HA 30 % open = KNX 70 % closed
    expect(b.states.get("house|3/1/4")![0]!.convert(70)).toBe("30");
    const plain = buildEntities(cfg({ blinds: { ...blinds, invert: false } }));
    expect(plain.commands.get("knx-actions/blinds/position/set")!.handle("30")).toEqual({ ga: "3/1/3", value: 30 });
  });

  test("a cover with only a position: OPEN and CLOSE write the position", () => {
    const b = buildEntities(cfg({ shutter: { type: "cover", name: "Shutter", position: { command: "3/1/3" } } }));
    expect(b.commands.get("knx-actions/shutter/set")!.handle("OPEN")).toMatchObject({ ga: "3/1/3", value: 0 });
    expect(b.commands.get("knx-actions/shutter/set")!.handle("CLOSE")).toMatchObject({ ga: "3/1/3", value: 100 });
    expect(b.commands.get("knx-actions/shutter/set")!.handle("STOP")).toBeUndefined();
  });

  test("sensor, binary sensor, switch and scene", () => {
    const b = buildEntities(
      cfg({
        temp: { type: "sensor", name: "Living room temperature", state: "2/1/1", unit: "°C", class: "temperature", precision: 1 },
        window: { type: "binary_sensor", name: "Basement window", state: "8/0/4", class: "window" },
        closed: { type: "binary_sensor", name: "Door closed", state: "8/0/4", invert: true },
        plug: { type: "switch", name: "Coffee machine", command: "1/1/2", state: "1/1/12" },
        movie: { type: "scene", name: "Movie night", command: "5/1/1", value: 2 },
      }),
    );
    expect(b.configs.map((c) => c.topic)).toEqual([
      "homeassistant/sensor/knx-actions/temp/config",
      "homeassistant/binary_sensor/knx-actions/window/config",
      "homeassistant/binary_sensor/knx-actions/closed/config",
      "homeassistant/switch/knx-actions/plug/config",
      "homeassistant/scene/knx-actions/movie/config",
    ]);
    expect(b.configs[0]!.payload).toMatchObject({ unit_of_measurement: "°C", device_class: "temperature" });
    expect(b.states.get("house|2/1/1")![0]!.convert(21.456)).toBe("21.5");
    const win = b.states.get("house|8/0/4")!;
    expect(win.map((s) => s.convert(true))).toEqual(["ON", "OFF"]); // window, and the inverted "closed"
    expect(b.commands.get("knx-actions/movie/set")!.handle("ON")).toEqual({ ga: "5/1/1", value: 2 });
    expect(b.commands.get("knx-actions/movie/set")!.handle("OFF")).toBeUndefined();
  });

  test("a climate entity: payload with temperature, mode, preset and action topics", () => {
    const b = buildEntities(cfg({ living_heating: climate }));
    expect(b.configs[0]!.topic).toBe("homeassistant/climate/knx-actions/living_heating/config");
    expect(b.configs[0]!.payload).toMatchObject({
      name: null,
      temperature_command_topic: "knx-actions/living_heating/temperature/set",
      temperature_state_topic: "knx-actions/living_heating/temperature/state",
      current_temperature_topic: "knx-actions/living_heating/current",
      min_temp: 10,
      max_temp: 30,
      temp_step: 0.5,
      temperature_unit: "C",
      modes: ["off", "heat"],
      mode_command_topic: "knx-actions/living_heating/mode/set",
      preset_modes: ["comfort", "away", "eco", "protection"],
      action_topic: "knx-actions/living_heating/action",
      device: { name: "Living room heating", suggested_area: "Living room" },
    });
  });

  test("climate commands: target rounded to the step and kept in range, mode on/off, preset to DPT 20.102", () => {
    const b = buildEntities(cfg({ living_heating: climate }));
    const h = (t: string, p: string) => b.commands.get(`knx-actions/living_heating/${t}`)!.handle(p);
    expect(h("temperature/set", "21.3")).toEqual({ ga: "2/2/11", value: 21.5 });
    expect(h("temperature/set", "21")).toEqual({ ga: "2/2/11", value: 21 });
    expect(h("temperature/set", "5")).toBeUndefined(); // below min
    expect(h("temperature/set", "45")).toBeUndefined();
    expect(h("temperature/set", "warm")).toBeUndefined();
    expect(h("mode/set", "off")).toEqual({ ga: "2/2/9", value: false });
    expect(h("mode/set", "heat")).toEqual({ ga: "2/2/9", value: true });
    expect(h("mode/set", "cool")).toBeUndefined(); // a heating thermostat
    expect(h("preset/set", "none")).toEqual({ ga: "2/2/1", value: 0 });
    expect(h("preset/set", "comfort")).toEqual({ ga: "2/2/1", value: 1 });
    expect(h("preset/set", "away")).toEqual({ ga: "2/2/1", value: 2 });
    expect(h("preset/set", "eco")).toEqual({ ga: "2/2/1", value: 3 });
    expect(h("preset/set", "protection")).toEqual({ ga: "2/2/1", value: 4 });
    expect(h("preset/set", "boost")).toBeUndefined();
  });

  test("climate states: setpoint, room temperature, mode, preset, heating action", () => {
    const b = buildEntities(cfg({ living_heating: climate }));
    const out = (ga: string, v: unknown) => b.states.get(`house|${ga}`)!.map((s) => [s.topic.replace("knx-actions/living_heating/", ""), s.convert(v)]);
    expect(out("2/2/12", 21.5)).toEqual([["temperature/state", "21.5"]]);
    expect(out("2/2/21", 20.84)).toEqual([["current", "20.8"]]);
    expect(out("2/2/10", true)).toEqual([["mode/state", "heat"]]);
    expect(out("2/2/10", false)).toEqual([["mode/state", "off"]]);
    expect(out("2/2/31", 0)).toEqual([["preset/state", "none"]]);
    expect(out("2/2/31", 3)).toEqual([["preset/state", "eco"]]);
    expect(out("2/2/31", 9)).toEqual([["preset/state", undefined]]);
    expect(out("2/2/41", true)).toEqual([["action", "heating"]]);
    expect(out("2/2/41", false)).toEqual([["action", "idle"]]);
  });

  test("a minimal climate (setpoint only) is always on; cooling and custom range; no status GA echoes", () => {
    const b = buildEntities(cfg({ ac: { type: "climate", name: "AC", kind: "cool", min: 16, max: 28, step: 1, setpoint: { command: "2/2/11" }, active: "2/2/41" } }));
    expect(b.configs[0]!.payload).toMatchObject({ modes: ["cool"], mode_state_topic: "knx-actions/status", mode_state_template: "{{ 'cool' }}", min_temp: 16, max_temp: 28, temp_step: 1 });
    expect(b.configs[0]!.payload.mode_command_topic).toBeUndefined();
    expect(b.configs[0]!.payload.current_temperature_topic).toBeUndefined();
    expect(b.commands.get("knx-actions/ac/temperature/set")!.handle("22.4")).toEqual({ ga: "2/2/11", value: 22, echo: { topic: "knx-actions/ac/temperature/state", text: "22" } });
    expect(b.states.get("house|2/2/41")![0]!.convert(true)).toBe("cooling");
  });

  test("prefix, base and node can be changed; entities can use another interface", () => {
    const o = discoveryOptions({ prefix: "ha", base: "house", node: "n1" });
    const b = buildEntities(cfg({ lamp: { type: "switch", name: "Lamp", command: "1/1/2", interface: "garage" } }, { knxInterfaces: [{ name: "house", host: "a" }, { name: "garage", host: "b" }] }), o);
    expect(b.configs[0]!.topic).toBe("ha/switch/n1/lamp/config");
    expect(b.commands.get("house/lamp/set")!.iface).toBe("garage");
  });
});

describe("HaDiscovery", () => {
  const make = (c: Config, known: Record<string, unknown> = {}) => {
    const sent: { topic: string; payload: string; retain?: boolean }[] = [];
    const writes: { iface: string; ga: string; value: unknown }[] = [];
    const d = new HaDiscovery(
      {
        publish: async (topic, payload, o) => void sent.push({ topic, payload, retain: o?.retain }),
        write: async (iface, ga, value) => void writes.push({ iface, ga, value }),
        stateOf: (i, g) => known[`${i}|${g}`],
      },
      c.mqtt?.discovery,
    );
    return { d, sent, writes };
  };

  test("nothing is sent before the broker is connected; connecting sends availability, configs and known states", async () => {
    const c = cfg({ kitchen_light: light });
    const { d, sent } = make(c, { "house|1/1/12": true, "house|4/1/2": 80 });
    await d.configure(c);
    expect(sent).toEqual([]);
    await d.connected();
    expect(sent[0]).toEqual({ topic: "knx-actions/status", payload: "online", retain: true });
    expect(sent.find((s) => s.topic === "homeassistant/light/knx-actions/kitchen_light/config")!.retain).toBe(true);
    expect(sent.filter((s) => s.topic === "knx-actions/kitchen_light/state").map((s) => [s.topic, s.payload])).toEqual([["knx-actions/kitchen_light/state", "ON"]]);
    expect(sent.find((s) => s.topic.endsWith("brightness/state"))!.payload).toBe("80");
  });

  test("a bus telegram publishes the new state (retained); reads are ignored", async () => {
    const c = cfg({ kitchen_light: light });
    const { d, sent } = make(c);
    await d.configure(c);
    await d.connected();
    sent.length = 0;
    await d.onTelegram(tele("1/1/12", false));
    await d.onTelegram(tele("1/1/12", true, "read"));
    await d.onTelegram(tele("9/9/9", true));
    expect(sent).toEqual([{ topic: "knx-actions/kitchen_light/state", payload: "OFF", retain: true }]);
  });

  test("an MQTT command writes to the bus; an echo state is published when there is no status GA", async () => {
    const c = cfg({ kitchen_light: light, lamp: { type: "switch", name: "Lamp", command: "1/1/2" } });
    const { d, sent, writes } = make(c);
    await d.configure(c);
    await d.connected();
    sent.length = 0;
    expect(await d.onMessage({ topic: "knx-actions/kitchen_light/set", value: "ON", payload: "ON" })).toBe(true);
    expect(await d.onMessage({ topic: "knx-actions/lamp/set", value: "OFF", payload: "OFF" })).toBe(true);
    expect(await d.onMessage({ topic: "knx-actions/other", value: 1, payload: "1" })).toBe(false);
    expect(await d.onMessage({ topic: "knx-actions/lamp/set", value: "x", payload: "x" })).toBe(true); // ours, but not a valid payload
    expect(writes).toEqual([
      { iface: "house", ga: "1/1/2", value: true },
      { iface: "house", ga: "1/1/2", value: false },
    ]);
    expect(sent).toEqual([{ topic: "knx-actions/lamp/state", payload: "OFF", retain: true }]); // the lamp has no status object
  });

  test("a failing write is logged, not thrown", async () => {
    const c = cfg({ lamp: { type: "switch", name: "Lamp", command: "1/1/2" } });
    const d = new HaDiscovery({ publish: async () => {}, write: async () => Promise.reject(new Error("bus down")) }, c.mqtt?.discovery);
    await d.configure(c);
    await expect(d.onMessage({ topic: "knx-actions/lamp/set", value: "ON", payload: "ON" })).resolves.toBe(true);
  });

  test("a reload removes entities that are gone and adds new ones", async () => {
    const c1 = cfg({ kitchen_light: light, blinds });
    const { d, sent } = make(c1);
    await d.configure(c1);
    await d.connected();
    sent.length = 0;
    await d.configure(cfg({ blinds, hall: { type: "switch", name: "Hall", command: "1/1/2" } }));
    expect(sent.find((s) => s.topic === "homeassistant/light/knx-actions/kitchen_light/config")).toEqual({ topic: "homeassistant/light/knx-actions/kitchen_light/config", payload: "", retain: true });
    expect(sent.some((s) => s.topic === "homeassistant/switch/knx-actions/hall/config" && s.payload.includes("Hall"))).toBe(true);
    expect(d.topics).toContain("knx-actions/hall/set");
    expect(d.topics).not.toContain("knx-actions/kitchen_light/set");
  });
});

describe("validation", () => {
  const errs = (c: Config) => {
    try {
      validate(c);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  test("good entities", () => {
    expect(errs(cfg({ kitchen_light: light, blinds, plug: { type: "switch", name: "Plug", command: "1/1/2" } }))).toBe("");
  });
  test("needs mqtt.discovery and a KNX interface", () => {
    expect(errs(cfg({ a: light }, { mqtt: { url: "mqtt://b" } }))).toMatch(/entities need "mqtt: \{ discovery: \{\} \}"/);
    expect(errs(cfg({ a: light }, { knxInterfaces: [] }))).toMatch(/need a KNX interface/);
    expect(errs(cfg({ a: light }, { mqtt: { url: "mqtt://b", discovery: { prefix: "a b" } } }))).toMatch(/discovery\.prefix must be text without spaces/);
  });
  test("per type: required fields, unknown GAs, names, ids", () => {
    expect(errs(cfg({ a: { type: "light", name: "A" } }))).toMatch(/entities\.a\.command must be a group address/);
    expect(errs(cfg({ a: { type: "light", name: "A", command: "9/9/9" } }))).toMatch(/9\/9\/9 must be listed in groupAddresses/);
    expect(errs(cfg({ a: { type: "light", name: "A", command: "1/1/2", brightness: { state: "4/1/2" } } }))).toMatch(/brightness\.command must be a group address/);
    expect(errs(cfg({ a: { type: "cover", name: "A" } }))).toMatch(/needs "move"/);
    expect(errs(cfg({ a: { type: "sensor", name: "A" } }))).toMatch(/entities\.a\.state must be a group address/);
    expect(errs(cfg({ a: { type: "scene", name: "A", command: "5/1/1" } }))).toMatch(/needs "value"/);
    expect(errs(cfg({ a: { type: "fan", name: "A" } }))).toMatch(/type must be one of/);
    expect(errs(cfg({ a: { type: "switch", command: "1/1/2" } }))).toMatch(/needs "name"/);
    expect(errs(cfg({ A: { type: "switch", name: "A", command: "1/1/2" } }))).toMatch(/the id must be lower case/);
    expect(errs(cfg({ a: { type: "switch", name: "Same", command: "1/1/2" }, b: { type: "switch", name: "same", command: "1/1/2" } }))).toMatch(/already used by entities\.a/);
    expect(errs(cfg({ a: { type: "switch", name: "A", command: "1/1/2", brightness: { command: "4/1/1" } } }))).toMatch(/brightness doesn't apply to a switch/);
    expect(errs(cfg({ a: { type: "switch", name: "A", command: "1/1/2", interface: "x" } }))).toMatch(/unknown interface "x"/);
    // climate
    expect(errs(cfg({ a: climate }))).toBe("");
    expect(errs(cfg({ a: { type: "climate", name: "A" } }))).toMatch(/entities\.a\.setpoint must be a mapping/);
    expect(errs(cfg({ a: { type: "climate", name: "A", setpoint: { command: "2/2/11" }, kind: "dry" } }))).toMatch(/kind must be "heat" or "cool"/);
    expect(errs(cfg({ a: { type: "climate", name: "A", setpoint: { command: "2/2/11" }, min: 25, max: 20 } }))).toMatch(/min must be below max/);
    expect(errs(cfg({ a: { type: "climate", name: "A", setpoint: { command: "2/2/11" }, step: 0 } }))).toMatch(/step must be 0.1-5/);
    expect(errs(cfg({ a: { type: "climate", name: "A", setpoint: { command: "2/2/11" }, preset: { state: "2/2/31" } } }))).toMatch(/preset\.command must be a group address/);
    expect(errs(cfg({ a: { type: "climate", name: "A", setpoint: { command: "2/2/11" }, command: "1/1/2" } }))).toMatch(/command doesn't apply to a climate/);
  });
});
