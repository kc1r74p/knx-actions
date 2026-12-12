import { watch } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { loadConfig, type Config } from "./core/config";
import { KnxHub } from "./integrations/knx";
import { startScheduler } from "./core/engine";
import { MqttBridge } from "./integrations/mqtt";
import { buildRuntime, mqttTopics, readOnConnectFor, restartNeeded, type Runtime, type Shared } from "./core/runtime";
import { nextRun, sunPosition, sunToday } from "./operators/sun";
import { gauge, metrics, renderMetrics } from "./core/metrics";
import { log } from "./core/log";
import { Variables } from "./core/variables";
import { simulate } from "./core/simulate";
import { handleMcp, type McpDeps } from "./core/mcp";
import { handleWebhook } from "./core/hooks";
import { UpdateCheck } from "./core/updates";
import { OcppServer } from "./integrations/ocpp";

const version = process.env.APP_VERSION ?? "dev"; // set by the image build (CI: the release version)
log.info(`knx-actions ${version}`);
const configPath = process.env.CONFIG_PATH ?? "./config/config.yaml";

/** DRY_RUN=true turns dry run on without touching the file (e.g. for a first test run). */
async function load(): Promise<{ cfg: Config; text: string }> {
  const text = await Bun.file(configPath).text();
  const cfg = await loadConfig(configPath);
  if (/^(1|true|yes)$/i.test(process.env.DRY_RUN ?? "")) cfg.dryRun = true;
  return { cfg, text };
}

const first = await load();
let lastText = first.text;
const config = first.cfg; // interfaces, mqtt and http stay as loaded here (a change needs a restart)
log.info(`loaded ${configPath}: ${config.interfaces.length} interface(s), ${config.rules.length} rule(s)`);
if (!config.interfaces.length) log.info("no KNX interfaces configured: running without KNX (MQTT, HTTP, Modbus, schedules, ... only)");
log.info(`timezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}, local time ${new Date().toString()}`);

// hub/mqtt deliver events to the current runtime's engine; the engine acts through them (ctx)
let rt: Runtime;
const onMqtt = (m: Parameters<Runtime["engine"]["onMqtt"]>[0]) => {
  rt.powerLimit?.onMqtt(m);
  rt.appliances?.onMqtt(m);
  void rt.engine.onMqtt(m);
};
const mqtt = config.mqtt ? new MqttBridge(config.mqtt, mqttTopics(config), onMqtt) : undefined;
const hub = new KnxHub(
  config,
  (t) => {
    if (!rt.config.dryRun) mqtt?.publishTelegram(t, rt.config.groupAddresses?.[t.ga]?.name);
    rt.powerLimit?.onTelegram(t);
    rt.appliances?.onTelegram(t);
    void rt.engine.onTelegram(t);
  },
  readOnConnectFor(config),
);
// variables outlive reloads; STATE_PATH="" keeps them in memory only
const statePath = process.env.STATE_PATH ?? "./data/state.json";
const variables = new Variables(statePath || undefined, (name, value, previous) => void rt.engine.onVariable(name, value, previous));
variables.configure(config.variables ?? {});
// OCPP: wallboxes keep their WebSocket across reloads; a new port (or adding/removing ocpp) needs a restart
const ocpp = config.ocpp ? new OcppServer(config.ocpp, (ev) => void rt.engine.onOcpp(ev)) : undefined;
const shared: Shared = { hub, mqtt, ocpp, variables, paused: new Set(), current: () => rt.engine };

const dryRunNotice = (cfg: Config) => {
  if (cfg.dryRun) log.warn("DRY RUN: actions that change something are logged, not sent (KNX writes, MQTT, webhooks, Modbus, WLED, Hue, WOL)");
};
rt = buildRuntime(config, shared);
dryRunNotice(config);

