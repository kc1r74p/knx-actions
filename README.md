# knx-actions

![knx-actions in a minute: a push alert when there's motion and nobody's phone is home, a heating rod on stable PV surplus, a verified write that catches a stuck relay, a power outage handled on a UPS with a staged return, more (wallbox, laundry, Wake-on-LAN, WLED), and an AI assistant explaining over MCP why the garden light stayed off](docs/promo/knx-actions.gif)

**We have software. Let's use it.** KNX is an open standard on the wire, but the *logic* in a KNX building still
mostly lives in hardware: a logic module here, a presence or scene controller there, a gateway per brand, each
with its own vendor-specific parameters in ETS, its own app, and often its own license. Want "blinds down when
it's hot, but only if the window is closed and nobody is home"? That's usually another device, another vendor's
feature list, or another visit from the integrator.

**knx-actions** moves that logic into software. One small open-source container listens to your bus and does
what you write in one file. The sensors and actuators you already have stay where they are; rules,
conditions, delays, schedules and connections to everything else (MQTT, webhooks, Modbus, WLED, Hue,
Wake-on-LAN, ...) come on top. And if you'd rather ask than read logs, your AI assistant can look in over
[MCP](docs/operations.md#ai-assistants-mcp): it explains why a rule did or didn't fire, and drafts and tests new rules for you,
read-only, so it never switches anything itself. The goal: **open up KNX so you can fulfill almost every
wish for next to nothing**, with as little vendor lock-in and cost as possible. All it takes is a KNX/IP interface you probably
already have, a small Linux machine (a Raspberry Pi will do) and plain YAML: no cloud, no subscription, no
proprietary logic box. Hardware keeps doing what hardware should: switching loads and running the safety
functions in the actuators.

It works like Outlook mail rules for your building: *when* something happens, *if* conditions hold,
*then* run actions.

<sub>Please do NOT connect your house to anything that can end the
world (or your job). The authors accept no responsibility for lights turned on at 3 a.m. by over-eager rules.</sub>

## Quick start

```sh
bun install
cp config/config.example.yaml config/config.yaml   # edit: your gateway IP, group addresses, rules
bun run dev                                          # or: docker compose up --build
# or start from a ready-made example: cp examples/01-lights.yaml config/config.yaml (see examples/)
curl localhost:8080/status
```

A rule, to get a feel for it: *when* the front door opens, *if* it's night and the alarm is armed, *then* switch
on the hallway light (and make sure it really is on), blink the LED stripe red, send a push message, and switch the
light off again after 10 minutes.

```yaml
rules:
  - name: Front door opens at night while armed
    when: { type: telegram, ga: 9/0/1, value: true }      # door contact (DPT 1.019): open
    if:
      between: ["22:00", sunrise]                         # at night (sun times need `location`)
      state:
        - { ga: 9/1/1, value: true }                      # alarm armed (last known value of that GA)
    cooldown: 10m                                         # one alert per 10 minutes, not one per bounce
    then:
      - action: write                                     # hallway light on ...
        ga: 1/1/2
        value: true
        verify:                                           # ... confirmed by the actuator's status object,
          ga: 1/1/12                                      #     retried twice, else tell someone
          retries: 2
          onFail:
            - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Hallway light stuck: {{error}}" }
      - { action: wled, host: 192.168.1.50, on: true, color: "#ff0000", effect: 1 }   # WLED effect 1 = blink
      - action: webhook
        url: https://ntfy.sh/my-knx-alerts
        headers: { Title: Front door }
        body: "Front door opened at night (device {{src}})"
      - { action: delay, for: 10m }
      - { action: write, ga: 1/1/2, value: false }
```

The group addresses go into `groupAddresses` with their DPTs ([Config](docs/config.md#config)), or let the
[importer](#start-from-your-ets-project) write them for you.

### Start from your ETS project

Typing every group address and DPT by hand is no fun. [`cli/`](cli/) holds a standalone importer that reads
your ETS export (`.knxproj`, ETS4/5/6, password-protected too) and writes a starter config: all group addresses
with name and DPT, grouped like in ETS, each with a comment listing the values knx-actions will see for it.

```sh
cd cli && bun install
bun src/main.ts ~/house.knxproj -o ../config/config.yaml --host 192.168.1.10
```

```yaml
  # --- Lighting / Living room ---
  1/1/1: { name: "Ceiling", dpt: "1.001" }           # Switch: false = Off, true = On
  1/1/2: { name: "Dimmer", dpt: "5.001" }            # Percentage (0..100%): number, %, 0..100
  3/0/4: { name: "HVAC mode", dpt: "20.102" }        # HVAC Mode: 0 = Auto, 1 = Comfort, 2 = Standby, ...
```

Details and options: [cli/README.md](cli/README.md).

## Requirements

**Must have** (for KNX; without it, knx-actions still runs for the other integrations: [Without KNX](docs/config.md#without-knx))

- **A working KNX installation**, programmed with ETS: devices linked to group addresses. knx-actions sends and
  listens on group addresses; it does not program devices.
- **The DPTs of your group addresses**, from the ETS project. The `.knxproj` export plus the
  [importer](#start-from-your-ets-project) saves the typing.
- **A KNX IP interface (or IP router) and one connection to it.** knx-actions opens a single tunnel (`TunnelUDP`,
  the default) and keeps it, so it needs **one free tunnel slot**; ETS or a visualization use slots of their own.
  IP routers offer tunnel slots too, so no special hardware is needed. (Routing via multicast is an alternative
  for IP routers, not a requirement.)
  - For **KNX Secure**: a secure-capable gateway and the keyring export (`.knxkeys`) from ETS.
  - **Where it sits matters:** line couplers only pass the group addresses in their filter tables. Put the interface
    on the main line (or use an IP router as coupler), so it sees the outdoor and other lines too. See
    [lines and couplers](docs/operations.md#lines-couplers-and-more-than-one-interface).
- **A host that runs containers**, always on (rules only fire while it runs):
  - Docker with Compose (a mini PC, NAS or Raspberry Pi is plenty: the default limits are 256 MiB RAM and 10m CPU), or
  - a Kubernetes cluster with Helm 3 (exactly one replica, see [Deploy](docs/operations.md#deploy)), or
  - Bun 1.3+ to run it straight from the repo.
  - The host doesn't have to be at home: a cloud VM or a hosted cluster works too, as long as it can reach the
    IP interface, e.g. through a site-to-site VPN or WireGuard into the home network. Keep the link stable
    (knx-actions reconnects, but rules can't fire while it's down) and never expose port 3671 to the internet.
- **Network access to the interface**: the host must reach its IP on port 3671 (UDP, or TCP for `TunnelTCP`).
  Being in the same network is simplest, but a routed network, VPN or port forward works too
  ([Proxies](docs/operations.md#proxies-port-forwards-and-tunnels)). Only the optional multicast routing needs the host in the
  router's own network with host networking.
- **Correct time**: the host clock synced (NTP) and the timezone set, or schedules fire at the wrong time.

**Optional**, per feature

| For | You need |
| --- | --- |
| MQTT triggers/actions, Home Assistant | an MQTT broker speaking MQTT v5 (Mosquitto 2, the HA add-on, EMQX, …) |
| WLED actions | WLED controllers reachable over HTTP from the host |
| Hue actions | a Hue bridge (v2, square) reachable over HTTPS from the host |
| Webhooks, `http` triggers | outbound HTTP(S) from the host to the target |
| Modbus TCP | the device's Modbus TCP port (502) reachable from the host, and its register list |
| Wake-on-LAN | host networking (the default) and the target in the same network; WoL enabled in its BIOS/OS |
| `sunrise`/`sunset`/`dawn`/`dusk` | `location` (latitude/longitude) in the config |
| Metrics | Prometheus (or anything that scrapes `/metrics`) |
| `.knxproj` import | Bun on the machine that runs the importer ([cli/](cli/)) |

## Documentation

| Page | What is in it |
| --- | --- |
| [Config](docs/config.md) | the file, what can be used where, YAML tips, placeholders, secrets, without KNX |
| [Triggers](docs/triggers.md) | times, sun, circadian light, counters and durations, watchdogs and sequences |
| [Conditions](docs/conditions.md) | bus state, aggregates, any/not, recent events, house mode, history, anomalies |
| [Actions](docs/actions.md) | delay, rule, repeat, verified writes |
| [Integrations](docs/integrations.md) | KNX Secure, MQTT, Home Assistant, webhooks, push, ONVIF, OCPP, email, Modbus, WLED, Hue, ... |
| [Feeds](docs/feeds.md) | calendars, prices, weather, warnings, lightning, earthquakes, water, stocks, departures, RSS, space, aircraft |
| [Monitors](docs/monitors.md) | presence, OwnTracks, grid, UPS, power limit, appliances, reachability |
| [Examples](examples/README.md) | copy-paste configs per feature: lights, blinds, PV, prices, presence, outages, wallbox, notifications, ... |
| [Recipes](docs/recipes.md) | heat pumps and PV, wallboxes, Shelly/Zigbee2MQTT/Tasmota, intercoms, push messages, Sonos, air conditioning, voice assistants, floor heating |
| [Operations](docs/operations.md) | dry run and trace, MCP, reload, HTTP, env, deploy, security, networking, caveats, maintenance, dev |

In detail:

**[Config](docs/config.md#config)**: the file, and the full reference table of every option

- [Without KNX](docs/config.md#without-knx): a rule engine for MQTT, HTTP, Modbus, ... with no KNX at all
- [YAML tips](docs/config.md#yaml-tips): quoting, anchors for reused values
- [Placeholders](docs/config.md#placeholders): `{{value}}`, `{{ga}}` and friends in action fields
- [Secrets](docs/config.md#secrets-from-environment-variables): `${VAR}` from the environment

**Rule building blocks**

- [Times](docs/triggers.md#times): fixed times, intervals (`every: 15m`), sunrise/sunset/dawn/dusk with offsets (`schedule`, `if.between`), dates, months and seasons
- [Conditions on bus state](docs/conditions.md#conditions-on-bus-state): `if.state`, only fire when e.g. a window is open
- [Aggregates](docs/conditions.md#aggregates-several-gas): `min`/`max`/`avg`/`sum`/`count` over several GAs (coldest room, 2 of 3 rain sensors)
- [Toggle a KNX light](docs/conditions.md#toggle-a-knx-light): one button, on and off, from the actuator's status object
- [Combining conditions](docs/conditions.md#combining-conditions-any-not): `if.any` (or) and `if.not`
- [Recent events](docs/conditions.md#recent-events-fired-seen): `if.seen` (motion within 10 minutes), `if.fired` (a rule ran recently)
- [House mode (variables)](docs/conditions.md#house-mode-variables): `variables`, `set` action, `if.variable`, `variable` trigger (home, away, vacation, party, sleep)
- [History](docs/conditions.md#history-recorded-values): `history` records values over time (SQLite), `if.history` (average of the last 24 h, warmer than yesterday)
- [Anomalies and leaks](docs/conditions.md#anomalies-and-leaks): `anomaly` trigger and `if.anomaly` (learned usual value per hour: power draw much higher than usual), water running at night
- [Energy counters and durations](docs/triggers.md#energy-counters-and-durations): `increase` (every 100 Wh), `since`, `for` (below 5 W for 3 minutes), `rise`/`drop` (2 °C colder within 5 minutes)
- [Watchdogs and sequences](docs/triggers.md#watchdogs-and-sequences): `silent` (a device stopped sending), `sequence` (door, then motion: someone came in; double tap), `busload` (telegram storm)
- [Delays and run mode](docs/actions.md#delays-and-run-mode): `delay` action, staircase lights, `restart` vs. `parallel`
- [Pause and resume rules](docs/actions.md#pause-and-resume-rules): `rule` action, switch rules off and on while running (vacation, a button)
- [Repeat](docs/actions.md#repeat-blink): `repeat` action, flash a lamp for the doorbell or an alarm

**Triggers and conditions from the outside world**

- *Home:* [Sun position](docs/triggers.md#sun-position-shading) (shade a facade while the sun is on it),
  [Circadian light](docs/triggers.md#circadian-light) (color temperature and brightness that follow the sun),
  [Presence](docs/monitors.md#presence-who-is-home) (who is home, from the LAN's ARP table or [the router](docs/monitors.md#presence-from-routers): FRITZ!Box, UniFi, GL.iNet, OpenWrt, pfSense, OPNsense),
  [OwnTracks](docs/monitors.md#owntracks-geofencing) (geofencing: zones, distance from home, away at once when leaving),
  [Calendars and holidays](docs/feeds.md#calendars-and-holidays) (ICS calendars, waste pickup, vacation, public and school holidays)
- *Energy:* [Grid monitor](docs/monitors.md#grid-monitor-power-outages) (outages, out-of-spec voltage/frequency, a stable return),
  [UPS](docs/monitors.md#ups-nut) (on battery, battery low, from a NUT server),
  [Power limit (§14a)](docs/monitors.md#power-limit-14a) (grid operator's control box, EEBus via a bridge),
  [Electricity prices](docs/feeds.md#electricity-prices) (cheapest hours: energy-charts, aWATTar, Tibber),
  [Renewable share](docs/feeds.md#renewable-share-green-hours) (greenest hours of the grid),
  [grid frequency](docs/monitors.md#grid-frequency-from-the-internet) from public sites
- *Weather and nature:* [Weather and forecast](docs/feeds.md#weather-and-forecast) (storm, rain, PV forecast, air quality, pollen),
  [Official warnings](docs/feeds.md#official-warnings) (DWD, NINA, Meteoalarm, NWS), [Lightning](docs/feeds.md#lightning),
  [Earthquakes](docs/feeds.md#earthquakes) (USGS), [River levels](docs/feeds.md#river-levels) (PEGELONLINE, Environment Agency, USGS), [Aurora and the ISS](docs/feeds.md#aurora-and-the-iss) (Kp index, visible passes, moon phases)
- *Network and sky:* [Reachability](docs/monitors.md#reachability-internet-servers) (internet or a server down / back),
  [Aircraft and drones](docs/feeds.md#aircraft-and-drones-ads-b) (ADS-B receiver, adsb.lol, OpenSky)
- *Everyday:* [Public transport departures](docs/feeds.md#public-transport-departures) (delays, cancellations, time to leave),
  [News feeds](docs/feeds.md#news-feeds-rss-atom) (RSS, Atom)

**Integrations**

- [MQTT](docs/integrations.md#mqtt): triggers, actions, mirroring the bus to a broker
- [Home Assistant](docs/integrations.md#home-assistant): working together over MQTT and webhooks
- [Webhooks](docs/integrations.md#webhooks) and [polling HTTP APIs](docs/integrations.md#polling-http-apis): call any endpoint, trigger on any JSON value
- [Incoming webhooks](docs/integrations.md#incoming-webhooks): `POST /hooks/<name>` starts rules (shortcuts, IFTTT, scripts)
- [Push messages and acknowledgment](docs/integrations.md#push-messages-and-acknowledgment): `notify` to ntfy, Pushover, Telegram, Gotify;
  escalate when nobody acknowledges
- [ONVIF events](docs/integrations.md#onvif-events): motion, person, vehicle, doorbell from IP cameras, NVRs and door intercoms;
  [door intercoms and cameras](docs/recipes.md#recipes-door-intercoms-and-cameras) (Reolink, Akuvox, ...)
- [OCPP wallboxes](docs/integrations.md#ocpp-wallboxes): wallboxes connect to knx-actions (OCPP 1.6J): plug, status, sessions, meter values; start, stop, current limit
- [Email](docs/integrations.md#email-smtp-imap): send mail (SMTP), start rules on incoming mail (IMAP IDLE): parcel notices, alarm systems, invoices
- [Phone calls](docs/integrations.md#phone-calls-fritzbox-call-monitor): incoming, outgoing, answered and missed calls from the FRITZ!Box call monitor
- [Modbus TCP](docs/integrations.md#modbus-tcp): heat pumps, PV inverters, wallboxes, meters; [SunSpec](docs/integrations.md#sunspec-pv-inverters-and-meters) points by name
- [WLED](docs/integrations.md#wled): LED controllers via their JSON API
- [Philips Hue](docs/integrations.md#philips-hue): lights, rooms, zones and scenes via the local bridge
- [Wake-on-LAN](docs/integrations.md#wake-on-lan): wake PCs, NAS and media players
- [DALI](docs/integrations.md#dali): DALI lighting behind a KNX-DALI gateway

**Recipes** (no extra integration needed)

- [Heat pumps and PV](docs/recipes.md#recipes-heat-pumps-and-pv): safety with heavy loads, SG Ready, heating rod on PV surplus, Fronius Solar API
- [Wallboxes](docs/recipes.md#recipes-wallboxes): OCPP, evcc, go-e, Modbus status registers, car plugged in / charging done
- [Shelly, Zigbee2MQTT, Tasmota](docs/recipes.md#recipes-shelly-zigbee2mqtt-tasmota)
- [Push and chat messages](docs/recipes.md#recipes-push-and-chat-messages): ntfy, Pushover, Telegram, Slack, Teams, Discord, Signal, WhatsApp (ntfy, Pushover, Telegram, Gotify also via [notify](docs/integrations.md#push-messages-and-acknowledgment))
- [Sonos](docs/recipes.md#recipes-sonos): volume, play and pause over the local network (announcements: the [`say` action](docs/integrations.md#speech-text-to-speech))
- [Air conditioning](docs/recipes.md#recipes-air-conditioning): KNX/Modbus gateways, Tasmota IR dongle, compressor safety
- [Floor heating](docs/recipes.md#recipes-floor-heating): thermostats and heating actuator: away, window, summer lockout, frost, PV and cheap hours
- [Voice assistants](docs/recipes.md#recipes-voice-assistants-alexa-google-home-apple): Alexa, Google Home and Apple: lights as devices through Home Assistant (`entities`), Siri Shortcuts, fauxmo

**KNX**

- [Verified writes](docs/actions.md#verified-writes): check the status object, retry, alert when an actuator didn't switch
- [KNX Secure](docs/integrations.md#knx-secure): secure tunnelling and routing with an ETS keyring

**Running it**

- [Dry run and trace](docs/operations.md#dry-run-and-trace): try a config without switching anything, simulate events, see why a rule did or didn't fire
- [AI assistants (MCP)](docs/operations.md#ai-assistants-mcp): ask Claude & co. why a rule didn't fire, let them draft and test rules
- [Config reload](docs/operations.md#config-reload): changes apply on save, no restart
- [HTTP](docs/operations.md#http): `/healthz`, `/status`, `/trace`, `/simulate`, `/hooks`, `/mcp`, Prometheus `/metrics`, [dashboards](docs/operations.md#dashboards-grafana-perses-home-assistant)
- [Env](docs/operations.md#env): environment variables
- [Deploy](docs/operations.md#deploy): Docker Compose, Helm, released images, [security and updates](docs/operations.md#security-and-updates) (hardening, scans, update check)
- [Lines, couplers and more than one interface](docs/operations.md#lines-couplers-and-more-than-one-interface): indoor/outdoor lines, where the interface goes
- [Proxies, port forwards and tunnels](docs/operations.md#proxies-port-forwards-and-tunnels): reaching a gateway that isn't next door
- [Caveats](docs/operations.md#caveats-poc): known limits of this PoC
- [Maintenance](docs/operations.md#maintenance): dependency updates, releases, cleanup
- [License](docs/operations.md#license): MIT
- [Dev](docs/operations.md#dev): tests, typecheck, license check
