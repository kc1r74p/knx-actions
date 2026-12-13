// Group addresses -> proposed `entities` (lights, covers, thermostats, sensors, contacts) for Home Assistant discovery.
// Guesswork from what an ETS export reliably holds: the group address names, the group range names and the DPTs. German and
// English naming schemes are understood. The output is a proposal for a human to read: nothing is switched on without a look.
// ETS 6 "Functions" and room data are not used (their layout isn't verified here).

import { dptInfo } from "./dpt";
import type { GroupAddress } from "./project";
import { q } from "./yaml";

/** An entity as knx-actions' `entities` config wants it (see docs/integrations.md "Entities"). */
export type Entity = Record<string, unknown> & { type: string; name: string };
export interface Suggestion {
  id: string;
  entity: Entity;
  /** GAs it uses, for the comment. */
  gas: string[];
}

// Things a voice assistant must never be able to switch (only read): doors, locks, garage doors, alarms, heaters, stoves, saunas, bells.
const NEVER = /(t(ü|ue)r|\btur\b|\bdoor|tor\b|garage|schloss|lock|riegel|alarm|sirene|siren|sauna|herd|backofen|oven|stove|ofen|heizstab|heater|boiler|klingel|bell|rauchmelder|smoke|panik|panic|not-?aus)/i;
const LIGHT = /(licht|light|lampe|lamp|leuchte|spot|\bled\b|decke|pendel|stehlampe|beleuchtung|downlight|strahler)/i;
const SOCKET = /(steckdose|socket|plug|pumpe|pump|zirkulation|circulation)/i;
const COVER = /(jalousie|rollo|rolladen|raffstore|blind|shutter|shade|markise|awning|beschattung|behang|vorhang|curtain)/i;
const WINDOW = /(fenster|window|dachfenster|skylight)/i;
const DOOR = /(t(ü|ue)r|\btur\b|\bdoor)/i;
const GARAGE = /(garage|tor\b)/i;
const MOTION = /(pr[aä]senz|presence|bewegung|motion|occupan)/i;

/** Words that name a role, not a device: they are removed to get the device's name. */
const ROLE_WORDS =
  /\b(status|rückmeldung|rueckmeldung|rm|feedback|state|schalten|schaltbefehl|switching|switch|on\/off|ein\/aus|dimmen|dimmwert|dimming|dimm value|dim value|dimmer|helligkeitswert|helligkeit|brightness|wert|value|auf\/ab|auf-ab|up\/down|fahren|move|stop|stopp|schritt|step|position|höhe|hoehe|height|lamelle|slat|sollwert|soll|setpoint|set point|istwert|ist|raumtemperatur|temperatur|temperature|betriebsart|hvac mode|mode|freigabe|enable|feuchte|feuchtigkeit|humidity|lux|beleuchtungsstärke|leistung|power|kontakt|contact|zustand|cmd|command)\b/gi;
const STATUS = /(status|rückmeldung|rueckmeldung|\brm\b|feedback|state|zustand|\bist\b|istwert)/i;

interface Part {
  ga: GroupAddress;
  dpt: string;
  /** The words this GA is described by: its range names and its name. */
  text: string;
  status: boolean;
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ß/g, "ss")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");