gauge("interface_connected", "1 if the KNX interface is connected.", () =>
  hub.status().map((i) => [{ interface: i.name }, i.connected ? 1 : 0]),
);
if (mqtt) gauge("mqtt_connected", "1 if connected to the MQTT broker.", () => [[{}, mqtt.connected ? 1 : 0]]);
gauge("presence_home", "1 if the person is home (any of their devices seen within awayAfter).", () =>
  Object.entries(rt.presence?.status() ?? {}).map(([person, p]) => [{ person }, p.home ? 1 : 0]),
);
gauge("grid_up", "1 if the grid is up and in spec (0 when unstable or down).", () => (rt.grid ? [[{}, rt.grid.state === "up" ? 1 : 0]] : []));
gauge("grid_state", "1 for the grid monitor's current state.", () =>
  rt.grid ? (["up", "unstable", "down"] as const).map((state) => [{ state }, rt.grid!.state === state ? 1 : 0]) : [],
);
gauge("price_current", "Current electricity price per kWh (top-level prices).", () => {
  const p = rt.prices?.current();
  return p === undefined ? [] : [[{ source: rt.prices!.cfg.source }, p]];
});
gauge("monitor_up", "1 if the reachability monitor is up (a target answers), 0 when down.", () =>
  Object.entries(rt.monitors?.status() ?? {}).map(([monitor, m]) => [{ monitor }, m.state === "up" ? 1 : 0]),
);
gauge("aircraft_seen", "Aircraft with a current position in the ADS-B feed.", () => (rt.aircraft ? [[{}, rt.aircraft.aircraft.length]] : []));
gauge("renewable_share", "Current renewable share of the grid in % (top-level renewables).", () => {
  const s = rt.renewables?.current();
  return s === undefined ? [] : [[{ country: rt.renewables!.cfg.country }, s]];
});
gauge("kp_index", "Planetary K index (top-level space).", () => (rt.space?.values.kp === undefined ? [] : [[{}, rt.space.values.kp]]));
gauge("warnings_active", "Active official warnings by severity (top-level warnings).", () =>
  rt.warnings ? ["minor", "moderate", "severe", "extreme", "unknown"].map((severity) => [{ severity }, rt.warnings!.warnings.filter((w) => w.severity === severity).length]) : [],
);
gauge("onvif_connected", "1 while the ONVIF event subscription of a device (top-level onvif) works.", () =>
  (rt.onvif?.connected() ?? []).map(([camera, up]) => [{ camera }, up ? 1 : 0]),
);
gauge("ups_on_battery", "1 while the UPS runs on battery (top-level ups, NUT).", () =>
  [...(rt.ups?.values ?? [])].flatMap(([ups, v]) => (typeof v.onBattery === "boolean" ? [[{ ups }, v.onBattery ? 1 : 0]] : [])),
);
gauge("power_limited", "1 while the grid operator's power limit is active (top-level powerLimit), incl. failsafe.", () =>
  rt.powerLimit ? [[{}, rt.powerLimit.limited ? 1 : 0]] : [],
);
gauge("ocpp_connected", "1 while the wallbox is connected (top-level ocpp).", () => (ocpp?.connected() ?? []).map(([charger, up]) => [{ charger }, up ? 1 : 0]));
gauge("ocpp_power_watts", "Charging power per wallbox connector (OCPP MeterValues), W.", () =>
  (ocpp?.powers() ?? []).map(([charger, connector, w]) => [{ charger, connector: String(connector) }, w]),
);
gauge("appliance_power_watts", "Last power reading of an appliance (top-level appliances), W.", () =>
  (rt.appliances?.powers() ?? []).map(([appliance, w]) => [{ appliance }, w]),
);
gauge("appliance_running", "1 while the appliance runs, 0 when idle or done.", () =>
  Object.entries(rt.appliances?.status() ?? {}).map(([appliance, a]) => [{ appliance }, a.state === "running" ? 1 : 0]),
);
// newer release on GitHub (daily, off with updates.check: false); a restart applies changes to "updates"
const updateCheck = config.updates?.check === false ? undefined : new UpdateCheck(config.updates ?? {}, version);
updateCheck?.start();
gauge("update_available", "1 if a newer knx-actions release exists (labels: current, latest).", () =>
  updateCheck?.status.latest ? [[{ current: version, latest: updateCheck.status.latest }, updateCheck.status.available ? 1 : 0]] : [],
);
gauge("dry_run", "1 while dryRun is on (actions are logged, not sent).", () => [[{}, rt.config.dryRun ? 1 : 0]]);
gauge("rule_locked_seconds", "Remaining cooldown per rule, seconds.", () =>
  Object.entries(rt.engine.locks()).map(([rule, ms]) => [{ rule }, Math.ceil(ms / 1000)]),
);

hub.start();
mqtt?.start();
ocpp?.start();
for (const c of rt.fresh) c.start();
const ticker = startScheduler((now) => void rt.engine.onTick(now));

