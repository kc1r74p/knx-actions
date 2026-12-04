import { loadConfig } from "./config";
import { KnxHub } from "./knx";
import { RuleEngine, startScheduler } from "./rules";
import { log } from "./log";

const configPath = process.env.CONFIG_PATH ?? "./config/config.json";
const config = await loadConfig(configPath);
log.info(`loaded ${configPath}: ${config.interfaces.length} interface(s), ${config.rules.length} rule(s)`);
log.info(`timezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}, local time ${new Date().toString()}`);

// engine <-> hub reference each other: hub delivers telegrams, engine sends via hub
let engine: RuleEngine;
const hub = new KnxHub(config, (t) => void engine.onTelegram(t));
engine = new RuleEngine(config.rules, hub);

hub.start();
const ticker = startScheduler((now) => void engine.onTick(now));

const server = Bun.serve({
  port: Number(process.env.PORT ?? config.http?.port ?? 8080),
  routes: {
    "/healthz": new Response("ok"),
    "/status": () =>
      Response.json({
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        interfaces: hub.status(),
        rules: config.rules.map((r) => ({
          name: r.name,
          enabled: r.enabled !== false,
          trigger: r.when.type,
          cooldown: r.cooldown,
          lockedForSeconds: Math.ceil((engine.locks()[r.name] ?? 0) / 1000) || undefined,
        })),
      }),
  },
  fetch: () => new Response("not found", { status: 404 }),
});
log.info(`http listening on :${server.port}`);

const shutdown = async () => {
  log.info("shutting down");
  clearInterval(ticker);
  server.stop();
  await hub.stop();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
