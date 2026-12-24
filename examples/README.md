# Examples

Copy-paste starting points, one file per feature area. **New here? Start with [00-start-here.yaml](00-start-here.yaml)** (three rules), then the numbered files. Every file is a complete, valid config: a KNX interface,
the group addresses it uses and a handful of real-life rules. Both ways work:

- **Start from a file:** `cp examples/01-lights.yaml config/config.yaml`, then change the gateway IP, group addresses and names.
- **Copy single rules:** paste the rules you want into the `rules:` list of your `config/config.yaml`, and add the
  group addresses and top-level sections (`weather:`, `presence:`, `mqtt:`, ...) they need. The header comment of each
  file says which.

Check any file without starting the server (secrets from `${VAR}` don't need to be set):

```sh
bun run check examples/01-lights.yaml --allow-missing-env
```

Before you use one: replace the placeholder values (`192.168.1.x`, `CHANGE-ME-to-a-secret-topic`, MAC addresses,
group addresses) with your own, put real secrets into environment variables (`${VAR}`), and try new rules that switch
something with a `log` action first (or `dryRun: true` at the top level). The examples are tested: `bun test` fails
if one stops being valid.

| File | What it shows |
| --- | --- |
| [00-start-here.yaml](00-start-here.yaml) | **start here:** three rules, the whole idea (a button at night, a verified schedule, a staircase timer) |
| [01-lights.yaml](01-lights.yaml) | buttons at night, staircase timer, double tap, doorbell flash, verified switch-off, toggle |
| [02-blinds-and-climate.yaml](02-blinds-and-climate.yaml) | sun position, heat, wind, rain, open window, room temperature changes |
| [03-schedules-and-calendars.yaml](03-schedules-and-calendars.yaml) | sunset offsets, workdays, holidays, seasons, Christmas lights, bin calendar |
| [04-presence-and-house-modes.yaml](04-presence-and-house-modes.yaml) | who is home (router, MACs), house modes, pausing rules, vacation |
| [05-pv-and-energy.yaml](05-pv-and-energy.yaml) | heating rod and heat pump (SG Ready) on PV surplus, Modbus / SunSpec values to KNX |
| [06-electricity-prices.yaml](06-electricity-prices.yaml) | cheapest hours, negative prices, greenest hours |
| [07-weather-and-warnings.yaml](07-weather-and-warnings.yaml) | forecast, official warnings, pollen, earthquakes, aurora, moon |
| [08-power-outage-and-ups.yaml](08-power-outage-and-ups.yaml) | grid monitor, emergency light, UPS (NUT), heavy loads only on a stable grid |
| [09-wallbox-ocpp.yaml](09-wallbox-ocpp.yaml) | OCPP wallbox following the PV surplus, session end push |
| [10-notifications.yaml](10-notifications.yaml) | ntfy / Pushover / Telegram / Gotify, acknowledgment and escalation, email |
| [11-mqtt-zigbee-shelly-tasmota.yaml](11-mqtt-zigbee-shelly-tasmota.yaml) | Zigbee2MQTT, Shelly, Tasmota, Home Assistant next to KNX |
| [12-wled-hue-and-scenes.yaml](12-wled-hue-and-scenes.yaml) | WLED, Philips Hue, circadian light, KNX scenes, Wake-on-LAN |
| [13-doorbell-cameras-and-calls.yaml](13-doorbell-cameras-and-calls.yaml) | intercom webhooks, ONVIF detections, FRITZ!Box calls, parcel mails |
| [14-appliances-and-metering.yaml](14-appliances-and-metering.yaml) | washer / dryer done, energy-metered heater, water leak at night |
| [15-watchdogs-and-diagnostics.yaml](15-watchdogs-and-diagnostics.yaml) | silent sensors, bus overload, internet down, unusual power draw |
| [16-location-and-arrival.yaml](16-location-and-arrival.yaml) | OwnTracks zones, arriving home, distance from home |
| [17-feeds-and-fun.yaml](17-feeds-and-fun.yaml) | public transport delays, RSS, river level, stocks, drones and aircraft |
| [18-air-conditioning.yaml](18-air-conditioning.yaml) | cooling: thermostat, PV surplus, pre-cooling, prices, open window, away, night; Tasmota IR or KNX gateway; compressor safety |
| [19-speech-announcements.yaml](19-speech-announcements.yaml) | the house talks: Sonos, MQTT and HTTP speakers, washer done, doorbell, garage door, water leak, quiet hours; local Piper engine |
| [20-voice-assistants.yaml](20-voice-assistants.yaml) | lights, blinds, sensors and scenes as devices in Home Assistant, Alexa, Google Home and Apple Home (`entities`) |
| [21-voice-shortcuts-and-webhooks.yaml](21-voice-shortcuts-and-webhooks.yaml) | Siri Shortcuts, Alexa through fauxmo, Google through IFTTT, announcements on assistant speakers |
| [22-floor-heating.yaml](22-floor-heating.yaml) | hydronic floor heating: HVAC mode on away / vacation / open window / workdays, summer lockout, frost, PV and cheap-hour boost, watchdogs |
| [23-media-players.yaml](23-media-players.yaml) | the lights follow what plays: Plex (polled), Jellyfin (webhook plugin), Spotify Connect (librespot / spotifyd event script) |
| [24-snmp-and-network.yaml](24-snmp-and-network.yaml) | SNMP values (printer toner, NAS temperature, a switch port) and unknown devices on the Wi-Fi, with routers of several brands |
| [25-conditions-cookbook.yaml](25-conditions-cookbook.yaml) | the `if` part with everything: cheapest hours and tariff windows, renewables, mold and airing, sun, warnings, moon, UPS, river, stocks, space weather, appliances, anomalies, zones, `any` / `not` |
| [26-safety-and-operations.yaml](26-safety-and-operations.yaml) | an escalation ladder that ends by itself, the grid operator power limit, Sonos and UPnP speakers, MCP, listen mode, the update check |
| [27-starlink.yaml](27-starlink.yaml) | the Starlink dish through starlink-grpc-tools and MQTT: LTE failover on lost satellites, obstruction, latency, packet loss, dish or power cut? |
| [28-sensors-and-cameras.yaml](28-sensors-and-cameras.yaml) | derived values (net power, PV self-sufficiency, heat pump COP), camera pictures in pushes and mail (Frigate), the `maxFires` circuit breaker and `persist` |
| [29-rule-building-blocks.yaml](29-rule-building-blocks.yaml) | scripts and `call`, `from` (open to closed, away to home), `if.compare` (inside against outside), `stat: slope` (pressure falling) |
| [30-meters-and-devices.yaml](30-meters-and-devices.yaml) | A smart meter (P1 / DSMR), bytes to receivers, projectors and Art-Net nodes (`tcp` / `udp`), Nord Pool prices |
| [31-diy-ideas.yaml](31-diy-ideas.yaml) | bus countdown lamp, caller theme songs, plane spotter, laundry line advisor for a non-smart washer, thirsty plant, egg timer on a wall button |
| [32-lametric-and-stream-deck.yaml](32-lametric-and-stream-deck.yaml) | messages on a LaMetric Time clock, Stream Deck keys through webhooks, key feedback through Bitfocus Companion |
| [33-air-quality.yaml](33-air-quality.yaml) | air quality meters (AirGradient, Awair, IKEA VINDSTYRKA): CO2 on the bus, ventilation boost, fine dust |
| [34-diy-devices.yaml](34-diy-devices.yaml) | AWTRIX clock, 3D printer, robot vacuum, mmWave presence, garage door, AV receiver, Nanoleaf, balcony solar, meter IR reader, boiler on eBUS, AdGuard Home, irrigation |

One config in several files (the main file, the addresses and a rules file per room): [split-config/](split-config/config.yaml), see [Splitting the config](../docs/config.md#splitting-the-config-into-files).

Reference for every field: [docs/](../docs/) (triggers, conditions, actions, integrations, feeds, monitors).
More snippets for specific devices (heat pumps, intercoms, Sonos, ...): [docs/recipes.md](../docs/recipes.md).
The full commented reference config: [config/config.example.yaml](../config/config.example.yaml).
