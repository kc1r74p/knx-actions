import { loadConfig } from "./config";
import { KnxHub } from "./knx";
import { RuleEngine, startScheduler } from "./rules";
import { MqttBridge } from "./mqtt";
import { Pollers } from "./poll";
import { Presence } from "./presence";
import { GridMonitor } from "./grid";
import type { ActionContext } from "./actions";
import { sunToday } from "./sun";
import { gauge, renderMetrics } from "./metrics";
import { log } from "./log";

const version = process.env.APP_VERSION ?? "dev"; // set by the image build (CI: the release version)
log.info(`knx-actions ${version}`);
const configPath = process.env.CONFIG_PATH ?? "./config/config.yaml";
const config = await loadConfig(configPath);
log.info(`loaded ${configPath}: ${config.interfaces.length} interface(s), ${config.rules.length} rule(s)`);
log.info(`timezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}, local time ${new Date().toString()}`);

// hub/mqtt deliver events to the engine; the engine acts through them (ctx)
let engine: RuleEngine;
const mqttTopics = [...new Set(config.rules.flatMap((r) => (r.when.type === "mqtt" && r.enabled !== false ? [r.when.topic] : [])))];
const mqtt = config.mqtt ? new MqttBridge(config.mqtt, mqttTopics, (m) => void engine.onMqtt(m)) : undefined;
// GAs used in if.state conditions: read after each connect so their state is known early
const readOnConnect: Record<string, string[]> = {};
const readAtConnect = (iface: string | undefined, ga: string) => {
  const gas = (readOnConnect[iface ?? config.interfaces[0]!.name] ??= []);
  if (!gas.includes(ga)) gas.push(ga);
};
for (const r of config.rules) {
  if (r.enabled === false) continue;
  for (const c of r.if?.state ?? []) readAtConnect(c.interface, c.ga);
  // `since` starts counting at the meter's last known value: know it before the first switch-on
  if (r.when.type === "telegram" && r.when.since && r.when.ga) readAtConnect(r.when.interface, r.when.ga);
}
for (const c of config.grid?.checks ?? []) if (c.ga) readAtConnect(c.interface, c.ga);
const hub = new KnxHub(
  config,
  (t) => {
    mqtt?.publishTelegram(t, config.groupAddresses?.[t.ga]?.name);
    void engine.onTelegram(t);
  },
  readOnConnect,
);

const presence = config.presence ? new Presence(config.presence) : undefined;
const grid = config.grid
  ? new GridMonitor(config.grid, (ev) => void engine.onGrid(ev), {
      state: (iface, ga) => hub.stateAt(iface ?? hub.defaultInterface, ga),
      read: (iface, ga) => hub.read(iface, ga),
    })
  : undefined;
const ctx: ActionContext = {
  defaultInterface: hub.defaultInterface,
  write: (...a) => hub.write(...a),
  read: (...a) => hub.read(...a),
  waitFor: (...a) => hub.waitFor(...a),
  publish: async (...a) => {
    if (!mqtt) throw new Error("mqtt not configured");
    return mqtt.publish(...a);
  },
  state: (iface, ga) => hub.state(iface, ga),
  home: (person) => presence?.isHome(person),
  grid: () => grid?.state,
};
engine = new RuleEngine(config.rules, ctx, config.location);
const pollers = new Pollers(config.rules, (r, ev) => void engine.onPoll(r, ev));

gauge("interface_connected", "1 if the KNX interface is connected.", () =>
  hub.status().map((i) => [{ interface: i.name }, i.connected ? 1 : 0]),
);
if (mqtt) gauge("mqtt_connected", "1 if connected to the MQTT broker.", () => [[{}, mqtt.connected ? 1 : 0]]);
if (presence)
  gauge("presence_home", "1 if the person is home (any of their devices seen within awayAfter).", () =>
    Object.entries(presence.status()).map(([person, p]) => [{ person }, p.home ? 1 : 0]),
  );
if (grid) {
  gauge("grid_up", "1 if the grid is up and in spec (0 when unstable or down).", () => [[{}, grid.state === "up" ? 1 : 0]]);
  gauge("grid_state", "1 for the grid monitor's current state.", () =>
    (["up", "unstable", "down"] as const).map((state) => [{ state }, grid.state === state ? 1 : 0]),
  );
}
gauge("rule_locked_seconds", "Remaining cooldown per rule, seconds.", () =>
  Object.entries(engine.locks()).map(([rule, ms]) => [{ rule }, Math.ceil(ms / 1000)]),
);

hub.start();
mqtt?.start();
pollers.start();
presence?.start();
grid?.start();
const ticker = startScheduler((now) => void engine.onTick(now));

const server = Bun.serve({
  port: Number(process.env.PORT ?? config.http?.port ?? 8080),
  routes: {
    "/healthz": new Response("ok"),
    "/metrics": () => new Response(renderMetrics(), { headers: { "content-type": "text/plain; version=0.0.4" } }),
    "/status": () =>
      Response.json({
        version,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        ...(config.location && { sun: sunToday(config.location) }),
        interfaces: hub.status(),
        state: hub.states(),
        ...(presence && { presence: presence.status() }),
        ...(grid && { grid: grid.status() }),
        ...(mqtt && { mqtt: { url: config.mqtt!.url, connected: mqtt.connected } }),
        rules: config.rules.map((r) => ({
          name: r.name,
          enabled: r.enabled !== false,
          trigger: r.when.type,
          cooldown: r.cooldown,
          lockedForSeconds: Math.ceil((engine.locks()[r.name] ?? 0) / 1000) || undefined,
          running: engine.runs()[r.name],
          tracking: engine.tracking()[r.name],
          poll: pollers.status.get(r.name),
        })),
      }),
  },
  fetch: () => new Response("not found", { status: 404 }),
});
log.info(`http listening on :${server.port}`);

const shutdown = async () => {
  log.info("shutting down");
  clearInterval(ticker);
  pollers.stop();
  presence?.stop();
  grid?.stop();
  engine.stop();
  server.stop();
  await Promise.allSettled([hub.stop(), mqtt?.stop()]);
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