/**
 * Re-read the config and swap the runtime. An invalid file changes nothing (the error is logged); changes to
 * interfaces, mqtt or http are reported and wait for a restart. Reloads run one after another.
 */
async function reload(why: string) {
  try {
    if (why === "file change" && (await Bun.file(configPath).text()) === lastText) return; // touched, not changed
    const { cfg, text } = await load();
    lastText = text;
    const kept = restartNeeded(config, cfg);
    if (kept.length) log.warn(`config reload: changes to ${kept.join(", ")} need a restart; the running values stay in use`);
    const next: Config = { ...cfg, interfaces: config.interfaces, mqtt: config.mqtt, http: config.http };
    // ocpp keeps the port it listens on; without the server (or after removing ocpp) the running state stays
    if (!!config.ocpp !== !!cfg.ocpp) next.ocpp = rt.config.ocpp;
    else if (cfg.ocpp) next.ocpp = { ...cfg.ocpp, port: config.ocpp!.port };
    if (next.ocpp) ocpp?.reconfigure(next.ocpp);
    hub.reconfigure(next, readOnConnectFor(next));
    variables.configure(next.variables ?? {});
    mqtt?.setTopics(mqttTopics(next));
    const prev = rt;
    rt = buildRuntime(next, shared, prev);
    for (const c of rt.fresh) c.start();
    metrics.configReloads.inc({ result: "ok" });
    log.info(`config reloaded (${why}): ${next.rules.length} rule(s)`);
    if (!!prev.config.dryRun !== !!next.dryRun) log.warn(`dry run is now ${next.dryRun ? "ON" : "OFF"}`);
  } catch (e) {
    metrics.configReloads.inc({ result: "error" });
    log.error(`config reload (${why}) failed, keeping the running config: ${(e as Error).message}`);
  }
}
let reloads = Promise.resolve();
const queueReload = (why: string) => (reloads = reloads.then(() => reload(why)));

process.on("SIGHUP", () => queueReload("SIGHUP"));
let watcher: ReturnType<typeof watch> | undefined;
if (!/^(0|false|no)$/i.test(process.env.CONFIG_WATCH ?? "")) {
  // watch the folder: editors replace the file and Kubernetes swaps a ConfigMap's "..data" symlink
  const base = basename(configPath);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    watcher = watch(dirname(resolve(configPath)), (_ev, file) => {
      if (file && file !== base && !String(file).startsWith("..")) return;
      clearTimeout(timer);
      timer = setTimeout(() => queueReload("file change"), 500);
    });
  } catch (e) {
    log.warn(`cannot watch ${configPath} for changes (${(e as Error).message}); reload with SIGHUP`);
  }
}

const statusBody = () => ({
  version,
  ...(rt.config.dryRun && { dryRun: true }),
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  ...(rt.config.location && { sun: sunToday(rt.config.location) }),
  interfaces: hub.status(),
  state: hub.states(),
  ...(rt.presence && { presence: rt.presence.status() }),
  ...(rt.grid && { grid: rt.grid.status() }),
  ...(rt.prices && { prices: rt.prices.status() }),
  ...(rt.weather && { weather: rt.weather.status() }),
  ...(rt.monitors && { monitors: rt.monitors.status() }),
  ...(rt.aircraft && { aircraft: rt.aircraft.status() }),
  ...(rt.renewables && { renewables: rt.renewables.status() }),
  ...(rt.space && { space: rt.space.status() }),
  ...(rt.earthquakes && { earthquakes: rt.earthquakes.status() }),
  ...(rt.warnings && { warnings: rt.warnings.status() }),
  ...(rt.calendars && { calendars: rt.calendars.status() }),
  ...(rt.holidays && { holidays: rt.holidays.status() }),
  ...(rt.ups && { ups: rt.ups.status() }),
  ...(rt.water && { water: rt.water.status() }),
  ...(rt.stocks && { stocks: rt.stocks.status() }),
  ...(rt.rss && { rss: rt.rss.status() }),
  ...(rt.departures && { departures: rt.departures.status() }),
  ...(rt.onvif && { onvif: rt.onvif.status() }),
  ...(rt.config.webhooks && { webhooks: Object.keys(rt.config.webhooks).map((name) => `/hooks/${name}`) }),
  ...(rt.powerLimit && { powerLimit: rt.powerLimit.status() }),
  ...(rt.appliances && { appliances: rt.appliances.status() }),
  ...(ocpp && { ocpp: ocpp.status() }),
  ...(rt.config.variables && { variables: variables.status() }),
  ...(rt.config.location && { sunPosition: sunPosition(new Date(), rt.config.location) }),
  ...(mqtt && { mqtt: { url: config.mqtt!.url, connected: mqtt.connected } }),
  ...(updateCheck && { release: updateCheck.status }), // not "update": that name is a dict method in Jinja (HA templates)
  rules: rulesStatus(),
});

