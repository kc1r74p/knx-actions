# Features

Everything knx-actions can do, with links to the details. The idea and the core: [Overview](overview.md). Not sure where to begin: [`examples/00-start-here.yaml`](../examples/00-start-here.yaml).

**[Config](config.md#config)**: the file, and the full reference table of every option

- [Without KNX](config.md#without-knx): a rule engine for MQTT, HTTP, Modbus, ... with no KNX at all
- [YAML tips](config.md#yaml-tips): quoting, anchors for reused values
- [Placeholders](config.md#placeholders): `{{value}}`, `{{ga}}` and friends in action fields
- [Secrets](config.md#secrets-from-environment-variables): `${VAR}` from the environment

**Rule building blocks**

- [Times](triggers.md#times): fixed times, intervals (`every: 15m`), sunrise/sunset/dawn/dusk with offsets (`schedule`, `if.between`), dates, months and seasons
- [Conditions on bus state](conditions.md#conditions-on-bus-state): `if.state`, only fire when e.g. a window is open
- [Aggregates](conditions.md#aggregates-several-gas): `min`/`max`/`avg`/`sum`/`count` over several GAs (coldest room, 2 of 3 rain sensors)
- [Toggle a KNX light](conditions.md#toggle-a-knx-light): one button, on and off, from the actuator's status object
- [Combining conditions](conditions.md#combining-conditions-any-not): `if.any` (or) and `if.not`
- [Recent events](conditions.md#recent-events-fired-seen): `if.seen` (motion within 10 minutes), `if.fired` (a rule ran recently)
- [House mode (variables)](conditions.md#house-mode-variables): `variables`, `set` action, `if.variable`, `variable` trigger (home, away, vacation, party, sleep)
- [History](conditions.md#history-recorded-values): `history` records values over time (SQLite), `if.history` (average of the last 24 h, warmer than yesterday)
- [Anomalies and leaks](conditions.md#anomalies-and-leaks): `anomaly` trigger and `if.anomaly` (learned usual value per hour: power draw much higher than usual), water running at night
- [Energy counters and durations](triggers.md#energy-counters-and-durations): `increase` (every 100 Wh), `since`, `for` (below 5 W for 3 minutes), `rise`/`drop` (2 °C colder within 5 minutes)
- [Watchdogs and sequences](triggers.md#watchdogs-and-sequences): `silent` (a device stopped sending), `sequence` (door, then motion: someone came in; double tap), `busload` (telegram storm), `presses` (a button as a number: egg timer)
- [Delays and run mode](actions.md#delays-and-run-mode): `delay` action, staircase lights, `restart` vs. `parallel`
- [Pause and resume rules](actions.md#pause-and-resume-rules): `rule` action, switch rules off and on while running (vacation, a button)
- [Repeat](actions.md#repeat-blink): `repeat` action, flash a lamp for the doorbell or an alarm
- [Fade](actions.md#fade-dimming-ramps): `fade` action, a slow ramp: wake-up light, goodnight dim-out
- [Escalation ladder](actions.md#escalation-ladder): `escalate` action, steps at growing delays (a chime, a spoken warning, a push, a mail) that end by themselves when the door closes
- [Scripts](actions.md#scripts-named-lists-of-actions): `scripts` and the `call` action, one alarm sequence for many rules, with parameters
- [Changes from a value](triggers.md#changes-from-a-value-from): `from` on `telegram`, `mqtt` and `variable` triggers (open to closed, away to home), not every repeat
- [Derived values](conditions.md#derived-values-virtual-sensors): `derived` formulas over addresses, weather, variables (net power, COP, delta-T), a `derived` trigger and `if.derived`
- [Compare two values](conditions.md#compare-two-values): `if.compare`, inside against outside, PV against house, with a margin
- [Room climate](conditions.md#room-climate-dew-point-mold-airing): `if.climate`, dew point, mold risk at a cold wall, does airing help
- [Price rank and tariffs](feeds.md#electricity-prices): `if.price: { cheapest: 30 }` (cheapest 30 % of the next 24 h), [fixed tariff windows](feeds.md#fixed-tariff-windows) (`tariffs`, `if.tariff`)
- [Trends](conditions.md#history-recorded-values): `stat: slope` in `if.history`, pressure falling an hour, a room heating up fast
- [Rule safety](operations.md#rule-safety-circuit-breaker-and-persisted-state): `maxFires` circuit breaker per rule, `persist` (cooldowns and last runs survive a restart)

**Triggers and conditions from the outside world**

- *Home:* [Sun position](triggers.md#sun-position-shading) (shade a facade while the sun is on it),
  [Circadian light](triggers.md#circadian-light) (color temperature and brightness that follow the sun),
  [Presence](monitors.md#presence-who-is-home) (who is home, from the LAN's ARP table or [the router](monitors.md#presence-from-routers): FRITZ!Box, UniFi, GL.iNet, OpenWrt, pfSense, OPNsense),
  [OwnTracks](monitors.md#owntracks-geofencing) (geofencing: zones, distance from home, away at once when leaving),
  [Calendars and holidays](feeds.md#calendars-and-holidays) (ICS calendars, waste pickup, vacation, public and school holidays)
- *Energy:* [Grid monitor](monitors.md#grid-monitor-power-outages) (outages, out-of-spec voltage/frequency, a stable return),
  [UPS](monitors.md#ups-nut) (on battery, battery low, from a NUT server),
  [Power limit (§14a)](monitors.md#power-limit-14a) (grid operator's control box, EEBus via a bridge),
  [Electricity prices](feeds.md#electricity-prices) (cheapest hours: energy-charts, aWATTar, Nord Pool, Octopus Agile, Tibber),
  [Renewable share](feeds.md#renewable-share-green-hours) (greenest hours of the grid),
  [grid frequency](monitors.md#grid-frequency-from-the-internet) from public sites
- *Weather and nature:* [Weather and forecast](feeds.md#weather-and-forecast) (storm, rain, PV forecast, air quality, pollen),
  [Official warnings](feeds.md#official-warnings) (DWD, NINA, Meteoalarm, NWS), [Lightning](feeds.md#lightning),
  [Earthquakes](feeds.md#earthquakes) (USGS), [River levels](feeds.md#river-levels) (PEGELONLINE, Environment Agency, USGS), [Aurora and the ISS](feeds.md#aurora-and-the-iss) (Kp index, visible passes, moon phases)
- *Network and sky:* [Maintenance counters](monitors.md#maintenance-counters) (change the filter after 500 hours, descale after 200 cycles: run time and starts of an address, a push when due),
  [Reachability](monitors.md#reachability-internet-servers) (internet or a server down / back),
  [Aircraft and drones](feeds.md#aircraft-and-drones-ads-b) (ADS-B receiver, adsb.lol, OpenSky)
- *Everyday:* [Public transport departures](feeds.md#public-transport-departures) (delays, cancellations, time to leave),
  [News feeds](feeds.md#news-feeds-rss-atom) (RSS, Atom)

**Integrations**

- [MQTT](integrations.md#mqtt): triggers, actions, mirroring the bus to a broker
- [Home Assistant](integrations.md#home-assistant): working together over MQTT and webhooks
- [Webhooks](notifications.md#webhooks) and [polling HTTP APIs](devices.md#polling-http-apis): call any endpoint, trigger on any JSON value
- [Incoming webhooks](notifications.md#incoming-webhooks): `POST /hooks/<name>` starts rules (shortcuts, IFTTT, scripts)
- [Push messages and acknowledgment](notifications.md#push-messages-and-acknowledgment): `notify` to ntfy, Pushover, Telegram, Gotify;
  escalate when nobody acknowledges; quiet hours hold messages until morning
- [Camera snapshots](notifications.md#camera-snapshots): `attach` a camera picture (Frigate, an IP camera) to a push or an email
- [Speech](speech.md#speech-text-to-speech): `say` and `sound` on Sonos and any [UPnP/DLNA renderer](speech.md#the-speakers), local Piper voices
- [SNMP](devices.md#snmp): printers, switches, NAS and UPS cards as triggers, with [how to find the OID](devices.md#finding-the-oid)
- [Smart meter P1](energy-devices.md#smart-meter-p1-dsmr): power now, meter readings, voltage and gas from a DSMR meter's P1 reader
- [New devices on the network](monitors.md#new-devices-on-the-network): a stranger on the Wi-Fi, from the routers presence already polls
- [Backup](operations.md#backup): an encrypted daily backup of config and state to S3, SFTP, WebDAV, ... with a sidecar
- [ONVIF events](devices.md#onvif-events): motion, person, vehicle, doorbell from IP cameras, NVRs and door intercoms;
  [door intercoms and cameras](recipes.md#recipes-door-intercoms-and-cameras) (Reolink, Akuvox, ...)
- [OCPP wallboxes](energy-devices.md#ocpp-wallboxes): wallboxes connect to knx-actions (OCPP 1.6J): plug, status, sessions, meter values; start, stop, current limit
- [Email](notifications.md#email-smtp-imap): send mail (SMTP), start rules on incoming mail (IMAP IDLE): parcel notices, alarm systems, invoices
- [Phone calls](notifications.md#phone-calls-fritzbox-call-monitor): incoming, outgoing, answered and missed calls from the FRITZ!Box call monitor
- [Modbus TCP](energy-devices.md#modbus-tcp): heat pumps, PV inverters, wallboxes, meters; [SunSpec](energy-devices.md#sunspec-pv-inverters-and-meters) points by name
- [WLED](devices.md#wled): LED controllers via their JSON API
- [Philips Hue](devices.md#philips-hue): lights, rooms, zones and scenes via the local bridge
- [Wake-on-LAN](devices.md#wake-on-lan): wake PCs, NAS and media players
- [TCP and UDP](devices.md#tcp-and-udp): bytes to receivers, projectors, Art-Net nodes, relay boards and serial gateways
- [DALI](devices.md#dali): DALI lighting behind a KNX-DALI gateway

**Recipes** (no extra integration needed)

- [Heat pumps and PV](recipes.md#recipes-heat-pumps-and-pv): safety with heavy loads, SG Ready, heating rod on PV surplus, Fronius Solar API
- [Wallboxes](recipes.md#recipes-wallboxes): OCPP, evcc, go-e, Modbus status registers, car plugged in / charging done
- [PV inverters and batteries over Modbus](recipes.md#recipes-pv-inverters-and-batteries-over-modbus-victron-huawei): Victron GX and Huawei SUN2000 register tables
- [Shelly, Zigbee2MQTT, Tasmota](recipes.md#recipes-shelly-zigbee2mqtt-tasmota), plus Shelly Gen1 and ESPHome
- [Weather stations](recipes.md#recipes-weather-stations-ecowitt): an Ecowitt gateway posting to a webhook
- [Push and chat messages](recipes.md#recipes-push-and-chat-messages): ntfy, Pushover, Telegram, Slack, Teams, Discord, Signal, WhatsApp, Apprise (ntfy, Pushover, Telegram, Gotify also via [notify](notifications.md#push-messages-and-acknowledgment))
- [Sonos](recipes.md#recipes-sonos): volume, play and pause over the local network (announcements: the [`say` action](speech.md#speech-text-to-speech))
- [Media players](recipes.md#recipes-media-players-plex-jellyfin-spotify): Plex, Jellyfin, Spotify Connect as triggers, [WLED audio reactive](recipes.md#lights-that-dance-to-the-music-wled-audio-reactive)
- [Starlink](recipes.md#recipes-starlink): the dish through MQTT: LTE failover, obstruction, latency, dish or power cut
- [DIY ideas](recipes.md#recipes-diy-ideas): bus countdown lamp, caller theme songs, plane spotter, laundry advisor for non-smart washers, egg timer
- [LaMetric Time](recipes.md#recipes-lametric-time) and [Stream Deck](recipes.md#recipes-stream-deck): messages on a clock, keys that run rules
- [Air quality meters](recipes.md#recipes-air-quality-meters): AirGradient, Awair, IKEA VINDSTYRKA
- [More local devices](recipes.md#recipes-more-local-devices): AWTRIX, 3D printer, robot vacuum, garage door, balcony solar and more
- [Air conditioning](recipes.md#recipes-air-conditioning): KNX/Modbus gateways, Tasmota IR dongle, compressor safety
- [Floor heating](recipes.md#recipes-floor-heating): thermostats and heating actuator: away, window, summer lockout, frost, PV and cheap hours
- [Voice assistants](recipes.md#recipes-voice-assistants-alexa-google-home-apple): Alexa, Google Home and Apple: lights as devices through Home Assistant (`entities`), Siri Shortcuts, fauxmo

**KNX**

- [Verified writes](actions.md#verified-writes): check the status object, retry, alert when an actuator didn't switch
- [KNX Secure](integrations.md#knx-secure): secure tunnelling and routing with an ETS keyring

**Running it**

- [Dry run and trace](operations.md#dry-run-and-trace): try a config without switching anything, simulate events, see why a rule did or didn't fire
- [Listen mode](operations.md#listen-mode): `bun run listen` shows the telegrams live with names and values; press a switch, get its address and a rule to start from
- [AI assistants (MCP)](operations.md#ai-assistants-mcp): ask Claude & co. why a rule didn't fire, let them draft and test rules
- [Config reload](operations.md#config-reload): changes apply on save, no restart
- [HTTP](operations.md#http): `/healthz`, `/status`, `/trace`, `/simulate`, `/hooks`, `/mcp`, Prometheus `/metrics`, [dashboards](operations.md#dashboards-grafana-perses-home-assistant)
- [Env](operations.md#env): environment variables
- [Deploy](operations.md#deploy): Docker Compose, Helm, released images, [security and updates](operations.md#security-and-updates) (hardening, scans, update check)
- [Lines, couplers and more than one interface](operations.md#lines-couplers-and-more-than-one-interface): indoor/outdoor lines, where the interface goes
- [Proxies, port forwards and tunnels](operations.md#proxies-port-forwards-and-tunnels): reaching a gateway that isn't next door
- [Caveats](operations.md#caveats-poc): known limits of this PoC
- [Maintenance](operations.md#maintenance): dependency updates, releases, cleanup
- [License](operations.md#license): MIT
- [Dev](operations.md#dev): tests, typecheck, license check
