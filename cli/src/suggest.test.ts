import { describe, expect, test } from "bun:test";
import { parseConfig, substituteEnv, validate } from "../../src/core/config";
import type { GroupAddress, Project } from "./project";
import { deviceName, entitiesYaml, suggestedRules, suggestEntities } from "./suggest";
import { toYaml } from "./yaml";

let next = 0;
/** A group address as the importer reads it: ranges outermost first, a DPT, a name. */
const ga = (name: string, dpt: string | undefined, ranges: string[] = [], address = ++next): GroupAddress => ({
  address,
  ga: `${address >> 11}/${(address >> 8) & 7}/${address & 0xff}`,
  etsAddress: String(address),
  name,
  dpt,
  ranges,
});
const by = (s: ReturnType<typeof suggestEntities>, id: string) => s.find((x) => x.id === id)?.entity;
const gaOf = (list: GroupAddress[], name: string, range?: string) => list.find((g) => g.name === name && (!range || g.ranges.includes(range)))!.ga;

describe("deviceName", () => {
  test("role words and separators go, German and English", () => {
    expect(deviceName("Wohnzimmer Decke - Schalten")).toBe("Wohnzimmer Decke");
    expect(deviceName("Wohnzimmer Rollo Auf/Ab")).toBe("Wohnzimmer Rollo");
    expect(deviceName("Kitchen light: brightness value")).toBe("Kitchen light");
    expect(deviceName("Bad Sollwert Status")).toBe("Bad");
    expect(deviceName("Außentemperatur")).toBe("Außentemperatur"); // inside a word: kept
  });
});

describe("suggestEntities", () => {
  test("a German Eibmarkt-style project: a dimmable light, a blind, a thermostat", () => {
    const gas = [
      ga("Wohnzimmer Decke", "1.001", ["Licht", "Schalten"]),
      ga("Wohnzimmer Decke", "1.001", ["Licht", "Status"]),
      ga("Wohnzimmer Decke", "5.001", ["Licht", "Dimmwert"]),
      ga("Wohnzimmer Decke", "5.001", ["Licht", "Dimmwert Status"]),
      ga("Wohnzimmer Decke", "3.007", ["Licht", "Dimmen"]), // relative dimming: not used
      ga("Wohnzimmer Rollo Auf/Ab", "1.008", ["Beschattung"]),
      ga("Wohnzimmer Rollo Stopp", "1.007", ["Beschattung"]),
      ga("Wohnzimmer Rollo Position", "5.001", ["Beschattung"]),
      ga("Wohnzimmer Rollo Position Status", "5.001", ["Beschattung"]),
      ga("Wohnzimmer Sollwert", "9.001", ["Heizung"]),
      ga("Wohnzimmer Sollwert Status", "9.001", ["Heizung"]),
      ga("Wohnzimmer Raumtemperatur", "9.001", ["Heizung"]),
      ga("Wohnzimmer Betriebsart", "20.102", ["Heizung"]),
      ga("Wohnzimmer Betriebsart Status", "20.102", ["Heizung"]),
    ];
    const s = suggestEntities(gas);
    expect(s.map((x) => x.id).sort()).toEqual(["wohnzimmer", "wohnzimmer_decke", "wohnzimmer_rollo"]);
    expect(by(s, "wohnzimmer_decke")).toEqual({
      type: "light",
      name: "Wohnzimmer Decke",
      command: gaOf(gas, "Wohnzimmer Decke", "Schalten"),
      state: gaOf(gas, "Wohnzimmer Decke", "Status"),
      brightness: { command: gaOf(gas, "Wohnzimmer Decke", "Dimmwert"), state: gaOf(gas, "Wohnzimmer Decke", "Dimmwert Status") },
    });
    expect(by(s, "wohnzimmer_rollo")).toEqual({
      type: "cover",
      name: "Wohnzimmer Rollo",
      move: gaOf(gas, "Wohnzimmer Rollo Auf/Ab"),
      stop: gaOf(gas, "Wohnzimmer Rollo Stopp"),
      position: { command: gaOf(gas, "Wohnzimmer Rollo Position"), state: gaOf(gas, "Wohnzimmer Rollo Position Status") },
    });
    expect(by(s, "wohnzimmer")).toEqual({
      type: "climate",
      name: "Wohnzimmer heating",
      setpoint: { command: gaOf(gas, "Wohnzimmer Sollwert"), state: gaOf(gas, "Wohnzimmer Sollwert Status") },
      temperature: gaOf(gas, "Wohnzimmer Raumtemperatur"),
      preset: { command: gaOf(gas, "Wohnzimmer Betriebsart"), state: gaOf(gas, "Wohnzimmer Betriebsart Status") },
    });
  });

  test("an English project, a plain light without a status object, a socket", () => {
    const gas = [
      ga("Kitchen light - switch", "1.001"),
      ga("Kitchen light - brightness value", "5.001"),
      ga("Hall ceiling light switch", "1.001"),
      ga("Hall ceiling light status", "1.001"),
      ga("Coffee machine socket switch", "1.001"),
    ];
    const s = suggestEntities(gas);
    expect(by(s, "kitchen_light")).toMatchObject({ type: "light", name: "Kitchen light", brightness: { command: gas[1]!.ga } });
    expect(by(s, "kitchen_light")!.state).toBeUndefined();
    expect(by(s, "hall_ceiling_light")).toMatchObject({ type: "light", command: gas[2]!.ga, state: gas[3]!.ga });
    expect(by(s, "coffee_machine_socket")).toMatchObject({ type: "switch", command: gas[4]!.ga });
  });

  test("sensors and contacts keep their ETS names", () => {
    const gas = [
      ga("Außentemperatur", "9.001"),
      ga("Bad Luftfeuchte", "9.007"),
      ga("Garten Helligkeit", "9.004"),
      ga("Hauptzähler Leistung", "14.056"),
      ga("Fenster Bad Kontakt", "1.019"),
      ga("Flur Präsenz", "1.018"),
    ];
    const s = suggestEntities(gas);
    expect(by(s, "aussentemperatur")).toMatchObject({ type: "sensor", name: "Außentemperatur", unit: "°C", class: "temperature" });
    expect(by(s, "bad_luftfeuchte")).toMatchObject({ unit: "%", class: "humidity" });
    expect(by(s, "garten_helligkeit")).toMatchObject({ unit: "lx", class: "illuminance" });
    expect(by(s, "hauptzaehler_leistung")).toMatchObject({ unit: "W", class: "power" });
    expect(by(s, "fenster_bad")).toMatchObject({ type: "binary_sensor", name: "Fenster Bad", class: "window" });
    expect(by(s, "flur_praesenz")).toMatchObject({ type: "binary_sensor", name: "Flur Präsenz", class: "motion" });
  });

  test("doors, locks, garage doors, alarms, heaters and stoves are never switchable; their contacts are read-only", () => {
    const gas = [
      ga("Garagentor Auf/Ab", "1.008"),
      ga("Garagentor Kontakt", "1.019"),
      ga("Haustür Schloss", "1.001"),
      ga("Alarmanlage Licht Schalten", "1.001"),
      ga("Heizstab Bad Schalten", "1.001"),
      ga("Herd Küche Steckdose Schalten", "1.001"),
      ga("Sauna Licht Schalten", "1.001"),
      ga("Klingel Licht Schalten", "1.001"),
      ga("Terrassentür Kontakt", "1.019"),
    ];
    const s = suggestEntities(gas);
    expect(s.map((x) => x.entity.type).filter((t) => t !== "binary_sensor")).toEqual([]);
    expect(s.map((x) => x.entity.class).sort()).toEqual(["door", "garage_door"]);
  });

  test("unknown DPTs, missing DPTs, and unrelated GAs give nothing; ids stay unique", () => {
    expect(suggestEntities([ga("Wohnzimmer Decke", undefined), ga("Wohnzimmer Decke", "5"), ga("Wohnzimmer Decke", "999.999"), ga("Szene Abend", "17.001"), ga("Zentral aus", "1.001")])).toEqual([]);
    const s = suggestEntities([ga("Bad Licht", "1.001", ["EG"]), ga("Bad  Licht ", "1.001", ["OG"]), ga("Bad-Licht", "1.001", ["DG"])]);
    expect(new Set(s.map((x) => x.id)).size).toBe(s.length);
  });
});

