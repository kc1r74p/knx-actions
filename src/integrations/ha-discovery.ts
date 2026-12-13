// Home Assistant MQTT discovery for the top-level `entities`: lights, switches, covers, sensors, binary sensors and
// scenes show up in HA with no YAML there, and from HA in Alexa, Google Home and HomeKit.
//   KNX telegram on a state GA  ->  <base>/<id>/state  (retained)        -> HA shows the real state
//   HA command (voice, app)     ->  <base>/<id>/set    -> write the GA   -> actuator switches
// Each entity is its own HA device (named like the entity), so voice assistants hear "Kitchen light", not "KNX house Kitchen light".
// The pure part (`buildEntities`) is separate from the class that talks MQTT, so it is tested without a broker.

import type { Config, DiscoveryConfig, EntityConfig } from "../core/config";
import type { KnxTelegram, MqttMessage } from "../core/events";
import { log } from "../core/log";

export interface DiscoveryOptions {
  prefix: string;
  base: string;
  node: string;
  name: string;
}

export const discoveryOptions = (d?: DiscoveryConfig): DiscoveryOptions => ({
  prefix: d?.prefix ?? "homeassistant",
  base: d?.base ?? "knx-actions",
  node: d?.node ?? "knx-actions",
  name: d?.name ?? "KNX house",
});

/** One write to the bus, and the state to publish right away when the entity has no state GA. */
export interface Write {
  ga: string;
  value: unknown;
  echo?: { topic: string; text: string };
}

export interface StateOut {
  topic: string;
  /** The text to publish for a bus value, undefined to publish nothing. */
  convert(v: unknown): string | undefined;
}

export interface Built {
  /** Discovery messages: topic, component and the JSON payload. */
  configs: { id: string; topic: string; payload: Record<string, unknown> }[];
  /** Command topic -> what a payload does (undefined: ignored). */
  commands: Map<string, { iface: string; handle(payload: string): Write | undefined }>;
  /** `<interface>|<ga>` -> state topics fed by it. */
  states: Map<string, StateOut[]>;
}

const truthy = (v: unknown) => v === true || v === 1 || v === "1" || (typeof v === "string" && /^(true|on)$/i.test(v));
const onOff = (v: unknown) => (truthy(v) ? "ON" : "OFF");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);
const pct = (v: unknown) => {
  const n = num(v);
  return n === undefined ? undefined : String(Math.round(Math.min(100, Math.max(0, n))));
};