const rulesStatus = () => {
  const fired = rt.engine.lastFired();
  return rt.config.rules.map((r) => ({
    name: r.name,
    enabled: r.enabled !== false,
    paused: shared.paused.has(r.name) || undefined, // by a rule action, until resumed or restart
    trigger: r.when.type,
    next: r.when.type === "schedule" && r.enabled !== false ? nextRun(r.when, new Date(), rt.config.location)?.toISOString() : undefined,
    lastFired: fired[r.name] === undefined ? undefined : new Date(fired[r.name]!).toISOString(), // since start (in memory)
    cooldown: r.cooldown,
    lockedForSeconds: Math.ceil((rt.engine.locks()[r.name] ?? 0) / 1000) || undefined,
    running: rt.engine.runs()[r.name],
    tracking: rt.engine.tracking()[r.name],
    poll: rt.pollers.status.get(r.name),
  }));
};

const simulateDeps = () => ({ defaultInterface: hub.defaultInterface, variable: (n: string) => variables.get(n), aircraft: rt.aircraft });
const mcpDeps: McpDeps = {
  version,
  config: () => rt.config,
  rawConfig: () => lastText,
  engine: () => rt.engine,
  status: statusBody,
  interfaces: () => config.interfaces.map((i) => i.name),
  stateAt: (iface, ga) => hub.stateAt(iface, ga),
  simulateDeps,
};
if (config.mcp) log.info("mcp: tools served at POST /mcp (read-only, bearer token)");

const server = Bun.serve({
  port: Number(process.env.PORT ?? config.http?.port ?? 8080),
  routes: {
    "/healthz": new Response("ok"),
    "/metrics": () => new Response(renderMetrics(), { headers: { "content-type": "text/plain; version=0.0.4" } }),
    "/trace": (req) => Response.json(rt.engine.trace.list(new URL(req.url).searchParams.get("rule") ?? undefined)),
    "/simulate": {
      // feed a made-up event to a dry-run copy of the rules: nothing is sent, also outside dry run
      POST: async (req) => {
        let b: unknown;
        try {
          b = await req.json();
        } catch {
          return Response.json({ error: "body must be JSON" }, { status: 400 });
        }
        const res = await simulate(b, { ...simulateDeps(), engine: rt.engine });
        return Response.json(res, { status: "error" in res ? 400 : 200 });
      },
    },
    "/mcp": (req) => handleMcp(req, mcpDeps),
    // incoming webhooks (top-level webhooks): fire the hook's rules; POST, GET only on hooks with get: true
    "/hooks/:name": (req) =>
      handleWebhook(req, req.params.name, { config: () => rt.config, fire: (hook, body, query) => void rt.engine.onWebhook(hook, body, query) }),
    "/status": () => Response.json(statusBody()),
  },
  fetch: () => new Response("not found", { status: 404 }),
});
log.info(`http listening on :${server.port}`);

const shutdown = async () => {
  log.info("shutting down");
  clearInterval(ticker);
  watcher?.close();
  rt.pollers.stop();
  rt.presence?.stop();
  rt.grid?.stop();
  rt.prices?.stop();
  rt.weather?.stop();
  rt.monitors?.stop();
  rt.aircraft?.stop();
  rt.renewables?.stop();
  rt.space?.stop();
  rt.earthquakes?.stop();
  rt.warnings?.stop();
  rt.calendars?.stop();
  rt.holidays?.stop();
  rt.ups?.stop();
  rt.water?.stop();
  rt.stocks?.stop();
  rt.rss?.stop();
  rt.departures?.stop();
  rt.onvif?.stop();
  rt.powerLimit?.stop();
  rt.appliances?.stop();
  updateCheck?.stop();
  ocpp?.stop();
  rt.engine.stop();
  server.stop();
  await Promise.allSettled([hub.stop(), mqtt?.stop()]);
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
