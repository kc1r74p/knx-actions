// MQTT bridge: subscribe for rule triggers, publish for actions, optionally mirror KNX telegrams.

import mqtt, { type MqttClient } from "mqtt";
import type { MqttConfig } from "../core/config";
import type { KnxTelegram, MqttMessage } from "../core/events";
import { metrics } from "../core/metrics";
import { log } from "../core/log";
import { discoveryOptions } from "./ha-discovery";

/** MQTT topic filter match with + (one level) and # (rest). */
export function topicMatches(filter: string, topic: string): boolean {
  const f = filter.split("/");
  const t = topic.split("/");
  for (let i = 0; i < f.length; i++) {
    if (f[i] === "#") return true;
    if (i >= t.length) return false;
    if (f[i] !== "+" && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

/** JSON if it parses ("true", "21.5", '{"a":1}'), else the plain string. */
export function parsePayload(buf: Buffer | string): unknown {
  const s = buf.toString();
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

export interface PublishOptions {
  retain?: boolean;
  qos?: 0 | 1 | 2;
}

export class MqttBridge {
  private client?: MqttClient;
  /** Called on every (re)connect, after subscribing: Home Assistant discovery republishes there. */
  onConnect?: () => void;

  constructor(
    private cfg: MqttConfig,
    private topics: string[], // filters to subscribe (from mqtt triggers)
    private onMessage: (m: MqttMessage) => void,
    private quiet: string[] = [], // filters whose payloads are never logged (OwnTracks locations)
  ) {}

  get connected() {
    return this.client?.connected ?? false;
  }

  start() {
    const c = mqtt.connect(this.cfg.url, {
      clientId: this.cfg.clientId ?? `knx-actions-${Math.random().toString(16).slice(2, 8)}`,
      username: this.cfg.username,
      password: this.cfg.password,
      protocolVersion: 5,
      reconnectPeriod: 5000,
      // Home Assistant: the entities turn "unavailable" when we drop off
      ...(this.cfg.discovery && { will: { topic: `${discoveryOptions(this.cfg.discovery).base}/status`, payload: Buffer.from("offline"), retain: true, qos: 1 as const } }),
    });
    this.client = c;
    c.on("connect", () => {
      log.info(`[mqtt] connected to ${this.cfg.url}`);
      if (this.topics.length)
        // nl = no local: don't receive our own publishes, so actions can't retrigger rules (MQTT v5)
        c.subscribe(this.topics, { qos: 1, nl: true }, (err) =>
          err ? log.error(`[mqtt] subscribe failed: ${err.message}`) : log.info(`[mqtt] subscribed: ${this.topics.join(", ")}`),
        );
      this.onConnect?.();
    });
    c.on("reconnect", () => log.warn("[mqtt] reconnecting"));
    c.on("error", (e) => log.error(`[mqtt] ${e.message}`));
    c.on("message", (topic, payload) => {
      metrics.mqttMessages.inc();
      const value = parsePayload(payload);
      if (!this.quiet.some((f) => topicMatches(f, topic))) log.info(`[mqtt] ${topic} ${JSON.stringify(value)}`);
      this.onMessage({ topic, value, payload: payload.toString() });
    });
  }

  /** Config reload: subscribe to new trigger topics, unsubscribe from ones no rule uses any more. */
  setTopics(topics: string[], quiet = this.quiet) {
    this.quiet = quiet;
    const added = topics.filter((t) => !this.topics.includes(t));
    const removed = this.topics.filter((t) => !topics.includes(t));
    this.topics = topics;
    if (!this.client?.connected) return; // the next connect subscribes to this.topics
    if (removed.length) this.client.unsubscribe(removed);
    if (added.length)
      this.client.subscribe(added, { qos: 1, nl: true }, (err) =>
        err ? log.error(`[mqtt] subscribe failed: ${err.message}`) : log.info(`[mqtt] subscribed: ${added.join(", ")}`),
      );
  }

  async publish(topic: string, payload: string, opts: PublishOptions = {}) {
    if (!this.client?.connected) throw new Error("mqtt not connected");
    await this.client.publishAsync(topic, payload, { retain: opts.retain ?? false, qos: opts.qos ?? 0 });
  }

  /** Mirror a bus telegram to <prefix>/<interface>/<main>/<middle>/<sub>. */
  publishTelegram(t: KnxTelegram, name?: string) {
    const p = this.cfg.publishTelegrams;
    if (!p || t.event === "read" || !this.client?.connected) return;
    const topic = `${p.prefix ?? "knx"}/${t.interface}/${t.ga}`;
    const body = JSON.stringify({ value: t.value, src: t.src, event: t.event, name, ts: new Date().toISOString() });
    this.client.publish(topic, body, { retain: p.retain ?? true, qos: 0 });
  }

  async stop() {
    await this.client?.endAsync();
  }
}