/** The discovery messages, command handlers and state routes of the configured entities. */
export function buildEntities(cfg: Config, o = discoveryOptions(cfg.mqtt?.discovery)): Built {
  const out: Built = { configs: [], commands: new Map(), states: new Map() };
  const first = cfg.knxInterfaces?.[0]?.name ?? "";
  for (const [id, e] of Object.entries(cfg.entities ?? {})) {
    const iface = e.interface ?? first;
    const t = (sub: string) => `${o.base}/${id}/${sub}`;
    const feed = (ga: string | undefined, topic: string, convert: StateOut["convert"]) => {
      if (!ga) return;
      const k = `${iface}|${ga}`;
      out.states.set(k, [...(out.states.get(k) ?? []), { topic, convert }]);
    };
    const command = (topic: string, handle: (payload: string) => Write | undefined) => out.commands.set(topic, { iface, handle });
    const common: Record<string, unknown> = {
      name: null, // the device's own name: the entity is its main feature
      unique_id: `${o.node}_${id}`,
      availability_topic: `${o.base}/status`,
      device: { identifiers: [`${o.node}_${id}`], name: e.name, manufacturer: "knx-actions", model: `KNX ${e.type}`, ...(e.area && { suggested_area: e.area }) },
    };
    const config = (component: string, extra: Record<string, unknown>) =>
      out.configs.push({ id, topic: `${o.prefix}/${component}/${o.node}/${id}/config`, payload: { ...common, ...extra } });
    // on/off command; without a state GA the state is assumed (echo)
    const onOffCommand = (ga: string, hasState: boolean) =>
      command(t("set"), (p) => (/^(on|off)$/i.test(p) ? { ga, value: /^on$/i.test(p), ...(!hasState && { echo: { topic: t("state"), text: p.toUpperCase() } }) } : undefined));

    switch (e.type) {
      case "light":
      case "switch": {
        onOffCommand(e.command!, !!e.state);
        feed(e.state, t("state"), onOff);
        const extra: Record<string, unknown> = { command_topic: t("set"), state_topic: t("state"), payload_on: "ON", payload_off: "OFF" };
        if (e.type === "light" && e.brightness) {
          const b = e.brightness;
          command(t("brightness/set"), (p) => {
            const v = num(p);
            return v === undefined || v < 0 || v > 100 ? undefined : { ga: b.command, value: Math.round(v), ...(!b.state && { echo: { topic: t("brightness/state"), text: String(Math.round(v)) } }) };
          });
          feed(b.state, t("brightness/state"), pct);
          Object.assign(extra, { brightness_command_topic: t("brightness/set"), brightness_state_topic: t("brightness/state"), brightness_scale: 100 });
        }
        if (e.type === "light" && e.colorTemp) {
          const c = e.colorTemp;
          command(t("color_temp/set"), (p) => {
            const v = num(p);
            return v === undefined || v < 1000 || v > 10000 ? undefined : { ga: c.command, value: Math.round(v), ...(!c.state && { echo: { topic: t("color_temp/state"), text: String(Math.round(v)) } }) };
          });
          feed(c.state, t("color_temp/state"), (v) => (num(v) === undefined ? undefined : String(Math.round(num(v)!))));
          Object.assign(extra, {
            color_temp_kelvin: true,
            color_temp_command_topic: t("color_temp/set"),
            color_temp_state_topic: t("color_temp/state"),
            min_color_temp_kelvin: c.min ?? 2200,
            max_color_temp_kelvin: c.max ?? 6500,
          });
        }
        config(e.type, extra);
        break;
      }
      case "cover": {
        // KNX position: 0 % = open (top). HA: 100 = open. inverted unless `invert: false`.
        const inv = e.invert !== false;
        const toHa = (n: number) => String(Math.round(inv ? 100 - n : n));
        const toKnx = (n: number) => Math.round(inv ? 100 - n : n);
        const extra: Record<string, unknown> = { command_topic: t("set"), payload_open: "OPEN", payload_close: "CLOSE" };
        const pos = e.position;
        command(t("set"), (p) => {
          const cmd = p.toUpperCase();
          if (cmd === "STOP") return e.stop ? { ga: e.stop, value: true } : undefined;
          if (cmd !== "OPEN" && cmd !== "CLOSE") return undefined;
          if (e.move) return { ga: e.move, value: cmd === "CLOSE" }; // DPT 1.008: true = down
          if (!pos) return undefined;
          const ha = cmd === "OPEN" ? 100 : 0;
          return { ga: pos.command, value: toKnx(ha), ...(!pos.state && { echo: { topic: t("position"), text: String(ha) } }) };
        });
        if (e.stop) extra.payload_stop = "STOP";
        if (pos) {
          command(t("position/set"), (p) => {
            const v = num(p);
            return v === undefined || v < 0 || v > 100 ? undefined : { ga: pos.command, value: toKnx(v), ...(!pos.state && { echo: { topic: t("position"), text: String(Math.round(v)) } }) };
          });
          feed(pos.state, t("position"), (v) => (num(v) === undefined ? undefined : toHa(Math.min(100, Math.max(0, num(v)!)))));
          Object.assign(extra, { position_topic: t("position"), set_position_topic: t("position/set"), position_open: 100, position_closed: 0 });
        }
        config("cover", extra);
        break;
      }
      case "sensor": {
        const p = e.precision;
        feed(e.state, t("state"), (v) => {
          const n = num(v);
          return n === undefined ? (v === undefined || v === null ? undefined : String(v)) : p === undefined ? String(n) : n.toFixed(p);
        });
        config("sensor", { state_topic: t("state"), ...(e.unit && { unit_of_measurement: e.unit }), ...(e.class && { device_class: e.class }) });
        break;
      }
      case "binary_sensor":
        feed(e.state, t("state"), (v) => (e.invert ? (truthy(v) ? "OFF" : "ON") : onOff(v)));
        config("binary_sensor", { state_topic: t("state"), payload_on: "ON", payload_off: "OFF", ...(e.class && { device_class: e.class }) });
        break;
      case "climate": {
        const kind = e.kind ?? "heat";
        const sp = e.setpoint!;
        const min = e.min ?? 10;
        const max = e.max ?? 30;
        const step = e.step ?? 0.5;
        const one = (n: number) => String(Math.round(n * 10) / 10);
        const extra: Record<string, unknown> = {
          temperature_command_topic: t("temperature/set"),
          temperature_state_topic: t("temperature/state"),
          min_temp: min,
          max_temp: max,
          temp_step: step,
          precision: 0.1,
          temperature_unit: "C",
        };
        // target temperature: rounded to the step, inside the range
        command(t("temperature/set"), (p) => {
          const v = num(p);
          if (v === undefined || v < min || v > max) return undefined;
          const r = Math.round((Math.round(v / step) * step) * 100) / 100;
          return { ga: sp.command, value: r, ...(!sp.state && { echo: { topic: t("temperature/state"), text: one(r) } }) };
        });
        feed(sp.state, t("temperature/state"), (v) => (num(v) === undefined ? undefined : one(num(v)!)));
        if (e.temperature) {
          feed(e.temperature, t("current"), (v) => (num(v) === undefined ? undefined : one(num(v)!)));
          extra.current_temperature_topic = t("current");
        }
        if (e.enable) {
          const en = e.enable;
          Object.assign(extra, { modes: ["off", kind], mode_command_topic: t("mode/set"), mode_state_topic: t("mode/state") });
          command(t("mode/set"), (p) => {
            const m = p.toLowerCase();
            if (m !== "off" && m !== kind) return undefined;
            return { ga: en.command, value: m !== "off", ...(!en.state && { echo: { topic: t("mode/state"), text: m } }) };
          });
          feed(en.state, t("mode/state"), (v) => (truthy(v) ? kind : "off"));
        } else {
          // always on: HA wants a mode, so show the one mode (a template that ignores the retained availability message)
          Object.assign(extra, { modes: [kind], mode_state_topic: `${o.base}/status`, mode_state_template: `{{ '${kind}' }}` });
        }
        if (e.preset) {
          const pr = e.preset;
          // DPT 20.102 HVAC mode <-> HA preset: Auto is "none"
          const names = ["none", "comfort", "away", "eco", "protection"];
          Object.assign(extra, { preset_modes: names.slice(1), preset_mode_command_topic: t("preset/set"), preset_mode_state_topic: t("preset/state") });
          command(t("preset/set"), (p) => {
            const i = names.indexOf(p.toLowerCase());
            return i < 0 ? undefined : { ga: pr.command, value: i, ...(!pr.state && { echo: { topic: t("preset/state"), text: names[i]! } }) };
          });
          feed(pr.state, t("preset/state"), (v) => (typeof num(v) === "number" ? names[num(v)!] : undefined));
        }
        if (e.active) {
          feed(e.active, t("action"), (v) => (truthy(v) ? (kind === "cool" ? "cooling" : "heating") : "idle"));
          extra.action_topic = t("action");
        }
        config("climate", extra);
        break;
      }
      case "scene":
        command(t("set"), (p) => (/^on$/i.test(p) ? { ga: e.command!, value: e.value } : undefined));
        config("scene", { command_topic: t("set"), payload_on: "ON" });
        break;
    }
  }
  return out;
}