describe("output", () => {
  const project = (gas: GroupAddress[]): Project => ({ id: "P-0001", name: "Haus", style: "ThreeLevel", groupAddresses: gas });
  const gas = [
    ga("Wohnzimmer Decke", "1.001", ["Licht", "Schalten"], 0x0101),
    ga("Wohnzimmer Decke", "1.001", ["Licht", "Status"], 0x0102),
    ga("Wohnzimmer Rollo Auf/Ab", "1.008", ["Beschattung"], 0x0103),
    ga("Wohnzimmer Sollwert", "9.001", ["Heizung"], 0x0104),
    ga("Wohnzimmer Raumtemperatur", "9.001", ["Heizung"], 0x0105),
  ];

  test("the starter config has a commented entities block and rules from the proposal", () => {
    const yaml = toYaml(project(gas), { date: "2026-01-01" });
    expect(yaml).toContain("# entities:");
    expect(yaml).toContain("#   wohnzimmer_decke: { type: light, name: \"Wohnzimmer Decke\"");
    expect(yaml).toContain('#   - name: "Wohnzimmer Decke off at 23:30 (confirmed by its status object)"');
    expect(yaml).toContain('#   - name: "Wohnzimmer Rollo down 15 minutes after sunset"');
    expect(yaml).toContain("Doors, locks, garage doors, alarms and heaters are never offered as switchable");
  });

  test("uncommenting the block gives a config the server accepts", () => {
    const yaml = toYaml(project(gas), { date: "2026-01-01" });
    const lines = yaml.split("\n");
    const at = lines.findIndex((l) => l === "# entities:");
    const block: string[] = [];
    for (let i = at; i < lines.length && lines[i]!.startsWith("#"); i++) block.push(lines[i]!.replace(/^# ?/, ""));
    const cfg = substituteEnv(parseConfig(`${yaml}\nmqtt: { url: "mqtt://broker", discovery: {} }\n${block.join("\n")}\n`), {});
    expect(() => validate(cfg)).not.toThrow();
    expect(Object.keys(cfg.entities ?? {})).toEqual(["wohnzimmer_decke", "wohnzimmer_rollo", "wohnzimmer"]);
  });

  test("--entities prints just the block, uncommented, and it validates next to the group addresses", () => {
    const only = toYaml(project(gas), { entities: true });
    expect(only).toContain("\nentities:\n");
    const snippet = toYaml(project(gas), { snippet: true });
    const cfg = substituteEnv(parseConfig(`knxInterfaces: [{ name: house, host: 192.168.1.10 }]\n${snippet}\nmqtt: { url: "mqtt://broker", discovery: {} }\n${only}`), {});
    expect(() => validate(cfg)).not.toThrow();
    expect(toYaml(project([ga("Zentral", "1.001")]), { entities: true })).toContain("no lights, covers, thermostats or sensors recognized");
  });

  test("no proposal, no block", () => {
    expect(toYaml(project([ga("Zentral", "1.001")]), {})).not.toContain("entities:");
    expect(entitiesYaml([], true)).toEqual(["# entities:"]);
    expect(suggestedRules([])).toEqual([]);
  });
});