/** The device's name from a GA name: role words and separators removed, "Wohnzimmer Decke - Schalten" -> "Wohnzimmer Decke". */
export function deviceName(name: string): string {
  const n = name
    .replace(ROLE_WORDS, " ")
    .replace(/[-_:/|,;]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return n;
}

const title = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Usable GAs (a DPT knxultimate knows) with the words that describe them. */
function parts(gas: GroupAddress[]): Part[] {
  const out: Part[] = [];
  for (const ga of gas) {
    if (!ga.dpt || !ga.dpt.includes(".") || !dptInfo(ga.dpt).known) continue;
    const text = `${ga.ranges.join(" ")} ${ga.name}`;
    out.push({ ga, dpt: dptInfo(ga.dpt).dpt, text, status: STATUS.test(text) });
  }
  return out;
}

/**
 * Propose entities. Group addresses with the same device name (the GA name minus role words) belong together; which entity they form
 * follows from their DPTs and from words in the names. Doors, locks, garage doors, alarms, heaters and stoves never become something that can
 * be switched: only their contacts and sensors are suggested (read-only).
 */
export function suggestEntities(gas: GroupAddress[]): Suggestion[] {
  const groups = new Map<string, Part[]>();
  for (const p of parts(gas)) {
    const dev = deviceName(p.ga.name);
    if (!dev) continue;
    const key = slug(dev);
    if (!key) continue;
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }

  const out: Suggestion[] = [];
  const used = new Set<string>();
  const add = (key: string, entity: Entity, from: GroupAddress[]) => {
    let id = key;
    for (let n = 2; used.has(id); n++) id = `${key}_${n}`;
    used.add(id);
    out.push({ id, entity, gas: from.map((g) => g.ga) });
  };
  /** The first GA of a DPT in a group, command (not a status) or status. */
  const pick = (ps: Part[], re: RegExp, status: boolean, words?: RegExp) => ps.find((p) => re.test(p.dpt) && p.status === status && (!words || words.test(p.text)));

  for (const [key, ps] of groups) {
    const name = title(deviceName(ps[0]!.ga.name));
    const text = ps.map((p) => p.text).join(" ");
    const risky = NEVER.test(text); // only readable: a sensor or a contact is fine, a command is not

    // blinds, shutters, awnings: up/down (1.008), optional stop and position
    const move = pick(ps, /^1\.008$/, false);
    const pos = pick(ps, /^5\.001$/, false, COVER);
    if (!risky && (move || (pos && COVER.test(text)))) {
      const posState = pick(ps, /^5\.001$/, true);
      const stop = pick(ps, /^1\.007$/, false);
      add(
        key,
        {
          type: "cover",
          name,
          ...(move && { move: move.ga.ga }),
          ...(stop && { stop: stop.ga.ga }),
          ...(pos && { position: { command: pos.ga.ga, ...(posState && { state: posState.ga.ga }) } }),
        },
        [move, stop, pos, posState].filter((x): x is Part => !!x).map((x) => x.ga),
      );
      continue;
    }

    // thermostats: a setpoint (9.001) with "Soll" / "setpoint" in its name
    const sp = pick(ps, /^9\.001$/, false, /(soll|setpoint|set point)/i);
    if (!risky && sp) {
      const spState = ps.find((p) => p.dpt === "9.001" && p.status && /(soll|setpoint|set point)/i.test(p.text));
      const temp = ps.find((p) => p.dpt === "9.001" && p !== sp && p !== spState && !/(soll|setpoint|set point)/i.test(p.text));
      const mode = pick(ps, /^20\.102$/, false);
      const modeState = pick(ps, /^20\.102$/, true);
      add(
        key,
        {
          type: "climate",
          name: `${name} heating`,
          setpoint: { command: sp.ga.ga, ...(spState && { state: spState.ga.ga }) },
          ...(temp && { temperature: temp.ga.ga }),
          ...(mode && { preset: { command: mode.ga.ga, ...(modeState && { state: modeState.ga.ga }) } }),
        },
        [sp, spState, temp, mode, modeState].filter((x): x is Part => !!x).map((x) => x.ga),
      );
      continue;
    }

    // lights and sockets: a switch (1.001) and a lighting or socket word, or a dim value
    const sw = pick(ps, /^1\.001$/, false);
    const swState = pick(ps, /^1\.001$/, true);
    const dim = pick(ps, /^5\.001$/, false, /(dimm|dim\b|helligkeit|brightness)/i);
    if (!risky && sw && (LIGHT.test(text) || dim)) {
      const dimState = ps.find((p) => p.dpt === "5.001" && p.status && /(dimm|dim\b|helligkeit|brightness)/i.test(p.text));
      add(
        key,
        { type: "light", name, command: sw.ga.ga, ...(swState && { state: swState.ga.ga }), ...(dim && { brightness: { command: dim.ga.ga, ...(dimState && { state: dimState.ga.ga }) } }) },
        [sw, swState, dim, dimState].filter((x): x is Part => !!x).map((x) => x.ga),
      );
      continue;
    }
    if (!risky && sw && SOCKET.test(text)) {
      add(key, { type: "switch", name, command: sw.ga.ga, ...(swState && { state: swState.ga.ga }) }, [sw, swState].filter((x): x is Part => !!x).map((x) => x.ga));
      continue;
    }

    // read-only values: temperature, humidity, brightness (lux), power; contacts and presence. They keep the name ETS gives them.
    for (const p of ps) {
      const nm = p.ga.name.replace(/\s+/g, " ").trim();
      const id = slug(nm);
      if (p.dpt === "9.001" && !/(soll|setpoint)/i.test(p.text)) add(id, { type: "sensor", name: nm, state: p.ga.ga, unit: "°C", class: "temperature", precision: 1 }, [p.ga]);
      else if (p.dpt === "9.007") add(id, { type: "sensor", name: nm, state: p.ga.ga, unit: "%", class: "humidity", precision: 0 }, [p.ga]);
      else if (p.dpt === "9.004") add(id, { type: "sensor", name: nm, state: p.ga.ga, unit: "lx", class: "illuminance", precision: 0 }, [p.ga]);
      else if (p.dpt === "14.056" || p.dpt === "9.024") add(id, { type: "sensor", name: nm, state: p.ga.ga, unit: p.dpt === "9.024" ? "kW" : "W", class: "power", precision: p.dpt === "9.024" ? 2 : 0 }, [p.ga]);
      else if (p.dpt === "1.019" && !p.status) add(deviceKey(p), { type: "binary_sensor", name: title(deviceName(p.ga.name)) || nm, state: p.ga.ga, ...(WINDOW.test(p.text) ? { class: "window" } : GARAGE.test(p.text) ? { class: "garage_door" } : DOOR.test(p.text) ? { class: "door" } : {}) }, [p.ga]);
      else if (p.dpt === "1.018" && MOTION.test(p.text)) add(deviceKey(p), { type: "binary_sensor", name: title(deviceName(p.ga.name)) || nm, state: p.ga.ga, class: "motion" }, [p.ga]);
    }
  }
  return out.sort((a, b) => Math.min(...a.gas.map(num)) - Math.min(...b.gas.map(num)));
}

const deviceKey = (p: Part) => slug(deviceName(p.ga.name)) || slug(p.ga.name);

const num = (ga: string) => {
  const [m, mi, s] = ga.split("/").map(Number);
  return (m! << 11) | (mi! << 8) | s!;
};

const flow = (v: unknown, key = ""): string =>
  v && typeof v === "object"
    ? `{ ${Object.entries(v).map(([k, x]) => `${k}: ${flow(x, k)}`).join(", ")} }`
    : typeof v === "string"
      ? /^[0-9]+\/[0-9]+\/[0-9]+$/.test(v) || ((key === "type" || key === "class") && /^[a-z_]+$/.test(v))
        ? v
        : q(v)
      : String(v);

/** The `entities:` block, one line per entity (flow style, like the examples). `commented`: every line starts with "# ". */
export function entitiesYaml(s: Suggestion[], commented: boolean): string[] {
  const c = commented ? "# " : "";
  return [`${c}entities:`, ...s.flatMap((x) => [`${c}  ${x.id}: ${flow(x.entity)}`])];
}

/** Starter rules built from the suggestions, as commented lines: a verified switch-off and blinds at sunset. */
export function suggestedRules(s: Suggestion[]): string[] {
  const r: string[] = [];
  const light = s.find((x) => x.entity.type === "light" && x.entity.state);
  if (light) {
    r.push(
      `#   - name: ${q(`${light.entity.name} off at 23:30 (confirmed by its status object)`)}`,
      `#     when: { type: schedule, at: "23:30" }`,
      `#     then:`,
      `#       - { action: write, ga: ${light.entity.command}, value: false, verify: { ga: ${light.entity.state}, retries: 2 } }`,
    );
  }
  const cover = s.find((x) => x.entity.type === "cover" && x.entity.move);
  if (cover) {
    r.push(
      `#   - name: ${q(`${cover.entity.name} down 15 minutes after sunset`)}`,
      `#     when: { type: schedule, at: sunset+15m }   # needs location`,
      `#     then:`,
      `#       - { action: write, ga: ${cover.entity.move}, value: true }   # DPT 1.008: true = down`,
    );
  }
  return r;
}
