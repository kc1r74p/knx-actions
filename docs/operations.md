# Operations

- [Dry run and trace](#dry-run-and-trace)
- [Listen mode](#listen-mode)
- [AI assistants (MCP)](#ai-assistants-mcp)
- [Config reload](#config-reload)
- [HTTP](#http)
- [Env](#env)
- [Deploy](#deploy)
- [Caveats (PoC)](#caveats-poc)
- [Rule safety (circuit breaker and persisted state)](#rule-safety-circuit-breaker-and-persisted-state)
- [Backup](#backup)
- [Maintenance](#maintenance)
- [License](#license)
- [Dev](#dev)

## Dry run and trace

**Dry run** tries out a config on the real bus without switching anything. Set `dryRun: true` in the
config, or the env `DRY_RUN=true`. Rules run as usual on real telegrams, MQTT messages, polls, schedules and
feeds, but actions that would change something are only logged and traced:

```
2026-12-07T19:02:11Z INFO  dry run: write house 1/1/2 = true (verify via 1/1/12)
2026-12-07T19:02:11Z INFO  dry run: webhook POST https://ntfy.sh/my-house
```

- Skipped: KNX writes (so no verify), MQTT publishes, webhooks, Modbus writes, WLED, Hue, Wake-on-LAN, notify
  and ack, and mirroring the bus to MQTT. Hue keys, webhook headers and notify tokens stay out of the log.
- Still running: `log`, `delay` and `read` (reads switch nothing and keep `if.state` values current), and
  everything that only listens.
- A dry-run instance sends no writes, so it can run next to the live one for a while (it uses one more
  tunnel slot). `/status` shows `dryRun: true`, and so does the `knx_actions_dry_run` gauge.

**Simulate** feeds a made-up event to the rules and shows what happened in the first 2 seconds. It runs on
a dry-run copy of the rules, also when `dryRun` is off: the copy knows the live state (bus values, cooldowns,
`increase` starting points, who is home) but sends nothing and changes nothing in the running rules.

```sh
curl -s localhost:8080/simulate -d '{"ga": "1/1/1", "value": true}'          # + interface, event, src
curl -s localhost:8080/simulate -d '{"topic": "zigbee/button", "payload": {"action": "single"}}'
curl -s localhost:8080/simulate -d '{"weather": {"gusts": 70}}'
curl -s localhost:8080/simulate -d '{"monitor": "internet", "event": "down"}'
curl -s localhost:8080/simulate -d '{"appliance": "washer", "event": "done"}'       # start | done | reset
curl -s localhost:8080/simulate -d '{"ocpp": "garage", "event": "meter", "power": 7400}'   # or status / start / stop / connected
curl -s localhost:8080/simulate -d '{"aircraft": [{"hex": "a1b2c3", "lat": 52.5205, "lon": 13.4049}]}'
curl -s localhost:8080/simulate -d '{"space": {"kp": 7}}'
curl -s localhost:8080/simulate -d '{"warnings": [{"event": "Thunderstorm", "severity": "severe", "headline": "Severe thunderstorm"}]}'
curl -s localhost:8080/simulate -d '{"earthquakes": [{"magnitude": 6, "distance": 80, "place": "test"}]}'
curl -s localhost:8080/simulate -d '{"webhook": "phone", "body": {"mode": "away"}}'          # + query
curl -s localhost:8080/simulate -d '{"rss": "news", "items": [{"title": "Outage tonight", "link": "https://x"}]}'
curl -s localhost:8080/simulate -d '{"mail": "home", "from": "alarm@example.org", "subject": "ALARM zone 3", "text": "Burglary"}'
curl -s localhost:8080/simulate -d '{"departure": "work", "values": {"delay": 7, "line": "S5", "direction": "Spandau"}}'
curl -s localhost:8080/simulate -d '{"zone": "home", "person": "anna", "event": "enter"}'   # or {"person": "anna", "distance": 8000}
```

```json
{ "trace": { "Hallway button -> garden light at night": [
  { "at": "2026-12-07T13:05:00.120Z", "trigger": "telegram 1/1/1 write true from 0.0.0", "result": "skipped: outside 18:00-06:00" } ] } }
```

**Trace** (`GET /trace`, `GET /trace?rule=<name>`, with or without dry run) answers "why didn't my rule
fire?". It holds the last 20 decisions per rule:

- the value didn't match (`no match: value 21.5`)
- a condition failed, and which one (`skipped: state 2/1/1 is false (want = true)`, `skipped: not away: anna`)
- a cooldown was active
- the rule is waiting on a `for` or counting toward an `increase`
- the rule fired, plus the actions dry run skipped
- an action failed, or a run was canceled

The trace lives in memory and survives a [config reload](#config-reload).

## Listen mode

Commissioning question: "which address does this switch send?" Listen mode shows the telegrams on the bus as they
come, with the name from `groupAddresses`, the decoded value and the sender. Off without a token (telegrams show what
happens in the house):

```yaml
listen:
  token: "${LISTEN_TOKEN}"   # at least 16 characters (openssl rand -hex 32)
  keep: 200                  # telegrams kept in memory (10-1000, default 200)
```

```sh
export LISTEN_TOKEN=...
bun run listen http://localhost:8080          # live view, Ctrl+C to stop
bun run listen --ga 1/1                       # only addresses starting with 1/1
bun run listen --first                        # press the switch now: print the first telegram and stop
```

```
21:04:11  1/1/5    Garden light                 write    true  (from 1.1.20, 1.001)
```

`--first` also prints a rule to start from. An address that is not in `groupAddresses` shows `(not in
groupAddresses)` and the raw hex value: add it with its DPT and the value is decoded from then on.

Without Bun: `GET /telegrams` (`Authorization: Bearer <token>` or `?token=`) returns the recent telegrams as JSON
(`?since=<id>` for the newer ones), `GET /telegrams?follow=1` is a live stream (server-sent events, e.g.
`curl -N -H "Authorization: Bearer $LISTEN_TOKEN" "http://host:8080/telegrams?follow=1"`).
Only telegrams from the bus (not the ones knx-actions writes itself), in memory, gone at restart. Don't expose the
port to the internet.

## AI assistants (MCP)

More and more people talk to their house through an AI assistant that connects to every system over the
[Model Context Protocol](https://modelcontextprotocol.io). knx-actions can be one of those systems. Its MCP
server lets the assistant look into the house and help with the rules, **but it can't switch anything**:

- *"Why didn't the garden light come on last night?"* The assistant reads the rule and its trace and answers
  "the `between` condition failed, it was 17:52".
- *"Which rooms are colder than 19 °C?"* It reads the bus values with their names from `groupAddresses`.
- *"Close the roof windows when a thunderstorm warning comes in."* It drafts the rule, checks it with the
  server's own validation, tries it on a made-up warning, and gives you the YAML to paste.

Turn it on with a token (at least 16 characters, from the environment):

```yaml
mcp:
  token: "${MCP_TOKEN}"    # e.g. openssl rand -hex 32
```

The endpoint is `POST /mcp` on the HTTP port (Streamable HTTP transport, JSON replies, no session). Add it
to your assistant as a remote MCP server with the header `Authorization: Bearer <token>`. For Claude Code:

```sh
claude mcp add --transport http knx http://knx-actions.local:8080/mcp --header "Authorization: Bearer $MCP_TOKEN"
```

| Tool | What it gives the assistant |
| --- | --- |
| `status` | What `GET /status` shows: interfaces, presence, grid, prices, weather, monitors, warnings, variables, rules |
| `state` | Last known value of each configured group address with name, DPT and age; `query` filters by name or address |
| `list_rules` | Every rule's name, trigger, when it last fired, cooldown left, runs in progress |
| `get_rule` | One rule as written in the config, plus its [trace](#dry-run-and-trace): why it fired or didn't |
| `recent` | The trace of all rules in time order (default: the last 60 minutes) |
| `lint` | Advice about the running config: identical rules, rules that write one address differently on the same event, rules that start each other (ping-pong), unused group addresses; plus, since the start, enabled rules that never fired and listed addresses never seen on the bus (in memory: meaningful after some days of uptime) |
| `validate_rule` | Checks draft rule YAML against the running config. A draft with an existing name replaces that rule. Nothing is saved |
| `simulate` | [Simulate](#dry-run-and-trace) an event on a dry-run copy, optionally with draft rules (`rules_yaml`) |

**Safety**

- **Read-only.** No tool writes to the bus, publishes, calls a webhook or changes the config or a variable.
  `simulate` runs on a dry-run copy of the engine, and `read` actions do nothing there. The assistant hands
  you YAML; you decide what goes into `config.yaml`. This keeps a mistaken or tricked assistant away from
  your devices.
- **Secrets stay out.** Rules are shown as written in the file, so `${VAR}` stays `${VAR}`. Inline values
  under keys like `password`, `token`, `key` or `headers` show as `***`. Wherever the value of an environment
  variable that the config uses turns up in a reply (a token in a webhook URL in a dry-run line, for example),
  it is replaced with `${NAME}`. Keep secrets in `${VAR}`, as everywhere in the config.
- **Token required.** Without `mcp.token` the path answers 404. A wrong or missing token gets 401 and is
  counted in `knx_actions_mcp_calls_total{result="unauthorized"}`. A request with an `Origin` header from
  another host gets 403, which stops web pages from reaching the server through your browser (DNS rebinding).
  Plain HTTP sends the token unencrypted: on anything but your own LAN, put a TLS proxy or a VPN in front.
- **Data is not instructions.** Tool results carry text from outside: calendar titles, warning headlines, MQTT
  payloads, names in your config. A crafted calendar entry could try to talk the assistant into something.
  The server tells the assistant to treat these values as data. None of these tools changes anything, so
  through knx-actions the worst case is a wrong answer. Other servers connected to the same assistant need
  their own safeguards: let the assistant ask you before it acts.
- Every call is logged (`mcp: <tool> <arguments>`) and counted per tool.
- `mcp` can be changed with a [reload](#config-reload); the token in use is always the one in the current config.

## Config reload

The config file is watched (with `include`, the whole config folder, subfolders too: saving any [included file](config.md#splitting-the-config-into-files) reloads): save it and the change is live in about a second. `kill -HUP <pid>` reloads too.
An **invalid file changes nothing**: the error is logged, the running config stays in use, and
`knx_actions_config_reloads_total{result="error"}` counts it.

- **Applied live:** rules, `groupAddresses`, `location`/`timezone`, `presence` (with `routers` and `owntracks`), `callMonitor`, `grid`, `prices`, `weather`, `dryRun`.
- **Need a restart:** `knxInterfaces`, `mqtt`, `http` and `ocpp.port` (adding or removing `ocpp` too). A reload logs that and keeps the old values; the rest of `ocpp` applies live, connected wallboxes stay connected.
- **Kept:** the KNX and MQTT connections and the known bus values. Presence, the grid monitor and the
  price/weather feeds are kept when their section didn't change; a changed one starts fresh (grid assumed up,
  everyone home for `awayAfter`). Rules that didn't change keep their cooldown, `increase` starting point and
  price block. Runs in progress continue, and `mode: restart` still cancels them.
- **Notify alerts** waiting for an ack keep escalating when their rule didn't change; a changed or removed rule
  drops its alert ([push messages](notifications.md#push-messages-and-acknowledgment)). A restart loses them.
- **Start over:** pending `for` waits and poll baselines (the first poll after a reload only sets the baseline).
- Docker Compose mounts the `config/` folder, not the file, because editors replace the file on save and
  a single-file mount would keep showing the old one. Helm rolls the pod on a config change by default; set
  `restartOnConfigChange: false` to reload in place once the kubelet updated the ConfigMap (up to about a minute).
- `CONFIG_WATCH=false` turns watching off (reload with `SIGHUP` only).

## HTTP

| Endpoint | Protected by | From the internet |
| --- | --- | --- |
| `/healthz` | nothing | no need |
| `/status`, `/trace`, `/metrics`, `POST /simulate` | `http.token`; **open without it** | never |
| `/history` | `history.token` or `http.token`; **open without both** | never |
| `/telegrams` | `listen.token` (404 without) | never |
| `/mcp` | `mcp.token` (404 without) | never |
| `/hooks/<name>` | the hook's token | yes, over HTTPS |
| `/ack/<id>` | the alert's random token | yes, over HTTPS |
| `/owntracks` | Basic auth per user | yes, over HTTPS |
| `/tts/<id>` | random id, 10 minutes | no, speakers only |

Some of these show who is home and when doors open. Set a token when others share your network:

```yaml
http:
  token: "${HTTP_TOKEN}"   # at least 16 characters (openssl rand -hex 32); a change needs a restart
```

Send `Authorization: Bearer <token>` or `?token=` (a token in a URL can end up in proxy logs). The Home Assistant
package in [dashboards/](../dashboards/) and the Helm `metrics.serviceMonitor.tokenSecret` have a place for it; the
`prometheus.io/scrape` pod annotations can't send a token.

- `GET /healthz` – liveness
- `GET /status` – interface connection state, known values of `if.state` GAs (`state`), who is home (`presence`), presence routers (`routers`), OwnTracks zone names per person (`owntracks`; distance, age, battery and accuracy only with `presence.owntracks.distance: true`, coordinates only with `coordinates: true`), FRITZ!Box calls (`calls`), grid monitor state (`grid`), current price (`prices`), latest weather values (`weather`), reachability monitors (`monitors`), nearest aircraft (`aircraft`), `renewables`, `space`, `earthquakes`, `warnings`, `departures`, newer release `release` (next departure per stop), `rss` (latest item per feed), `mail` (IMAP connection per account and mailbox), `webhooks` (hook URLs), `alerts` (notify alerts waiting for an ack: rule, sent to, escalation step, next step or timeout at), `ocpp` (wallboxes: connection, connector status, power, session energy), `sunPosition`, `circadian` (current [circadian light](triggers.md#circadian-light) values), `dryRun`, loaded rules (incl.
  `paused`, the next run of schedule rules `next`, when it last fired `lastFired` (since start), remaining cooldown `lockedForSeconds`, runs in progress `running`, last poll result `poll`, `increase`/`for`
  state `tracking`)
- `GET /history` – recorded keys and row count; `?key=ga:1/2/3&window=24h&bucket=1h`: statistics and averages per bucket ([history](conditions.md#history-recorded-values))
- `GET /telegrams` (`?follow=1`) – recent bus telegrams, or live; needs `listen.token` ([listen mode](#listen-mode))
- `GET /trace` (`?rule=<name>`) – the last 20 decisions per rule ([trace](#dry-run-and-trace))
- `POST /hooks/<name>` – incoming webhook with the hook's token ([incoming webhooks](notifications.md#incoming-webhooks))
- `POST /owntracks` – OwnTracks HTTP mode, Basic auth; 404 without `presence.owntracks.http` ([OwnTracks](monitors.md#owntracks-geofencing))
- `POST /ack/<id>?token=...` – acknowledge a notify alert; `GET` shows a page with an *Acknowledge* button ([push messages](notifications.md#push-messages-and-acknowledgment))
- `POST /simulate` – feed a made-up telegram, MQTT message, weather values, monitor event, aircraft list, space values, warnings, earthquakes, webhook call, notify alert event (`{ "notify": "Water leak", "event": "ack" }`), RSS items, a mail, departures or OwnTracks zone/distance events to a dry-run copy of the rules ([simulate](#dry-run-and-trace))
- `POST /mcp` – tools for AI assistants, with a bearer token; 404 without `mcp` in the config ([MCP](#ai-assistants-mcp))
- `GET /metrics` – Prometheus metrics:

| Metric | Labels | |
| --- | --- | --- |
| `knx_actions_telegrams_total` | `interface`, `event` | telegrams received |
| `knx_actions_mqtt_messages_total` | | MQTT messages received |
| `knx_actions_rule_fired_total` | `rule` | |
| `knx_actions_rule_skipped_total` | `rule`, `reason` | `reason="cooldown"` |
| `knx_actions_rule_tripped_total` | `rule` | rules paused by their [`maxFires` circuit breaker](#rule-safety-circuit-breaker-and-persisted-state) |
| `knx_actions_rule_cancelled_total` | `rule` | runs canceled because the rule fired again (`mode: restart`) |
| `knx_actions_polls_total` | `rule`, `result` | http/modbus polls, `result="ok"\|"error"` |
| `knx_actions_actions_total` | `action`, `result` | `result="ok"\|"error"` |
| `knx_actions_verify_total` | `result` | `confirmed`, `confirmed_by_read`, `failed` |
| `knx_actions_verify_retries_total` | | repeated write attempts |
| `knx_actions_modbus_verify_total` | `result` | Modbus writes read back: `confirmed`, `failed` |
| `knx_actions_presence_scans_total` | `result` | ARP table reads for presence, `result="ok"\|"error"` |
| `knx_actions_router_polls_total` | `router`, `result` | [presence router](monitors.md#presence-from-routers) polls, `result="ok"\|"error"` |
| `knx_actions_router_up` | `router` | gauge, 1 while the router answers |
| `knx_actions_owntracks_messages_total` | `result` | [OwnTracks](monitors.md#owntracks-geofencing) messages: `accepted`, `inaccurate`, `stale`, `unknown`, `invalid`, `unauthorized` |
| `knx_actions_calls_total` | `event` | [call monitor](notifications.md#phone-calls-fritzbox-call-monitor) events: `ring`, `call`, `connect`, `disconnect` |
| `knx_actions_callmonitor_connected` | | gauge, 1 while the call monitor connection is open (only with `callMonitor`) |
| `knx_actions_interface_connected` | `interface` | gauge, 1/0 |
| `knx_actions_mqtt_connected` | | gauge, 1/0 (only with MQTT) |
| `knx_actions_presence_home` | `person` | gauge, 1/0 (only with `presence`) |
| `knx_actions_grid_up` | | gauge, 1 when up and in spec, else 0 (only with `grid`) |
| `knx_actions_grid_state` | `state` | gauge, 1 for the current state (`up` / `unstable` / `down`) |
| `knx_actions_grid_events_total` | `event` | grid state changes, `down` / `unstable` / `up` |
| `knx_actions_grid_recovery_restarts_total` | | recovery interrupted before `upAfter` (wait restarted) |
| `knx_actions_price_current` | `source` | gauge, current price per kWh (only with `prices`) |
| `knx_actions_price_fetches_total` | `result` | price fetches, `result="ok"\|"error"` |
| `knx_actions_weather_fetches_total` | `result` | Open-Meteo fetches, `result="ok"\|"error"` |
| `knx_actions_dry_run` | | gauge, 1 while `dryRun` is on |
| `knx_actions_dry_run_actions_total` | `action` | actions only logged because of `dryRun` |
| `knx_actions_monitor_up` | `monitor` | gauge, 1 while a target answers, 0 when down (only with `monitors`) |
| `knx_actions_monitor_checks_total` | `monitor`, `result` | monitor rounds, `result="ok"\|"fail"` |
| `knx_actions_monitor_events_total` | `monitor`, `event` | monitor state changes, `down` / `up` |
| `knx_actions_appliance_runs_total` | `appliance` | completed runs (`done`) |
| `knx_actions_appliance_polls_total` | `appliance`, `result` | power reads of modbus/http appliances, `result="ok"\|"error"` |
| `knx_actions_appliance_power_watts` | `appliance` | gauge, last power reading (only with `appliances`) |
| `knx_actions_appliance_running` | `appliance` | gauge, 1 while running |
| `knx_actions_aircraft_seen` | | gauge, aircraft with a current position (only with `aircraft`) |
| `knx_actions_aircraft_fetches_total` | `result` | aircraft list fetches, `result="ok"\|"error"` |
| `knx_actions_renewable_share` | `country` | gauge, current renewable share in % (only with `renewables`) |
| `knx_actions_kp_index` | | gauge, planetary K index (only with `space`) |
| `knx_actions_warnings_active` | `severity` | gauge, active official warnings (only with `warnings`) |
| `knx_actions_renewable_fetches_total`, `knx_actions_space_fetches_total`, `knx_actions_earthquake_fetches_total`, `knx_actions_departure_fetches_total` | `result` | feed fetches, `result="ok"\|"error"` |
| `knx_actions_rss_fetches_total` | `feed`, `result` | RSS/Atom fetches per feed |
| `knx_actions_webhook_calls_total` | `hook`, `result` | [incoming webhooks](notifications.md#incoming-webhooks), `result="ok"\|"unauthorized"\|"not_found"\|"bad_request"` (unknown names: empty `hook`) |
| `knx_actions_mail_sent_total` | `account`, `result` | mails sent by `email` actions, `result="ok"\|"error"` |
| `knx_actions_mail_received_total`, `knx_actions_mail_matched_total` | `account` | new messages in watched mailboxes; those that fired a `mail` rule |
| `knx_actions_mail_connection_errors_total` | `account`, `protocol` | connect, TLS, login and timeout errors, `protocol="smtp"\|"imap"` |
| `knx_actions_mail_connected` | `account`, `mailbox` | gauge, 1 while the IMAP connection works (only with `mail` triggers) |
| `knx_actions_warning_fetches_total` | `source`, `result` | warning fetches per source |
| `knx_actions_notifications_total` | `target`, `provider`, `result` | [push messages](notifications.md#push-messages-and-acknowledgment) sent, `result="ok"\|"error"` |
| `knx_actions_alert_acks_total` | `rule`, `via` | alerts acknowledged, `via="link"\|"pushover"\|"rule"` |
| `knx_actions_alert_escalations_total` | `rule` | escalation steps run (no ack in time) |
| `knx_actions_alert_timeouts_total` | `rule` | alerts closed without ack after the last step |
| `knx_actions_alerts_pending` | | gauge, alerts waiting for an ack (only with `notify`) |
| `knx_actions_mcp_calls_total` | `tool`, `result` | [MCP](#ai-assistants-mcp) tool calls, `result="ok"\|"error"\|"unauthorized"` |
| `knx_actions_config_reloads_total` | `result` | [config reloads](#config-reload), `result="ok"\|"error"` |
| `knx_actions_ocpp_messages_total` | `direction`, `action`, `result` | OCPP messages: `in` from the wallboxes (`ok`\|`error`), `out` commands (`ok`\|`rejected`\|`timeout`\|`error`) |
| `knx_actions_ocpp_energy_wh_total` | `charger` | Wh charged, added when a session stops |
| `knx_actions_ocpp_connected` | `charger` | gauge, 1 while the wallbox is connected |
| `knx_actions_ocpp_power_watts` | `charger`, `connector` | gauge, charging power from MeterValues |
| `knx_actions_history_writes_total` | `result` | values written to the [history](conditions.md#history-recorded-values), `result="ok"\|"error"` |
| `knx_actions_history_errors_total` | `op` | history store failures, `op="open"\|"write"\|"read"\|"prune"` |
| `knx_actions_history_rows` | | gauge, rows in the history store (only with `history`) |
| `knx_actions_anomalies_total` | `rule` | anomalies detected by [anomaly](conditions.md#anomalies-and-leaks) triggers (after their `for`) |
| `knx_actions_rule_locked_seconds` | `rule` | gauge, remaining cooldown |
| `knx_actions_update_available` | `current`, `latest` | gauge, 1 when a newer release exists ([update check](#security-and-updates)) |
| `knx_actions_start_time_seconds` | | gauge |

Alert ideas: `knx_actions_interface_connected == 0` for 5m, `increase(knx_actions_verify_total{result="failed"}[1h]) > 0`,
`increase(knx_actions_actions_total{result="error"}[15m]) > 0`, `increase(knx_actions_polls_total{result="error"}[30m]) > 3`.

Helm adds `prometheus.io/scrape` pod annotations by default (`metrics.podAnnotations`), and can create a
`ServiceMonitor` for the Prometheus Operator (`metrics.serviceMonitor.enabled: true`).

#### Dashboards (Grafana, Perses, Home Assistant)

[dashboards/](../dashboards/) has the same dashboard for [Grafana](https://grafana.com) and [Perses](https://perses.dev),
built on the metrics above. Rows: overview (uptime, rules fired, action/poll/verify errors in the last hour, dry run),
rules (fired, skipped/canceled, cooldown left), actions (by type and result, verified writes), connections (KNX/MQTT
connected, telegrams, MQTT messages), polls and feeds (http/modbus polls per rule, failed feed fetches), house and
grid (grid, power limit, UPS, presence, monitors, wallboxes, price, renewable share), outside (warnings, Kp, aircraft), system
(config reloads, MCP calls, variable saves, history writes and rows). Panels of features you don't use stay empty.

Prometheus has to scrape knx-actions first (`/metrics`, e.g. `scrape_interval: 30s`). Both dashboards have
`job` and `instance` variables (default: all).

- **Grafana:** Dashboards → New → Import → upload `dashboards/grafana/knx-actions.json`, then pick your Prometheus
  data source in the `Data source` variable. Or provision the file from a folder.
- **Perses:** the dashboard lives in a project called `knx-actions` and uses the project's (or the global) default
  Prometheus datasource:

  ```sh
  percli login http://perses:8080
  percli apply -f dashboards/perses/project.json
  percli apply -f dashboards/perses/knx-actions.json
  ```

  For another project, change `metadata.project` in the file. The 1/0 states are line charts (0..1) here, since the
  status-history panel is an optional plugin.

Both JSON files are generated from one panel list, [dashboards/panels.ts](../dashboards/panels.ts). Change that file and
run `bun run dashboards`. `bun test` fails when the JSON is out of date or a panel queries a metric the server doesn't expose.

**Home Assistant** reads `GET /status` instead of Prometheus: [dashboards/home-assistant/](../dashboards/home-assistant/) has
a package (REST integration, polled every 30 s) and a dashboard made of core cards only.

- Sensors: version, enabled rules, rules running, rules with a poll error. Binary sensors: online (unavailable when
  knx-actions doesn't answer), KNX connected (all interfaces), MQTT connected, dry run, grid up.
- Dashboard: status, rule counts, a 24 h history, and a rule list (trigger, last fired, cooldown left, last poll value
  or error).
- Install: copy `knx-actions.yaml` to `<config>/packages/`, enable packages once in `configuration.yaml`
  (`homeassistant: { packages: !include_dir_named packages }`), set the host in `resource`, restart. Then add a dashboard
  and paste `dashboard.yaml` into its raw configuration editor.
- The rule list is a big attribute that changes every poll: exclude `sensor.knx_actions_rules` from the recorder.
- `/status` has no authentication: keep knx-actions in a trusted network, like the rest of its HTTP endpoints.

## Env

| Var | Default | |
| --- | --- | --- |
| `CONFIG_PATH` | `./config/config.yaml` | `.yaml`/`.yml`, or `.json` |
| `PORT` | `8080` (or `http.port`) | |
| `TZ` | container default | fallback when config has no `timezone` |
| `KNX_LOGLEVEL` | `error` | knxultimate internal logs |
| `DRY_RUN` | | `true`: [dry run](#dry-run-and-trace) regardless of the config |
| `STATE_PATH` | `./data/state.json` (image: `/data/state.json`) | where [variables](conditions.md#house-mode-variables) are saved; empty: memory only |
| (next to `STATE_PATH`) | `maintenance.json` | the [maintenance counters](monitors.md#maintenance-counters); memory only when `STATE_PATH` is empty |
| `HISTORY_PATH` | `history.db` next to `STATE_PATH` | the [history](conditions.md#history-recorded-values) database; memory only when `STATE_PATH` is empty |
| `CONFIG_WATCH` | `true` | `false`: don't watch the config file ([reload](#config-reload) with `SIGHUP` only) |

## Deploy

Every push to `main` is tested and released automatically (GitHub Actions, [.github/workflows/ci.yml](../.github/workflows/ci.yml)):

| Artifact | Where |
| --- | --- |
| Image (amd64 + arm64, e.g. Raspberry Pi 4/5) | `ghcr.io/kc1r74p/knx-actions`, tags `0.1.7`, `0.1`, `latest`, `sha-<commit>` |
| Helm chart | `oci://ghcr.io/kc1r74p/charts/knx-actions` (chart version = app version) |
| Git tag | `v0.1.7` |

Versions count up by themselves: the patch number increases with every release. For a new minor/major
version, set `"version"` in [package.json](../package.json) (e.g. `0.2.0`); the next release starts there.
The running version shows in the log at startup and in `/status`. GHCR keeps the newest 5 releases
([Maintenance](#maintenance)). Pull requests are tested and built, not published.

**Docker Compose:** `docker compose up -d` pulls the released image (mounts `./config/config.yaml`);
`docker compose up -d --build` builds your local checkout instead.

**Helm:** config lives in `values.yaml` under `config:` and is rendered into a ConfigMap.

```sh
helm install knx oci://ghcr.io/kc1r74p/charts/knx-actions --version 0.1.7 -f my-values.yaml
# or from the checkout:
helm install knx helm/knx-actions -f my-values.yaml
```

New GHCR packages are private: make the image and chart public once under the repository's *Packages*
settings, or add an `imagePullSecret` to pull them.

### Security and updates

- **Hardened by default:** the container runs as a non-root user with a read-only root filesystem (only `/data`
  and `/tmp` are writable), no Linux capabilities and `no-new-privileges` (`compose.yaml`; Helm
  `podSecurityContext` / `securityContext`). knx-actions needs nothing more, also with host networking. If you
  write your own compose file or manifest, keep these settings.
- **Patched base:** each image build installs Debian's security updates for the base image's packages.
- **Scanned:** pull requests scan their image with [Trivy](https://trivy.dev) (a fixable critical vulnerability fails
  the PR). After every release and every day, the released `:latest` image is scanned again; fixable findings show up in
  the repository's *Security → Code scanning* tab, so a CVE published months after a release still gets noticed (the
  fix is a new release).
- **Verifiable:** releases carry an SBOM and build provenance, and a signed GitHub attestation that the image was built
  from this repository by its workflow:

  ```sh
  gh attestation verify oci://ghcr.io/kc1r74p/knx-actions:0.2.27 --owner kc1r74p
  docker buildx imagetools inspect ghcr.io/kc1r74p/knx-actions:0.2.27 --format "{{ json .SBOM }}"   # packages in the image
  ```
- **Update check:** once a day knx-actions looks at the repository's tags feed (a plain GET to github.com, nothing
  about you or your config is sent) and shows the result in `/status` (`release: { current, latest, available, major }`),
  the log and the metric `knx_actions_update_available{current, latest}` (alert on it in Prometheus; the
  [dashboards](#dashboards-grafana-perses-home-assistant) show it). `major: true` means a new minor or major version:
  read the release notes first. Off with `updates: { check: false }`; dev builds don't check.
- **Updating:** pin a series tag (`0.2`) or a version, not `latest`, and read the release notes: a minor version
  can bring breaking config changes (`bun run check` tells you what to fix). To hear about new images without
  updating automatically, use a notifier like [Diun](https://crazymax.dev/diun/) (Compose) or Renovate (GitOps), or
  an [`rss` rule](feeds.md#news-feeds-rss-atom) on `https://github.com/kc1r74p/knx-actions/releases.atom`.

### Networking note

- **Presence** ([ARP](monitors.md#presence-who-is-home)) and **Wake-on-LAN** need host networking too, or a
  [macvlan](monitors.md#lan-requirement) network: they talk to the LAN directly, and presence must be in the phones' subnet.
- **Multicast (routing)** needs host networking: multicast does not cross Docker bridge / pod networks.
- **Tunnelling (UDP and TCP)** should also work from a bridge network or a normal pod: knxultimate connects in
  NAT mode (it announces `0.0.0.0:0`, so the gateway replies to the packet's source address).
  Not yet verified against real hardware, which is why compose and Helm still default to host networking.
  If you only tunnel, you can try removing `network_mode: host` / setting `hostNetwork: false`.

Keep a single replica: KNX interfaces have few tunnel slots, and two instances would double every action.
There is no leader election or failover, so a restart or a failed node means no rules run until the pod is back.
See the [scope note](#caveats-poc) before using it for anything critical.

### Lines, couplers and more than one interface

Most homes are one KNX installation with several lines: indoor lines and an outdoor line (garden, facade, weather
station), each behind a line coupler on the main line. The outdoor line gets its own coupler so a bus cable in
the garden isn't a way into the whole house. **One interface is enough** for all of them, if it sits in the right
place:

| Interface on | Sees |
| --- | --- |
| the main line, or an IP router working as line/area coupler | everything the couplers pass up to the main line: all lines, as linked in ETS |
| an indoor line (e.g. 1.1) | its own line, plus only those group addresses that a device **on 1.1** also uses: a weather station GA that only knx-actions reads is blocked by the coupler of 1.1 |

- **Symptom of a blocking coupler:** a rule on an outdoor GA never fires, `/trace` shows nothing for it, and the
  value never shows up in `/status` (`state`). ETS's group monitor through the same interface shows the same gap.
- **Fixes:** move the tunnel to the main line / an IP router; or in ETS let that coupler pass group telegrams
  (its group telegram setting "route" / "transmit all" instead of "filter"; the name varies by vendor), or link the GA to an object of a device on that line so ETS puts it
  in the filter table. Writes from knx-actions to outdoor actuators pass, because the actuator's line uses the GA.
- **A second interface** only makes sense for a **separate installation**: a garage, barn or second building with its
  own bus and no coupling to the main one. Add it under `knxInterfaces` and pick it with `interface:` in triggers,
  conditions and actions; telegram-triggered actions default to the interface the telegram came from, schedules
  and other triggers to the first one.
- **Don't** put an extra interface on the outdoor line just to get around its coupler: that interface (and its
  network) would be reachable from the garden. For outdoor devices, use the coupler's filter and, where the
  devices support it, KNX Data Secure ([KNX Secure](integrations.md#knx-secure)).

### Proxies, port forwards and tunnels

`host` may be a hostname. It is resolved to IPv4 once when the server starts (retried every 30s while DNS fails),
because knxultimate only accepts IP literals. If the name later points to a new IP (DynDNS), restart the server.

| Setup | Config |
| --- | --- |
| TCP reverse proxy (nginx `stream`, HAProxy `mode tcp`, Traefik TCP router), `ssh -L`, `socat`, k8s Service | `protocol: TunnelTCP`, `host`/`port` of the proxy. The gateway must support KNXnet/IP over TCP (KNX IP Secure-era devices do). |
| UDP port forward / NAT router / UDP proxy (nginx `stream` with `udp`) | `protocol: TunnelUDP`, `host`/`port` of the forward. Works because of NAT mode (see above). |
| VPN (WireGuard, OpenVPN, Tailscale) | `host` = gateway IP on the VPN; `localAddress: 10.8.0.2` to send from the VPN interface's IP when the machine has several. |
| Multicast routing | Proxies do not work; the server must be on the KNX IP network (or a multicast-capable VPN). |

```yaml
knxInterfaces:
  - { name: cabin, host: knx.cabin.example.com, port: 13671, protocol: TunnelTCP }
```

Example nginx proxy in front of a gateway:

```nginx
stream {
  server { listen 13671;      proxy_pass 192.168.1.10:3671; }  # TunnelTCP
  server { listen 13671 udp;  proxy_pass 192.168.1.10:3671; }  # TunnelUDP (KNX heartbeat every 60s keeps the session alive)
}
```

HTTP and SOCKS proxies are not supported. For those, run a tunnel (e.g. `ssh -L`, `socat`) as a sidecar and point `host` at it.

## Caveats (PoC)

**Scope: homes and small buildings, not critical systems.** knx-actions runs as a single instance with no
failover, and its state lives in memory. Don't use it for anything critical: safety and life-safety functions
(fire, intrusion alarm, emergency lighting required by code, access control), or functions where a missed or doubled action
causes damage. Those belong in certified hardware and the actuators' own functions; knx-actions can add alerts
and comfort on top. Large commercial or multi-building sites may work, but that use is **not recommended and
not tested**: there's no high availability, no multi-site setup, and no load testing.

- Telegrams we send ourselves are ignored (no self-triggering), but if two configured interfaces sit on the
  same bus, a write via one is seen as a real telegram on the other. Avoid rules that can ping-pong.
- KNX Secure is wired and checked against a real ETS test keyring, but not yet tested against secure hardware.
  A wrong keyring password is logged and retried every 5s (auto-reconnect); watch `knx_actions_interface_connected`.
- Cooldowns, running delays, `if.state` values, presence, the grid state, poll baselines and `increase`/`for` state are kept in memory: a restart clears them
  (a light waiting in a `delay` to switch off stays on).
- Config changes apply on save ([Config reload](#config-reload)); `knxInterfaces`, `mqtt` and `http` need a restart.

## Rule safety (circuit breaker and persisted state)

**Circuit breaker, `maxFires`.** A rule that runs far more often than you meant is almost always a mistake: a stuck button, a status
telegram that starts the rule that causes it, two rules that start each other through MQTT. `maxFires` puts a limit on it:

```yaml
rules:
  - name: Doorbell - staircase light flashes
    when: { type: telegram, ga: Doorbell, value: true }
    maxFires: { count: 10, per: 1h, notify: phone }      # notify: names from notify.targets (optional)
    then:
      - { action: repeat, times: 3, every: 400ms, then: [ ... ] }
```

The 11th run within an hour does not run. The rule is **paused** (like the `rule` action: until you resume it with `rule: { rule: ..., enabled: true }` or the
server restarts), the trace says `circuit breaker: 10 runs within 1h`, the log has an error line, `/status` shows `paused` and `tripped` for the rule,
`knx_actions_rule_tripped_total{rule}` counts it, and `notify` gets a high priority push. Cooldown skips and conditions that didn't hold don't count as runs, only
runs that start. A [dry-run copy](#dry-run-and-trace) (simulate) never trips the real rule. A reload keeps the counts of rules that didn't change.

**Persisted state, `persist`.** By default a restart forgets everything the engine keeps in memory: cooldowns start over, `if.fired` has nothing, `maxFires` counts from zero.
That is simple to reason about, and usually fine. With `persist` the engine writes what it knows to `runtime.json` next to the state file (every 10 seconds
when it changed, and on a clean stop) and reads it at start:

```yaml
persist: { maxAge: 7d }     # {} for the defaults; paused: true also keeps paused rules paused
```

| Kept | Not kept |
| --- | --- |
| cooldowns that haven't ended, so a rule that just ran isn't run again by the restart | runs waiting in a `delay` or `escalate` (they can't resume in the middle of a list of actions: the light that waited to go off stays as it is) |
| when each rule last ran (`if.fired`, `/status` `lastFired`) | the baselines of triggers (the first value after a start is the baseline again, on purpose) |
| the `maxFires` counts and trips | `variables`, which have their own file already; maintenance counters and history, also their own files |
| with `paused: true`: rules paused by a `rule` action or the breaker | rules paused, by default: "a restart runs every rule as configured" |

- Only rules that still exist, and nothing older than `maxAge` (default `7d`), are restored. A snapshot older than that is ignored.
- A restart-field: changing `persist` needs a restart. Off without `STATE_PATH` (an empty `STATE_PATH` means memory only), and never from a dry-run instance, which could share `/data` with the live one.
- The file is small JSON; delete it to forget everything. The [backup](#backup) sidecar keeps it with the rest of `/data`.

## Backup

What is worth keeping: `config/` (your rules; also in git, hopefully), and `data/` with `state.json` (variables), `maintenance.json`
(counters) and `history.db` (recorded values, anomaly baselines). The image holds nothing else. A backup does not need
support in knx-actions itself: it is a separate small container that copies those two folders somewhere safe, so
the server has no cloud credentials and no network code for it.

```bash
# .env next to compose.yaml
RESTIC_REPOSITORY=s3:https://s3.eu-central-003.backblazeb2.com/my-bucket/knx     # or sftp:user@nas:/backups/knx, rclone:nextcloud:knx, /mnt/usb/knx
RESTIC_PASSWORD=...                       # encrypts everything; store a copy outside the house (password manager)
AWS_ACCESS_KEY_ID=...                     # for S3 / B2
AWS_SECRET_ACCESS_KEY=...

docker compose --profile backup up -d --build
```

The [`backup/`](../backup/) sidecar runs [restic](https://restic.net) (BSD-2-Clause; encrypted, deduplicated, incremental) once at start and then
daily. Anything restic or rclone can reach works as the target: S3-compatible storage, Backblaze B2, SFTP, a WebDAV or Nextcloud
share, Google Drive and many more through [rclone](https://rclone.org) (`RESTIC_REPOSITORY=rclone:remote:path`, mount your `rclone.conf` and
set `RCLONE_CONFIG`), or a local disk.

- **What is in a snapshot:** `/config`, `/data` and a consistent copy of `history.db` made by sqlite (the live file is in WAL mode, a plain
  copy while the server writes can be torn, so the live `history.db*` files are left out). `BACKUP_HISTORY=false` leaves history out
  (it can be large and is only values you could record again).
- **Kept:** 7 daily, 4 weekly and 6 monthly snapshots (`BACKUP_KEEP`, restic `forget` options); older ones are pruned.
- **Knowing it works:** set `BACKUP_PING_URL` to a [healthchecks.io](https://healthchecks.io) style check: it is called after each successful run, so you
  hear about a backup that stopped, not about the one that never ran. The log has one `backup: ok` or `backup: FAILED` line per run.
- **Secrets:** the sidecar sees `config/` as written, with `${VAR}` placeholders, not their values; inline secrets
  in the config file end up in the (encrypted) backup, so use `${VAR}` and back up the `.env` separately.
- **Restore:** stop knx-actions, then restore into the same folders. With the sidecar's tools:
  `docker compose --profile backup run --rm --entrypoint restic backup snapshots`, then
  (make `./restore` first, writable for uid 1000) `docker compose --profile backup run --rm --entrypoint restic -v ./restore:/restore backup restore latest --target /restore`,
  and copy `config/` and `data/` (and `stage/history.db` as `data/history.db`) back, uid 1000 owning `data/`.
  Without Docker: any machine with restic and the repository password.
- **Kubernetes:** run the same image as a CronJob that mounts the config map and the `/data` volume, with `BACKUP_EVERY` large and a
  `restartPolicy: Never` job, or use your cluster's own volume backup (Velero, CSI snapshots): then you only need the `/data` volume.

## Maintenance

Meant to run without a maintainer:

- **Dependabot** ([.github/dependabot.yml](../.github/dependabot.yml)) proposes updates weekly: npm packages of the
  server and the importer, the Docker base image (which also sets the Bun version CI uses) and GitHub Actions,
  with Conventional Commit messages (`chore(deps)`, `chore(cli)`, `build(deps)`, `ci(deps)`).
- **Auto-merge:** when CI is green (tests, typecheck, license check, helm lint, image build), the update is merged
  automatically. Exception: major updates of runtime dependencies (knxultimate, mqtt, suncalc) get a comment and
  wait for a human, because no test can replace a real KNX bus. Set `HOLD_RUNTIME_MAJORS: "false"` in
  [ci.yml](../.github/workflows/ci.yml) to merge those too.
- **Release:** every merged change is released as a new patch version (image + Helm chart + git tag). A daily run
  re-tests `main` and releases anything not released yet, which covers merges that don't trigger workflows themselves.
- **Housekeeping:** after each release only the newest **5 releases** of the image and the chart are kept in GHCR
  (multi-arch aware, so kept images stay complete); older ones are deleted. Git tags are kept forever. Change `KEEP`
  in [ci.yml](../.github/workflows/ci.yml); pin to a recent version or a series tag like `0.1`, not an old one.
- **License guard:** an update that pulls in a non-permissive license fails `bun run licenses`, so it isn't merged.
- **Vulnerability scans:** Trivy on every PR image and daily on the released image ([Security and updates](#security-and-updates)).
- **Claude review and agent** ([claude-code-review.yml](../.github/workflows/claude-code-review.yml),
  [claude.yml](../.github/workflows/claude.yml)): every PR from this repository gets a review from Claude (inline comments,
  or one summary comment). Dependabot and fork PRs are skipped. Mention `@claude` in an issue or PR comment to ask
  questions or have it make changes; only users with write access can trigger it. Needs the
  [Claude GitHub App](https://github.com/apps/claude) and the `CLAUDE_CODE_OAUTH_TOKEN` secret (`claude setup-token`).

Things that still need a person: held major updates, a failing CI run (Dependabot rebases and retries, but a real
break needs a fix), and renewing `AUTOMERGE_TOKEN` before it expires.

## License

MIT, see [LICENSE](../LICENSE).

## Dev

```sh
bun test         # rule engine tests (no KNX needed)
bun run typecheck
bun run licenses # all production deps (server + cli/) must be permissively licensed (MIT-compatible)
bun run check    # validate config/config.yaml without starting; also prints advice (rules that fight, ping-pong loops, unused addresses)
bun run config-keys   # after changing a config type in src/core/config.ts (the test fails until you do)
cd cli && bun test && bun run typecheck   # the .knxproj importer
```

Commits and PR titles follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/):
`<type>(<scope>): <subject>`, e.g. `feat(grid): add unstable state` or `fix(modbus): handle short responses`.
Types: `feat`, `fix`, `docs`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`. Breaking changes
(config fields, defaults, metrics, rule behavior) get a `!` (`feat(config)!: ...`) and a `BREAKING CHANGE:` footer
saying what to change. PRs are squash-merged, so the PR title becomes the commit on `main`. Scopes and
details: [CLAUDE.md](../CLAUDE.md#commits-and-prs). Versions are still set by CI, not by
commit types.