/** The topics to subscribe: every entity's command topics. */
export const entityTopics = (cfg: Config): string[] => [...buildEntities(cfg).commands.keys()];

export interface DiscoveryDeps {
  publish(topic: string, payload: string, opts?: { retain?: boolean; qos?: 0 | 1 | 2 }): Promise<void>;
  write(iface: string, ga: string, value: unknown): Promise<void>;
  /** Last known bus value of a GA (published as the initial state after connecting). */
  stateOf?(iface: string, ga: string): unknown;
}

/** Keeps HA's view of the entities current: discovery messages, availability, states, and HA's commands to the bus. */
export class HaDiscovery {
  private built: Built = { configs: [], commands: new Map(), states: new Map() };
  private online = false;
  private opts: DiscoveryOptions;

  constructor(
    private deps: DiscoveryDeps,
    discovery?: DiscoveryConfig,
  ) {
    this.opts = discoveryOptions(discovery);
  }

  private async pub(topic: string, payload: string, retain = true) {
    try {
      await this.deps.publish(topic, payload, { retain, qos: 1 });
    } catch (e) {
      log.warn(`[discovery] ${topic}: ${(e as Error).message}`);
    }
  }

  /** New entity config (start or reload): entities that went away are removed from HA. */
  async configure(cfg: Config) {
    const before = this.built;
    this.built = buildEntities(cfg, this.opts);
    if (!this.online) return;
    const now = new Set(this.built.configs.map((c) => c.topic));
    for (const c of before.configs) if (!now.has(c.topic)) await this.pub(c.topic, "");
    await this.publishAll();
  }

  /** The MQTT connection is up (again): availability, every entity, and the states we know. */
  async connected() {
    this.online = true;
    await this.pub(`${this.opts.base}/status`, "online");
    await this.publishAll();
  }

  private async publishAll() {
    for (const c of this.built.configs) await this.pub(c.topic, JSON.stringify(c.payload));
    for (const [k, outs] of this.built.states) {
      const [iface, ga] = [k.slice(0, k.indexOf("|")), k.slice(k.indexOf("|") + 1)];
      const v = this.deps.stateOf?.(iface, ga);
      if (v !== undefined) await this.publishState(outs, v);
    }
  }

  private async publishState(outs: StateOut[], v: unknown) {
    for (const o of outs) {
      const text = o.convert(v);
      if (text !== undefined) await this.pub(o.topic, text);
    }
  }

  /** A bus telegram: publish the state of the entities it feeds. */
  async onTelegram(t: KnxTelegram) {
    if (t.event === "read") return;
    const outs = this.built.states.get(`${t.interface}|${t.ga}`);
    if (outs) await this.publishState(outs, t.value);
  }

  /** An MQTT message: true when it was a command of one of the entities (it is written to the bus). */
  async onMessage(m: MqttMessage): Promise<boolean> {
    const cmd = this.built.commands.get(m.topic);
    if (!cmd) return false;
    const w = cmd.handle(m.payload.trim());
    if (!w) {
      log.warn(`[discovery] ${m.topic}: ignored payload ${JSON.stringify(m.payload)}`);
      return true;
    }
    try {
      await this.deps.write(cmd.iface, w.ga, w.value);
      if (w.echo) await this.pub(w.echo.topic, w.echo.text); // no status object: assume it worked
    } catch (e) {
      log.error(`[discovery] ${m.topic} -> write ${w.ga}: ${(e as Error).message}`);
    }
    return true;
  }

  get topics(): string[] {
    return [...this.built.commands.keys()];
  }
}
