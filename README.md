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
[MCP](#ai-assistants-mcp): it explains why a rule did or didn't fire, and drafts and tests new rules for you,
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

The group addresses go into `groupAddresses` with their DPTs ([Config](#config)), or let the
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

**Must have** (for KNX; without it, knx-actions still runs for the other integrations: [Without KNX](#without-knx))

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
    [lines and couplers](#lines-couplers-and-more-than-one-interface).
- **A host that runs containers**, always on (rules only fire while it runs):
  - Docker with Compose (a mini PC, NAS or Raspberry Pi is plenty: the default limits are 256 MiB RAM and 10m CPU), or
  - a Kubernetes cluster with Helm 3 (exactly one replica, see [Deploy](#deploy)), or
  - Bun 1.3+ to run it straight from the repo.
  - The host doesn't have to be at home: a cloud VM or a hosted cluster works too, as long as it can reach the
    IP interface, e.g. through a site-to-site VPN or WireGuard into the home network. Keep the link stable
    (knx-actions reconnects, but rules can't fire while it's down) and never expose port 3671 to the internet.
- **Network access to the interface**: the host must reach its IP on port 3671 (UDP, or TCP for `TunnelTCP`).
  Being in the same network is simplest, but a routed network, VPN or port forward works too
  ([Proxies](#proxies-port-forwards-and-tunnels)). Only the optional multicast routing needs the host in the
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

## Contents

A rule is **`when`** (one trigger) → **`if`** (any number of conditions, all must hold) → **`then`** (actions).
What each piece can be used for:

| Source | `when` trigger | `if` condition | `then` action | Example |
| --- | :---: | :---: | :---: | --- |
| **KNX bus** ([bus state](#conditions-on-bus-state), [aggregates](#aggregates-several-gas), [verified writes](#verified-writes)) | `telegram`, `aggregate` | `state`, `aggregate`, `seen` | `write`, `read` | Button → garden light, only at night |
| [Times](#times) | `schedule` | `between`, `days`, `months`, `date`, `seasons` | | Blinds up at sunrise, weekdays only |
| [Calendars and holidays](#calendars-and-holidays) | `calendar` | `calendar`, `holiday`, `schoolHoliday` | | Bin goes out tomorrow → reminder at 19:00 |
| [House mode](#house-mode-variables) | `variable` | `variable` | `set` | Mode "sleep" → all lights off, blinds down |
| [Sun position](#sun-position-shading) | `sun` | `sun` | | Shade the south facade while the sun is on it |
| [Circadian light](#circadian-light) | | | `{{circadian.*}}` in any action | Lights warm at night, cool white at noon |
| [Presence](#presence-who-is-home) (ARP, [routers](#presence-from-routers)) | | `home`, `away` | | Push alert on motion while nobody is home |
| [OwnTracks](#owntracks-geofencing) (geofencing) | `zone` | `zone`, `distance` | | 10 km from home and approaching → heating on |
| [Grid monitor](#grid-monitor-power-outages) | `grid` | `grid` | | Outage: emergency light on, NAS shut down |
| [UPS](#ups-nut) | `ups` | `ups` | | On battery for a minute → heating rod off |
| [Power limit (§14a)](#power-limit-14a) | `limit` | `limited` | | Grid operator limit → wallbox to minimum first |
| [Appliances](#appliances-washer-dryer-dishwasher) (from power draw) | `appliance` | `appliance` | | Washer done → push, again in 30 minutes if not emptied |
| [Electricity prices](#electricity-prices) | `price` | `price` | | Dishwasher in tonight's cheapest 3 hours |
| [Renewable share](#renewable-share-green-hours) | `renewable` | `renewable` | | Charge the car in the greenest hours |
| [Weather and forecast](#weather-and-forecast) | `weather` | `weather` | | Storm ahead → awnings up |
| [Official warnings](#official-warnings) | `warning` | `warning` | | Thunderstorm warning → roof windows closed |
| [Earthquakes](#earthquakes) | `earthquake` | | | Strong quake nearby → all lights on |
| [River levels](#river-levels) | `water` | `water` | | Rhine above 7 m → basement pump on |
| [Stocks](#stocks-and-indices) | `stock` | `stock` | | DAX down 3 % today → LED strip red |
| [Public transport](#public-transport-departures) | `departure` | | | Train 5 minutes late → push, hallway LED orange |
| [News feeds](#news-feeds-rss-atom) | `rss` | | | Grid operator posts an outage → push |
| [Aurora and the ISS](#aurora-and-the-iss) | `space` | `space` | | Aurora possible → push and a green light |
| [Moon](#aurora-and-the-iss) | `moon` | `moon` | | Bright moon → path lights dimmer |
| [Reachability](#reachability-internet-servers) | `reachable` | `reachable`, `unreachable` | | Internet down → LED strip red |
| [Aircraft](#aircraft-and-drones-ads-b) | `aircraft` | | | Drone approaching → landing pad lights on |
| [Watchdog](#watchdogs-and-sequences) (KNX, MQTT) | `silent` | | | Weather station silent for 30 minutes → push |
| [Sequences](#watchdogs-and-sequences) (KNX, MQTT) | `sequence` | | | Door, then hall motion → someone came in |
| [Bus load](#watchdogs-and-sequences) | `busload` | | | Telegram storm (rule loop) → push |
| [MQTT](#mqtt) | `mqtt` | `seen` | `mqtt` | Zigbee button → KNX hallway light |
| [HTTP](#polling-http-apis) ([webhooks](#webhooks)) | `http` (poll) | | `webhook` | Wallbox done → push to your phone |
| [Incoming webhooks](#incoming-webhooks) | `webhook` | | | Phone shortcut "Leaving" → house mode away |
| [Push messages](#push-messages-and-acknowledgment) (ntfy, Pushover, Telegram, Gotify) | `notify` | | `notify`, `ack` | Water leak → phone; no ack in 5 minutes → partner, then all lights flash |
| [ONVIF events](#onvif-events) (cameras, NVRs, intercoms) | `onvif` | | | Person at the front door → hall light on |
| [OCPP wallboxes](#ocpp-wallboxes) (central system) | `ocpp` | `ocpp` | `ocpp` | Car full → push; current limit from the PV surplus |
| [Email](#email-smtp-imap) (SMTP, IMAP) | `mail` | | `email` | Alarm system mail → KNX alarm; water alarm → email |
| [Phone calls](#phone-calls-fritzbox-call-monitor) (FRITZ!Box) | `call` | | | Phone rings → lights flash, music quieter |
| [Modbus TCP](#modbus-tcp) | `modbus` (poll) | | `modbus` | PV surplus → heating rod on |
| [WLED](#wled) | | | `wled` | Doorbell → LED strip blinks red |
| [Philips Hue](#philips-hue) | | | `hue` | KNX scene → Hue scene Relax |
| [Wake-on-LAN](#wake-on-lan) | | | `wol` | Cinema scene → wake the media PC |
| Flow | | | `log`, [`delay`](#delays-and-run-mode), [`repeat`](#repeat-blink), [`rule`](#pause-and-resume-rules) | Staircase light off after 3 minutes |

[`verify`](#verified-writes) checks a KNX actuator's status object after a `write` (retry, `onFail` actions). Other actions
aren't verified: check their result yourself, e.g. with a trigger on the device's MQTT state topic.

Conditions combine with [`if.any` and `if.not`](#combining-conditions-any-not) (or, not). Something that's only
a trigger (an MQTT topic, a Modbus register, an aircraft) can still gate a rule: let it `set` a
[variable](#house-mode-variables) and check that with `if.variable`. Value triggers also take `for`, `increase`
and `rise`/`drop` ([counters, durations, rates](#energy-counters-and-durations)).

**[Config](#config)**: the file, and the full reference table of every option

- [Without KNX](#without-knx): a rule engine for MQTT, HTTP, Modbus, ... with no KNX at all
- [YAML tips](#yaml-tips): quoting, anchors for reused values
- [Placeholders](#placeholders): `{{value}}`, `{{ga}}` and friends in action fields
- [Secrets](#secrets-from-environment-variables): `${VAR}` from the environment

**Rule building blocks**

- [Times](#times): fixed times, intervals (`every: 15m`), sunrise/sunset/dawn/dusk with offsets (`schedule`, `if.between`), dates, months and seasons
- [Conditions on bus state](#conditions-on-bus-state): `if.state`, only fire when e.g. a window is open
- [Aggregates](#aggregates-several-gas): `min`/`max`/`avg`/`sum`/`count` over several GAs (coldest room, 2 of 3 rain sensors)
- [Toggle a KNX light](#toggle-a-knx-light): one button, on and off, from the actuator's status object
- [Combining conditions](#combining-conditions-any-not): `if.any` (or) and `if.not`
- [Recent events](#recent-events-fired-seen): `if.seen` (motion within 10 minutes), `if.fired` (a rule ran recently)
- [House mode (variables)](#house-mode-variables): `variables`, `set` action, `if.variable`, `variable` trigger (home, away, vacation, party, sleep)
- [History](#history-recorded-values): `history` records values over time (SQLite), `if.history` (average of the last 24 h, warmer than yesterday)
- [Anomalies and leaks](#anomalies-and-leaks): `anomaly` trigger and `if.anomaly` (learned usual value per hour: power draw much higher than usual), water running at night
- [Energy counters and durations](#energy-counters-and-durations): `increase` (every 100 Wh), `since`, `for` (below 5 W for 3 minutes), `rise`/`drop` (2 °C colder within 5 minutes)
- [Watchdogs and sequences](#watchdogs-and-sequences): `silent` (a device stopped sending), `sequence` (door, then motion: someone came in; double tap), `busload` (telegram storm)
- [Delays and run mode](#delays-and-run-mode): `delay` action, staircase lights, `restart` vs. `parallel`
- [Pause and resume rules](#pause-and-resume-rules): `rule` action, switch rules off and on while running (vacation, a button)
- [Repeat](#repeat-blink): `repeat` action, flash a lamp for the doorbell or an alarm

**Triggers and conditions from the outside world**

- *Home:* [Sun position](#sun-position-shading) (shade a facade while the sun is on it),
  [Circadian light](#circadian-light) (color temperature and brightness that follow the sun),
  [Presence](#presence-who-is-home) (who is home, from the LAN's ARP table or [the router](#presence-from-routers): FRITZ!Box, UniFi, GL.iNet, OpenWrt, pfSense, OPNsense),
  [OwnTracks](#owntracks-geofencing) (geofencing: zones, distance from home, away at once when leaving),
  [Calendars and holidays](#calendars-and-holidays) (ICS calendars, waste pickup, vacation, public and school holidays)
- *Energy:* [Grid monitor](#grid-monitor-power-outages) (outages, out-of-spec voltage/frequency, a stable return),
  [UPS](#ups-nut) (on battery, battery low, from a NUT server),
  [Power limit (§14a)](#power-limit-14a) (grid operator's control box, EEBus via a bridge),
  [Electricity prices](#electricity-prices) (cheapest hours: energy-charts, aWATTar, Tibber),
  [Renewable share](#renewable-share-green-hours) (greenest hours of the grid),
  [grid frequency](#grid-frequency-from-the-internet) from public sites
- *Weather and nature:* [Weather and forecast](#weather-and-forecast) (storm, rain, PV forecast, air quality, pollen),
  [Official warnings](#official-warnings) (DWD, NINA, Meteoalarm, NWS), [Lightning](#lightning),
  [Earthquakes](#earthquakes) (USGS), [River levels](#river-levels) (PEGELONLINE, Environment Agency, USGS), [Aurora and the ISS](#aurora-and-the-iss) (Kp index, visible passes, moon phases)
- *Network and sky:* [Reachability](#reachability-internet-servers) (internet or a server down / back),
  [Aircraft and drones](#aircraft-and-drones-ads-b) (ADS-B receiver, adsb.lol, OpenSky)
- *Everyday:* [Public transport departures](#public-transport-departures) (delays, cancellations, time to leave),
  [News feeds](#news-feeds-rss-atom) (RSS, Atom)

**Integrations**

- [MQTT](#mqtt): triggers, actions, mirroring the bus to a broker
- [Home Assistant](#home-assistant): working together over MQTT and webhooks
- [Webhooks](#webhooks) and [polling HTTP APIs](#polling-http-apis): call any endpoint, trigger on any JSON value
- [Incoming webhooks](#incoming-webhooks): `POST /hooks/<name>` starts rules (shortcuts, IFTTT, scripts)
- [Push messages and acknowledgment](#push-messages-and-acknowledgment): `notify` to ntfy, Pushover, Telegram, Gotify;
  escalate when nobody acknowledges
- [ONVIF events](#onvif-events): motion, person, vehicle, doorbell from IP cameras, NVRs and door intercoms;
  [door intercoms and cameras](#recipes-door-intercoms-and-cameras) (Reolink, Akuvox, ...)
- [OCPP wallboxes](#ocpp-wallboxes): wallboxes connect to knx-actions (OCPP 1.6J): plug, status, sessions, meter values; start, stop, current limit
- [Email](#email-smtp-imap): send mail (SMTP), start rules on incoming mail (IMAP IDLE): parcel notices, alarm systems, invoices
- [Phone calls](#phone-calls-fritzbox-call-monitor): incoming, outgoing, answered and missed calls from the FRITZ!Box call monitor
- [Modbus TCP](#modbus-tcp): heat pumps, PV inverters, wallboxes, meters; [SunSpec](#sunspec-pv-inverters-and-meters) points by name
- [WLED](#wled): LED controllers via their JSON API
- [Philips Hue](#philips-hue): lights, rooms, zones and scenes via the local bridge
- [Wake-on-LAN](#wake-on-lan): wake PCs, NAS and media players
- [DALI](#dali): DALI lighting behind a KNX-DALI gateway

**Recipes** (no extra integration needed)

- [Heat pumps and PV](#recipes-heat-pumps-and-pv): safety with heavy loads, SG Ready, heating rod on PV surplus, Fronius Solar API
- [Wallboxes](#recipes-wallboxes): OCPP, evcc, go-e, Modbus status registers, car plugged in / charging done
- [Shelly, Zigbee2MQTT, Tasmota](#recipes-shelly-zigbee2mqtt-tasmota)
- [Push and chat messages](#recipes-push-and-chat-messages): ntfy, Pushover, Telegram, Slack, Teams, Discord, Signal, WhatsApp (ntfy, Pushover, Telegram, Gotify also via [notify](#push-messages-and-acknowledgment))
- [Sonos](#recipes-sonos): volume, play and pause over the local network

**KNX**

- [Verified writes](#verified-writes): check the status object, retry, alert when an actuator didn't switch
- [KNX Secure](#knx-secure): secure tunnelling and routing with an ETS keyring

**Running it**

- [Dry run and trace](#dry-run-and-trace): try a config without switching anything, simulate events, see why a rule did or didn't fire
- [AI assistants (MCP)](#ai-assistants-mcp): ask Claude & co. why a rule didn't fire, let them draft and test rules
- [Config reload](#config-reload): changes apply on save, no restart
- [HTTP](#http): `/healthz`, `/status`, `/trace`, `/simulate`, `/hooks`, `/mcp`, Prometheus `/metrics`, [dashboards](#dashboards-grafana-perses-home-assistant)
- [Env](#env): environment variables
- [Deploy](#deploy): Docker Compose, Helm, released images, [security and updates](#security-and-updates) (hardening, scans, update check)
- [Lines, couplers and more than one interface](#lines-couplers-and-more-than-one-interface): indoor/outdoor lines, where the interface goes
- [Proxies, port forwards and tunnels](#proxies-port-forwards-and-tunnels): reaching a gateway that isn't next door
- [Caveats](#caveats-poc): known limits of this PoC
- [Maintenance](#maintenance): dependency updates, releases, cleanup
- [License](#license): MIT
- [Dev](#dev): tests, typecheck, license check

## Config

A YAML file, `CONFIG_PATH` (default `./config/config.yaml`). The commented
[config/config.example.yaml](config/config.example.yaml) shows every feature. (`.json` files still load.)

Every field is checked: an unknown one (a typo, or a field of another trigger or action) is an error with a hint,
e.g. `rule "Garden": when: unknown field "abvoe" (did you mean "above"?)`. Free-form places are not checked: `vars`,
webhook `body`/`headers`, MQTT `payload`, Hue/WLED `state`.

**Check a config without starting anything** (no bus, no network): all problems at once, exit code 0 when valid.

```sh
bun run check config/config.yaml                  # default: $CONFIG_PATH or config/config.yaml
bun run check config/config.yaml --allow-missing-env   # ${VAR}s you don't have here (CI): filled with a placeholder
docker run --rm -v ./config:/config ghcr.io/kc1r74p/knx-actions bun src/core/check-cli.ts   # with the image
```

```yaml
timezone: Europe/Berlin

interfaces:
  - { name: house, host: 192.168.1.10, port: 3671, protocol: TunnelUDP }

groupAddresses:
  1/1/1: { name: Hallway button, dpt: "1.001" }
  1/1/2: { name: Garden light,   dpt: "1.001" }

rules:
  - name: Hallway button -> garden light at night
    when: { type: telegram, ga: 1/1/1, value: true }
    if:   { between: ["18:00", "06:00"], days: [mon, tue] }
    then:
      - { action: write, ga: 1/1/2, value: true }
```

### Without KNX

`interfaces` is optional. Leave it out (or empty) and knx-actions runs as a small rule engine for everything
else: MQTT, HTTP polls, webhooks, Modbus, WLED, Hue, Wake-on-LAN, schedules, presence, grid, prices,
weather, reachability and aircraft. No KNX connection is opened, and nothing waits for one.

```yaml
mqtt: { url: mqtt://192.168.1.5 }
monitors:
  internet: { targets: ["1.1.1.1:443", "8.8.8.8:53"] }
rules:
  - name: Internet down -> LED strip red
    when: { type: reachable, monitor: internet, event: down }
    then:
      - { action: wled, host: 192.168.1.50, on: true, color: "#ff0000" }
```

The config check refuses everything that needs the bus and says so: `telegram` triggers, `write`/`read`
actions, `if.state`, `since`, and `ga` grid checks. Adding KNX later is one `interfaces` entry plus a restart.

### YAML tips

- **Quote anything with braces:** placeholders and env variables, e.g. `value: "{{value}}"`, `host: "${WLED_HOST}"`.
  Unquoted, YAML reads `{...}` as a nested map; the server refuses to start and names the spot.
- `1/1/2`, `23:30`, `sunset+15m`, `yes`/`no` are plain strings (YAML 1.2), no quotes needed. Quote DPTs
  (`"1.001"`), otherwise `1.010` becomes the number `1.01`.
- **Reuse values** with anchors: define once under `vars:` (ignored by the server), reference with `*name`:

  ```yaml
  vars:
    stripe: &stripe 192.168.1.50
  rules:
    - name: Stripe on
      when: { type: telegram, ga: 5/1/1, value: true }
      then:
        - { action: wled, host: *stripe, on: true }
  ```

| Part | Options |
| --- | --- |
| `timezone` | IANA zone (e.g. `Europe/Berlin`) for schedules and `between`. Optional; falls back to `TZ` env, then system zone. |
| `location` | `{ latitude: 52.52, longitude: 13.405 }`. Needed for sun times. |
| `circadian` | Optional: `minKelvin` (`2200`), `maxKelvin` (`5500`), `minBrightness` (`20` %), `maxBrightness` (`100` %), `sleep` (`[from, to]` or `{ from, to, kelvin?, brightness? }`, [times](#times)). Needs `location`. See [Circadian light](#circadian-light). |
| `interfaces[]` | Optional ([without KNX](#without-knx)). `name`, `host` (IP or hostname), `port` (3671), `protocol`: `TunnelUDP` \| `TunnelTCP` \| `Multicast` (+ `physAddr` for Multicast), `localAddress` (source IP, optional), `secure` ([KNX Secure](#knx-secure)). See [Proxies](#proxies-port-forwards-and-tunnels). |
| `groupAddresses` | GA → `dpt` (+ `name`). Needed to decode values and for writes. The DPT can't be read from the bus; take it from your ETS export ([importer](#start-from-your-ets-project)). Without a DPT, rules see the raw hex. |
| `dryRun` | `true`: actions that change something are logged, not run. See [Dry run](#dry-run-and-trace). |
| `mcp` | `{ token }`: serves read-only tools for AI assistants at `POST /mcp`; off without it. See [AI assistants (MCP)](#ai-assistants-mcp). |
| `when` telegram | `interface`, `ga`, `event` (`write` default, `response`, `read`, or an array), `value` (exact), `above` / `below` (numeric), `increase` / `since` / `for` / `rise` / `drop` + `within` ([energy counters and durations](#energy-counters-and-durations)) |
| `when` schedule | `at`: a [time](#times), daily, or `every`: `15m`, `2h` (counted from midnight), in `timezone` |
| `when` mqtt | `topic` (filter, `+`/`#` allowed), `value` / `above` / `below`, `path` (match one field of a JSON payload, e.g. `action` or `state.temperature`). Payload is JSON-parsed when possible (`true`, `21.5`, `{...}`), else a string. `increase` / `since` / `for` as for telegrams. |
| `when` http | `url`, `every` (e.g. `30s`, `10m`), `method` (`GET`), `headers`, `body`, `timeout` (`10s`), `path`, `value` / `above` / `below`, `increase` / `since` / `for`. Polls the URL; see [Polling HTTP APIs](#polling-http-apis). |
| `when` modbus | `host`, `register` or `sunspec` ([SunSpec](#sunspec-pv-inverters-and-meters)), `every`, `unit`, `kind`, `format`, `wordOrder`, `scale`, `timeout`, `value` / `above` / `below`, `increase` / `since` / `for`. Polls a register; see [Modbus TCP](#modbus-tcp). |
| `when` sun | `azimuth: [from, to]`, `elevation: {above?, below?}`, `event`: `enter` (default) \| `leave`. See [Sun position](#sun-position-shading). |
| `when` grid | `event`: `down` \| `unstable` \| `up`, `from` (up only: `down` \| `unstable`), `for` (only after the state lasted that long; staged reconnect). See [Grid monitor](#grid-monitor-power-outages). |
| `when` price | `cheapest` / `expensive` (a duration, `15m`-`24h`) + `within` (`[time, time]`, default the whole day), or `below` / `above` (per kWh); `event`: `start` (default) \| `end`. See [Electricity prices](#electricity-prices). |
| `when` renewable | `greenest` (a duration) + `within`, or `above` / `below` (%); `event`: `start` \| `end`. See [Renewable share](#renewable-share-green-hours). |
| `when` weather | `field` (e.g. `gusts`, `nextHour.rainChance`, `today.pv`), `value` / `above` / `below`, `for`. See [Weather and forecast](#weather-and-forecast). |
| `when` warning | `severity` (minimum, `moderate`), `match` (text), `source`, `event`: `start` (default) \| `end`. See [Official warnings](#official-warnings). |
| `when` earthquake | `magnitude` (minimum), `within` (`300km`). See [Earthquakes](#earthquakes). |
| `when` space | `field` (`kp`, `iss.visible`, ...), `value` / `above` / `below`, `for`. See [Aurora and the ISS](#aurora-and-the-iss). |
| `when` reachable | `monitor` (a name from `monitors`), `event`: `down` \| `up`. See [Reachability](#reachability-internet-servers). |
| `when` limit | `event`: `start` (default) | `end` | `change`. See [Power limit](#power-limit-14a). |
| `when` appliance | `appliance` (a name from `appliances`), `event`: `done` (default) \| `start` \| `reset`. See [Appliances](#appliances-washer-dryer-dishwasher). |
| `when` ocpp | `charger` (a name from `ocpp.chargers`), `event`: `connected` \| `disconnected` \| `status` \| `start` \| `stop` \| `meter`, `connector`, `status` / `from` (status), `idTag` (start/stop), `field` + `value` / `above` / `below` / `for` (meter). See [OCPP wallboxes](#ocpp-wallboxes). |
| `when` variable | `name`, `value` (optional). See [House mode](#house-mode-variables). |
| `when` water | `gauge`, `field` (`level` cm, default, or `trend`), `value` / `above` / `below`, `for`. See [River levels](#river-levels). |
| `when` webhook | `hook` (a name from `webhooks`), `path` (body field, optional) or `query` (URL parameter, optional), `value` / `above` / `below` (optional: without them every call fires). See [Incoming webhooks](#incoming-webhooks). |
| `when` onvif | `camera` (a name from `onvif`), `detect` (`motion`, `person`, `vehicle`, `animal`, `face`, `package`, `visitor`, `line`, `intrusion`, `tamper`, `input`, `any`; default any), `topic` (text in the topic, optional), `source` (a source value such as an NVR channel's token, optional), `event` (`start`, default, or `end`). See [ONVIF events](#onvif-events). |
| `when` notify | `rule` (the rule whose `notify` alert it is, optional: any), `event`: `ack` (default) \| `escalate` \| `timeout`. See [Push messages](#push-messages-and-acknowledgment). |
| `when` mail | `account` (a name from `mail`; needed with several imap accounts), `mailbox` (`INBOX`), `from` / `subject` / `body` (text, case-insensitive, or a `/regex/`; optional), `markSeen` (`false`), `moveTo` (a folder, optional). See [Email](#email-smtp-imap). |
| `when` zone | `zone` + `event` (`enter`, default, or `leave`), or `distance` (`{ below?, above? }`, m from home, fires on entering the range); `person` (optional, default anyone). Needs `presence.owntracks`. See [OwnTracks](#owntracks-geofencing). |
| `when` call | `event` (`ring`, default, `call`, `connect`, `disconnect`), `from` / `to` (number or list, quoted; `"0171*"` prefix, `anonymous`), `answered` (`true` / `false`, disconnect only: `false` = missed call). Needs `callMonitor`. See [Phone calls](#phone-calls-fritzbox-call-monitor). |
| `when` rss | `feed` (a name from `rss`), `match` (text in title or summary, optional). See [News feeds](#news-feeds-rss-atom). |
| `when` departure | `stop` (a name from `departures.stops`), `field` (`delay` minutes, default, `cancelled`, `in`), `value` / `above` / `below` + `for` (optional). See [Departures](#public-transport-departures). |
| `when` stock | `symbol` (a name from `stocks`), `field` (`price`, default, or `change` in % against the previous close), `value` / `above` / `below` + `for`, or `rise` / `drop` (number or `"3%"`) + `within`. See [Stocks](#stocks-and-indices). |
| `when` ups | `ups`, `field` (`onBattery`, `battery.charge`, ...), `value` / `above` / `below`, `for`. See [UPS](#ups-nut). |
| `when` calendar | `calendar`, `match`, `event`: `start` (default) | `end`, `offset` (`"-12h"`). See [Calendars](#calendars-and-holidays). |
| `when` moon | `phase`: `new` | `first-quarter` | `full` | `last-quarter`. See [the moon](#aurora-and-the-iss). |
| `when` busload | `above` (telegrams per second), `interface`, `window` (`10s`, 1s-60s), `event`: `start` (default) | `end`. See [Watchdogs and sequences](#watchdogs-and-sequences). |
| `when` sequence | `steps` (each: `ga` + `interface`/`event`, or `topic` + `path`; `value` / `above` / `below`), `within` (`100ms`-`1h`, from the first step). See [Watchdogs and sequences](#watchdogs-and-sequences). |
| `when` aggregate | `gas` (2+), `interface`, `fn`: `min` | `max` | `avg` | `sum` | `count` (+ `match`), `value` / `above` / `below`, `for`. See [Aggregates](#aggregates-several-gas). |
| `when` silent | `ga` (+ `interface`) or `topic`, `after` (at least `1m`), `event`: `silent` (default) | `back`. See [Watchdogs](#watchdogs-and-sequences). |
| `when` anomaly | A recorded source (`ga`, `weather`, `space`, `ups` + `field`, `water`, `stock`, `poll`), `direction` (`above`, default, \| `below` \| `both`), `sigma` (default 3) and/or `factor`, `min` (smallest deviation), `window` (`15m`), `learn` (`14d`), `samples` (days before it arms, 7), `weekend` (learn weekends apart), `for`, `event`: `start` (default) \| `end`, `immediate` (fire at once if already unusual at start/reload). Needs `history`. See [Anomalies and leaks](#anomalies-and-leaks). |
| `when` aircraft | `within` (`100m`, `2km`), `hex` or `callsign` (optional), `below` (altitude, optional), `event`: `enter` (default) \| `leave`. See [Aircraft](#aircraft-and-drones-ads-b). |
| `if` | `between: [time, time]` (wraps midnight, e.g. `[sunset, sunrise]`), `days: [mon, ...]`, `months: [nov..mar]`, `date: ["12-01", "01-06"]`, `seasons: [winter]` ([dates](#times)), `state: [{ga, value? \| above? \| below?, interface?}]` ([bus state](#conditions-on-bus-state)), `home: [person, ...]` (any of them home), `away: [person, ...]` (all of them away) ([presence](#presence-who-is-home)), `ocpp: {charger: status | [statuses]}` ([OCPP](#ocpp-wallboxes)), `grid: up \| unstable \| down` ([grid monitor](#grid-monitor-power-outages)), `price: {below?, above?}` ([prices](#electricity-prices)), `weather: [{field, value? \| above? \| below?}]` ([weather](#weather-and-forecast)), `reachable` / `unreachable: [monitor, ...]` ([reachability](#reachability-internet-servers)), `sun: {azimuth?, elevation?}` ([sun](#sun-position-shading)), `renewable: {above?, below?}` ([renewables](#renewable-share-green-hours)), `warning: {severity?, match?, source?}` ([warnings](#official-warnings)), `space: [{field, ...}]` ([space](#aurora-and-the-iss)), `moon: {illumination?: {above?, below?}, waxing?}` ([moon](#aurora-and-the-iss)), `ups: [{ups, field, value? | above? | below?}]` ([UPS](#ups-nut)), `water: [{gauge, field?, value? | above? | below?}]` ([river levels](#river-levels)), `stock: [{symbol, field?, value? | above? | below?}]` ([stocks](#stocks-and-indices)), `calendar: {calendar, match?}`, `holiday` / `schoolHoliday: true | false` ([calendars](#calendars-and-holidays)), `limited: true | false` ([power limit](#power-limit-14a)), `appliance: {name: idle | running | done | [states]}` ([appliances](#appliances-washer-dryer-dishwasher)), `variable: {name: value | {above?, below?}}` ([house mode](#house-mode-variables)), `aggregate: [{gas, fn, match?, value? | above? | below?}]` ([aggregates](#aggregates-several-gas)), `seen: [{ga | topic, value?, within}]`, `fired: {rule, within}` ([recent events](#recent-events-fired-seen)), `any: [block, ...]` / `not: block` ([combining](#combining-conditions-any-not)). All must hold. |
| `then[]` | `write {ga, value, dpt?, interface?, verify?}`, `read {ga, interface?}`, `log {message}`, `webhook {url, method?, headers?, body?, timeout?}`, `mqtt {topic, payload?, retain?, qos?}`, `wled {host, timeout?, on?, brightness?, preset?, color?, cct?, effect?, segment?, transition?, state?}` ([WLED](#wled)), `hue {bridge, key, light? | room? | zone? | scene?, on?, brightness?, color?, kelvin?, transition?, state?, timeout?}` ([Hue](#philips-hue)), `delay {for}` ([Delays](#delays-and-run-mode)), `repeat {times, every?, then}` ([Repeat](#repeat-blink)), `modbus {host, register | sunspec, value, unit?, kind?, format?, wordOrder?, scale?, timeout?, verify?}` ([Modbus](#modbus-tcp)), `wol {mac, address?, port?}` ([Wake-on-LAN](#wake-on-lan)), `set {variable, value}` ([house mode](#house-mode-variables)), `rule {rule, enabled}` ([pause a rule](#pause-and-resume-rules)), `email {to, subject, body?, account?}` ([email](#email-smtp-imap)), `notify {to, message, title?, priority?, click?, tags?, ack?}`, `ack {rule}` ([push messages](#push-messages-and-acknowledgment)), `ocpp {charger, command, connector?, idTag?, limit? | gridPower?, unit?, phases?, profile?, ...}` ([OCPP wallboxes](#ocpp-wallboxes)) |
| `if` | `between: [time, time]` (wraps midnight, e.g. `[sunset, sunrise]`), `days: [mon, ...]`, `months: [nov..mar]`, `date: ["12-01", "01-06"]`, `seasons: [winter]` ([dates](#times)), `state: [{ga, value? \| above? \| below?, interface?}]` ([bus state](#conditions-on-bus-state)), `home: [person, ...]` (any of them home), `away: [person, ...]` (all of them away) ([presence](#presence-who-is-home)), `zone: {person: zone \| [zone, ...]}`, `distance: {person: {above?, below?}}` (m from home) ([OwnTracks](#owntracks-geofencing)), `ocpp: {charger: status | [statuses]}` ([OCPP](#ocpp-wallboxes)), `grid: up \| unstable \| down` ([grid monitor](#grid-monitor-power-outages)), `price: {below?, above?}` ([prices](#electricity-prices)), `weather: [{field, value? \| above? \| below?}]` ([weather](#weather-and-forecast)), `reachable` / `unreachable: [monitor, ...]` ([reachability](#reachability-internet-servers)), `sun: {azimuth?, elevation?}` ([sun](#sun-position-shading)), `renewable: {above?, below?}` ([renewables](#renewable-share-green-hours)), `warning: {severity?, match?, source?}` ([warnings](#official-warnings)), `space: [{field, ...}]` ([space](#aurora-and-the-iss)), `moon: {illumination?: {above?, below?}, waxing?}` ([moon](#aurora-and-the-iss)), `ups: [{ups, field, value? | above? | below?}]` ([UPS](#ups-nut)), `water: [{gauge, field?, value? | above? | below?}]` ([river levels](#river-levels)), `stock: [{symbol, field?, value? | above? | below?}]` ([stocks](#stocks-and-indices)), `calendar: {calendar, match?}`, `holiday` / `schoolHoliday: true | false` ([calendars](#calendars-and-holidays)), `limited: true | false` ([power limit](#power-limit-14a)), `appliance: {name: idle | running | done | [states]}` ([appliances](#appliances-washer-dryer-dishwasher)), `variable: {name: value | {above?, below?}}` ([house mode](#house-mode-variables)), `aggregate: [{gas, fn, match?, value? | above? | below?}]` ([aggregates](#aggregates-several-gas)), `seen: [{ga | topic, value?, within}]`, `fired: {rule, within}` ([recent events](#recent-events-fired-seen)), `history: [{ga | weather | space | ups | water | stock | poll, field?, window?, stat?, ago?, change?, above? | below?}]` ([history](#history-recorded-values)), `anomaly: [{source, direction?, sigma?, factor?, min?, window?, learn?, samples?, weekend?}]` ([anomalies](#anomalies-and-leaks)), `any: [block, ...]` / `not: block` ([combining](#combining-conditions-any-not)). All must hold. |
| `then[]` | `write {ga, value, dpt?, interface?, verify?}`, `read {ga, interface?}`, `log {message}`, `webhook {url, method?, headers?, body?, timeout?}`, `mqtt {topic, payload?, retain?, qos?}`, `wled {host, timeout?, on?, brightness?, preset?, color?, cct?, effect?, segment?, transition?, state?}` ([WLED](#wled)), `hue {bridge, key, light? | room? | zone? | scene?, on?, brightness?, color?, kelvin?, transition?, state?, timeout?}` ([Hue](#philips-hue)), `delay {for}` ([Delays](#delays-and-run-mode)), `repeat {times, every?, then}` ([Repeat](#repeat-blink)), `modbus {host, register | sunspec, value, unit?, kind?, format?, wordOrder?, scale?, timeout?, verify?}` ([Modbus](#modbus-tcp)), `wol {mac, address?, port?}` ([Wake-on-LAN](#wake-on-lan)), `set {variable, value}` ([house mode](#house-mode-variables)), `rule {rule, enabled}` ([pause a rule](#pause-and-resume-rules)), `notify {to, message, title?, priority?, click?, tags?, ack?}`, `ack {rule}` ([push messages](#push-messages-and-acknowledgment)), `ocpp {charger, command, connector?, idTag?, limit? | gridPower?, unit?, phases?, profile?, ...}` ([OCPP wallboxes](#ocpp-wallboxes)) |
| `cooldown` | Lock time after the rule fired: `90s`, `30m`, `2h`, `1h30m`, `1d`. Triggers during the lock are skipped (logged). |
| `mode` | `restart` (default) or `parallel`: what happens when the rule fires while an earlier run is still busy, e.g. in a `delay` ([Delays](#delays-and-run-mode)). |
| `ups` | name → `host` (NUT server, `host:port`, default port 3493), `ups` (NUT name, `ups`), `every` (`5s`). See [UPS](#ups-nut). |
| `powerLimit` | `ga` (+ `interface`) or `mqtt` (`topic`, `path`, `limitPath`), `invert`, `limit` (`4200` W), `timeout`, `failsafe`. See [Power limit](#power-limit-14a). |
| `appliances` | name → one source: `ga` (+ `interface`), `mqtt` (`topic`, `path`), `modbus {…}` or `http` (`url`, `path`, `headers`, `timeout`) + `every` (`10s`); `start` (W), `startAfter` (`1m`), `finish` (W, default `start`), `finishAfter` (`5m`), `standby` (W), `reset` (`ga` + `interface`/`value`, `after`). See [Appliances](#appliances-washer-dryer-dishwasher). |
| `variables` | name → `values`, `default`. Saved to `STATE_PATH`. See [House mode](#house-mode-variables). |
| `history` | `record` (list of `{ ga }` (address or name), `{ weather }`, `{ space }`, `{ ups, field }`, `{ water, field? }`, `{ stock, field? }`, `{ poll: <rule> }`), `retention` (`30d`), `raw` (keep every value this long, then averages; default: `retention`), `bucket` (`5m`), `token` (protects `GET /history`). Saved next to `STATE_PATH`. See [History](#history-recorded-values). |
| `water` | `gauges` (name → `source`: `pegelonline` | `ea` | `usgs`, `station`), `every` (`15m`). See [River levels](#river-levels). |
| `updates` | `check` (`true`), `every` (`24h`, at least `1h`): daily check for a newer release. See [Security and updates](#security-and-updates). |
| `webhooks` | name → `{ token, get? }` (token: at least 16 characters; `get: true` also accepts GET): `POST /hooks/<name>` fires its `webhook` rules. See [Incoming webhooks](#incoming-webhooks). |
| `notify` | `targets` (name → one of `ntfy {topic, url?, token?, priority?, tags?, click?, actions?}`, `pushover {token, user, device?, sound?, retry?, expire?}`, `telegram {token, chat}`, `gotify {url, token, priority?}`), `ackUrl` (public base URL of this server, for ack links), `timeout` (`10s` per send). See [Push messages](#push-messages-and-acknowledgment). |
| `mail` | name → `user`, `password`, `from`, `ca?`, `smtp` and/or `imap` (`host`, `port`, `tls`: `implicit` \| `starttls` \| `none`, `user?`, `password?`, `ca?`, `timeout` (`30s`); imap also `idle` (`true`), `every` (`1m`)): accounts for `email` actions and `mail` triggers. See [Email](#email-smtp-imap). |
| `rss` | name → `{ url, every }` (`15m`, at least `5m`): RSS 2.0 or Atom. See [News feeds](#news-feeds-rss-atom). |
| `ocpp` | `port` (`9000`, restart), `heartbeat` (`5m`), `timeout` (`15s`), `idTags` (accepted cards; default all), `chargers` (name → `{ id?, password?, idTag? }`). See [OCPP wallboxes](#ocpp-wallboxes). |
| `onvif` | name → `{ host, port?, user?, password?, path? }` (port `80`, path `/onvif/device_service`): ONVIF devices whose events `onvif` triggers use. See [ONVIF events](#onvif-events). |
| `departures` | `provider` (`motis`, default, or `hafas`), `url` (default Transitous; required for hafas), `every` (`2m`, at least `1m`), `stops` (name → `{ stop, line?, direction?, walk? }`). See [Departures](#public-transport-departures). |
| `stocks` | `symbols` (name → Yahoo Finance symbol: `AAPL`, `SAP.DE`, `"^GDAXI"`, `EURUSD=X`, `BTC-EUR`), `every` (`5m`, at least `1m`). See [Stocks](#stocks-and-indices). |
| `calendars` | name → `url` (ICS, `https://` / `webcal://`), `headers`, `every` (`15m`). See [Calendars](#calendars-and-holidays). |
| `holidays` | `country`, `region`, `school`, `every` (`1d`). See [Calendars and holidays](#calendars-and-holidays). |
| `presence` | `people` (name → list of device MACs), `every` (`15s`, ARP probe interval, min `5s`), `awayAfter` (`10m`, at least twice `every` and twice each router's `every`), `arp` (default `true` without routers, `false` with), `routers` (name → `{ type, host, user?, password?, apiKey?, apiSecret?, site?, every?, keepFor?, onFail? }`, see [Presence from routers](#presence-from-routers)), `owntracks` (`users` (user or user/device → person), `topic` (`owntracks`), `http` (user → password, enables `POST /owntracks`), `zones` (name → `{ latitude?, longitude?, radius? }`, `home` defaults to `location`, radius `100`), `maxAccuracy` (`200` m), `keepFor` (`1d`), `distance` (`false`), `coordinates` (`false`); see [OwnTracks](#owntracks-geofencing); a person may have `[]` MACs then). See [Presence](#presence-who-is-home). |
| `callMonitor` | `host` (the FRITZ!Box), `port` (`1012`). See [Phone calls](#phone-calls-fritzbox-call-monitor). |
| `grid` | `checks` (each: `modbus {…}` or `ga` (+ `interface`, `maxAge`), plus `measure: voltage \| frequency` or `value` / `above` / `below`, `name`), `region` (`eu`, `uk`, `au`, `na`, `nz`, `cn`, `in`, `kr`, `jp-east`, `jp-west`), `limits` (`voltage`, `frequency`, `outage`), `every` (`2s`), `downAfter` (`5s`), `unstableAfter` (`10s`), `upAfter` (`1m`), `unreachable` (`down` \| `ignore`). See [Grid monitor](#grid-monitor-power-outages). |
| `prices` | `source` (`energy-charts` \| `awattar` \| `tibber`), `zone`, `token` (Tibber), `every` (`1h`). See [Electricity prices](#electricity-prices). |
| `renewables` | `country` (`de`), `every` (`15m`). See [Renewable share](#renewable-share-green-hours). |
| `weather` | `every` (`15m`), `pv` (`kwp`, `factor` `0.8`), `air` (`true`: air quality + pollen), `url`. Needs `location`. See [Weather and forecast](#weather-and-forecast). |
| `warnings` | `sources` (`dwd`, `nina` + `region`, `meteoalarm` + `country` + `area`, `nws`), `every` (`5m`). See [Official warnings](#official-warnings). |
| `earthquakes` | `every` (`1m`). Needs `location`. See [Earthquakes](#earthquakes). |
| `space` | `every` (`1m`). Needs `location`. See [Aurora and the ISS](#aurora-and-the-iss). |
| `monitors` | name → `targets` (`host:port` or `http(s)://` URLs), `every` (`30s`), `timeout` (`5s`), `downAfter` (`1m`), `upAfter` (`30s`). See [Reachability](#reachability-internet-servers). |
| `aircraft` | `url` (readsb/tar1090 `aircraft.json`, adsb.lol, OpenSky), `every` (`2s`), `lostAfter` (`30s`), `center` (default `location`). See [Aircraft](#aircraft-and-drones-ads-b). |
| `vars` | Anything; ignored by the server. A home for YAML anchors (see above). |

Actions default to the interface the telegram came from (MQTT and schedules: the first interface).

### Placeholders

Action fields (`value`, `message`, `topic`, `payload`, webhook `url`/`headers`/`body`) can use values from the triggering event:
telegrams have `{{ga}} {{value}} {{src}} {{interface}} {{event}}`, MQTT messages `{{topic}} {{value}} {{payload}}`,
http polls `{{url}} {{status}} {{value}} {{body}}`, modbus polls `{{host}} {{unit}} {{register}} {{value}}` (`{{sunspec}}` instead of `{{register}}` with SunSpec), grid triggers `{{event}} {{from}} {{reason}} {{downFor}} {{since}}`,
`increase` triggers add `{{increase}} {{baseline}}`, and anomaly triggers have `{{value}} {{expected}} {{deviation}} {{sigmas}} {{days}} {{source}} {{event}}` ([anomalies](#anomalies-and-leaks)). `{{circadian.kelvin}}` etc. work in every rule ([circadian light](#circadian-light)).
A field that is exactly `"{{value}}"` keeps the raw type (boolean, number, object), so it can be written to KNX
as is. Dotted paths work: `{{value.brightness}}`. In YAML, always quote them: `value: "{{value}}"`.

### Secrets from environment variables

Any string in the config can contain `${VAR}`; it is replaced with the environment variable when the config is
loaded. A missing variable is a startup error. Write `$${` for a literal `${`.

```yaml
mqtt:
  url: mqtts://broker:8883
  username: knx
  password: ${MQTT_PASSWORD}          # block style: quotes optional
# inside { } quotes are required:
#   headers: { Authorization: "Bearer ${NTFY_TOKEN}" }
```

Compose: put them in `.env` (gitignored) and uncomment `env_file`. Helm: create a Secret and set `envFrom`.

### Times

`schedule.at` (once a day) and `if.between` accept the times below. For intervals use `schedule.every`
(`15m`, `2h`, whole minutes, counted from midnight: `every: 15m` fires at :00, :15, :30, :45; `every: 7h` at 0:00,
7:00, 14:00, 21:00). `/status` shows each schedule rule's `next` run.

```yaml
- name: Every 15 minutes, during the day
  when: { type: schedule, every: 15m }
  if: { between: ["07:00", "22:00"] }
  then:
    - { action: read, ga: 2/1/1 }                          # e.g. refresh a value
```

| Time | Meaning |
| --- | --- |
| `07:30` | fixed local time |
| `sunrise`, `sunset` | sun crosses the horizon |
| `dawn`, `dusk` | civil twilight (sun 6° below horizon): first light / last light |
| `sunset-30m`, `sunrise+1h`, `dusk+1h30m` | with an offset |

Sun times need `location` and follow the seasons; they're computed for each day in `timezone`
(via [suncalc](https://github.com/mourner/suncalc)) and fire in the minute the event falls in.
`/status` shows today's values. Near the poles a sun event may not happen on some days: a schedule then
doesn't fire, and a `between` using it counts as not met.

**Daylight saving time:** an `at` schedule runs at most once per day. A time in the hour the clock skips (spring, e.g.
02:30 in Europe) runs at the first minute after the jump; in the hour that repeats (autumn) it runs the first time
only; `every` follows the local clock (no catch-up after the jump). `between`, `days` and dates follow the local clock; durations (`delay`, `for`, `cooldown`) are real time.

**Dates and seasons** narrow a rule to part of the year:

```yaml
- name: Christmas lights at dusk
  when: { type: schedule, at: dusk }
  if: { date: ["12-01", "01-06"] }                         # inclusive, wraps New Year
  then:
    - { action: write, ga: 1/9/1, value: true }

- name: Frost protection check, only in the cold months
  when: { type: telegram, ga: 2/1/9, below: 3 }            # outdoor temperature
  if: { months: [nov..mar] }                               # or a list: [dec, jan, feb]
  then:
    - { action: write, ga: 6/3/1, value: true }            # pipe heating on
```

| Condition | Holds |
| --- | --- |
| `months: [dec, jan]` / `[nov..mar]` | in one of these months; ranges wrap the year |
| `date: ["12-01", "01-06"]` | from the first to the second month-day, both included; wraps New Year. Quote them. |
| `seasons: [winter, summer]` | meteorological seasons: winter Dec-Feb, spring Mar-May, summer Jun-Aug, autumn Sep-Nov; flipped in the southern hemisphere (negative `location.latitude`) |

### Conditions on bus state

`if.state` checks the **last known value** of group addresses, e.g. "only if the window is open" or "only
when it's warmer than 25 °C inside". Every entry must hold; `value` is an exact match, `above`/`below` numeric:

```yaml
- name: Rain alarm while the roof window is open
  when: { type: telegram, ga: 8/0/1, value: true }        # weather station: rain
  if:
    state:
      - { ga: 2/3/1, value: true }                        # roof window contact: open
  then:
    - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Rain, and the roof window is open!" }

- name: Blinds down at noon, but only when it's hot inside
  when: { type: schedule, at: "12:00" }
  if: { state: [{ ga: 4/2/1, above: 25 }], days: [mon, tue, wed, thu, fri] }
  then:
    - { action: write, ga: 3/1/1, value: true }
```

- The GA must be listed in `groupAddresses` (its DPT decodes the value).
- The value comes from what the bus sends (writes and read responses) and from knx-actions' own writes.
  Right after each (re)connect, knx-actions sends a read to every GA used in `if.state` (and to `since` meters), so devices that answer
  reads fill it in within a second or two. Devices whose object has no read flag stay unknown until their
  next telegram.
- **Unknown state never matches:** a rule with an unknown `if.state` GA doesn't fire.
- `interface` picks the interface the state is tracked on (default: the first one).
- `/status` lists the values known for these GAs (`state`).

### Aggregates (several GAs)

One value from several group addresses: the coldest room, the mean of three wind sensors, "2 of 3 rain sensors
say rain". As a condition and as a trigger:

```yaml
- name: Coldest room below 18 °C at 6:00 -> heating boost
  when: { type: schedule, at: "06:00" }
  if:
    aggregate:
      - { gas: [2/1/1, 2/1/2, 2/1/3, 2/1/4], fn: min, below: 18 }
  then:
    - { action: write, ga: 2/0/2, value: true }

- name: Mean wind of three sensors above 50 km/h for 2 minutes -> awnings up
  when: { type: aggregate, gas: [8/2/1, 8/2/2, 8/2/3], fn: avg, above: 50, for: 2m }
  then:
    - { action: write, ga: 3/2/1, value: false }

- name: Rain, if at least 2 of 3 rain sensors agree -> roof windows closed
  when: { type: aggregate, gas: [8/0/1, 8/0/2, 8/0/3], fn: count, match: true, above: 1 }
  then:
    - { action: write, ga: 2/3/2, value: false }
```

| Field | Meaning |
| --- | --- |
| `gas` | at least two group addresses, all in `groupAddresses` (`interface`: default the first) |
| `fn` | `min`, `max`, `avg`, `sum` (numbers), or `count`: how many have the value `match` (default: true / non-zero) |
| `value` / `above` / `below` | what the result must be (required for `if.aggregate`) |
| `for` (trigger) | the result must stay in range that long |

- **Unknown values are left out**: the minimum of four rooms with one unknown is the minimum of three. With none
  known, the result is unknown (the condition doesn't hold, the trigger waits). For `count`, unknown counts as
  "doesn't match": a majority vote stays safe while a sensor is silent.
- The trigger is checked on every write or response to one of the GAs, with the others' last known values. Like a
  poll trigger: the first result is the baseline, it fires when the result enters the range (without
  `value`/`above`/`below`: whenever it changes). `{{value}}`, `{{fn}}`, `{{known}}` (how many were known),
  `{{source}}` (the GA that sent).
- All GAs are read after each connect, so the values are there early (read flags needed, as for `if.state`).

### Toggle a KNX light

A KNX switch actuator has no "toggle" command: a 1-bit write sets on or off. Toggling means "write the opposite of
what the light is now", and the actuator's **status object** says what it is now. With knx-actions that is two rules
on the same press, one per direction:

```yaml
groupAddresses:
  1/1/1:  { name: Hallway button,      dpt: "1.001" }   # push button set to "send on" (value true per press)
  1/1/2:  { name: Hallway light,       dpt: "1.001" }   # switching object of the actuator channel
  1/1/12: { name: Hallway light status, dpt: "1.001" }  # its status object (send on change, read flag set)

rules:
  - name: Hallway button toggles the light - on
    when: &hall-press { type: telegram, ga: 1/1/1, value: true }
    if: { state: [{ ga: 1/1/12, value: false }] }
    then:
      - { action: write, ga: 1/1/2, value: true }

  - name: Hallway button toggles the light - off
    when: *hall-press                                    # the same trigger (YAML anchor)
    if: { state: [{ ga: 1/1/12, value: true }] }
    then:
      - { action: write, ga: 1/1/2, value: false }

  - name: Zigbee button toggles the KNX garden light - on
    when: &garden-press { type: mqtt, topic: zigbee2mqtt/garden_button, path: action, value: single }
    if: { state: [{ ga: 1/1/22, value: false }] }
    then:
      - { action: write, ga: 1/1/21, value: true }

  - name: Zigbee button toggles the KNX garden light - off
    when: *garden-press
    if: { state: [{ ga: 1/1/22, value: true }] }
    then:
      - { action: write, ga: 1/1/21, value: false }
```

- **Exactly one of the two fires** per press: both check the status at the same moment, before anything is written.
- **Use the status object**, not the switching GA: it also follows a central off, a staircase timer in the actuator
  or someone switching on site. Without a status object, the switching GA works too (knx-actions remembers what was
  last written to it, by anyone on the bus or by itself), but misses changes the actuator makes on its own.
- **Unknown status = nothing happens.** knx-actions reads every `if.state` GA after each connect; the status object
  needs its read flag set in ETS (most actuators have it on by default).
- **KNX buttons can toggle on their own:** set the rocker or button to "toggle" in ETS and link the status object
  to it. Use knx-actions where that isn't possible: Zigbee/MQTT buttons, Shelly inputs, a button that only sends
  "on", a double tap ([sequence](#watchdogs-and-sequences)) or a toggle that depends on more (time, presence).
- Dimmers: the same with the dimmer's status (`above: 0` = on). Hue and WLED have a built-in `on: toggle`
  ([Hue](#philips-hue), [WLED](#wled)).

### Combining conditions (any, not)

All conditions of an `if` must hold. For "or" and "not", nest blocks:

```yaml
- name: Motion at night -> hallway light, unless someone is asleep or it's bright
  when: { type: telegram, ga: 8/1/1, value: true }
  if:
    between: [sunset, sunrise]
    not:
      any:                                                 # not (sleep mode OR bright enough)
        - { state: [{ ga: 0/1/1, value: true }] }          # sleep scene active
        - { state: [{ ga: 8/2/1, above: 200 }] }           # lux sensor
  then:
    - { action: write, ga: 1/5/2, value: true }

- name: Garden pump on weekends, or on workdays after 17:00
  when: { type: schedule, at: "08:00" }
  if:
    any:
      - { days: [sat, sun] }
      - { days: [mon, tue, wed, thu, fri], between: ["17:00", "23:00"] }
  then:
    - { action: write, ga: 6/2/1, value: true }
```

- `any: [block, block, ...]`: at least one block holds (at least two blocks). Each block is a normal `if`: all of
  its conditions must hold.
- `not: block`: the block as a whole does not hold, e.g. `not: { days: [sat, sun] }`.
- Blocks nest (`any` inside `not` and the other way round), next to the other conditions of the same `if`.
- Unknown values stay safe: a block that fails only because a value is unknown (a GA not read yet, a feed not
  loaded) makes `not` fail too, so `not: { state: [window open] }` doesn't fire while the window is unknown.
  `/trace` names the block that decided.

### Recent events (fired, seen)

Conditions on what happened shortly before: "only if there was motion in the last 10 minutes", "only if the
doorbell rang", "only if this rule didn't run in the last 2 hours".

```yaml
- name: Door opens and there was motion inside -> someone leaves, no alarm
  when: { type: telegram, ga: 1/5/1, value: true }
  if:
    not: { seen: [{ ga: 8/1/1, value: true, within: 2m }] }  # no motion in the hall in the last 2 minutes ...
  then:                                                      # ... so someone comes in: push
    - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Front door opened" }

- name: Motion at the door shortly after the bell -> porch light
  when: { type: telegram, ga: 8/1/3, value: true }
  if: { fired: { rule: Doorbell, within: 5m } }
  then:
    - { action: write, ga: 1/4/2, value: true }

- name: Welcome message, at most every 2 hours
  when: { type: telegram, ga: 8/1/1, value: true }
  if: { not: { fired: { rule: "Welcome message, at most every 2 hours", within: 2h } } }
  then:
    - { action: write, ga: 1/8/1, value: "Welcome home" }
```

| Condition | Holds |
| --- | --- |
| `seen: [{ ga, value?, interface?, within }]` | a write or response on the GA (with that value) arrived within `within`. All entries must hold. |
| `seen: [{ topic, path?, value?, within }]` | the same for an MQTT message (wildcards allowed; `path` picks a JSON field) |
| `fired: { rule, within }` | that rule fired within `within` (its conditions held and it ran) |

- Negate with [`not`](#combining-conditions-any-not): "didn't fire / not seen". For a rule's own "not again within",
  `cooldown` does the same in one line and also shows the remaining lock in `/status`.
- The triggering telegram counts already: a `seen` on the trigger's own GA always holds.
- Kept in memory: after a restart nothing counts as seen or fired yet (`not` then holds). A config reload keeps it.
- `value` on a `ga` needs the GA in `groupAddresses` (its DPT decodes the value).

### House mode (variables)

Variables hold a state that rules set and check: a house mode (home, away, vacation, party, sleep), "guests
over", "cleaning". They are kept across config reloads and restarts.

```yaml
variables:
  mode:   { values: [home, away, vacation, party, sleep], default: home }
  guests: { default: false }

rules:
  - name: Scene button "party" -> mode party
    when: { type: telegram, ga: 1/7/1, value: 3 }           # scene number from a push button
    then:
      - { action: set, variable: mode, value: party }

  - name: Everyone left -> mode away (unless on vacation)
    when: { type: schedule, at: "08:30" }
    if: { away: [anna, ben], not: { variable: { mode: vacation } } }
    then:
      - { action: set, variable: mode, value: away }

  - name: Mode changes to sleep -> all lights off, blinds down
    when: { type: variable, name: mode, value: sleep }
    then:
      - { action: write, ga: 1/0/0, value: false }
      - { action: write, ga: 3/0/0, value: true }

  - name: Motion -> push only in mode away
    when: { type: telegram, ga: 8/1/1, value: true }
    if: { variable: { mode: away } }
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Motion while away" }

  - name: Mode from MQTT (e.g. a Home Assistant select)
    when: { type: mqtt, topic: home/mode/set }
    then:
      - { action: set, variable: mode, value: "{{value}}" }  # not one of values: the action fails, logged
```

| Part | Meaning |
| --- | --- |
| `variables.<name>` | `values` (allowed values; leave out for any text, number or true/false), `default` (until the first `set`) |
| `set` action | `{ variable, value }`, `value` may be a `{{placeholder}}`. A value outside `values` fails the action. |
| `if.variable` | `{ name: value, ... }` (all must match), or `{ name: { above?, below? } }` for numbers. Unset = unknown: doesn't hold. |
| `when` variable | `name`, `value` (optional: only a change to this value). Fires when `set` changes the value; `{{name}}`, `{{value}}`, `{{previous}}`. |

- Saved to `STATE_PATH` (default `./data/state.json`; in the image `/data/state.json`). Mount `/data` as a volume
  (Compose: `./data:/data`, writable for uid 1000; Helm: `state.existingClaim`), otherwise the values are lost
  with the container and come back as their `default`. A file that can't be written is logged; the values stay
  in memory.
- A `set` to the same value changes nothing and fires nothing. A saved value that `values` no longer allows
  falls back to `default` on reload.
- In a [dry run](#dry-run-and-trace), `set` is only logged (the variable keeps its value).
- Publish the mode for other systems with an `mqtt` action in a `variable` rule (retained).

### History (recorded values)

knx-actions can record values over time in a small SQLite database (built into Bun, no extra service) and
check them in rules: "the average of the last 24 hours", "warmer than this time yesterday", "the heating ran
more than 6 hours today".

```yaml
history:
  retention: 90d        # delete older values (default 30d)
  raw: 7d               # keep every value 7 days, then only 5-minute averages (min/max/count kept)
  bucket: 5m
  record:
    - { ga: 1/2/3 }                         # a GA (in groupAddresses: its DPT decodes the value)
    - { ga: Living room temperature }       # or the name of a groupAddresses entry
    - { ga: 3/1/1 }                         # a switch: on/off is stored as 1/0
    - { weather: temperature }              # a weather / space field
    - { ups: main, field: battery.charge }  # a UPS, water gauge or stock value
    - { poll: PV power }                    # every value of an http/modbus trigger rule

rules:
  - name: Cold week -> start the heating season early
    when: { type: schedule, at: "07:00" }
    if:
      history:
        - { weather: temperature, window: 72h, stat: avg, below: 12 }
    then:
      - { action: write, ga: 3/0/1, value: true }

  - name: Living room much warmer than yesterday at this time -> notify
    when: { type: schedule, every: 30m }
    if:
      history:
        - { ga: 1/2/3, ago: 24h, change: true, above: 3 }
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Living room 3 °C warmer than yesterday" }

  - name: Heating ran more than 6 h today -> log
    when: { type: schedule, at: "22:00" }
    if:
      history:
        - { ga: 3/1/1, window: 22h, stat: avg, above: 0.27 }   # on 27 % of the time
    then:
      - { action: log, message: "heating on for more than 6 hours" }
```

| `if.history` field | Meaning |
| --- | --- |
| source | One of `ga`, `weather`, `space`, `ups` + `field`, `water` (+ `field`), `stock` (+ `field`), `poll` (a rule name), as in `record`. It must be recorded. |
| `window` | The statistic over that span, like `24h`. Without: the value at that time. |
| `stat` | `avg` (default; time-weighted: each value holds until the next), `mean` (plain average of the values), `min`, `max`, `sum`, `count`, `first`, `last`, `delta` (last - first, e.g. a meter's consumption). |
| `ago` | Shift back: the window ends (or the value is taken) that long ago, e.g. `ago: 24h` = same time yesterday. |
| `change` | With `ago`: compare now with `ago` earlier (now minus then); with a `window`, the statistic of both windows. |
| `above` / `below` | The comparison. Nothing recorded (yet) = unknown: doesn't hold. |

- Saved to `history.db` next to `STATE_PATH` (in the image `/data/history.db`), or `HISTORY_PATH`. Mount `/data`
  as a volume, like for the [variables](#house-mode-variables). With `STATE_PATH=""` the history stays in memory.
- Values are written once a second in one transaction, so a busy bus doesn't wear out an SD card; old ones are
  downsampled and deleted hourly. Only numbers and true/false (1/0) are recorded.
- A damaged database file is moved aside (`history.db.corrupt-<time>`) and a new one started; a file that can't
  be opened at all leaves the history in memory. Errors are logged and counted (`knx_actions_history_errors_total`),
  rules keep running.
- GAs are recorded from the bus (writes and responses) and from knx-actions' own writes. Renaming a GA in
  `groupAddresses` keeps its history (stored by address).
- `GET /history` lists the recorded keys and the row count; `GET /history?key=ga:1/2/3&window=24h&bucket=1h` gives
  the statistics of the window and averages per bucket. Keys: `ga:1/2/3`, `weather:temperature`, `space:kp`,
  `ups:main:battery.charge`, `water:rhine:level`, `stock:dax:price`, `poll:<rule>`.
- `history.token` (at least 16 characters, e.g. `"${HISTORY_TOKEN}"`) protects `/history`: send
  `Authorization: Bearer <token>` or `?token=`; without it the answer is 401. `/status.history` then shows only the
  row count (no keys or path). Off by default, like the rest of the unauthenticated endpoints.

### Anomalies and leaks

With [history](#history-recorded-values) on, knx-actions learns what is **usual** for a value at each hour of the
day, and an `anomaly` trigger fires when the value is far from it: the house draws 3 kW at 3 am where it usually
draws 200 W, the heat pump runs at noon on a warm day, the water meter turns at night.

```yaml
history:
  record:
    - { ga: House power }        # W
    - { ga: Water flow }         # l/min
    - { ga: Heating pump }       # on/off, recorded as 1/0

rules:
  - name: Power draw much higher than usual -> notify
    when: { type: anomaly, ga: House power, sigma: 4, min: 500, for: 15m, immediate: true }   # immediate: also if already unusual after a restart
    cooldown: 2h
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Power {{value}} W, usual {{expected}} W at this hour" }

  - name: Heating running unusually long -> notify
    # share of the last 3 hours the pump was on, against the usual share at this hour (weekends apart)
    when: { type: anomaly, ga: Heating pump, window: 3h, factor: 1.5, min: 0.25, weekend: true, learn: 28d }
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Heating on {{value}} of the time, usual {{expected}}" }
```

How it learns: for each of the last `learn` days (default `14d`, not today) and each hour of the day, the
time-weighted average over `window`-long pieces of that hour (a `15m` window gives four pieces per hour and
day). Per hour the usual value is the median of those pieces and the spread is a robust standard deviation
(1.4826 × the median absolute deviation), so one earlier leak or party in the learning days barely moves it.
The current value is the average over the last `window`, compared with the hour it is in. Booleans count as
1/0, so the average is the share of the time on. Learning happens once a day from the history store (kept in
memory, nothing extra on disk); a restart or reload relearns.

| `anomaly` field | Meaning |
| --- | --- |
| source | One of `ga`, `weather`, `space`, `ups` + `field`, `water` (+ `field`), `stock` (+ `field`), `poll` (a rule name), as in `history.record`. It must be recorded. |
| `direction` | `above` (default): higher than usual; `below`: lower; `both`. |
| `sigma` | At least this many spreads away from the usual value. Default 3 when `factor` isn't set. |
| `factor` | Above: value ≥ usual × factor; below: value ≤ usual / factor (for positive values). With `sigma` too, both must hold. |
| `min` | The deviation must be at least this much, in the value's unit: no alarm for 5 W over a usual 1 W, or for a flow when the usual value is exactly 0 and a sensor reports noise. |
| `window` | The current value = average over this long, `1m`-`24h`, default `15m`. Longer = calmer. |
| `learn` | Learn from this many past days, default `14d`; at most `history.retention`. |
| `samples` | Days with data an hour needs before it arms, default 7 (4 with `weekend: true`). While an hour is learning, nothing there is unusual (the trace says `learning: n day(s)`). |
| `weekend` | `true`: learn Saturdays/Sundays and weekdays apart (needs about 4 weeks of `learn` for 7 weekend days). |
| `for` (trigger) | The anomaly must last this long (checked every minute). |
| `event` (trigger) | `start` (default): fires once per anomaly; `end`: when it is back to normal after a start. |
| `immediate` (trigger) | `true`: an anomaly already going on at the first check (start or reload) fires right away (after `for`) instead of being the baseline. Default `false`. Use it for leak alerts, where a restart must not hide a running leak. |

- Checked every minute. Like other triggers, the first check after a start or reload is the baseline: an
  anomaly already going on then fires only after the value was normal again (with `immediate: true` it fires
  right away, after `for`).
- `if.anomaly: [{ ga: House power, sigma: 3 }]` holds while the value is unusual now (same fields, without
  `for` and `event`), e.g. on a schedule or a telegram trigger.
- Every anomaly a trigger detects (after its `for`) counts in `knx_actions_anomalies_total{rule}`, also when
  conditions or a cooldown stop the rule.
- A usual value that never varies (always 0 at night) has no spread: then any deviation counts, so set `min`.

**Water running at night (no learning needed).** "Flow above 0 for 30 minutes between 01:00 and 05:00" is
better written with `if.history` than with `for`: a telegram trigger with `for: 30m` fires once, 30 minutes
after the flow started, so a leak that started at 22:00 fires at 22:30, outside `between`, and never again. A
schedule that looks back at the recorded minimum catches it at 01:00 too:

```yaml
  - name: Water running at night -> close the main valve
    when: { type: schedule, every: 5m }
    if:
      between: ["01:00", "05:00"]
      history:
        - { ga: Water flow, window: 30m, stat: min, above: 0 }   # never 0 in the last 30 minutes
    cooldown: 4h
    then:
      - { action: write, ga: 5/0/1, value: false }
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Water ran for 30 minutes at night: main valve closed" }
```

### Energy counters and durations

Switch actuators with energy metering (MDT, Gira, ABB, Theben and others) send per channel the **power**
(DPT 14.056, W), an **energy meter** (DPT 13.010 Wh / 13.013 kWh, a counter that only goes up) and often the
current. `above`/`below` work on power right away. For the counter, for "how long" and for "how fast", triggers have these options:

| Option | Fires |
| --- | --- |
| `increase: 100` | each time the value has **risen by at least 100** since its starting point (the first value seen, then the value at each fire): it fires on the first value at or past the step, no exact hit needed |
| `increase: { min: 500, max: 5000 }` | the same with a **plausibility limit**: a rise past `max` (a bogus value, a replaced meter) restarts counting from there instead of firing |
| `since: { ga, value? }` | with `increase`: **restart counting** when this telegram arrives, e.g. the channel switching on |
| `for: 3m` | with `value`/`above`/`below`: once the value has **stayed in the range** that long |
| `drop: 2` + `within: 5m` | the value **fell by at least 2** within 5 minutes (from the highest value in that time); `rise` the other way |

```yaml
- name: Every kWh of the heat pump -> log it
  when: { type: telegram, ga: 7/4/2, increase: 1000 }      # energy meter, Wh (DPT 13.010)
  then:
    - { action: log, message: "heat pump: +{{increase}} Wh (now {{value}} Wh)" }

- name: Bathroom heater gets 500 Wh per switch-on, then off
  when:
    type: telegram
    ga: 7/4/12                                             # heater channel energy, Wh
    increase: 500
    since: { ga: 7/4/11, value: true }                     # counting restarts when the channel switches on
  then:
    - action: write
      ga: 7/4/11
      value: false
      verify:                                              # check the channel's status object, retry, else alert
        ga: 7/4/13
        onFail: [{ action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Bathroom heater did NOT switch off: {{error}}" }]

- name: Washing machine finished                         # simple version; pauses, energy, reminders: see Appliances
  when: { type: telegram, ga: 7/5/3, below: 5, for: 3m }   # channel power, W (DPT 14.056)
  then:
    - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Washing machine is done" }

- name: Bedroom 2 °C colder within 5 minutes -> window open, heating off
  when: { type: telegram, ga: 2/1/5, drop: 2, within: 5m }  # room temperature (DPT 9.001)
  then:
    - { action: write, ga: 2/1/6, value: false }

- name: Water meter running for an hour -> leak?
  when: { type: mqtt, topic: watermeter/total, rise: 150, within: 1h }   # liters
  then:
    - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "{{change}} l in one hour: leak?" }
```

For heaters, also set a **maximum on-time in the actuator channel** (most switch actuators have one): it
still switches off if the meter stops sending or knx-actions is down. See [safety with heavy loads](#safety-with-heavy-loads).

**`increase`**

- `{{increase}}` is how much it rose (can overshoot: the actuator sends in steps), `{{baseline}}` where it
  counted from. After firing, the current value is the new starting point.
- A value lower than the starting point (meter reset or replaced) restarts counting instead of firing.
- With `{ min, max }`, so does a rise past `max`: set it well above what one step can really bring
  (e.g. ten times `min`), so only glitches are dropped. `/trace` shows the skipped jump.
- If conditions or a cooldown stop the rule, the starting point stays, so it fires on the next value that
  passes them.
- `since` takes the meter's last known value at that moment (knx-actions tracks every group address it sees and
  reads the meter after each connect);
  if none is known yet, counting starts at the next value.
- Can't be combined with `value`/`above`/`below` or `for`.

**`for`**

- The timer starts when the value **enters** the range and is canceled by a value outside it. A value that is
  already in range at the first telegram after start doesn't count (no "washing machine done" after every
  restart); it fires again only after the value left the range and came back.
- The actions see the latest value in the range as `{{value}}`.
- Plain triggers without `for` keep firing on every matching telegram.

**`rise` / `drop`**

- Compares each new value with the lowest (`rise`) or highest (`drop`) value seen within `within`.
  `{{change}}` is the difference (negative for `drop`), `{{fromValue}}` the value it is measured from.
- A percentage (`drop: "10%"`) is relative to that value; `{{changePercent}}` then holds the change in %.
- The first value is the baseline. After firing, counting starts again from the current value; if conditions or a
  cooldown stop the rule, the values stay, so it fires on the next one that passes them.
- Can't be combined with `value`/`above`/`below`, `increase` or `for`. Values that come rarely (every
  10 minutes) can't show a drop within 5 minutes: make the device send on change.

**All of them**

- Need a single source: a `ga` (telegram), a topic without wildcards (MQTT). They also work on `http` and
  `modbus` triggers, e.g. an energy meter read over Modbus, with `for` resolved at each poll.
- Precision depends on how often the actuator sends: many send energy every few minutes or every X Wh, set in
  ETS. For `for`, send power on change (e.g. 2 W steps) or cyclically.
- `/status` shows the counter (`tracking.baseline`, `tracking.last`) or a running `for` timer (`tracking.waitingFor`).
- The state lives in memory: a restart starts counting anew.

### Watchdogs and sequences

**`silent`: a device stopped sending.** Sensors, weather stations and energy meters send cyclically; when one
goes quiet, the device, its bus line or its power supply is gone. KNX itself never tells you.

```yaml
- name: Weather station silent for 30 minutes -> push
  when: { type: silent, ga: 8/0/5, after: 30m }            # any write or response on 8/0/5 counts
  then:
    - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "No data from {{source}} for {{silentFor}}" }

- name: Weather station back
  when: { type: silent, ga: 8/0/5, after: 30m, event: back }
  then:
    - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "{{source}} is back after {{silentFor}}" }

- name: Zigbee sensor quiet for 2 hours
  when: { type: silent, topic: zigbee2mqtt/garden_sensor, after: 2h }
  then:
    - { action: log, message: "garden sensor silent since {{since}}" }
```

- `ga` (KNX: writes and responses count) or `topic` (MQTT, wildcards allowed: any matching message counts).
- `after`: at least `1m`; checked once a minute. It fires once per silence; `event: back` fires on the first
  telegram after it. `{{source}}`, `{{since}}` (the last telegram), `{{silentFor}}` (`1h5m`).
- Watching starts with knx-actions: a device that is already dead at start fires `after` later.
- The device must send on its own (cyclic sending in ETS, e.g. every 10 minutes); `after` should be a few
  cycles long.

**`sequence`: A, then B.** The steps must happen in this order, all within `within` of the first one. That
tells "coming in" from "going out", and the same step twice is a double tap.

```yaml
- name: Door, then hall motion -> someone came in: hall light on
  when:
    type: sequence
    within: 20s
    steps:
      - { ga: 1/5/1, value: true }                         # front door contact opens
      - { ga: 8/1/1, value: true }                         # hall presence
  then:
    - { action: write, ga: 1/5/2, value: true }

- name: Hall motion, then door -> someone left: push if nobody is home now
  when: { type: sequence, within: 20s, steps: [{ ga: 8/1/1, value: true }, { ga: 1/5/1, value: true }] }
  if: { away: [anna, ben] }
  then:
    - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Last one out: check the windows" }

- name: Double tap on the hallway button -> all lights off
  when: { type: sequence, within: 800ms, steps: [{ ga: 1/1/1, value: true }, { ga: 1/1/1, value: true }] }
  then:
    - { action: write, ga: 1/0/0, value: false }
```

- A step is a telegram (`ga`, `interface`, `event`, `value` / `above` / `below`) or an MQTT message (`topic`,
  `path`, `value` / `above` / `below`); steps can mix both.
- Events that match no step are ignored. One that matches the first step while waiting starts over.
  `within` counts from the first step (`100ms` to `1h`); later, the sequence starts over.
- The actions see the last step's event (`{{value}}`, `{{ga}}`, ...) and `{{took}}` (`5.0s`).
- Double tap: a button set to toggle sends true, then false; leave `value` out of its steps. A normal rule on
  the same button still fires on every single tap.

**`busload`: too many telegrams.** A rule loop (two rules answering each other), a chattering sensor or a
device with a broken configuration floods the bus. Measured per interface, averaged over `window`:

```yaml
- name: Telegram storm -> push
  when: { type: busload, above: 20, window: 10s }          # telegrams per second
  cooldown: 30m
  then:
    - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Bus load {{rate}}/s on {{interface}}" }
```

- Counts what arrives at knx-actions (writes, responses, reads; its own telegrams not). Through a tunnel that is
  what the gateway forwards: with a filtering line coupler, only the lines it lets through.
- `event: end` fires when the rate is back at or below `above` (checked with each telegram and once a minute).
  `{{rate}}`, `{{interface}}`.
- For scale: TP1 carries roughly 40-50 short telegrams per second at most; a calm home has well below 5.

### Delays and run mode

`delay` waits before the next action, e.g. a staircase light that switches itself off:

```yaml
- name: Staircase light, 3 minutes
  when: { type: telegram, ga: 1/2/1, value: true }        # staircase button
  then:
    - { action: write, ga: 1/2/2, value: true }
    - { action: delay, for: 3m }                          # "500ms", "30s", "1h30m" also work
    - { action: write, ga: 1/2/2, value: false }
```

What if the button is pressed again during those 3 minutes? That's the rule's `mode`:

| `mode` | Behavior |
| --- | --- |
| `restart` (default) | the earlier run is canceled and the rule starts over: each press gives another full 3 minutes |
| `parallel` | runs overlap: every run finishes on its own. Use it for rules that fire for many GAs (no `ga` filter), so one GA doesn't cancel another's run |

A canceled run stops before its next action (an action already in progress, such as a webhook or a verified
write, finishes first). `cooldown` still applies: a locked rule doesn't fire, so it doesn't restart either.
`/status` shows `running` per rule. Delays live in memory: a restart drops runs that are waiting.

### Pause and resume rules

The `rule` action pauses another rule (`enabled: false`) or resumes it (`enabled: true`) while knx-actions runs,
e.g. from a KNX button, a house mode or an [incoming webhook](#incoming-webhooks):

```yaml
- name: Vacation mode -> hallway motion light off
  when: { type: variable, name: mode, value: vacation }
  then:
    - { action: rule, rule: "Hallway motion -> light", enabled: false }

- name: Button 5/1/9 switches the doorbell push on/off
  when: { type: telegram, ga: 5/1/9 }
  then:
    - { action: rule, rule: "Doorbell -> push", enabled: "{{value}}" }   # true resumes, false pauses
```

- Only in memory: a pause lasts until it is resumed or knx-actions restarts (then every rule runs as configured).
  Config reloads keep it. `/status` shows `paused: true`.
- `enabled: true` only lifts a pause: a rule with `enabled: false` in the file stays off.
- A paused rule ignores its trigger completely (no trace entries, no counting for `increase`/`for`); after a resume it
  goes on from the state it had.
- `enabled` may be a `{{placeholder}}`: `true`, `1`, `"on"`, `"yes"` resume, anything else pauses.

### Repeat (blink)

`repeat` runs a list of actions several times, `every` apart. Use it to flash a light for the doorbell
(e.g. for people who can't hear it), an alarm or a status, using any KNX lamp, no LED controller needed:

```yaml
- name: Doorbell -> hallway light flashes 3 times
  when: { type: telegram, ga: 7/1/1, value: true }
  then:
    - action: repeat
      times: 3              # 1-100
      every: 400ms          # pause between rounds (optional)
      then:
        - { action: write, ga: 1/1/2, value: true }
        - { action: delay, for: 400ms }
        - { action: write, ga: 1/1/2, value: false }
```

`mode: restart` cancels a running repeat when the rule fires again. Mind the bus load: KNX TP carries about
50 telegrams per second in total, so a few hundred milliseconds per step is plenty. Not every actuator or lamp
type (LED drivers, relays) likes fast switching for long.

### Sun position (shading)

Lower the blinds only while the sun really shines on a facade: `if.sun` checks the sun's **azimuth** (compass
direction: 0 = north, 90 = east, 180 = south, 270 = west) and **elevation** (degrees above the horizon), computed
for your `location`. A `sun` trigger fires when the sun enters (or leaves) that range. It's checked every minute.

```yaml
- name: South facade - shade when the sun is on it and it's warm inside
  when: { type: sun, azimuth: [135, 250], elevation: { above: 15 } }   # event: enter (default)
  if: { state: [{ ga: 2/1/1, above: 23 }] }
  then:
    - { action: write, ga: 3/1/1, value: true }        # blinds down

- name: South facade - sun gone, blinds up
  when: { type: sun, azimuth: [135, 250], elevation: { above: 15 }, event: leave }
  then:
    - { action: write, ga: 3/1/1, value: false }

- name: Storm or rain alarm, but not when the sun is low (glare from the west in the evening)
  when: { type: telegram, ga: 8/0/1, value: true }
  if: { sun: { elevation: { above: 5 } } }
  then:
    - { action: log, message: "sun is up" }
```

- `azimuth: [from, to]` runs clockwise and may wrap north (`[300, 30]`). `elevation: { above, below }`.
- The first minute after start is the baseline: if the sun is already on the facade, `enter` fires only after
  it left and came back. Combine with `if.sun` in a schedule (e.g. every morning) to catch that case.
- Placeholders: `{{azimuth}}`, `{{elevation}}`, `{{event}}`. `/status` shows the current `sunPosition`.
- To find a facade's range, look up the sun path for your address (e.g. on suncalc.org) or watch
  `sunPosition` in `/status` when the sun starts and stops hitting the window.

### Circadian light

Light that follows the day: warm and dim at night, cool white at noon. The current values are placeholders that
work in any action field, computed from the sun for your `location`:

| Placeholder | Value |
| --- | --- |
| `{{circadian.kelvin}}` | color temperature in K: `minKelvin` while the sun is down, rising with its elevation to `maxKelvin` at solar noon (KNX DPT 7.600, Hue/DALI `kelvin`) |
| `{{circadian.brightness}}` | %: `maxBrightness` while the sun is up, fading through civil twilight (sun 0° to 6° below the horizon) to `minBrightness` (DPT 5.001, Hue/WLED `brightness`) |
| `{{circadian.mired}}` | 1,000,000 / kelvin (Zigbee2MQTT `color_temp`, Hue "mirek") |
| `{{circadian.color}}` | `"#rrggbb"` of that color temperature, for RGB lights (WLED, Hue `color`) |
| `{{circadian.cct}}` | WLED's white channel (`cct`, 0 warm to 255 cold): the kelvin spread over `minKelvin`..`maxKelvin`, so `minKelvin` is 0 and `maxKelvin` is 255 (the strip's own white range is set in WLED) |
| `{{circadian.percent}}` | where in the curve: 0 (night) to 100 (solar noon) |
| `{{circadian.sleep}}` | `true` inside the `sleep` window, where kelvin and brightness hold the window's own values (default: the minimums) |

```yaml
location: { latitude: 52.52, longitude: 13.405 }
circadian:                      # optional, these are the defaults (sleep: none)
  minKelvin: 2200
  maxKelvin: 5500
  minBrightness: 20             # %
  maxBrightness: 100
  sleep: { from: "22:30", to: "06:30", kelvin: 2000, brightness: 5 }   # held in the window (kelvin/brightness optional: minimums); time specs like sunset+2h work too
  # sleep: ["22:30", "06:30"]   # short form: both stay at their minimum

groupAddresses:
  1/2/1: { name: Living room light status, dpt: "1.001" }
  1/2/5: { name: Living room color temperature, dpt: "7.600" }
  1/2/6: { name: Living room brightness, dpt: "5.001" }
  1/3/1: { name: Kitchen light status, dpt: "1.001" }
  1/3/5: { name: Kitchen color temperature, dpt: "7.600" }

rules:
  # every 5 minutes, follow the curve with the lights that are on (one rule per light or group)
  - name: Circadian - living room
    when: { type: schedule, every: 5m }
    if: { state: [{ ga: 1/2/1, value: true }] }
    then:
      - { action: write, ga: 1/2/5, value: "{{circadian.kelvin}}" }
      - { action: write, ga: 1/2/6, value: "{{circadian.brightness}}" }

  - name: Circadian - kitchen
    when: { type: schedule, every: 5m }
    if: { state: [{ ga: 1/3/1, value: true }] }
    then:
      - { action: write, ga: 1/3/5, value: "{{circadian.kelvin}}" }

  # switched on: the right color right away, not at the next 5 minutes
  - name: Circadian - kitchen on
    when: { type: telegram, ga: 1/3/1, value: true }
    then:
      - { action: write, ga: 1/3/5, value: "{{circadian.kelvin}}" }

  - name: Circadian - Hue and WLED
    when: { type: schedule, every: 5m }
    then:
      - { action: hue, bridge: 192.168.1.20, key: "${HUE_KEY}", room: Bedroom, kelvin: "{{circadian.kelvin}}", transition: 30s }
      - { action: wled, host: 192.168.1.50, color: "{{circadian.color}}", transition: 30s }
      - { action: wled, host: 192.168.1.51, cct: "{{circadian.cct}}", transition: 30s }   # RGBW/CCT strip: white channel only
      - { action: mqtt, topic: zigbee2mqtt/desk/set, payload: { color_temp: "{{circadian.mired}}" } }
```

- A field that is exactly `"{{circadian.kelvin}}"` keeps the number, so it can be written to a 7.600 or 5.001 GA as is.
- The Hue example leaves `brightness` out: Hue dimming up switches a light on (like a KNX dimmer), so an `every`
  rule with brightness would switch lights on. The same goes for WLED `brightness`.
- The curve follows the sun's elevation, so it's flatter in winter (lower noon sun) and the same every day at a
  given sun height. In polar night it stays at `minKelvin`; in polar day (the sun never sets) the lowest
  midnight sun counts as night, but brightness stays at the maximum: use `sleep` for dim nights.
- `/status` shows the current values (`circadian`). Check a rule with [dry run or simulate](#dry-run-and-trace).

### Presence (who is home)

`if.home` / `if.away` check who is home, e.g. "alert on motion, but only when nobody is home". Two ways to see
the devices, alone or together (plus the phone's own location, [OwnTracks](#owntracks-geofencing)):

- **ARP** (default, below): no router API. A device on the LAN has to answer ARP, so knx-actions sends each device
  a tiny UDP packet and reads the kernel's ARP table (`/proc/net/arp`). Works with any router, but needs Linux and
  the same LAN segment ([LAN requirement](#lan-requirement)).
- **The router** ([Presence from routers](#presence-from-routers)): FRITZ!Box, UniFi, GL.iNet, OpenWrt, pfSense or
  OPNsense report which devices are connected. Works from anywhere that reaches the router: Docker bridge,
  another VLAN, Windows/macOS.

```yaml
presence:
  awayAfter: 10m                                          # no answer for this long = away (default)
  people:
    anna: ["aa:bb:cc:dd:ee:01", "aa:bb:cc:dd:ee:02"]      # phone, watch
    ben:  ["aa:bb:cc:dd:ee:03", "bens-pixel"]             # a MAC, or a hostname as a router reports it
    kids: ["aa:bb:cc:dd:ee:04", "aa:bb:cc:dd:ee:05"]      # a "person" can be a group of devices

rules:
  - name: Motion while nobody is home
    when: { type: telegram, ga: 8/1/1, value: true }      # presence detector: occupied
    if: { away: [anna, ben, kids] }                       # all of them away
    cooldown: 10m
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Motion in the hallway, nobody is home!" }

  - name: Welcome light when someone is home
    when: { type: schedule, at: sunset }
    if: { home: [anna, ben] }                             # at least one of them home
    then:
      - { action: write, ga: 1/1/2, value: true }
```

- A person is **home while any of their devices** answered within `awayAfter`. Sleeping phones miss a probe
  now and then; `awayAfter` bridges that. Keep it at minutes, not seconds.
- **Only list devices that leave with the person** (phone, watch). A laptop or tablet left at home keeps
  its owner "home" and silences the alarm.
- **Hostnames:** an entry that isn't a MAC is a hostname, matched case-insensitively against the name a
  [router](#presence-from-routers) reports for the device (`"Annas-iPhone"` matches `annas-iphone`). Handy when
  the MAC rotates. ARP can't look up a name: hostname entries need a router source. `/status` shows them as
  `hostname`.
- **Fixed MACs:** iOS "Private Wi-Fi Address" must be **Fixed** (not *Rotating*) for your home network;
  Android keeps one random MAC per network, which is fine. Take the MAC from the phone's Wi-Fi details or
  your router's device list.
- Every `every` (`15s`) the last known IP of each device is probed; while a device is not found, the whole
  local subnet (only `/22` and smaller) is swept every 5 minutes to find it, e.g. after its IP changed. A DHCP
  reservation for the phones makes arriving show up within seconds instead of minutes.
- **After a start everyone counts as home** for `awayAfter`: a restart sends no alerts.
- **Fail-safe:** if the ARP table can't be read, nobody is seen, so everyone turns *away* after
  `awayAfter` and alarms still fire. Watch `knx_actions_presence_scans_total{result="error"}`.
- `/status` shows each person and device (`presence`: `home`, `ip`, `lastSeen`, `via` = the source that saw it
  last, `name` = how the router calls it).

#### Presence from routers

Routers, access points and firewalls know which devices are connected right now. List them under
`presence.routers`: their device lists then count like ARP sightings. With routers, ARP is off unless you set
`arp: true` (both together: a device seen by any source counts).

```yaml
presence:
  awayAfter: 10m
  routers:
    fritz:   { type: fritzbox, host: 192.168.178.1, user: knx, password: "${FRITZ_PASSWORD}" }
    # unifi: { type: unifi, host: 192.168.1.1, apiKey: "${UNIFI_API_KEY}" }               # site: default
    # glinet: { type: glinet, host: 192.168.8.1, password: "${GLINET_PASSWORD}" }          # user root
    # ap:    { type: openwrt, host: 192.168.1.2, password: "${OPENWRT_PASSWORD}" }         # user root
    # fw:    { type: pfsense, host: 192.168.1.1, apiKey: "${PFSENSE_API_KEY}" }
    # fw:    { type: opnsense, host: 192.168.1.1, apiKey: "${OPNSENSE_KEY}", apiSecret: "${OPNSENSE_SECRET}" }
  people:
    anna: ["aa:bb:cc:dd:ee:01"]
```

| `type` | API | Credentials | What counts as connected |
| --- | --- | --- | --- |
| `fritzbox` | TR-064 (`Hosts` service, `X_AVM-DE_GetHostListPath`; older firmware: `GetGenericHostEntry`), HTTP Digest, `http://host:49000` | `user` + `password` of a FRITZ!Box user. Turn on Home Network → Network → Network Settings → "Allow access for applications" | hosts marked active |
| `unifi` | Integration API (`/proxy/network/integration/v1/sites/{site}/clients`), header `X-API-KEY` | `apiKey` (UniFi Network → Settings → Control Plane → Integrations), `site` (`default`, or its name) | connected clients |
| `unifi` (older) | web UI API (`/api/auth/login`, `stat/sta`; self-hosted controllers: `/api/login`, host `https://host:8443`) | `user` + `password` of a local admin (read-only is enough) | connected stations |
| `glinet` | firmware 4.x JSON-RPC (`/rpc`: `challenge`, `login`, `clients.get_list`) | `password` of the web admin (`user` `root`) | clients marked online |
| `openwrt` | ubus over HTTP (`/ubus`: `session.login`, `iwinfo.assoclist`, `luci-rpc.getDHCPLeases`, names from `luci-rpc.getHostHints`), needs LuCI | `password` (`user` `root`, or a user with rights for `iwinfo` and `luci-rpc`) | Wi-Fi clients associated now, plus, with `leases: true`, devices with a DHCP lease (wired ones) |
| `pfsense` | [pfREST](https://pfrest.org) package (`GET /api/v2/diagnostics/arp_table`), header `X-API-Key` | `apiKey` (enable "API Key" authentication in the package settings) | ARP entries |
| `opnsense` | built-in API (`GET /api/diagnostics/interface/get_arp`), Basic auth | `apiKey` + `apiSecret` (System → Access → Users → API keys; privilege "Diagnostics: ARP Table") | ARP entries not expired |

- `host`: IP or hostname; a URL picks scheme and port (`"https://192.168.178.1:49443"` for TR-064 over TLS,
  `"http://192.168.1.2"` for OpenWrt without HTTPS). Default: `http://host:49000` for `fritzbox`, `https://host`
  for the rest. Self-signed certificates are accepted (LAN devices).
- `every` (`30s`, at least `10s`): poll interval per router. `awayAfter` must be at least twice it.
- **A router that doesn't answer:** its last list still counts for `keepFor` (`5m`): a router reboot doesn't
  make anyone leave. After that `onFail` decides: `away` (default, fail-safe for alarms: the devices age out after
  `awayAfter` like with an unreadable ARP table) or `home` (everyone counts as home while it fails, e.g. so the
  heating doesn't go to "away"). `knx_actions_router_polls_total{result="error"}` counts failures,
  `knx_actions_router_up` is 1 per answering router, `/status` `routers` shows `ok`, `error`, `lastOk` and
  `clients` (how many devices it reported).
- Firewalls (`pfsense`, `opnsense`) see devices through their ARP table, whose entries outlive a device that left
  (pfSense: up to 20 minutes): leaving shows up later than with an access point. Several access points: list
  each one; a device seen by any of them counts.
- OpenWrt DHCP leases outlive a device by up to the lease time (often 12 h), so a wired device looks home that
  long after it left. That is why `leases` is off by default: set `leases: true` to see wired devices, and shorten the lease
  time for devices you track. Without rights for `luci-rpc getDHCPLeases` only Wi-Fi clients are seen.
- Use a separate user or key with as few rights as possible. Credentials go in `${VAR}`.
- Tested against fake devices built from the vendors' documentation, not yet on every brand's hardware: please
  report what your router answers when something doesn't match.

#### LAN requirement

**knx-actions must sit on the same LAN segment (subnet / VLAN) as the phones.** ARP never crosses a router,
so presence does **not** work:

- from a Docker bridge network or a normal Kubernetes pod network (use host networking or macvlan, below),
- over a VPN (WireGuard, IPsec, Tailscale: all routed) or from a cloud host,
- across VLANs, e.g. phones in a guest/IoT Wi-Fi with its own subnet while the server sits in another,
- on Docker Desktop (Windows/macOS: the "host" is a VM) or with `bun run dev` on Windows/macOS (no `/proc/net/arp`).

Linux with **host networking** (`network_mode: host` / `hostNetwork: true`, the default) on a machine in that
LAN works. If you can't use host networking, give the container its own address on the LAN with
**macvlan**. The container then gets its own IP and MAC next to the host, and ARP works like on a real device:

```yaml
# compose.yaml (instead of network_mode: host)
services:
  knx-actions:
    networks:
      lan: { ipv4_address: 192.168.1.240 }     # /status is then at http://192.168.1.240:8080/status
networks:
  lan:
    driver: macvlan
    driver_opts: { parent: eth0 }              # the host's wired LAN interface (ip -br link)
    ipam:
      config:
        - { subnet: 192.168.1.0/24, gateway: 192.168.1.1, ip_range: 192.168.1.240/29 }
```

- Pick `ip_range` **outside your router's DHCP pool**, or reserve those addresses there.
- `parent` must be a **wired** interface: most Wi-Fi access points drop frames from extra MACs.
- The **host can't reach its own macvlan containers** (and the other way round) by default: everything else on
  the LAN can. So `mqtt://localhost` or a broker on the same host won't work. Point to the host's LAN IP via an
  extra macvlan "shim" interface on the host, or run the broker elsewhere.
- No `ports:` needed: the container's IP is reachable directly.
- The parent interface must allow extra MACs. On a VM that means promiscuous mode / "allow MAC changes"
  on its virtual switch (Proxmox, ESXi, Hyper-V).
- Kubernetes: the same with [Multus](https://github.com/k8snetworkplumbingwg/multus-cni) and a macvlan
  `NetworkAttachmentDefinition` instead of `hostNetwork`.
- Wake-on-LAN broadcasts also work over macvlan; KNX Multicast should too (not tested).

### OwnTracks (geofencing)

[OwnTracks](https://owntracks.org) (iOS, Android, open source) reports the phone's location to your own server:
over MQTT or HTTP, no cloud. knx-actions turns that into zones ("home", "work", or regions you draw in the app),
the distance from home, and presence: inside the home zone counts as home, leaving it means away **at once**
instead of after `awayAfter`. Works from anywhere (no LAN requirement), alone or next to ARP and routers.

```yaml
location: { latitude: 52.52, longitude: 13.405 }       # the home zone's center (or zones.home)

presence:
  people:
    anna: ["aa:bb:cc:dd:ee:01"]                         # Wi-Fi and OwnTracks together
    ben: []                                             # OwnTracks only
  owntracks:
    users:                                              # OwnTracks user (or user/device) -> person
      anna: anna
      ben/phone: ben                                    # only this device of user ben
    # topic: owntracks                                  # MQTT base topic (app default), needs top-level mqtt
    # http: { anna: "${OWNTRACKS_ANNA}", ben: "${OWNTRACKS_BEN}" }   # HTTP mode: POST /owntracks, Basic auth
    zones:
      home: { radius: 150 }                             # center: location; radius in m (default 100)
      work: { latitude: 52.50, longitude: 13.30, radius: 300 }
    # maxAccuracy: 200                                  # m: less accurate fixes are ignored
    # keepFor: 1d                                       # a fix inside home counts this long without news
    # distance: false                                   # true: /status shows distance, age, battery, accuracy
    # coordinates: false                                # true: /status shows the last latitude/longitude

rules:
  # start heating when 10 km away and approaching: fires when the distance drops below 10 km
  - name: Heat up before Anna is home
    when: { type: zone, person: anna, distance: { below: 10000 } }
    if: { variable: { mode: away } }
    cooldown: 1h
    then:
      - { action: set, variable: mode, value: home }

  # lights on arrival after sunset
  - name: Welcome light
    when: { type: zone, zone: home, event: enter }      # anyone
    if: { between: [sunset, sunrise] }
    then:
      - { action: write, ga: 1/1/2, value: true }
      - { action: log, message: "{{person}} arrived ({{battery}} % battery)" }

  - name: Last one out
    when: { type: zone, zone: home, event: leave }
    if: { away: [anna, ben] }                           # every source agrees: nobody home
    then:
      - { action: set, variable: mode, value: away }

  - name: Anna still at work at 18:00
    when: { type: schedule, at: "18:00" }
    if: { zone: { anna: work }, distance: { ben: { below: 1000 } } }
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Anna is still at work" }
```

- **Zone trigger** `type: zone`: `zone` + `event` (`enter`, default, or `leave`), or `distance` (`below` /
  `above` in meters from home: fires when the distance enters that range, like other value triggers; "below
  10 km" coming from farther away is "approaching"). `person` (optional): only that person, default anyone.
  The first fix after a start (or a reload that changed `presence` or `location`) is the baseline: no event.
- **Conditions:** `if.zone: { anna: home }` (or a list: `{ anna: [home, work] }`, any of them),
  `if.distance: { anna: { above: 2000 } }`. Unknown (no fix yet) never matches, also not inside `not`.
- **Placeholders:** `{{person}}`, `{{zone}}` (distance triggers: the zones the person is in, comma-separated),
  `{{event}}` (`enter`, `leave`, `move` for distance), `{{distance}}` (m from home, to 10 m), `{{speed}}` (km/h,
  the app's `vel`), `{{battery}}` (%), `{{accuracy}}` (m), `{{device}}`, `{{via}}` (`location` or `transition`).
  No coordinates: events show up in `/trace`.
- **Zones** come from the config (a circle; `home` always exists, centered on `location`) or from the app's
  **regions** (Regions in the app: their enter/leave `transition` events are zone events by the region's name,
  case-insensitive; a region named like a config zone sets that zone until the next fix). Use one or the other per
  place, with the same radius: two different circles for one name make it flap.
- Inside a config zone: the fix is within the radius. Leaving needs the **whole accuracy circle** outside (a fix
  130 m away with 50 m accuracy is still inside a 100 m zone): GPS jitter doesn't flap.
- Fixes with an accuracy (`acc`) worse than `maxAccuracy` (`200` m) are ignored, and so are fixes older than the
  last one (`tst`: queued messages arrive late, QoS 1 resends): an old fix can't move anyone back.
- **Presence:** a fix inside the home zone counts as a sighting for `keepFor` (`1d`: OwnTracks may not send
  anything while the phone lies still). A fix outside home after being inside (or the first fix after a start)
  calls *forget*: only OwnTracks' own report stops counting. Other sources (Wi-Fi, routers, ARP, the grace
  after a start) age out normally, so the person is away once none of them has seen them for `awayAfter`
  (up to `awayAfter` later; at once if OwnTracks was the only source). A phone still in the Wi-Fi keeps them home. People without MACs (`ben: []`) work
  with OwnTracks only; ARP is then off unless another person has MACs or `arp: true`.
- Map only the phone the person carries: a tablet at home with OwnTracks would keep them home.
- **Privacy:** coordinates are never logged (the MQTT log line for OwnTracks topics is skipped), never put into
  events, `/trace` or actions, and `/status` (`owntracks`: per person `zones`; with `distance: true` also `distance`, `lastFix`, `age`,
  `battery`, `accuracy`, `device`) leaves coordinates out unless `coordinates: true`. `/status` has no login: keep the
  port in your LAN. Distances are on `/status` only with `distance: true`.
- `knx_actions_owntracks_messages_total{result}`: `accepted`, `inaccurate`, `stale`, `unknown` (user/device not
  in `users`), `invalid`, `unauthorized` (HTTP).

**App setup, MQTT mode** (recommended with a broker, needs top-level `mqtt`): Settings → Connection → Mode MQTT,
host and port of your broker (TLS if it's reachable from outside), user name and password of a broker user,
**UserID** = the OwnTracks user (`anna`) and **DeviceID** (`phone`): the app publishes to
`owntracks/anna/phone` (locations, retained) and `owntracks/anna/phone/event` (region events). knx-actions
subscribes `owntracks/#` (`topic` changes the base). Let the broker allow each user to write only their own
topic (ACL `pattern write owntracks/%u/#` in Mosquitto).

**App setup, HTTP mode** (no broker): Mode HTTP, URL `https://your-host/owntracks`, Authentication on with
**UserID** `anna` and the password from `presence.owntracks.http.anna`, DeviceID `phone` (sent as `X-Limit-D`).
The phone must reach knx-actions: put a reverse proxy with TLS in front (never plain HTTP over the internet:
Basic auth sends the password with every request) and forward only `/owntracks`. The reply is always `[]`, also
for ignored fixes, so the app doesn't send them again.

- iOS: location permission "Always", Monitoring mode **Significant** (battery friendly) or Move; Android:
  Monitoring **Significant** or Move. More often = faster arrivals, more battery.
- Regions (Map → +, or Regions): define `Home` there too if you want the phone's own geofencing (it fires even
  when the app sleeps) with the same radius as `zones.home`.

Simulate: `curl -s localhost:8080/simulate -d '{"zone": "home", "person": "anna", "event": "enter"}'`, or
`'{"person": "anna", "distance": 8000}'` for distance rules.

### Calendars and holidays

**Calendars** come from any iCalendar (ICS) link: Nextcloud/CalDAV export links, Google's "secret address in iCal
format", a published Outlook calendar, or the waste collection calendar of your town.

```yaml
calendars:
  family:  { url: "https://cloud.example.com/remote.php/dav/calendars/me/family/?export" , headers: { Authorization: "Basic ${CALDAV_AUTH}" } }
  bins:    { url: "webcal://example-town.de/waste/12345.ics", every: 6h }

holidays: { country: DE, region: DE-BY, school: true }

rules:
  - name: Bin goes out tomorrow -> remind at 19:00 the evening before
    when: { type: calendar, calendar: bins, offset: "-5h" }       # all-day events start at midnight
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Tomorrow: {{summary}}" }

  - name: Vacation starts -> heating to away mode
    when: { type: calendar, calendar: family, match: vacation }
    then:
      - { action: write, ga: 2/0/1, value: 3 }                    # HVAC mode: building protection

  - name: Wake-up light on workdays only
    when: { type: schedule, at: "06:30" }
    if: { days: [mon, tue, wed, thu, fri], holiday: false, schoolHoliday: false, not: { calendar: { calendar: family, match: vacation } } }
    then:
      - { action: write, ga: 1/6/1, value: 30 }
```

| Field | Meaning |
| --- | --- |
| `calendars.<name>` | `url` (`https://` or `webcal://`), `headers` (e.g. basic auth from `${VAR}`), `every` (`15m`, at least `5m`) |
| `when` calendar | `calendar`, `match` (text in the title, case-insensitive), `event`: `start` (default) | `end`, `offset` (`"-12h"` before, `"+15m"` after) |
| `if.calendar` | `{ calendar, match? }`: an event of that calendar is on right now |
| `holidays` | `country` (`DE`), `region` (`DE-BY`: regional public holidays and that state's school holidays), `school` (`true`: school holidays too), `every` (`1d`) |
| `if.holiday` / `if.schoolHoliday` | `true` or `false`: today is (not) a public holiday / in the school holidays |

- Calendar triggers fire in the minute of start (or end) + offset; `{{summary}}`, `{{start}}`, `{{end}}`,
  `{{allDay}}`, `{{location}}`, `{{calendar}}`. Events are kept from 2 days back to 60 days ahead.
- Supported: single and all-day events, time zones (`TZID`), recurring events (`RRULE` daily / weekly /
  monthly / yearly with `INTERVAL`, `COUNT`, `UNTIL`, `BYDAY` like `2MO` or `-1FR`, `BYMONTHDAY`, `BYMONTH`),
  excluded dates (`EXDATE`) and moved single dates (`RECURRENCE-ID`). Not supported: hourly rules,
  `BYSETPOS`, `RDATE`; such events show up with their first date only (hourly rules: not at all).
- Time zones from Outlook (`W. Europe Standard Time`) aren't IANA names and count as local time (`timezone`).
- Public holidays: [Nager.Date](https://date.nager.at) (about 120 countries). School holidays:
  [OpenHolidays API](https://www.openholidaysapi.org) (mostly European countries; check yours). Both are free and
  need no key. While a list couldn't be loaded yet, `if.holiday` doesn't hold either way (unknown), like the other
  feed conditions.

### Grid monitor (power outages)

knx-actions, the network and the KNX power supply can run on a UPS. Then rules can react when **mains power
fails**, when it's **out of spec** (voltage dips/swells, frequency off), and when it's **back and stable**:
send an alert, switch to emergency lighting, shut down a NAS, keep heavy loads off, and bring loads back one
step at a time instead of all at once.

The `grid` block watches one or more **checks**: a meter's phase voltage or frequency via
[Modbus / SunSpec](#modbus-tcp), or a KNX group address such as the RMS voltage of a switch actuator with energy
measurement or a relay on a binary input. With `measure: voltage | frequency` a check is judged by the normal
ranges of your **region**; other checks say themselves what "grid OK" looks like (`value` / `above` / `below`):

```yaml
grid:
  region: eu                   # normal ranges, see the table below (default eu)
  # limits: { frequency: [49.8, 50.2] }   # override single ranges
  every: 2s                    # how often the checks are read (default)
  downAfter: 5s                # a check failing this long = down (default)
  unstableAfter: 10s           # a measure out of its normal range this long = unstable (default)
  upAfter: 1m                  # all checks normal this long, without a break = up again (default)
  checks:
    - { name: L1, modbus: { host: 192.168.1.70, unit: 240, sunspec: meter.PhVphA, timeout: 1s }, measure: voltage }
    - { name: L2, modbus: { host: 192.168.1.70, unit: 240, sunspec: meter.PhVphB, timeout: 1s }, measure: voltage }
    - { name: L3, modbus: { host: 192.168.1.70, unit: 240, sunspec: meter.PhVphC, timeout: 1s }, measure: voltage }
    - { name: frequency, modbus: { host: 192.168.1.70, unit: 240, sunspec: meter.Hz, timeout: 1s }, measure: frequency }
    - { name: L1 actuator, ga: 0/7/2, measure: voltage, maxAge: 3m }   # RMS voltage of an energy actuator, DPT 14.027
    - { name: grid relay, ga: 0/7/1, value: true }   # binary input on a relay powered from the grid (not the UPS)

rules:
  - name: Power outage -> alert and emergency light
    when: { type: grid, event: down }
    then:
      - { action: write, ga: 1/9/1, value: true }                       # emergency lighting (on the UPS)
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Power outage: {{reason}}" }

  - name: Grid out of spec -> alert
    when: { type: grid, event: unstable }
    cooldown: 30m
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Grid unstable: {{reason}}" }

  - name: NAS shutdown after 10 minutes without power
    when: { type: grid, event: down, for: 10m }
    then:
      - { action: webhook, url: "http://192.168.1.20:8080/shutdown", method: POST }

  - name: Power back after an outage (stable for 1 min) -> alert, lights back to normal
    when: { type: grid, event: up, from: down }
    then:
      - { action: write, ga: 1/9/1, value: false }
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Power is back after {{downFor}}" }

  - name: Grid stable for 15 min -> heat pump back to normal
    when: { type: grid, event: up, for: 15m }                           # staged: heavy loads last
    then:
      - { action: write, ga: 7/6/2, value: false, verify: { ga: 7/6/12 } }
```

**States and events:**

| State / event | When |
| --- | --- |
| `down` | any check **fails** for `downAfter` without a break: a voltage below the region's outage level, a plain check that doesn't match, a meter that doesn't answer, a stale GA |
| `unstable` | no check fails, but a `measure` check is **outside its normal range** for `unstableAfter`: voltage dip or swell, frequency off. Also when power comes back out of range after an outage. |
| `up` | **all** checks normal for `upAfter` without a break (from `down` or `unstable`). A check failing or leaving its range while waiting restarts the wait (logged, `knx_actions_grid_recovery_restarts_total`). |

**Normal ranges per region** (`measure` checks; phase voltage, line to neutral):

| `region` | Voltage normal | Frequency normal | Outage below | Basis |
| --- | --- | --- | --- | --- |
| `eu` (default) | 207–253 V (230 V ±10 %) | 49.5–50.5 Hz (±1 %) | 11.5 V (5 %) | EN 50160 |
| `uk` | 216.2–253 V (230 V +10/−6 %) | 49.5–50.5 Hz | 11.5 V | ESQCR |
| `au` | 216.2–253 V (230 V +10/−6 %) | 49.5–50.5 Hz | 11.5 V | AS 60038; frequency typical |
| `na` | 114–126 V (120 V ±5 %, per leg) | 59.5–60.5 Hz | 6 V | ANSI C84.1 Range A; frequency typical |
| `nz` | 216.2–243.8 V (230 V ±6 %) | 49.8–50.2 Hz | 11.5 V | frequency typical |
| `cn` | 198–235.4 V (220 V +7/−10 %) | 49.8–50.2 Hz (±0.2 Hz) | 11 V | GB/T 12325, GB/T 15945 |
| `in` | 216.2–243.8 V (230 V ±6 %) | 49.5–50.5 Hz | 11.5 V | frequency typical (the grid code's operating band is tighter) |
| `kr` | 207–233 V (220 V ±13 V) | 59.8–60.2 Hz (±0.2 Hz) | 11 V | |
| `jp-east` | 95–107 V (101 V ±6 V) | 49.5–50.5 Hz | 5 V | frequency typical |
| `jp-west` | 95–107 V (101 V ±6 V) | 59.5–60.5 Hz | 5 V | frequency typical |

Other countries: pick the region with the same nominal voltage and frequency and set `limits`. These are the
supply-quality limits as published for the region; frequency bands marked *typical* have no single
standard. Your grid operator's rules win. Check them, and override with `limits`, e.g. a tighter frequency band
(`frequency: [49.8, 50.2]`), 240 V legs in North America (`voltage: [228, 252]`) or a 400 V line-to-line meter
value (`voltage: [360, 440]`). Measuring at the meter, voltage drop inside the house doesn't count.

- **`for` on the trigger** fires only after the state lasted that much longer: `up` + `for: 15m` = 15 minutes
  after the grid counted as up, so 16 minutes stable with the default `upAfter`. Use it to **stage the return**:
  lights first, then blinds, heavy loads last, so not everything starts at once (inrush current, a weak grid
  right after an outage). Grid codes for PV inverters wait in a similar way (about a minute in range) before they
  reconnect; for heavy loads, wait longer.
- **`from` on `up`** picks where the grid came back from: `from: down` only after an outage, `from: unstable` only
  after bad quality. Without it, both.
- **A state change cancels the others:** when the grid goes down or becomes unstable, pending `for` timers of `up`
  rules are dropped and their running actions (e.g. waiting in a `delay`) are canceled, and so on for each
  event. A staged return can't keep switching loads on into the next outage or a bad spell. Still prefer `for`
  over `delay` for steps.
- **`if: { grid: up }`** keeps rules quiet on battery **and** while the grid is unstable: add it to every rule that
  switches a heavy load. `if.grid` also takes `unstable` or `down`. Without a monitor, `if.grid` never matches.
- **Voltage from KNX:** switch actuators with energy measurement (e.g. MDT) can send the channel's **RMS
  voltage** on the bus (DPT 14.027, V). List the GA in `groupAddresses` with `dpt: "14.027"` and use
  `measure: voltage`. Such actuators run on bus power, so with a UPS-backed KNX supply they keep talking during
  an outage: they send 0 V, or they stop sending. **`maxAge`** covers the second case: a value older than that
  counts as failing, like a meter that doesn't answer (`unreachable`). At half of `maxAge` knx-actions sends a
  read to the GA. Set the actuator in ETS to send the voltage on change and **cyclically** (e.g. every minute),
  and `maxAge` to at least twice that period. A GA not seen yet gets `maxAge` from the start before it counts
  as stale (KNX may still be connecting). How fast a dip shows up depends on the actuator's send settings.
- **Unreachable meter:** a meter is usually powered by the grid, so by default a modbus check that doesn't
  answer counts as failing (`unreachable: down`). Set a short `timeout` (`1s`) on the checks. If the meter or the
  network in between is not reliable, use `unreachable: ignore` and add a second kind of check (the grid relay).
- **Unknown values prove nothing:** a GA without a known value, or a SunSpec point the meter doesn't
  implement, neither fails a check nor lets the grid come back on its own; at least one check must be normal.
- **Short events are missed:** checks are sampled every `every` (2 s), and meters often average over a period.
  Dips of a few milliseconds that trip devices won't show up; this is for outages and lasting quality problems,
  not a power quality analyzer.
- **At start the grid counts as up:** a start during an outage reports `down` after `downAfter`; a start with
  power doesn't fire `up`.
- **What must be on the UPS:** the machine running knx-actions, the network switch (and the router, for
  alerts over the internet), the KNX power supply and IP interface, the actuators you want to switch, and the
  Modbus gateway if the meter's voltage should still be read during the outage.
- **Placeholders:** `{{event}}` (`down` / `unstable` / `up`), `{{from}}` (the state before), `{{reason}}`
  (down/unstable: e.g. `L1 = 0 V`, `frequency = 49.3 Hz`, `L1 unreachable (...)`), `{{downFor}}` (outage duration,
  e.g. `12m 5s`, on the first event after an outage), `{{since}}`.
- `/status` shows `grid`: state, since when, the reason, the limits in use, each check's last value and status
  (`ok` / `off` / `fail` / `unknown`), and while waiting to come back, `upInSeconds`.

#### Grid frequency from the internet

Without a meter of your own, public sites publish the Continental European grid frequency (50 Hz) live. The
[`http` trigger](#polling-http-apis) reads them, no extra feature needed. Example: netzfrequenz.info (plain number,
no key):

```yaml
- name: Grid frequency below 49.8 Hz for 30 s -> push
  when: { type: http, url: "https://www.netzfrequenz.info/json/act.json", every: 10s, below: 49.8, for: 30s }
  cooldown: 1h
  then:
    - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Grid frequency {{value}} Hz" }

- name: Grid frequency to KNX (DPT 14.033, Hz)
  when: { type: http, url: "https://www.netzfrequenz.info/json/act.json", every: 1m }
  then:
    - { action: write, ga: 7/1/9, value: "{{value}}", dpt: "14.033" }
```

- Below 49.8 Hz the grid operators start their emergency plan (load shedding from 49.0 Hz), above 50.2 Hz PV
  inverters reduce power. Single readings can spike (e.g. exactly 49 Hz now and then), so wait with `for`.
- Other sources: Energy-Charts (Fraunhofer ISE, `api.energy-charts.info`), Gridradar (with a free token). A
  third-party website is no safety device; for decisions in your house use your own meter (`grid.checks`).
- Poll gently (every 10 s or slower): these are free services.

### UPS (NUT)

A UPS that a NAS, a Raspberry Pi or Home Assistant already watches with [NUT](https://networkupstools.org)
(Network UPS Tools) can drive rules too: knx-actions asks the NUT server (`upsd`, TCP 3493) for its values.

```yaml
ups:
  rack: { host: 192.168.1.5, ups: ups, every: 5s }       # Synology: enable "network UPS server"; ups name: "ups"

rules:
  - name: On battery for 1 minute -> shed loads
    when: { type: ups, ups: rack, field: onBattery, value: true, for: 1m }
    then:
      - { action: write, ga: 7/3/1, value: false }            # heating rod off
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "On battery, {{value}}" }

  - name: Battery below 30 % while on battery -> NAS shutdown, push
    when: { type: ups, ups: rack, field: battery.charge, below: 30 }
    if: { ups: [{ ups: rack, field: onBattery, value: true }] }
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "UPS at {{value}} %" }
```

- Fields: every NUT variable of the UPS (`battery.charge` %, `battery.runtime` s, `ups.load` %, `input.voltage`,
  `ups.status`, ...; `upsc <ups>@<host>` lists them), plus `onBattery`, `online` and `lowBattery` (true/false
  from `ups.status`). Numbers come as numbers.
- The trigger works like a poll trigger: the first value is the baseline, it fires when the value enters the range
  (or changes, without `value`/`above`/`below`); `for` waits until it held that long. `{{name}}`,
  `{{field}}`, `{{value}}`.
- `if.ups: [{ ups, field, value? | above? | below? }]`. A NUT server that doesn't answer makes the values unknown:
  conditions on them don't hold, and the next answer is compared with the last known value.
- Synology / QNAP: enable the network UPS server and allow knx-actions' IP. Most NUT setups allow reading
  without a login; knx-actions only reads.
- Next to the [grid monitor](#grid-monitor-power-outages): the UPS knows about an outage the moment it switches
  over, and its battery state tells how long you have.

### Power limit (§14a)

In Germany, heat pumps, wallboxes and home batteries installed since 2024 are "controllable consumers" (§14a
EnWG): in exchange for lower grid fees, the grid operator may limit their power for a while through a control box
(FNN Steuerbox). A minimum stays guaranteed (4.2 kW per device, more for large heat pumps). knx-actions can
follow that signal and decide *what* to turn down: wallbox first, heating rod off, heat pump to its lowest stage.

```yaml
groupAddresses:
  0/7/5: { name: Control box relay, dpt: "1.001" }         # its contact on a KNX binary input

powerLimit:
  ga: 0/7/5                                                # or mqtt: { topic, path, limitPath } from an EEBus bridge
  limit: 4200                                              # W while limited (when the source doesn't send a number)
  timeout: 10m                                             # optional: no telegram for 10 min = failsafe (send cyclically)

rules:
  - name: Power limit -> wallbox to minimum, heating rod off
    when: { type: limit }
    then:
      - { action: mqtt, topic: evcc/loadpoints/1/mode/set, payload: minpv }
      - { action: write, ga: 7/3/1, value: false }
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Grid operator limit: {{limit}} W" }

  - name: Limit over -> back to normal
    when: { type: limit, event: end }
    then:
      - { action: mqtt, topic: evcc/loadpoints/1/mode/set, payload: pv }

  - name: Cheap hour -> heating rod, but not while limited
    when: { type: price, cheapest: 1h }
    if: { limited: false }
    then:
      - { action: write, ga: 7/3/1, value: true }
```

| Part | Meaning |
| --- | --- |
| `powerLimit.ga` | the control box's relay contact on a binary input (true = limited; `invert: true` for the other way round); read after each connect |
| `powerLimit.mqtt` | `topic`, `path` (the on/off field of a JSON payload), `limitPath` (the limit in W, if the bridge sends one) |
| `limit` / `failsafe` | W while limited (default 4200) / in failsafe (default: `limit`) |
| `timeout` | no signal for this long = failsafe, limited until the next signal (EEBus works the same way with its heartbeat) |
| `when` limit | `event`: `start` (default) | `end` | `change` (a new limit while limited). `{{limit}}` (W), `{{failsafe}}`. `start` and `end` cancel each other's running actions. |
| `if.limited` | `true` / `false`; unknown (no signal yet, no failsafe) doesn't hold either way |

- Signal values: true/false, 1/0 and on/off/active/inactive text.
- **EEBus:** newer control boxes and energy managers talk EEBus (SHIP + SPINE, use case "limitation of power
  consumption"). SHIP needs TLS client certificates that knx-actions can't create without extra libraries, so it
  doesn't speak EEBus itself. Use the relay contact (every box has one), or a bridge that speaks EEBus and
  publishes the limit over MQTT, and point `powerLimit.mqtt` at it.
- Wire and register the control box as your installer and grid operator require. knx-actions decides what turns down
  first; it doesn't replace the wiring the grid operator expects, and the safety notes for
  [heavy loads](#safety-with-heavy-loads) apply.

### Appliances (washer, dryer, dishwasher)

A washing machine, dryer or dishwasher without a smart connection still tells when it's done: by its power draw.
Measure it with an actuator that has current detection (KNX), a smart plug (Shelly, Tasmota, Zigbee via MQTT or
HTTP) or a meter (Modbus), and knx-actions follows each appliance through **idle → running → done → idle**.

```yaml
groupAddresses:
  4/1/10: { name: Washer power, dpt: "14.056" }            # W; a kW value (DPT 9.024) is converted
  4/1/11: { name: Washer door, dpt: "1.019" }              # door contact, true = open

appliances:
  washer:
    ga: 4/1/10
    start: 10                                              # W: running once above 10 W ...
    startAfter: 1m                                         # ... for a minute (default 1m)
    finish: 5                                              # W: done once below 5 W ...
    finishAfter: 5m                                        # ... for 5 minutes (default 5m): longer than any pause
    reset: { ga: 4/1/11, after: 4h }                       # emptied: door opened (value true), or after 4 h
  dryer:
    mqtt: { topic: tele/dryer/SENSOR, path: ENERGY.Power } # Tasmota plug
    start: 50
    finish: 5
    finishAfter: 3m
    standby: 0.5                                           # switched off (0 W) after it was done = emptied
  dishwasher:
    http: { url: "http://192.168.1.60/rpc/Switch.GetStatus?id=0", path: apower }   # Shelly Plus plug
    every: 15s                                             # modbus/http are polled (default 10s)
    start: 15
    finishAfter: 45m                                       # the drying phase draws nothing for half an hour

rules:
  - name: Washer done -> push, and again after 30 min until emptied
    when: { type: appliance, appliance: washer }           # event: done (default)
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Washer done after {{duration}} ({{energy}} Wh)" }
      - { action: delay, for: 30m }                        # opening the door (reset) cancels the rest
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "The washer is still full" }

  - name: Dryer done -> hallway LED green while it waits
    when: { type: appliance, appliance: dryer }
    then:
      - { action: write, ga: 1/5/20, value: true }

  - name: Dryer emptied -> LED off
    when: { type: appliance, appliance: dryer, event: reset }
    then:
      - { action: write, ga: 1/5/20, value: false }

  - name: Leaving -> remind me the washer is running
    when: { type: telegram, ga: 1/0/9, value: true }       # "leaving" button
    if: { appliance: { washer: running } }
    then:
      - { action: write, ga: 1/0/10, value: "Washer still running", dpt: "16.001" }
```

| Part | Meaning |
| --- | --- |
| source | exactly one: `ga` (+ `interface`; in groupAddresses, read after each connect), `mqtt` (`topic`, `path` to the number in a JSON payload), `modbus` (like a [modbus trigger](#modbus-tcp): `register` … or `sunspec`) or `http` (GET `url`, `path`, `headers`, `timeout`); modbus/http are polled every `every` (`10s`) |
| `start`, `startAfter` | running once the power stays above `start` W for `startAfter` (`1m`); short spikes (a display, the pump) don't count |
| `finish`, `finishAfter` | done once it stays below `finish` W (default: `start`) for `finishAfter` (`5m`). Pick `finishAfter` longer than the longest pause: soaking, the dryer's anti-crease turns, a dishwasher's drying phase |
| `reset` | done → idle when `ga` sends `value` (default `true`: a door contact or button) and/or `after` that long |
| `standby` | done → idle once the power drops to `standby` W or below **after** the run was done (switched off). Below `finish`; an appliance that switches itself off during `finishAfter` stays done until reset |
| `when` appliance | `event`: `done` (default), `start` or `reset`. The events of one appliance cancel each other's running actions: a reminder waiting in a `delay` after `done` stops at `reset` or the next `start` |
| `if.appliance` | `{ washer: running }` or a list of states, `{ dryer: [running, done] }` |

- Placeholders: `{{appliance}}`, `{{event}}`, `{{power}}` (W now), `{{since}}`; `done` and `reset` also carry the
  (last) run: `{{duration}}` (`"1h 32m"`), `{{minutes}}`, `{{energy}}` (Wh, the power readings integrated),
  `{{peak}}` (W); `reset` adds `{{reason}}` (`ga`, `after`, `standby`) and `{{waited}}` (how long it was done).
- A new run from `done` starts without a `reset` event. No reset configured: it stays `done` until the next run.
- Readings are held until the next one, so an actuator that only sends on change works; energy is computed from them,
  so a plug that reports every 10 s gives a better figure than one that reports on 10 % changes.
- After a restart every appliance starts `idle`; one that is already drawing power resumes its run without a `start`
  event, its `done` still comes (with the duration since the restart). A config reload keeps the state of appliances
  whose config didn't change.
- `/status` shows `appliances` (state, since when, the last reading, the current or last run). Metrics
  `knx_actions_appliance_runs_total`, `knx_actions_appliance_power_watts`, `knx_actions_appliance_running`.
  Simulate: `curl -s localhost:8080/simulate -d '{"appliance": "washer", "event": "done"}'`.

### Electricity prices

Run the dishwasher, a heat pump boost or the wallbox in the **cheapest hours** of the day, and keep big loads
off in the expensive ones. Day-ahead prices for the next day are published around 13:00 CET, so evening and
night windows are known well in advance.

```yaml
prices:
  source: energy-charts   # free, no key, many European bidding zones
  zone: DE-LU
```

| Source | Prices | Config |
| --- | --- | --- |
| `energy-charts` | Wholesale day-ahead prices from Fraunhofer ISE's [Energy-Charts](https://energy-charts.info), EUR/kWh, no key, usually 15-minute slots | `zone`: bidding zone, e.g. `DE-LU`, `AT`, `CH`, `FR`, `NL`, `BE`, `DK1`, `DK2`, `PL` (codes as in their [API](https://api.energy-charts.info)) |
| `awattar` | Wholesale day-ahead prices from [aWATTar](https://www.awattar.de), EUR/kWh, no key | `zone`: `de` (default) or `at` |
| `tibber` | Your [Tibber](https://tibber.com) tariff **including fees and VAT**, per kWh in its currency | `token: "${TIBBER_TOKEN}"` ([developer.tibber.com](https://developer.tibber.com)); the account's first home |

Wholesale prices aren't what you pay: taxes, fees and grid charges come on top. These are mostly a fixed amount
per kWh, though, so the cheapest hours stay the cheapest. Give `below`/`above` in the source's terms.

```yaml
- name: Dishwasher in the cheapest 3 hours tonight
  when: { type: price, cheapest: 3h, within: ["20:00", "07:00"] }
  if: { state: [{ ga: 6/1/2, value: true }] }      # the dishwasher reports "ready to start"
  then:
    - { action: write, ga: 6/1/1, value: true }    # remote start

# a start and an end rule with the same cheapest/within pick the same block
- name: Heat pump boost (SG Ready) in the cheapest 2 hours
  when: { type: price, cheapest: 2h }
  if: { grid: up }
  then:
    - { action: write, ga: 7/1/1, value: true, verify: { ga: 7/1/11 } }
- name: Heat pump boost off after the cheap block
  when: { type: price, cheapest: 2h, event: end }
  then:
    - { action: write, ga: 7/1/1, value: false, verify: { ga: 7/1/11 } }

- name: Negative prices -> heating rod on
  when: { type: price, below: 0 }
  then:
    - { action: write, ga: 7/3/1, value: true, verify: { ga: 7/3/11 } }
- name: Prices back above zero -> heating rod off
  when: { type: price, below: 0, event: end }
  then:
    - { action: write, ga: 7/3/1, value: false, verify: { ga: 7/3/11 } }

- name: Expensive evening peak -> no charging
  when: { type: price, expensive: 3h, within: ["16:00", "22:00"] }
  then:
    - { action: mqtt, topic: evcc/loadpoints/1/mode/set, payload: "off" }
```

Heavy loads still follow [Safety with heavy loads](#safety-with-heavy-loads): a cheap hour is no reason to skip
`verify`, delays between big consumers or your connection's limits.

- **`cheapest` / `expensive`** (a duration from `15m` to `24h`): the stretch of that length in a row, inside
  `within` (a daily window that may wrap midnight; default: the whole calendar day). The rule fires at its
  **start** (`event: start`, default) or **end** (`event: end`), once per window. If the service (re)starts in
  the middle of the block, `start` fires right away.
- The block is picked from the prices known at that moment and fixed once it starts. If the window's prices
  aren't all known yet (a window that starts before 13:00 the day before), it's picked among the known ones.
- **`below` / `above`**: fires when a price slot starts that enters the range (`end`: that leaves it).
- **`if.price: { below: 0.10 }`**: the current slot's price, in any rule. Unknown prices never match.
- Placeholders: `{{price}}` (the slot's price or the block's average), `{{start}}`, `{{end}}` (ISO times), `{{event}}`.
- Checked once a minute like schedules, so a block that started and ended while the service was down is missed.
- Prices are fetched at start and every `every` (`1h`, at least `5m`), retried after 5 minutes on errors.
  `/status` shows the current price and how far ahead prices are known (`prices`), and the picked block per
  rule (`tracking.priceBlock`).

### Renewable share (green hours)

Run flexible loads when the grid is greenest, not only when it's cheap. The renewable share of the public grid
per 15 minutes (with a forecast for today) comes from [energy-charts](https://energy-charts.info) (Fraunhofer ISE,
free, no key):

```yaml
renewables:
  country: de          # two-letter code: de, at, ch, fr, nl, ...

rules:
  - name: Dishwasher in the greenest 2 hours of the day
    when: { type: renewable, greenest: 2h, within: ["08:00", "20:00"] }
    then:
      - { action: write, ga: 6/1/1, value: true }

  - name: Mostly renewable right now -> wallbox may charge
    when: { type: renewable, above: 70 }
    then:
      - { action: mqtt, topic: evcc/loadpoints/1/mode/set, payload: "now" }
```

It works like the [price trigger](#electricity-prices): `greenest` (a duration) picks the stretch with the
highest average share inside `within`, firing at its `start` or `end`. `above`/`below` (in %) fire when a slot
enters or leaves the range. `if.renewable: { above: 60 }` works in any rule. Placeholders: `{{share}}`, `{{start}}`,
`{{end}}`, `{{event}}`. Metric: `knx_actions_renewable_share`.

### Weather and forecast

Current weather and a two-day forecast from [Open-Meteo](https://open-meteo.com) (free, no key) for your
`location`, fetched every `every` (`15m`, at least `5m`) and shared by all rules:

```yaml
location: { latitude: 52.52, longitude: 13.405 }
weather:
  pv: { kwp: 9.8 }   # optional: rough PV yield for today.pv / tomorrow.pv
  air: true          # optional: air quality and pollen (air.* / pollen.*)
```

| Field | Unit | |
| --- | --- | --- |
| `temperature`, `humidity` | °C, % | now |
| `wind`, `gusts` | km/h | now, 10 m above ground |
| `rain` | mm | precipitation in the last hour (rain, showers, snow as water) |
| `cloud` | % | cloud cover now |
| `code`, `isDay` | | [WMO weather code](https://open-meteo.com/en/docs#weather_variable_documentation), 1 by day / 0 at night |
| `thunderstorm` | 1 / 0 | a thunderstorm now (weather code 95-99); see [Lightning](#lightning) |
| `nextHour.rain`, `nextHour.rainChance`, `nextHour.thunderstorm` | mm, %, 1 / 0 | expected in the next hour |
| `today.*`, `tomorrow.*` | | `tempMax`, `tempMin` (°C), `rain` (mm), `rainChance` (%), `sunHours` (h), `gustsMax` (km/h), `radiation` (kWh/m²), `pv` (kWh, needs `weather.pv`), `thunderstorm` (1 / 0) |
| `air.pm25`, `air.pm10`, `air.ozone`, `air.no2` | µg/m³ | air quality now (needs `weather.air: true`) |
| `air.aqi`, `air.usAqi` | | European AQI (0-20 good, 20-40 fair, ..., > 100 extremely poor), US AQI |
| `pollen.alder`, `.birch`, `.grass`, `.mugwort`, `.olive`, `.ragweed` | grains/m³ | Europe only, in season (needs `weather.air: true`) |

```yaml
- name: Storm -> awnings up
  when: { type: weather, field: gusts, above: 55 }
  then:
    - { action: write, ga: 3/2/1, value: false }

- name: Rain within the hour and the roof window is open
  when: { type: weather, field: nextHour.rainChance, above: 70 }
  if: { state: [{ ga: 2/1/1, value: true }] }
  then:
    - { action: webhook, url: "https://ntfy.sh/my-house", body: "Rain coming ({{value}} %), roof window open" }

- name: Bad outside air -> ventilation to minimum
  when: { type: weather, field: air.aqi, above: 80 }
  then:
    - { action: write, ga: 5/3/1, value: 10 }

- name: Cloudy day ahead -> heat pump boost from the grid tonight
  when: { type: schedule, at: "21:00" }
  if: { weather: [{ field: tomorrow.pv, below: 15 }] }
  then:
    - { action: write, ga: 7/1/1, value: true, verify: { ga: 7/1/11 } }
```

- The trigger works like a [polled value](#polling-http-apis): the first fetch after start only sets the
  baseline; with `value`/`above`/`below` it fires when the value enters the range, without them on every change.
  `for` (must hold this long) is checked at each fetch, so use multiples of `every`.
- **`if.weather: [{ field, value? | above? | below? }]`**: all entries must hold; unknown values never match.
- Placeholders: `{{field}}`, `{{value}}`.
- **The PV estimate is rough**: the day's irradiation on flat ground × `kwp` × `factor` (default `0.8`). It
  ignores tilt, orientation, shading and snow on the panels. It's good for "sunny day or not" decisions, not
  for planning to the kWh. Tune `factor` against what your inverter reports.
- Open-Meteo's free API is for non-commercial use (see their terms); `url` points to a self-hosted instance
  or a paid plan. `/status` shows the latest values (`weather`).

### Official warnings

Severe weather, floods and civil protection warnings from official sources, all normalized to one shape:

| Source | Covers | Config |
| --- | --- | --- |
| `dwd` | German weather service warnings for `location` (via [Bright Sky](https://brightsky.dev)) | `{ source: dwd }` |
| `nina` | German federal warning app (BBK: civil protection/MoWaS, KATWARN, BIWAPP, police, floods) for a district | `{ source: nina, region: "091620000000" }`: the district's 12-digit ARS (Regionalschlüssel), last 7 digits `0` |
| `meteoalarm` | European weather warnings ([Meteoalarm](https://meteoalarm.org)), one country feed | `{ source: meteoalarm, country: austria, area: "Wien" }`: `area` is part of the area name as in the feed (or its geocode) |
| `nws` | US National Weather Service alerts for `location` | `{ source: nws }` |

```yaml
warnings:
  sources:
    - { source: dwd }
    - { source: nina, region: "110000000000" }   # Berlin
  # every: 5m

rules:
  - name: Severe thunderstorm warning -> roof windows closed, awnings up, push
    when: { type: warning, severity: severe, match: thunderstorm }
    then:
      - { action: write, ga: 2/3/2, value: false }
      - { action: write, ga: 3/2/1, value: false }
      - { action: webhook, url: "https://ntfy.sh/my-house", body: "{{headline}}" }

  - name: Any civil protection warning -> push
    when: { type: warning, source: nina, severity: minor }
    then:
      - { action: webhook, url: "https://ntfy.sh/my-house", body: "NINA: {{headline}}" }

  - name: Leaving home during a severe warning -> reminder
    when: { type: telegram, ga: 8/1/9, value: false }   # "house occupied" off
    if: { warning: { severity: severe } }
    then:
      - { action: webhook, url: "https://ntfy.sh/my-house", body: "Severe weather warning active: windows closed?" }
```

- **Filter:** `severity` = at least this level (`minor` < `moderate` < `severe` < `extreme`; default
  `moderate`), `match` = text in the warning's event or headline (case-insensitive, e.g. `thunderstorm`,
  `Gewitter`, `flood`), `source` = only from one source.
- **`start`** (default) fires once for **each new** matching warning. **`end`** fires when the last matching
  warning is over (expired or withdrawn).
- **`if.warning: { severity?, match?, source? }`** holds while such a warning is active. There's no negation
  yet; to act only *without* a warning, use the matching `end` event or a separate rule.
- The first fetch after start is the baseline: warnings already active don't fire `start`.
- Placeholders: `{{headline}}`, `{{warning}}` (the event name), `{{severity}}`, `{{source}}`, `{{onset}}`,
  `{{expires}}`, `{{count}}`, `{{event}}` (start / end).
- A source that fails keeps its last list, so a network hiccup never "ends" a warning. `/status` shows
  `warnings.active`; metric `knx_actions_warnings_active{severity}`.
- Sources write in their own language: DWD and Meteoalarm offer English (used when there), NINA mostly German.

### Lightning

There's no free official API for live lightning strikes. ([Blitzortung](https://www.blitzortung.org) is a
community network with restrictive terms and no public interface, so knx-actions doesn't use it.) What works:

- **Thunderstorm forecasts** from the weather feed: `thunderstorm` (now), `nextHour.thunderstorm`,
  `today.thunderstorm`, `tomorrow.thunderstorm` (1 / 0, from the weather codes).
- **Official thunderstorm warnings**: `{ type: warning, match: thunderstorm }` (DWD, NWS, Meteoalarm).
- **A local lightning sensor** (AS3935 on an ESP32 with ESPHome or Tasmota) that publishes the estimated storm
  distance in km over MQTT:

  ```yaml
  - name: Lightning within 10 km -> roof windows closed
    when: { type: mqtt, topic: sensors/lightning/distance, below: 10 }
    then:
      - { action: write, ga: 2/3/2, value: false }
  ```

### Earthquakes

New earthquakes from the [USGS real-time feed](https://earthquake.usgs.gov/earthquakes/feed/) (worldwide, free):

```yaml
earthquakes: {}        # every: 1m

rules:
  - name: Strong earthquake nearby -> lights on, push
    when: { type: earthquake, magnitude: 4.5, within: 300km }
    then:
      - { action: write, ga: 1/9/1, value: true }
      - { action: webhook, url: "https://ntfy.sh/my-house", body: "M{{magnitude}} {{place}}, {{distance}} km away" }
```

Fires once per new quake of at least `magnitude` (default all) within `within` (default anywhere) of `location`.
Placeholders: `{{magnitude}}`, `{{place}}`, `{{distance}}` (km), `{{depth}}` (km), `{{time}}`, `{{url}}`.
The feed lists quakes **minutes up to about 20 minutes after** they happened (worldwide from about M4.5,
smaller ones mostly for the US). This is a notification, **not an early warning**.

### River levels

Official gauges for rivers and lakes: flood coming, basement pump on and a push, boat ramp closed.

```yaml
water:
  gauges:
    rhine:  { source: pegelonline, station: KÖLN }         # Germany: name or UUID from pegelonline.wsv.de
    thames: { source: ea, station: 1491TH }                # England: Environment Agency flood monitoring
    potomac: { source: usgs, station: "01646500" }         # US: USGS site number (quote leading zeros)
  every: 15m

rules:
  - name: Rhine above 7 m -> basement pump on, push
    when: { type: water, gauge: rhine, above: 700 }
    then:
      - { action: write, ga: 6/1/1, value: true }
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "{{name}} at {{value}} cm" }
```

- `level` is in cm for all sources (EA reports m, USGS ft: converted). `field: trend` is -1 / 0 / 1 (falling,
  steady, rising; PEGELONLINE only).
- Like a poll trigger: the first value is the baseline, it fires when the level enters the range; `for` waits.
  `{{name}}` (gauge), `{{field}}`, `{{value}}`. `if.water: [{ gauge, field?, value? | above? | below? }]`.
- Gauges update every 15 minutes (some hourly); a shorter `every` doesn't help. Flood warnings come as
  [official warnings](#official-warnings) too.

### Stocks and indices

Quotes for stocks, indices, ETFs, currencies and crypto: the index crashed, a stock reached your target price,
bitcoin jumped.

```yaml
stocks:
  symbols:
    dax: "^GDAXI"          # indices start with ^ (quote it): ^GSPC S&P 500, ^IXIC Nasdaq, ^STOXX50E
    apple: AAPL            # other exchanges with a suffix: SAP.DE, VOW3.DE, NESN.SW
    btc: BTC-EUR           # crypto, currencies: EURUSD=X
  every: 5m

rules:
  - name: DAX down 3 % today -> LED strip red
    when: { type: stock, symbol: dax, field: change, below: -3 }
    then:
      - { action: write, ga: 7/3/1, value: { red: 255, green: 0, blue: 0 }, dpt: "232.600" }

  - name: Bitcoin dropped 5 % within an hour -> push
    when: { type: stock, symbol: btc, drop: "5%", within: 1h }
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "{{name}} {{value}} {{currency}} ({{changePercent}} %)" }

  - name: Apple above 250 for 15 minutes
    when: { type: stock, symbol: apple, above: 250, for: 15m }
    then:
      - { action: write, ga: 7/3/2, value: true }
```

- Data from Yahoo Finance's chart endpoint: no key, but unofficial (it can change or rate-limit) and delayed
  up to ~15 minutes depending on the exchange. Look symbols up on finance.yahoo.com.
- `field: price` (default) is in the symbol's currency; `field: change` is the change in % against the previous
  close (the daily move you see in apps).
- `value` / `above` / `below` work like a poll trigger: the first quote is the baseline, it fires when the value
  enters the range; `for` waits.
- `rise` / `drop` + `within`: fire when the value moved this much from the lowest (rise) or highest (drop) quote
  within the window; a number is in the field's unit, `"3%"` is relative. Counting starts again after it fired.
- Outside trading hours the price doesn't change, so nothing fires. Placeholders: `{{name}}`, `{{symbol}}`,
  `{{field}}`, `{{value}}`, `{{currency}}`; rise/drop add `{{change}}`, `{{fromValue}}` and with `%`
  `{{changePercent}}`. `if.stock: [{ symbol, field?, value? | above? | below? }]`.
- Not for trading: delayed, unofficial data and no guarantees.

### Public transport departures

The next departure at your stop, with its delay: the train is late or canceled, it's time to leave.

```yaml
departures:
  # provider: motis (default): Transitous (api.transitous.org), open data for most of Europe
  # provider: hafas + url: a hafas-rest-api instance, e.g. https://v6.vbb.transport.rest (Berlin/Brandenburg)
  every: 2m                                      # at least 1m
  stops:
    work:
      stop: "de-VBB_de:11000:900003201::5"       # the provider's stop id, here Berlin Hbf (see below)
      line: S5                                   # optional: only this line (spaces and case ignored)
      direction: Spandau                         # optional: text in the destination
      walk: 6m                                   # optional: skip departures you can't reach anymore

rules:
  - name: My train is more than 5 minutes late -> push
    when: { type: departure, stop: work, above: 5 }               # field: delay (minutes), the default
    if: { days: [mon, tue, wed, thu, fri], between: ["06:30", "08:30"] }
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "{{line}} to {{direction}} +{{value}} min, leaves {{departs}}" }

  - name: Train canceled -> hallway LED orange
    when: { type: departure, stop: work, field: cancelled, value: true }
    then:
      - { action: wled, host: 192.168.1.50, color: "#ff8000" }

  - name: Time to leave -> hallway light blinks
    when: { type: departure, stop: work, field: in, below: 3 }    # less than 3 minutes left (after walk)
    if: { days: [mon, tue, wed, thu, fri], between: ["06:30", "08:30"] }
    then:
      - { action: repeat, times: 3, every: 1s, then: [{ action: write, ga: 1/1/2, value: true }, { action: delay, for: 500ms }, { action: write, ga: 1/1/2, value: false }] }
```

- The watched departure is the next one that matches `line` and `direction` and leaves after now + `walk`. Values:
  `delay` (minutes, 0 without real-time data), `cancelled`, `in` (whole minutes until it leaves). `value` / `above` /
  `below` + `for` work like a poll trigger; without them it fires on every change.
- Placeholders: `{{name}}`, `{{value}}`, `{{line}}`, `{{direction}}`, `{{departs}}` (expected, `HH:MM`), `{{planned}}`,
  `{{platform}}`, `{{delay}}`, `{{in}}`, `{{cancelled}}`, `{{realtime}}`.
- **Stop ids**: Transitous: search `https://api.transitous.org/api/v1/geocode?text=Berlin Hbf` and use `id` (the
  departures of a station's platforms may sit on its `::1`, `::2` ... ids; check them once with
  `/api/v5/stoptimes?stopId=...&n=5`). hafas-rest-api: `<url>/locations?query=...`, use `id`.
- **Providers**: Transitous is free for non-commercial open-source use, best effort, and asks for moderate polling;
  knx-actions sends its name and project URL as User-Agent (their rule), nothing about you. Deutsche Bahn's own public
  wrapper (db.transport.rest) is offline; for DB-only data run your own db-rest and point `provider: hafas` at it.

### News feeds (RSS, Atom)

New items of any RSS 2.0 or Atom feed: an outage notice from your grid operator, a new release of a tool you run,
a post on a blog.

```yaml
rss:
  bun: { url: "https://github.com/oven-sh/bun/releases.atom", every: 1h }   # every: default 15m, at least 5m
  news: { url: "https://www.tagesschau.de/index~rss2.xml" }

rules:
  - name: New Bun release -> push
    when: { type: rss, feed: bun }
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "{{title}}: {{link}}" }

  - name: Storm in the news -> log
    when: { type: rss, feed: news, match: sturm }    # text in title or summary, case-insensitive
    then:
      - { action: log, message: "{{title}}" }
```

- The first fetch after a start is the baseline: only items that show up later fire, oldest first, one run per item.
- Placeholders: `{{feed}}`, `{{title}}`, `{{link}}`, `{{summary}}` (text, tags removed, at most 500 characters),
  `{{published}}` (ISO), `{{id}}`.
- GitHub has Atom feeds for releases (`/releases.atom`), tags and commits; many sites link theirs as
  `<link rel="alternate" type="application/rss+xml">` in the page head.

### Aurora and the ISS

The `space` feed adds the NOAA **planetary K index** (geomagnetic activity, 0-9) and the **ISS** position,
fetched every `every` (`1m`, at least `10s`):

```yaml
space: {}

rules:
  - name: Aurora possible -> push and a green light
    when: { type: space, field: kp, above: 6 }
    if: { between: [dusk, dawn] }
    then:
      - { action: webhook, url: "https://ntfy.sh/my-house", body: "Kp {{value}}: look north!" }
      - { action: wled, host: 192.168.1.50, on: true, color: "#00ff66", effect: 2 }

  - name: ISS visible -> porch light blinks
    when: { type: space, field: iss.visible, value: 1 }
    then:
      - action: repeat
        times: 5
        every: 1s
        then:
          - { action: write, ga: 1/1/2, value: true }
          - { action: delay, for: 1s }
          - { action: write, ga: 1/1/2, value: false }
```

| Field | |
| --- | --- |
| `kp` | planetary K index (NOAA SWPC, estimated, updated every minute) |
| `iss.elevation` | degrees above your horizon (negative: below it) |
| `iss.distance` | km over ground to the point below the ISS |
| `iss.sunlit` | 1 when the ISS is in sunlight |
| `iss.visible` | 1 when you can see it: higher than 10°, in sunlight, and your sky dark (sun below -6°) |

- It works like the weather trigger (first value = baseline, fires on entering the range), plus
  `if.space: [{ field, value? | above? | below? }]`.
- **Which Kp shows auroras where, roughly:** Kp 5 about 56° geomagnetic latitude (Scotland, southern Scandinavia),
  Kp 7 about 52° (northern Germany, Poland), Kp 9 down to about 48°. Geomagnetic latitude is a few degrees lower
  than geographic latitude in Europe and higher in North America. Clouds and light pollution matter as much.
- The ISS passes in a few minutes, so `iss.visible` is only as good as `every`. A pass is visible at dawn or
  dusk, when it's still in sunlight and your sky is dark. Data: [wheretheiss.at](https://wheretheiss.at)
  (free; keep `every` at 10 s or more).

**The moon** is computed (suncalc), no feed and no config needed:

```yaml
- name: Full moon -> garden lights stay off tonight
  when: { type: moon, phase: full }                        # new | first-quarter | full | last-quarter
  then:
    - { action: log, message: "full moon, {{illumination}} % lit" }

- name: Path lights at dusk, dimmer when the moon is bright
  when: { type: schedule, at: dusk }
  if: { moon: { illumination: { above: 80 } } }
  then:
    - { action: write, ga: 1/4/1, value: 20 }
```

- `moon` trigger: fires in the minute the phase is reached (the same moment worldwide; it may be daytime
  where you are). `{{phase}}`, `{{illumination}}` (lit part in %).
- `if.moon`: `illumination: { above?, below? }` (%), `waxing: true | false`. It doesn't check whether the
  moon is up.
- A solar eclipse isn't offered: the moon's position from suncalc isn't precise enough to say whether and how much
  of the sun it covers at your place.

### Reachability (internet, servers)

Watch whether the **internet** or a **server** (NAS, router, home server, a website) can be reached, and react
when it goes down or comes back. For example, a WLED strip blinks red while the internet is down.

```yaml
monitors:
  internet:
    targets: ["1.1.1.1:443", "8.8.8.8:53", "9.9.9.9:443"]   # down only when none of them answers
  nas:
    targets: ["http://192.168.1.20:5000"]
    every: 1m
    downAfter: 3m

rules:
  - name: Internet down -> LED strip blinks red
    when: { type: reachable, monitor: internet, event: down }
    then:
      - { action: wled, host: 192.168.1.50, on: true, color: "#ff0000", effect: 1, brightness: 60 }   # effect 1 = Blink
      - { action: log, message: "internet down: {{reason}}" }

  - name: Internet back -> short green, then the normal preset
    when: { type: reachable, monitor: internet, event: up }
    then:
      - { action: wled, host: 192.168.1.50, color: "#00ff00", effect: 0 }
      - { action: delay, for: 10s }
      - { action: wled, host: 192.168.1.50, preset: 1 }

  - name: NAS gone -> push (it goes through when the internet is up)
    when: { type: reachable, monitor: nas, event: down }
    if: { reachable: [internet] }
    then:
      - { action: webhook, url: "https://ntfy.sh/my-house", body: "NAS unreachable: {{reason}}" }
```

- **Targets:** `host:port` (a TCP connection is opened and closed) or an `http(s)://` URL (any 2xx/3xx answer
  counts; redirects aren't followed). A monitor round is OK when **any** target answers, so list a few
  independent ones for the internet. Hostnames are resolved on every check, so a DNS failure counts as down.
- **No ICMP ping:** it needs raw sockets (root) in a container. Pick a TCP port the device always has open:
  `443`/`80` (web UI), `22` (SSH), `445` (SMB), `53` (DNS).
- **Timing:** checked every `every` (`30s`, at least `5s`, each probe with `timeout`, `5s` or half of `every` if that is shorter). **Down** when no
  target answered for `downAfter` (`1m`); **up** again once one answers for `upAfter` (`30s`) without a break.
  Short drops don't fire.
- **Assumed up at start**, like the [grid monitor](#grid-monitor-power-outages): if a target is down when
  knx-actions starts, `down` fires after `downAfter`, so a status light shows the right state. `up` never
  fires at start.
- When `up` fires, the actions of the same monitor's `down` rules that are still running get canceled (and
  the other way around). A blink sequence with delays stops when the connection is back.
- **`if.reachable: [names]`** (all up) and **`if.unreachable: [names]`** (all down), in any rule.
- Placeholders: `{{monitor}}`, `{{event}}`, `{{reason}}` (down: why each target failed, e.g.
  `1.1.1.1:443: timeout; 8.8.8.8:53: ECONNREFUSED`), `{{downFor}}` (up: e.g. `4m 30s`), `{{since}}`.
- `/status` shows each monitor's state, since when and its last error (`monitors`). Metrics:
  `knx_actions_monitor_up`, `knx_actions_monitor_checks_total`, `knx_actions_monitor_events_total`.
- Test the reaction without pulling the cable, in [dry run](#dry-run-and-trace):
  `curl -s localhost:8080/simulate -d '{"monitor": "internet", "event": "down"}'`.

### Aircraft and drones (ADS-B)

React to aircraft nearby: landing pad lights for a drone that broadcasts ADS-B, a light for low-flying
helicopters, or just planespotting. Positions come from ADS-B, the signal aircraft broadcast on 1090 MHz:

| Source | `url` | Notes |
| --- | --- | --- |
| **Your own receiver**: an RTL-SDR stick (about 30 €) with [readsb](https://github.com/wiedehopf/readsb) + [tar1090](https://github.com/wiedehopf/tar1090) | `http://<receiver>/tar1090/data/aircraft.json` (or `http://<receiver>:8080/data/aircraft.json`) | Local, about 1 s fresh, no rate limits. Best for short distances like a landing pad. |
| [adsb.lol](https://api.adsb.lol) / [adsb.fi](https://adsb.fi) | `https://api.adsb.lol/v2/point/52.52/13.405/10` (lat / lon / radius in nautical miles) | Free community data, same JSON as readsb. Seconds old; mind their rate limits (`every: 10s` or more). |
| [OpenSky Network](https://opensky-network.org) | `https://opensky-network.org/api/states/all?lamin=52.4&lomin=13.2&lamax=52.6&lomax=13.6` | Free with daily limits, 10+ s old. For "something within a few km", not for meters. |

```yaml
aircraft:
  url: http://192.168.1.30/tar1090/data/aircraft.json
  every: 1s                       # default 2s
  center: { latitude: 52.5201, longitude: 13.4049 }   # the pad; default: location

rules:
  - name: Drone approaching -> landing pad lights on
    when: { type: aircraft, hex: "a1b2c3", within: 100m }          # event: enter (default)
    then:
      - { action: write, ga: 9/1/1, value: true }

  - name: Drone gone -> landing pad lights off
    when: { type: aircraft, hex: "a1b2c3", within: 150m, event: leave }   # larger radius: no flicker at 100 m
    then:
      - { action: write, ga: 9/1/1, value: false }

  - name: Low aircraft overhead -> yard light blinks
    when: { type: aircraft, within: 2km, below: 500m }             # any aircraft
    then:
      - { action: wled, host: 192.168.1.50, on: true, color: "#ffffff", effect: 1 }
      - { action: log, message: "{{flight}} ({{hex}}) at {{distance}} m, {{altitude}} m high" }
```

- **Match:** `hex` (the 24-bit ICAO address, shown in tar1090 and on the transponder's data plate) or
  `callsign` (e.g. `DLH4AB`, case-insensitive). With neither, any aircraft matches.
- **`within`**: horizontal distance from the center (`100m`, `2km`). **`below`**: altitude above sea level as
  the aircraft reports it, in meters (GNSS altitude if sent, else barometric; `0` on the ground). Add your
  ground elevation: a pad at 40 m above sea level and "below 120 m above ground" is `below: 160m`. Aircraft
  that report no altitude don't match a `below` rule.
- **enter / leave:** a rule is "inside" while any matching aircraft is within its radius (and below). `enter`
  fires when that starts, `leave` when it ends. An aircraft also counts as gone when its position is older than
  `lostAfter` (`30s`), or when the receiver hasn't answered for that long. Use a larger radius for `leave` than
  for `enter` so the lights don't flicker at the edge.
- **The first list after start is the baseline**, like poll triggers: an aircraft that is already inside doesn't
  fire `enter` until it left and came back.
- Placeholders: `{{hex}}`, `{{flight}}`, `{{distance}}` (m), `{{altitude}}` (m), `{{count}}` (matching aircraft
  inside), `{{event}}`. On `leave` they describe the last aircraft that was inside.
- `/status` shows the aircraft count and the 5 nearest (`aircraft`); metrics `knx_actions_aircraft_seen`,
  `knx_actions_aircraft_fetches_total`. Test without flying, in [dry run](#dry-run-and-trace):
  `curl -s localhost:8080/simulate -d '{"aircraft": [{"hex": "a1b2c3", "lat": 52.5205, "lon": 13.4049, "alt_geom": 300}]}'`
  (readsb fields; `alt_geom` in feet).

**Drones:** most drones don't transmit ADS-B. DJI "AirSense" only *receives* it. In the US, small drones
generally may not transmit ADS-B Out (14 CFR 107.53), and in the EU drones broadcast **Remote ID** over Wi-Fi
or Bluetooth instead, which an ADS-B receiver doesn't see. Check the rules for your drone and country. For your
own drone, its telemetry (ArduPilot/PX4 MAVLink, a dock or ground station publishing the position to MQTT) is
often the better source.

**Not for safety:** ADS-B positions can be ~10 m off or drop out, and polling adds up to `every` of delay.
Landing lights and notifications are fine; collision avoidance or anything airspace-related is not.

### MQTT

```yaml
mqtt:
  url: mqtt://broker:1883                # mqtts://, ws://, wss:// also work
  username: knx                          # optional
  password: ${MQTT_PASSWORD}             # optional
  publishTelegrams: { prefix: knx, retain: true }   # optional
```

- **Triggers** (`when.type: mqtt`) subscribe automatically.
- **Action** `mqtt`: `payload` defaults to `"{{value}}"`; non-strings are sent as JSON.
- **publishTelegrams** mirrors every bus telegram (write/response) to `knx/<interface>/<main>/<middle>/<sub>`
  as `{"value":…, "src":…, "event":…, "name":…, "ts":…}`. Retained by default, so subscribers see the last state.
- Uses MQTT v5 "no local" subscriptions: our own publishes never trigger our rules (no loops).
  The broker must support MQTT v5 (Mosquitto 2, EMQX, HiveMQ, the Home Assistant add-on all do).
- Local broker for testing: `docker compose --profile mqtt up -d` ([config/mosquitto.conf](config/mosquitto.conf), anonymous access, dev only).

### Home Assistant

No special integration needed: point knx-actions at the same broker as Home Assistant's MQTT integration
(e.g. the Mosquitto add-on) and both sides can talk. For KNX devices as HA entities, HA's own KNX integration
is the simpler route; knx-actions adds the rules, and MQTT is the glue.

**HA → knx-actions:** an HA automation publishes, a rule reacts.

```yaml
# Home Assistant automation
- alias: Movie mode
  triggers:
    - trigger: state
      entity_id: media_player.living_room_tv
      to: playing
  actions:
    - action: mqtt.publish
      data: { topic: home/movie, payload: "start" }
```

```yaml
# knx-actions rule
- name: Movie starts -> blinds down, cinema blue
  when: { type: mqtt, topic: home/movie, value: start }
  then:
    - { action: write, ga: 3/1/1, value: true }                        # blinds down
    - { action: wled, host: 192.168.1.50, color: "#1030ff", brightness: 20, transition: 2s }
```

**knx-actions → HA:** a rule publishes, an HA automation reacts.

```yaml
# knx-actions rule
- name: Doorbell -> Home Assistant
  when: { type: telegram, ga: 1/2/3, value: true }
  cooldown: 30s
  then:
    - { action: mqtt, topic: knx-actions/doorbell, payload: { ring: true, from: "{{src}}" } }
```

```yaml
# Home Assistant automation
- alias: Doorbell push
  triggers:
    - trigger: mqtt
      topic: knx-actions/doorbell
  actions:
    - action: notify.mobile_app_my_phone
      data: { message: "Someone is at the door" }
```

**KNX bus → HA sensors:** with `publishTelegrams` on, every group address is a topic, so a KNX value is a
one-block MQTT sensor in HA (retained: HA shows the last value right after a restart):

```yaml
# Home Assistant configuration.yaml
mqtt:
  sensor:
    - name: Living room temperature
      state_topic: knx/house/3/1/0               # <prefix>/<interface>/<ga>
      value_template: "{{ value_json.value }}"
      unit_of_measurement: "°C"
      device_class: temperature
```

**Without MQTT** (knx-actions → HA only): the `webhook` action can fire an HA
[webhook trigger](https://www.home-assistant.io/docs/automation/trigger/#webhook-trigger), or call any HA
action through the REST API with a [long-lived access token](https://developers.home-assistant.io/docs/auth_api/#long-lived-access-token):

```yaml
# knx-actions rules
- name: Doorbell -> HA webhook
  when: { type: telegram, ga: 1/2/3, value: true }
  then:
    - { action: webhook, url: "http://homeassistant.local:8123/api/webhook/knx-doorbell", body: { value: "{{value}}" } }

- name: KNX dimmer -> Hue lamp in HA
  when: { type: telegram, ga: 1/1/2 }                   # DPT 5.001, 0..100 %
  then:
    - action: webhook
      url: http://homeassistant.local:8123/api/services/light/turn_on
      headers: { Authorization: "Bearer ${HA_TOKEN}" }
      body: { entity_id: light.hue_kitchen, brightness_pct: "{{value}}" }
```

```yaml
# Home Assistant automation for the webhook (the body is in trigger.json)
- alias: Doorbell via webhook
  triggers:
    - trigger: webhook
      webhook_id: knx-doorbell
      allowed_methods: [POST]
      local_only: true                                   # knx-actions must be on the local network
  actions:
    - action: notify.mobile_app_my_phone
      data: { message: "Doorbell ({{ trigger.json.value }})" }
```

The other way without MQTT (HA calling knx-actions over HTTP) isn't supported yet: use `mqtt.publish` as above.

### Webhooks

```yaml
- action: webhook
  url: https://ntfy.sh/my-knx-alerts
  method: POST                                     # default POST
  headers:
    Authorization: Bearer ${NTFY_TOKEN}
    Title: KNX
  body: "Living room is {{value}} °C"              # string: sent as is; object: JSON
  timeout: 10s                                     # default 10s
```

Without `body` the trigger event is sent as JSON (`{"trigger": {...}}`). Non-2xx responses and timeouts fail
the action (logged). This covers ntfy, Gotify, Pushover, Slack/Discord/Teams webhooks, n8n, Home Assistant
webhooks, IFTTT and the like.

### Incoming webhooks

Let anything start a rule with one HTTP call: an iPhone Shortcut or NFC tag automation, IFTTT, Home Assistant, a
cron job, a script on your NAS, another service's webhook.

```yaml
webhooks:
  doorbell: { token: "${DOORBELL_TOKEN}" }       # at least 16 characters: openssl rand -hex 32
  phone: { token: "${PHONE_TOKEN}" }

rules:
  - name: Doorbell (from the intercom's webhook) -> lights blink
    when: { type: webhook, hook: doorbell }       # every call
    then:
      - { action: repeat, times: 3, every: 1s, then: [{ action: write, ga: 1/1/2, value: true }, { action: delay, for: 500ms }, { action: write, ga: 1/1/2, value: false }] }

  - name: Phone shortcut "Leaving" -> house mode away
    when: { type: webhook, hook: phone, path: mode, value: away }   # only when the body's "mode" is "away"
    then:
      - { action: set, variable: mode, value: away }
```

```sh
curl -X POST -H "Authorization: Bearer $PHONE_TOKEN" -H "content-type: application/json" \
     -d '{"mode": "away"}' http://knx-actions:8080/hooks/phone
```

- `POST /hooks/<name>` with the hook's token, as `Authorization: Bearer <token>` or `?token=<token>` (for services
  that can't set headers; URLs end up in logs and histories, so prefer the header). Answers `202` right away, the
  rules run in the background; a wrong token or unknown hook gets `401`. POST only by default: link previews and
  prefetching would fire a GET by accident. `get: true` on a hook also accepts GET, for devices that can only call
  a URL (door intercoms, cameras; see [door intercoms and cameras](#recipes-door-intercoms-and-cameras)); other
  methods get `405`.
- Body: JSON, form fields (`application/x-www-form-urlencoded`) or plain text, up to 64 KB. `path` picks a field
  (`state`, `data.temp`), `value` / `above` / `below` filter on it; without `path` they apply to the whole body.
- `query` instead of `path` filters on a URL parameter (`query: event` for `/hooks/door?event=call`). Parameters are
  text; with `value: 1`, `value: true` or `above`/`below` they are compared as numbers or booleans.
- Placeholders: `{{hook}}`, `{{body}}`, `{{body.<field>}}`, `{{query.<param>}}` (URL parameters, the token left out),
  `{{value}}` (the `path` field or `query` parameter).
- From outside your home network: put it behind a reverse proxy with HTTPS (Caddy, Traefik, a tunnel) and expose
  only `/hooks/`, never `/simulate`, `/status` or `/mcp`. Each hook has its own token, so one leaked token can't
  start the others.

### Push messages and acknowledgment

The `notify` action sends a push message to named targets: [ntfy](https://ntfy.sh), [Pushover](https://pushover.net),
Telegram (a bot, send only) or [Gotify](https://gotify.net). With `ack` it waits for a human to acknowledge, and
escalates when nobody does: more targets, then actions (all lights flash, a siren).

```yaml
notify:
  ackUrl: https://knx.example.org             # public URL of this server (reverse proxy), for the ack links
  targets:
    phone:   { ntfy: { topic: "${NTFY_TOPIC}", token: "${NTFY_TOKEN}", tags: [house] } }
    partner: { pushover: { token: "${PUSHOVER_TOKEN}", user: "${PUSHOVER_USER}" } }
    family:  { telegram: { token: "${TELEGRAM_TOKEN}", chat: "${TELEGRAM_CHAT}" } }
    nas:     { gotify: { url: https://gotify.example.org, token: "${GOTIFY_TOKEN}" } }

rules:
  - name: Water leak
    when: { type: telegram, ga: 8/0/1, value: true }
    then:
      - action: notify
        to: phone
        title: Water leak
        message: "Basement sensor {{ga}}: water!"
        priority: urgent
        ack:
          within: 5m                          # wait for an ack before each step
          escalate:
            - { to: partner }                 # 5 minutes without ack: the partner gets it too
            - then:                           # 5 more minutes: flash all lights until someone acknowledges
                - action: repeat
                  times: 100
                  every: 2s
                  then: [{ action: write, ga: 1/0/0, value: true }, { action: delay, for: 1s }, { action: write, ga: 1/0/0, value: false }]

  - name: Basement door opened -> someone is on it
    when: { type: telegram, ga: 8/0/2, value: true }
    then:
      - { action: ack, rule: Water leak }     # stops the escalation (and the flashing)

  - name: Leak acknowledged -> tell the others
    when: { type: notify, rule: Water leak, event: ack }
    then:
      - { action: notify, to: family, message: "Water leak acknowledged by {{by}}" }
```

- Targets: exactly one provider each. Secrets (`token`, `user`, `chat`, a private `topic`) come from `${VAR}`.
  - `ntfy`: `url` (server, default `https://ntfy.sh`), `topic`, `token` (access token), `priority` (`1`-`5` or
    `min`/`low`/`default`/`high`/`max`/`urgent`), `tags`, `click` (URL), `actions` (up to 3 buttons:
    `{ action: view | http, label, url, method?, headers?, body?, clear? }`; the ack button counts).
  - `pushover`: `token` (application), `user` (user or group key), `device`, `sound`, `retry` (`1m`, at least `30s`)
    and `expire` (`1h`, at most `3h`) for emergency messages.
  - `telegram`: `token` (from @BotFather), `chat` (chat id). Send only: the bot doesn't read replies.
  - `gotify`: `url`, `token` (application token), `priority` (`0`-`10`).
- The action: `to` (a target or a list), `message`, `title`, `priority` (`low` / `normal` / `high` / `urgent`, mapped
  per provider; overrides the target's), `click` (URL to open), `tags` (ntfy). Text fields take
  [placeholders](#placeholders). A failed target fails the action (the others are still sent); `knx_actions_notifications_total`
  counts each send.
- `ack`: `within` (at least `10s`) is the wait before each escalation step and after the last one; a step's own
  `after` replaces it. Steps run in order: `{ to: ... }` sends the same message to more targets (with their own ack
  links), `{ then: [actions] }` runs actions. No ack after the last step: the alert times out. An ack at any point
  ends the alert and aborts escalation actions still running (a `repeat` stops blinking).
- How to acknowledge:
  - **ntfy**: an *Acknowledge* button on the notification. It `POST`s to `<ackUrl>/ack/<id>?token=...` from the
    phone, so `ackUrl` must be reachable from there (reverse proxy with HTTPS, or a VPN).
  - **Telegram**, **Gotify**: an *Acknowledge* link button (Telegram) or tapping the message (Gotify) opens the ack
    page; it has a button that acknowledges. A plain `GET` never acknowledges: link previews and prefetching would.
  - **Pushover**: sent as an emergency message (priority 2): Pushover repeats it every `retry` until someone taps
    *Acknowledge* in the app (or `expire`). knx-actions polls the receipt every 15 s. Needs no `ackUrl`. An ack
    elsewhere cancels the repeats.
  - **A rule**: the `ack` action acknowledges the open alert of a rule (the door was opened, a button was pressed).
- `validate` refuses `ack` with an ntfy, Telegram or Gotify target (also in `escalate`) without `notify.ackUrl`.
  Each alert has its own random id and token in the link; it works once, for that alert only.
- One open alert per rule: when the rule fires again while its alert waits for an ack, nothing new is sent and the
  escalation keeps going (a sensor that repeats "leak" can't restart it). `mode: restart` cancels a run still
  sending, not an alert that went out; acknowledge it or let it time out.
- `notify` trigger: `event: ack` (default), `escalate` (each step) or `timeout`; `rule` limits it to one rule's alerts.
  Placeholders: `{{rule}}`, `{{id}}`, `{{title}}`, `{{message}}`, `{{by}}` (ack: the target, or the rule with the
  `ack` action), `{{step}}` (steps run so far), `{{to}}` (escalate: the step's targets).
- Alerts live in memory: they survive a [config reload](#config-reload) when their rule didn't change (a changed
  or removed rule drops its alert silently) and are lost on restart. `/status` lists open alerts under `alerts`.
- [Dry run](#dry-run-and-trace) only describes the message (no secrets) and opens no alert.
- From outside: expose only `/ack/` (and `/hooks/`) through the reverse proxy, never `/status`, `/simulate` or `/mcp`.

### ONVIF events

Almost every IP camera, NVR and many door intercoms report motion and detections over ONVIF: Reolink (also
behind an NVR or Home Hub, and battery cameras through the hub), Hikvision, Dahua, Axis, Amcrest, Uniview and
others. knx-actions subscribes (PullPoint) and asks for news in a long poll: the camera never connects back, so
no port has to be opened towards knx-actions and it works without host networking.

```yaml
onvif:
  frontdoor: { host: 192.168.1.50, port: 8000, user: knx, password: "${FRONTDOOR_PASSWORD}" }
  nvr: { host: 192.168.1.40, user: knx, password: "${NVR_PASSWORD}" }

rules:
  - name: Person at the front door after dark -> hall light
    when: { type: onvif, camera: frontdoor, detect: person }
    if: { between: [sunset, sunrise] }
    then:
      - { action: write, ga: 1/1/1, value: true }

  - name: Doorbell button (Reolink Video Doorbell) -> gong
    when: { type: onvif, camera: frontdoor, detect: visitor }
    then:
      - { action: write, ga: 1/1/2, value: true }

  - name: Driveway quiet again -> light off              # event: end = the detection is over
    when: { type: onvif, camera: nvr, detect: motion, source: "001", event: end }   # source: the NVR channel
    then:
      - { action: write, ga: 1/2/1, value: false }
```

- Events come as start and end: a state like `IsMotion` going `true` is `start`, going `false` is `end`. Events
  without a state (a line crossed) are a `start` each time. What the device reports when the subscription begins is
  the starting point after a restart (no firing then); after a lost connection, a change in between does fire.
- `detect` matches common topic names: `motion` (`CellMotionDetector/Motion`, `VideoSource/MotionAlarm`),
  `person` (Reolink `PeopleDetect`, `Human`, `Person`), `vehicle`, `animal` (Reolink `DogCatDetect`), `face`,
  `package`, `visitor` (doorbell button: Reolink `Visitor`), `line` (line crossing), `intrusion` (field detection),
  `tamper`, `input` (`Device/Trigger/DigitalInput`: a bell button wired to an alarm input). For anything else, use
  `topic` with a piece of the topic name. `/status` lists the topics each device sent recently, with their source
  and data items: look there for the names your device uses and for the `source` values of NVR channels.
- Placeholders: `{{camera}}`, `{{topic}}`, `{{event}}`, `{{value}}`, `{{source.<item>}}`, `{{data.<item>}}`.
- Login: WS-Security (digest, with the device's clock), HTTP Digest when the device asks for it. Use a separate
  user with ONVIF rights; some devices need it created in an ONVIF section of their own.
- Turn ONVIF on first: Reolink: Settings → Network → Advanced → Server Settings (ONVIF, port 8000); Hikvision:
  Network → Advanced → Integration Protocol (ONVIF on, add an ONVIF user); Dahua: on by default. Plain HTTP only.
- A lost connection is retried (5 s, doubling up to a minute); `knx_actions_onvif_pulls_total` counts errors,
  `knx_actions_onvif_connected` is 1 per working device. A changed `onvif` section is applied on reload.
- Battery cameras sleep: they report through their hub (Reolink Home Hub) or a [webhook](#recipes-door-intercoms-and-cameras), not directly.

Simulate: `curl -X POST -d '{"onvif": "frontdoor", "topic": "RuleEngine/MyRuleDetector/PeopleDetect", "event": "start"}' http://knx-actions:8080/simulate`.

### OCPP wallboxes

Most wallboxes speak **OCPP 1.6J** to a "backend" (central system): the box opens a WebSocket to it, reports
plug, status, sessions and meter values, and takes commands (start, stop, current limit). With the top-level
`ocpp`, knx-actions is that backend, on the local network, without a vendor cloud.

```yaml
ocpp:
  port: 9000                          # own port (default 9000), not the http port
  # heartbeat: 5m                     # told to the box at boot
  # timeout: 15s                      # wait for answers to commands
  # idTags: ["04A1B2C3D4"]            # accepted RFID cards; left out: every card is accepted
  chargers:
    garage:
      id: CP001                       # the box's charge point id (default: the name)
      password: "${OCPP_PASSWORD}"    # optional Basic auth (OCPP security profile 1), at least 8 characters
      # idTag: knx-actions            # idTag of remote starts
```

**Point the wallbox at knx-actions.** In the box's web UI or app, look for "OCPP", "backend URL", "central
system" or "OCPP server" (ABL, Alfen, Wallbox, Vestel, Mennekes, Webasto, Easee/Zaptec only via their cloud).
Enter `ws://<knx-actions host>:9000/ocpp/` and the charge point id `CP001`, or the full URL
`ws://<knx-actions host>:9000/ocpp/CP001` when there is only one field: the last part of the path is the id. Pick
OCPP **1.6J** (JSON), not 1.5 or 2.0.1. With a `password`, enter it as the OCPP / Basic auth password; the user
is the charge point id. An unknown id is refused and logged (`unknown charge point id "..."`), so the log tells
you the id the box uses.

- **A box talks to one backend.** Pointing it at knx-actions replaces the vendor cloud, app or company billing.
  Some boxes can forward ("OCPP proxy"); otherwise decide which one you need.
- **Security:** plain `ws://` sends the password readable on the wire. Use it on a trusted LAN (or a separate
  VLAN) only. For `wss://`, put a TLS reverse proxy (Caddy, nginx, Traefik) in front that forwards WebSocket
  upgrades to the port; the box then uses `wss://` and the proxy's certificate. Don't forward the port to the
  internet.
- Why its own port: it's a WebSocket server for devices, separate from `/status` and the dashboards, and
  `ocpp` (chargers, idTags, timeouts) reloads with the config while `http` needs a restart. A changed
  `ocpp.port` needs a restart; the boxes stay connected through a reload. With host networking (the default)
  nothing else is needed; Helm: `ocppPort: 9000` adds it to the container and the Service.

```yaml
rules:
  - name: Car plugged in -> garage light (dark only)
    when: { type: ocpp, charger: garage, event: status, status: Preparing }
    if: { between: [sunset, sunrise] }
    then:
      - { action: write, ga: 1/5/1, value: true }

  - name: Charging done -> push with the session energy
    when: { type: ocpp, charger: garage, event: status, status: [SuspendedEV, Finishing], from: Charging }
    cooldown: 30m                                         # the car may top up and pause again
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Car full: {{sessionEnergy}} Wh" }

  - name: Session ended -> log energy
    when: { type: ocpp, charger: garage, event: stop }
    then:
      - { action: log, message: "{{idTag}} charged {{sessionEnergy}} Wh ({{reason}})" }

  - name: Charging power -> KNX display (DPT 14.056)
    when: { type: ocpp, charger: garage, event: meter, field: power }   # fires when the value changes
    then:
      - { action: write, ga: 7/7/11, value: "{{power}}" }

  - name: Wallbox lost -> push
    when: { type: ocpp, charger: garage, event: disconnected }
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Wallbox is offline" }

  - name: KNX button -> unlock the cable
    when: { type: telegram, ga: 7/7/5, value: true }
    if: { ocpp: { garage: [Finishing, SuspendedEV, SuspendedEVSE, Available] } }
    then:
      - { action: ocpp, charger: garage, command: unlock, connector: 1 }
```

| Part | Meaning |
| --- | --- |
| `when` ocpp | `charger`, `event` (`connected`, `disconnected`, `status`, `start`, `stop`, `meter`), `connector` (default any). `status`: `status` / `from` (a status or a list). `start` / `stop`: `idTag` (only that card). `meter`: without `field` on every MeterValues message, with `field` (`power`, `energy`, `sessionEnergy`, `current`, `soc`) on edges like a poll trigger: `value` / `above` / `below` + `for`, without them on every change; the first value per connector is the baseline |
| statuses | `Available`, `Preparing` (plugged in), `Charging`, `SuspendedEV` (the car pauses: full or its timer), `SuspendedEVSE` (the box pauses: limit 0, waiting for authorization), `Finishing`, `Reserved`, `Unavailable`, `Faulted`. The first status per connector after a start of knx-actions is the baseline (a restart doesn't repeat "Finishing") |
| `if.ocpp` | `{ garage: Charging }` or a list: holds when any connector has one of them; unknown (fails) while the box isn't connected |
| `ocpp` action | `charger`, `command`, `connector`, `timeout` (default `ocpp.timeout`). Waits for the answer: a refused or unanswered command fails the action |
| `start` | RemoteStartTransaction with `idTag` (default the charger's `idTag`, `knx-actions`, always accepted by `idTags`) |
| `stop` | RemoteStopTransaction of the running transaction (on `connector`, else the one charging) |
| `limit` | SetChargingProfile: `limit` (in `unit`: `A`, default, or `W`; `0` pauses), `phases` (1 or 3), `profile` (`default`: TxDefaultProfile, stays for later sessions; `tx`: TxProfile, only the running transaction), `stackLevel` (`0`), `connector` (default `0` = whole box). Or `gridPower` instead of `limit`, see below |
| `clear` | ClearChargingProfile of the profiles knx-actions sets (TxDefaultProfile and TxProfile; `connector`, default all): the box charges with its own default current again, and the next `limit` is sent even if unchanged. "Unknown" (nothing to clear) counts as done; a box that refuses the id filter gets an empty filter (clears every profile, of `connector` if given) |
| `unlock` / `reset` | UnlockConnector (`connector`, default 1; fails unless `Unlocked`), Reset (soft, `hard: true`) |
| `available` / `unavailable` | ChangeAvailability (`connector`, default `0` = whole box); `Scheduled` counts as done |

- Placeholders: `{{charger}}`, `{{event}}`, `{{connector}}`, `{{status}}`, `{{previous}}`, `{{errorCode}}`, `{{idTag}}`,
  `{{transactionId}}`, `{{reason}}` (stop: `Local`, `Remote`, `EVDisconnected`, ...), `{{power}}` (W), `{{energy}}`
  (meter register, Wh), `{{sessionEnergy}}` (Wh since the session started), `{{current}}` (A, highest phase),
  `{{soc}}` (%, only if the box sends it, few do), and for meter rules with a field `{{field}}` / `{{value}}`.
- Meter values: the box decides what and how often it sends (`MeterValueSampleInterval`, often 60 s, and
  `MeterValuesSampledData`); per-phase power is summed. Session energy at the end comes from `meterStop - meterStart`.
- `limit` is sent only when it changed since the last accepted one (per connector and profile; again after a
  reconnect or reboot), so a rule may run it every minute. Profiles stay on the box until `clear` (or a new
  limit) replaces them; `profile: tx` ends with the session.
- `/status` shows `ocpp` per charger: `path`, `connected`, `since`, `lastSeen`, `boot` (vendor, model, firmware)
  and per connector `status`, `errorCode`, `power`, `energy`, `sessionEnergy`, `current`, `soc`, `transaction`.
  Metrics: `knx_actions_ocpp_messages_total{direction, action, result}`, `knx_actions_ocpp_connected`,
  `knx_actions_ocpp_power_watts`, `knx_actions_ocpp_energy_wh_total`.
- Transaction ids are unique across restarts. After a restart, a session that was running keeps charging; its stop
  arrives without the start (energy only, no session energy).
- Not supported: OCPP 1.5 / 2.0.1, SOAP, security profiles 2/3 (TLS client certificates; use a proxy for TLS),
  reservations, local auth lists, firmware updates, smart charging beyond one schedule period.
- Simulate: `curl -s localhost:8080/simulate -d '{"ocpp": "garage", "event": "status", "status": "Finishing", "previous": "Charging"}'`.

**PV surplus charging.** The [safety rules](#safety-with-heavy-loads) apply, and a dedicated charge controller
(evcc, see [Recipes: wallboxes](#recipes-wallboxes)) handles phase switching and hysteresis better. For a
simple version: `gridPower` takes the power at the grid connection (W, + import / - export, as SunSpec meters
report it) and sets the box to its own power plus the export, minus `reserve`, in A at 230 V per phase (`phases`,
default 3), rounded down; below `min` (6 A) it pauses (`0`), `max` caps it. Run it once a minute, not faster:

```yaml
- name: Wallbox follows the PV surplus
  when: { type: modbus, host: 192.168.1.72, unit: 240, sunspec: meter.W, every: 1m }   # grid meter (see Modbus TCP)
  if:
    ocpp: { garage: [Charging, SuspendedEVSE, SuspendedEV] }   # a car is plugged in
    grid: up                                                   # not on battery / during an outage
    variable: { charging: pv }                                 # a mode variable: pv | now | off
  then:
    - { action: ocpp, charger: garage, command: limit, gridPower: "{{value}}", reserve: 200, max: 16 }

- name: Charge now -> full current
  when: { type: variable, name: charging, value: now }
  then:
    - { action: ocpp, charger: garage, command: limit, limit: 16 }
```

On a cloudy day this pauses and resumes the car; increase `reserve` or use a `cooldown` to switch less often.
When PV charging ends, `clear` hands the current back to the box (otherwise the last limit, maybe `0`, stays):

```yaml
- name: Car unplugged -> wallbox back to its own current
  when: { type: ocpp, charger: garage, event: stop }
  then:
    - { action: ocpp, charger: garage, command: clear }

- name: Leaving PV mode -> wallbox back to its own current
  when: { type: variable, name: charging }
  if: { not: { variable: { charging: pv } } }
  then:
    - { action: ocpp, charger: garage, command: clear }
```

**Cheapest hours.** With [electricity prices](#electricity-prices), charge in the cheapest block of the night and
pause the rest of the time (`limit: 0`; most cars wait in `SuspendedEVSE`):

```yaml
- name: Cheapest 4 hours tonight -> charge
  when: { type: price, cheapest: 4h, within: ["20:00", "07:00"] }
  then:
    - { action: ocpp, charger: garage, command: limit, limit: 16 }

- name: Cheapest block over -> pause
  when: { type: price, cheapest: 4h, within: ["20:00", "07:00"], event: end }
  then:
    - { action: ocpp, charger: garage, command: limit, limit: 0 }
```

The same with the [renewable share](#renewable-share-green-hours) (`type: renewable, greenest: 4h`) charges in the
greenest hours instead.
### Email (SMTP, IMAP)

Send mail with the `email` action, and start rules on incoming mail with a `mail` trigger: the parcel service's
"out for delivery" mail, an alarm system or a device that can only send mail, an invoice. Both talk to your mail
server directly (no mail library, no cloud service in between).

```yaml
mail:
  home:
    user: alerts@example.com                  # login for smtp and imap
    password: "${MAIL_PASSWORD}"              # an app password where the provider has them
    from: "House <alerts@example.com>"         # default: user
    smtp: { host: smtp.example.com }           # port 465, implicit TLS
    imap: { host: imap.example.com }           # port 993, IMAP IDLE

rules:
  - name: Parcel out for delivery -> porch light and push
    when: { type: mail, from: "@parcels.example.com", subject: "out for delivery" }
    then:
      - { action: write, ga: 1/1/2, value: true }
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "{{subject}}: {{text}}" }

  - name: Alarm system mail -> KNX alarm
    when: { type: mail, from: alarm@example.org, subject: "/^ALARM zone \\d+/", markSeen: true }
    then:
      - { action: write, ga: 7/0/1, value: true }

  - name: Invoice -> log and file it
    when: { type: mail, subject: "/invoice|rechnung/i", moveTo: Invoices }
    then:
      - { action: log, message: "invoice from {{from}}: {{subject}}" }

  - name: Water alarm -> email
    when: { type: telegram, ga: 6/0/1, value: true }
    then:
      - action: email
        to: [owner@example.org, "Neighbor <neighbor@example.org>"]
        subject: "Water alarm in the basement"
        body: |
          The water sensor ({{ga}}) reported water.
          Main valve is being closed.
```

- Accounts: `smtp` (for `email` actions) and/or `imap` (for `mail` triggers). `tls`: `implicit` (default; ports
  465/993), `starttls` (587/143) or `none` (only for a local relay without a password: a password over `none` is
  refused). The port follows `tls` and the other way round. Certificates are always checked (there is no switch to
  turn that off). `smtp`/`imap` can set their own `user` and `password`; `ca` is the path of a PEM file with the CA
  that signed the server certificate (private CA or self-signed certificate: use that certificate itself). Set it on
  the account or per `smtp`/`imap`; the file must be readable at startup. With `ca` only that CA is trusted; `timeout` per command (`30s`).
- `email`: `to` is an address, a list, or comma-separated (`{{placeholders}}` allowed), `subject`, `body` (plain
  text), `account` (needed when more than one account has `smtp`). Sent as UTF-8 text (quoted-printable), with
  Date and Message-ID; one connection per mail, AUTH PLAIN or LOGIN. A dry run logs the recipients and subject.
- `mail` trigger: `account` (needed when more than one account has `imap`), `mailbox` (`INBOX`), filters `from`
  (sender as `Name <address>`), `subject`, `body` (the decoded text, first 16 KB): text, case-insensitive, or a
  `/regex/` (with flags: `/alarm/i`). All given filters must match. One run per message.
- After a rule fired: `markSeen: true` marks the message read, `moveTo: Folder` moves it (off by default; not in a
  dry run). Without them the mail stays unread: messages are fetched with `BODY.PEEK`.
- The first connect after a start is the baseline: only mail that arrives later fires (like [RSS](#news-feeds-rss-atom)).
  Mail that arrives while the connection is down fires after the reconnect (backoff 5 s up to 5 minutes).
- New mail is noticed at once with IMAP IDLE (re-sent every 10 minutes); servers without IDLE are polled every
  `imap.every` (`1m`, at least `10s`), `idle: false` polls anyway. One connection per watched account and mailbox.
- Placeholders: `{{from}}` (`Name <address>`), `{{address}}`, `{{subject}}`, `{{text}}` (the text, whitespace
  collapsed, at most 500 characters; HTML mail is turned into text), `{{date}}` (ISO), `{{mailbox}}`, `{{account}}`,
  `{{uid}}`.
- Use a separate mailbox or an app password: the password sits in the environment of the container. Gmail,
  Outlook.com and iCloud need an app password (or OAuth, which isn't supported).
- `/status` `mail` shows per account and mailbox whether it is connected, `idle` or `poll`, the last message and
  errors; `knx_actions_mail_connected` is 1 per working mailbox.

Simulate: `curl -X POST -d '{"mail": "home", "from": "Parcel <noreply@example.com>", "subject": "Out for delivery", "text": "Arrives 10-12"}' http://knx-actions:8080/simulate`.
### Phone calls (FRITZ!Box call monitor)

The FRITZ!Box reports every call on a TCP port (1012). Turn it on once by dialing `#96*5*` from a phone connected
to the box (`#96*4*` turns it off). knx-actions only listens; nothing is changed on the box.

```yaml
callMonitor:
  host: 192.168.178.1

rules:
  - name: Phone rings -> flash the living room light
    when: { type: call, event: ring, to: "0309876543" }        # only calls to the home number
    then:
      - action: repeat
        times: 3
        every: 400ms
        then:
          - { action: write, ga: 1/1/1, value: true }
          - { action: delay, for: 400ms }
          - { action: write, ga: 1/1/1, value: false }

  - name: Missed call -> push
    when: { type: call, event: disconnect, answered: false }
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Missed call from {{caller}}" }

  - name: Grandma or the office calls -> hallway LED blue
    when: { type: call, from: ["0301234567", "0171*"] }
    then:
      - { action: wled, host: 192.168.1.60, color: "#0000ff" }
```

- `event`: `ring` (incoming call rings, default), `call` (an outgoing call starts), `connect` (answered),
  `disconnect` (over; `{{duration}}` in seconds, `answered` tells a missed call from a finished one).
- `from` / `to`: a number or a list, **quoted** (YAML drops leading zeros from unquoted numbers). Spaces, `-`,
  `/` and brackets are ignored; `"0171*"` matches a prefix; `anonymous` matches a hidden number. For outgoing
  calls `from` is your own number used and `to` the number dialed.
- Placeholders: `{{caller}}`, `{{callee}}`, `{{event}}`, `{{direction}}` (`in` / `out`), `{{line}}` (`SIP0`, ...),
  `{{extension}}`, `{{duration}}`, `{{answered}}`, `{{id}}` (the box's connection id), `{{time}}`.
- A lost connection is retried (5 s, doubling up to a minute); `knx_actions_callmonitor_connected` is 1 while it's
  open, `knx_actions_calls_total` counts events. `/status` `calls` shows the calls going on and the last event.
- **Numbers are masked** wherever the server shows them without a login (`/status`, `/trace`): first 3 and last 3
  characters stay, the rest becomes `*` (`030****567`; numbers of up to 8 characters are fully masked, `anonymous`
  and hidden numbers stay as they are). Rules and their placeholders (`{{caller}}`) get the real number; in dry
  run, the rendered action text in `/trace` shows what you put into the action.
- A call that started before the connection: its `disconnect` is not reported (nothing known about it).

Simulate: `curl -X POST -d '{"call": "disconnect", "caller": "0301234567", "answered": false}' http://knx-actions:8080/simulate`.

### Polling HTTP APIs

The `http` trigger fetches a URL every `every` and fires on **changes**, so weather services, electricity
prices or a device's REST API can drive KNX:

```yaml
- name: Storm -> awnings up
  when:
    type: http
    url: "https://api.open-meteo.com/v1/forecast?latitude=52.52&longitude=13.41&current=wind_speed_10m&wind_speed_unit=kmh"
    every: 10m
    path: current.wind_speed_10m                         # field of the JSON response
    above: 40
  then:
    - { action: write, ga: 3/2/1, value: false }         # awnings up (DPT 1.008: false = up)
    - { action: log, message: "wind {{value.current.wind_speed_10m}} km/h, awnings up" }
```

- With `value`/`above`/`below` the rule fires when the value **starts** matching (40 km/h is crossed), not
  on every poll while it stays above. It fires again only after the value dropped out of the range and came back.
- Without them, the rule fires whenever the (`path`) value **changes**, e.g. to mirror a number into KNX:
  `then: [{ action: write, ga: 4/5/1, value: "{{value.current.temperature_2m}}" }]`.
- **The first poll after start only sets the baseline** and never fires (no alerts on every restart).
  If the field is missing in a response, that poll is skipped.
- JSON responses are parsed (`{{value}}` is the whole body, `{{value.a.b}}` a field); other responses are
  the plain text. Non-2xx answers and timeouts count as errors: logged, `knx_actions_polls_total{result="error"}`,
  and the last value is kept.
- `method`, `headers` and `body` work as for webhooks (e.g. a POST to a GraphQL API with `Authorization: "Bearer ${TOKEN}"`).
- Each rule polls on its own. Mind the API's rate limits; minutes, not seconds, are usually right.
- Weather and electricity prices have built-ins that share one fetch for all rules: [Weather and forecast](#weather-and-forecast),
  [Electricity prices](#electricity-prices).
- `/status` shows the last polled value and error per rule (`poll`).

### Modbus TCP

Heat pumps, PV inverters, battery storage, wallboxes and energy meters often speak Modbus TCP and nothing else.
knx-actions reads registers with the `modbus` trigger (polled, same firing rules as the
[`http` trigger](#polling-http-apis)) and writes them with the `modbus` action.

```yaml
- name: PV surplus -> switch on the heating rod
  when:
    type: modbus
    host: 192.168.1.70                                   # "host:port", default port 502
    unit: 3                                              # unit / slave id, default 1
    kind: input                                          # holding (default) | input | coil | discrete
    register: 30775
    format: int32                                        # uint16 (default) | int16 | uint32 | int32 | float32
    every: 30s
    above: 3000                                          # watts ...
    for: 5m                                              # ... for 5 minutes, not one sunny moment
  cooldown: 15m                                          # at most one switch-on per 15 minutes
  then:
    - { action: write, ga: 7/3/1, value: true, verify: { ga: 7/3/2 } }   # confirmed by the status object
    # off rule, max runtime and alerts: see "Recipes: heat pumps and PV"

- name: Inverter power -> KNX display (DPT 14.056, W)
  when: { type: modbus, host: 192.168.1.70, unit: 3, kind: input, register: 30775, format: int32, every: 1m }
  then:
    - { action: write, ga: 7/3/10, value: "{{value}}" }

- name: KNX setpoint -> heat pump (register in tenths of °C)
  when: { type: telegram, ga: 3/4/1, above: 15, below: 55 }   # DPT 9.001; only plausible values, others are ignored
  cooldown: 1m                                           # a flapping visu can't hammer the heat pump
  then:
    - { action: modbus, host: 192.168.1.71, register: 1200, value: "{{value}}", format: int16, scale: 0.1 }
```

| Field | |
| --- | --- |
| `host` | IP or hostname, optional `:port` (502). Required. |
| `unit` | unit (slave) id, 0–255, default 1. Gateways to Modbus RTU use it to pick the device. |
| `register` | **protocol address, 0-based.** Vendor docs often write `40001` for holding register 0 or `30001` for input register 0; check whether yours lists addresses or such numbers. |
| `kind` | `holding` (FC3 read / FC6, FC16 write, default), `input` (FC4, read-only), `coil` (FC1 / FC5), `discrete` (FC2, read-only) |
| `format` | `uint16` (default), `int16`, `uint32`, `int32`, `float32`. Coils/discrete inputs are booleans. |
| `wordOrder` | 32-bit values: `big` (default, high word first) or `little` (low word first). Wrong order shows as absurd numbers. |
| `scale` | read: `raw × scale`; write: `value ÷ scale`, rounded (e.g. `0.1` for registers in tenths) |
| `timeout` | default `5s` |
| `verify` | action only: `true` or `{ after, tolerance, onFail }`: read the register back after `after` (`1s`) and compare it with what was written (after `scale` and rounding, ± `tolerance`, default 0); a different value or a failed read runs `onFail` (`{{error}}` holds the reason) and fails the action |

The action's `value` may be a placeholder (`"{{value}}"`; numeric strings are fine). Limit what reaches the device
with `above`/`below` on the trigger, and confirm the write with `verify`:

```yaml
- action: modbus
  host: 192.168.1.71
  register: 1200
  value: "{{value}}"
  format: int16
  scale: 0.1
  verify: { after: 2s, onFail: [{ action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Heat pump setpoint not taken: {{error}}" }] }
```

`verify` reads the same register (holding or coil) the action wrote; a device that clamps the value (e.g. to its
allowed range) fails it, which is usually what you want to know. Values outside the
format's range fail the action instead of wrapping around. Each request opens a short TCP connection, and
requests to the same host run one at a time (many devices accept only one or two connections). Modbus has no
authentication: keep these devices in a trusted network.

#### SunSpec (PV inverters and meters)

Many PV inverters and energy meters follow [SunSpec](https://sunspec.org/): a standard register layout on top of
Modbus TCP. SMA, Fronius, SolarEdge, Kostal, KACO and others do. With `sunspec` you name the value instead of
looking up registers, formats and scale factors:

```yaml
- name: PV surplus -> heating rod on
  when: { type: modbus, host: 192.168.1.70, unit: 126, sunspec: W, every: 30s, above: 3000, for: 5m }   # inverter AC power
  cooldown: 15m
  then:
    - { action: write, ga: 7/3/1, value: true, verify: { ga: 7/3/2 } }   # off rule and limits: see the recipes below

- name: Inverter energy -> KNX (DPT 13.010, Wh)
  when: { type: modbus, host: 192.168.1.70, unit: 126, sunspec: WH, every: 5m }
  then:
    - { action: write, ga: 7/3/11, value: "{{value}}" }

- name: "Grid meter: every 1 kWh imported"
  when: { type: modbus, host: 192.168.1.70, unit: 240, sunspec: meter.TotWhImp, every: 1m, increase: 1000 }
  then:
    - { action: log, message: "another kWh from the grid ({{value}} Wh total)" }
```

- `sunspec: <point>` reads from the inverter model (SunSpec 101/102/103 with scale factors, or 111/112/113 float);
  `meter.<point>` from the meter model (201–204, 211–214), `storage.<point>` from the battery storage model (124).
  Names are SunSpec's, case-insensitive.
- **Inverter points:** `W` (AC power, W), `WH` (lifetime energy, Wh), `DCW` / `DCV` / `DCA` (DC side), `A`, `AphA`–`AphC`,
  `PhVphA`–`PhVphC`, `PPVphAB`–`PPVphCA` (V), `Hz`, `VA`, `VAr`, `PF`, `TmpCab` / `TmpSnk` / `TmpTrns` / `TmpOt` (°C),
  `St` (state: 1 off, 2 sleeping, 3 starting, 4 producing (MPPT), 5 throttled, 6 shutting down, 7 fault, 8 standby),
  `StVnd`, `Evt1`, `Evt2`, `EvtVnd1`–`EvtVnd4`.
- **Meter points:** `W`, `WphA`–`WphC`, `TotWhImp` / `TotWhExp` (+ `PhA`–`PhC`, Wh), `A`, `AphA`–`AphC`, `PhV`, `PhVphA`–`PhVphC`,
  `PPV`, `PPVphAB`–`PPVphCA`, `Hz`, `VA`, `VAR`, `PF` (each also per phase). The sign of `W` (import vs. export) differs between
  meters: check yours once in `/status`.
- **Storage points** (model 124, hybrid inverters with a battery, e.g. Fronius GEN24 on the inverter's unit): `ChaState`
  (state of charge, %), `ChaSt` (1 off, 2 empty, 3 discharging, 4 charging, 5 full, 6 holding, 7 testing), `InBatV` (V),
  `StorAval` (Ah available), `WChaMax` (max charge power, W), `MinRsvPct` (reserve, %), `OutWRte` / `InWRte` (discharge/charge
  rate limit, % of `WChaMax`), `WChaGra`, `WDisChaGra`, `VAChaMax`, `StorCtl_Mod`, `ChaGriSet`, `InOutWRte_WinTms` / `_RvrtTms` / `_RmpTms`.
  Model 124 has no live battery power: use the inverter's `DCW` and the meter's `W`, or the vendor's own model.

  ```yaml
  - name: Battery below 20 %
    when: { type: modbus, host: 192.168.1.70, unit: 1, sunspec: storage.ChaState, every: 1m, below: 20, for: 5m }
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Battery at {{value}} %" }
  ```
- On the first poll knx-actions finds the SunSpec map (marker `SunS` at register 40000, 0 or 50000) and walks
  its models; the result is cached and looked up again after an error.
- `unit` matters: SunSpec devices often use their own unit id (SMA: 126, Fronius: 1; meters behind an inverter, e.g. 240 or 200). See the
  device's Modbus/SunSpec documentation, and enable "Modbus TCP" / "SunSpec" in its settings first (often off by default).
- Values the device doesn't implement (SunSpec's "not implemented" markers, e.g. at night) skip that poll, like a missing http field.
- `register`, `kind`, `format`, `wordOrder` and `scale` can't be combined with `sunspec`.
- **Writes by name**: a `modbus` action with `sunspec` writes a read-write point, with its scale factor, and `verify`
  reads it back. SunSpec marks only the storage controls (model 124) writable: `WChaMax`, `WChaGra`, `WDisChaGra`,
  `StorCtl_Mod`, `VAChaMax`, `MinRsvPct`, `OutWRte`, `InWRte`, `InOutWRte_WinTms` / `_RvrtTms` / `_RmpTms`, `ChaGriSet`;
  inverter and meter points are read-only (use registers from the vendor's list for anything else).

  ```yaml
  - action: modbus
    host: 192.168.1.70
    unit: 1
    sunspec: storage.InOutWRte_RvrtTms   # revert timer first: the battery returns to normal on its own after 15 min
    value: 900
  - { action: modbus, host: 192.168.1.70, unit: 1, sunspec: storage.OutWRte, value: 0, verify: true }   # discharge limit 0 %
  ```

  Battery controls interact with the inverter's own energy management and the grid operator's rules: always set the
  revert timer (`InOutWRte_RvrtTms`) so a crash or restart can't leave the battery blocked, check your inverter's
  manual for which `StorCtl_Mod` bits it honors, and try with `dryRun` first.
- Not SunSpec, so use registers: Sungrow, Huawei, Growatt and most heat pumps.

### WLED

Drive [WLED](https://kno.wled.ge) LED controllers through their JSON API (`POST http://<host>/json/state`).
Like a webhook's `url`, the controller's address goes right into the action:

```yaml
- { action: wled, host: 192.168.1.50, on: true }
```

| Field | Maps to | |
| --- | --- | --- |
| `host` | – | IP or `host[:port]` of the controller, or a full `http(s)://` base URL. Required. |
| `timeout` | – | default `"5s"` |
| `on` | `on` | `true`, `false` or `"toggle"` |
| `brightness` | `bri` | 0–100 %, scaled to 0–255. Switches on (> 0) or off (0) unless `on` is given. |
| `preset` | `ps` | preset id |
| `color` | `seg[].col` | `"#rrggbb"` or `[r, g, b]` |
| `cct` | `seg[].cct` | white spectrum, integer 0 (warm) to 255 (cold); `{{circadian.cct}}` fits |
| `effect` | `seg[].fx` | effect id |
| `segment` | `seg[].id` | which segment `color`/`effect` apply to (default: WLED's main segment) |
| `transition` | `tt` | `"2s"` or seconds as a number (`0.5`) |
| `state` | – | raw [JSON API](https://kno.wled.ge/interfaces/json-api/) fields, merged last |

Every field can be a `{{placeholder}}`. Literal values are validated at startup, placeholders when the action
runs. A non-2xx response, a timeout or `"success": false` from WLED fails the action (logged, counted in
`knx_actions_actions_total{action="wled",result="error"}`).

**On / off** — mirror a KNX switch object (DPT 1.001) to the strip:

The examples use an anchor for the controller address (`vars: { stripe: &stripe 192.168.1.50 }`, see
[YAML tips](#yaml-tips)); `host: 192.168.1.50` works just as well.

**On / off** — mirror a KNX switch object (DPT 1.001) to the strip:

```yaml
- name: Stripe on/off
  when: { type: telegram, ga: 5/1/1 }
  then:
    - { action: wled, host: *stripe, on: "{{value}}" }
```

**Toggle** — one push button, react to the press only:

```yaml
- name: Stripe toggle
  when: { type: telegram, ga: 5/1/2, value: true }
  then:
    - { action: wled, host: *stripe, on: toggle }
```

**Scene switch** — KNX scene number (DPT 17.001, 0-based: "scene 1" is `0`) to WLED presets, one rule per scene:

```yaml
- name: "Scene 1: relax"
  when: { type: telegram, ga: 5/1/3, value: 0 }
  then: [{ action: wled, host: *stripe, preset: 1, transition: 1s }]

- name: "Scene 2: movie"
  when: { type: telegram, ga: 5/1/3, value: 1 }
  then: [{ action: wled, host: *stripe, preset: 2, transition: 1s }]

- name: "Scene 3: party"
  when: { type: telegram, ga: 5/1/3, value: 2 }
  then: [{ action: wled, host: *stripe, preset: 5 }]
```

**Dimming** — absolute from a dimmer/visu slider (DPT 5.001, 0–100 %), or brighter/darker buttons using WLED's
relative brightness (`"~25"` = +25, `"~-25"` = −25):

```yaml
- name: Stripe dimmer
  when: { type: telegram, ga: 5/1/4 }
  then:
    - { action: wled, host: *stripe, brightness: "{{value}}", transition: 0.5 }

- name: Stripe brighter
  when: { type: telegram, ga: 5/1/5, value: true }
  then:
    - { action: wled, host: *stripe, state: { on: true, bri: "~25" } }

- name: Stripe darker
  when: { type: telegram, ga: 5/1/5, value: false }
  then:
    - { action: wled, host: *stripe, state: { bri: "~-25" } }
```

**More** — color + effect, the nightlight, and MQTT-driven colors:

```yaml
# doorbell: blink red (effect 1 = Blink)
- { action: wled, host: *stripe, color: "#ff0000", effect: 1 }

# good night: WLED nightlight fades to off over 30 minutes (mode 1 = fade)
- { action: wled, host: *stripe, state: { nl: { on: true, dur: 30, mode: 1 } } }

# any color from MQTT, e.g. Home Assistant publishing "#00ff88" to home/stripe/color
- name: Stripe color from MQTT
  when: { type: mqtt, topic: home/stripe/color }
  then:
    - { action: wled, host: *stripe, on: true, color: "{{value}}" }
```

Colors need quotes (`"#ff0000"`): in YAML an unquoted `#` starts a comment.
To react *to* WLED, enable MQTT in WLED and use an `mqtt` trigger.

### Philips Hue

Talks to the Hue bridge directly over its local API (v2, HTTPS on the LAN, no cloud). Address lights, rooms,
zones and scenes **by the names you see in the Hue app**; knx-actions looks them up on the bridge.

**Once: get a key.** Press the round link button on the bridge, then within 60 s:

```sh
bun run hue pair 192.168.1.20                 # Docker: docker compose run --rm knx-actions bun run hue pair 192.168.1.20
HUE_KEY=... bun run hue list 192.168.1.20     # shows the light / room / zone / scene names to use
```

Put the key in the environment (`.env`, Helm secret), never in the config: `key: "${HUE_KEY}"`.

| Field | |
| --- | --- |
| `bridge` | IP or hostname of the bridge (required) |
| `key` | application key from `bun run hue pair` (required), e.g. `"${HUE_KEY}"` |
| `light` / `room` / `zone` | what to control, by name (case-insensitive) or id. Exactly one. |
| `scene` | recall a scene; add `room` or `zone` when the same scene name exists in several rooms |
| `on` | `true`, `false` or `"toggle"` |
| `brightness` | 0–100 % (fits KNX DPT 5.001). `>0` switches on, `0` switches off |
| `color` / `kelvin` | `"#rrggbb"` or `[r, g, b]`, or a color temperature 2000–6500 K (not both) |
| `transition` | `"2s"` or seconds (`0.5`) |
| `state` | raw [CLIP v2](https://developers.meethue.com/develop/hue-api-v2/) fields, merged last (e.g. `effects`) |
| `timeout` | default `"5s"` |

```yaml
vars:
  hue: &hue { bridge: 192.168.1.20, key: "${HUE_KEY}" }

rules:
  - name: Kitchen Hue on/off with the KNX switch
    when: { type: telegram, ga: 6/0/1 }
    then:
      - { action: hue, <<: *hue, light: Kitchen, on: "{{value}}" }

  - name: KNX dimmer -> living room (all its Hue lamps)
    when: { type: telegram, ga: 6/0/2 }                 # DPT 5.001, 0..100 %
    then:
      - { action: hue, <<: *hue, room: Living room, brightness: "{{value}}", transition: 0.4 }

  - name: "KNX scene 2 -> Hue scene Relax"              # KNX scenes are 0-based
    when: { type: telegram, ga: 6/0/3, value: 1 }
    then:
      - { action: hue, <<: *hue, scene: Relax, room: Living room, transition: 2s }

  - name: Evening warm white downstairs
    when: { type: schedule, at: sunset-30m }
    then:
      - { action: hue, <<: *hue, zone: Downstairs, brightness: 60, kelvin: 2700 }
```

`<<: *hue` merges the shared bridge + key into each action (a YAML merge key). New or renamed lights are
picked up automatically (names are re-read when one isn't found). The bridge uses a self-signed certificate;
knx-actions accepts it, so address the bridge by its LAN IP. To react *to* Hue (motion sensors, Hue dimmer
switches), go through Home Assistant or Zigbee2MQTT and an `mqtt` trigger.

### Wake-on-LAN

Wake a PC, NAS or media player with a "magic packet", e.g. when the KNX scene "cinema" is called:

```yaml
- name: "KNX scene 3: cinema -> wake the media PC"
  when: { type: telegram, ga: 5/0/1, value: 2 }          # DPT 17.001, scene 3 = 2
  then:
    - { action: wol, mac: "aa:bb:cc:dd:ee:ff" }          # also aa-bb-cc-dd-ee-ff or aabbccddeeff
    - { action: wled, host: 192.168.1.50, preset: 3 }
```

| Field | |
| --- | --- |
| `mac` | MAC address of the target's network card. Required; may be a `{{placeholder}}`. |
| `address` | where to send it, default `255.255.255.255` (this network). For a target in another subnet, its broadcast address, e.g. `192.168.20.255` (only works if the router forwards directed broadcasts, most don't). |
| `port` | UDP port, default `9` (some devices want `7`) |

- The packet is a broadcast in the local network: it needs **host networking** (`network_mode: host` /
  `hostNetwork: true`, the default). In a Docker bridge network it only reaches the bridge.
- The target needs WoL switched on (BIOS/UEFI and network driver; on Windows also "Fast startup" off), and a
  wired connection is far more reliable than Wi-Fi.
- WoL can't confirm the device woke up. To check, follow up with a `delay` and an `http` trigger or webhook to it.

### DALI

DALI lighting in a KNX building usually sits behind a **KNX-DALI gateway** (MDT, ABB, Siemens, Gira, ...). The
gateway exposes every DALI group and ballast as KNX group objects, so knx-actions already handles DALI like any
other KNX light, no extra integration:

| DALI function | Typical DPT on the gateway | In a rule |
| --- | --- | --- |
| switch, status | 1.001 | `value: true` |
| brightness | 5.001 (0..100 %) | `value: 40`, `above: 50` |
| relative dimming | 3.007 | `value: { decr_incr: 1, data: 5 }` |
| color temperature (DALI DT8) | 7.600 (Kelvin) | `value: 2700` |
| color | 232.600 RGB / 251.600 RGBW | `value: { red: 255, green: 120, blue: 0 }` |
| scenes | 17.001 / 18.001 | `value: 0` (= scene 1) |
| lamp / ballast failure | 1.005, 237.600 (diagnostics) | trigger on `value: true`, or `{{value.lampFailure}}` in a message |
| emergency light tests | 20.611 / 20.612 | write `1` to start a function test |

The [importer](#start-from-your-ets-project) picks these DPTs up from the ETS project like any other.

```yaml
- name: DALI lamp failure -> push message
  when: { type: telegram, ga: 8/7/1, value: true }       # gateway's "lamp failure" object (DPT 1.005)
  cooldown: 1d
  then:
    - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "DALI lamp failure in the office" }
```

DALI without KNX needs a DALI gateway with an IP side; if it offers MQTT or HTTP, use the recipes above.

### Recipes: heat pumps and PV

#### Safety with heavy loads

Heating rods, heat pumps, heaters and wallboxes draw kilowatts. Switching them too often or leaving them on
by mistake wears contactors and compressors, trips fuses and can overheat things. In every rule that switches one:

- **knx-actions is convenience, not a safety device.** Keep the hardware protections: the heating rod's own
  thermostat and safety cut-out, the heat pump's internal minimum run and pause times, correctly rated
  actuators/contactors and fuses.
- **Wait for a stable signal:** `for: 5m` on the trigger, so a cloud or a kettle doesn't switch anything.
- **Hysteresis:** the on and off thresholds need a gap bigger than the load itself (heating rod 3 kW: on at
  3.5 kW export, off when importing), otherwise switching it on immediately triggers the off rule.
- **Minimum time between switchings:** `cooldown` (15–20 min for compressors).
- **Confirm every switch:** `verify` with the actuator's status object, and `onFail` to alert you when it
  didn't switch, especially when it didn't switch *off*.
- **Always an off rule**, plus a **maximum runtime**: a `delay` then off in the rule, and, better, the
  actuator channel's own maximum on-time / staircase function. A knx-actions restart drops a waiting `delay`;
  the actuator's timer still runs.
- **Plausibility limits** on values written to devices: `above`/`below` on the trigger, and `verify` on `modbus` actions.
- **Stay within the allowed power.** Never let rules switch on more load than the circuit, the actuator/contactor,
  the main fuse and your grid connection allow, and never switch several big loads on together beyond that.
  If a device or a combination needs more power than you're allowed, **contact your grid operator first**
  (and an electrician): bigger loads often have to be registered or approved. In Germany, for example, wallboxes,
  heat pumps and storage above 4.2 kW are "controllable devices" under §14a EnWG and must be registered with the
  grid operator; wallboxes above 11 kW need its approval. Rules in knx-actions don't replace that.
- **Never work around a remote shutdown.** When the grid operator blocks or dims a load (utility lock / "EVU-Sperre",
  ripple control receiver, §14a control box, SG Ready state 1), no rule may switch it back on, raise its power or
  bridge the contact: that is not allowed, and the lock protects the grid. Wire the lock to the device as the
  operator specifies. If the lock signal is also on the bus (e.g. via a binary input), use it to keep your own
  rules from switching during the lock:

  ```yaml
  - name: PV surplus -> wallbox on
    when: { type: modbus, host: 192.168.1.70, unit: 240, sunspec: meter.W, every: 30s, below: -4500, for: 5m }
    if: { state: [{ ga: 7/0/1, value: false }] }           # utility lock not active (binary input on the control box relay)
    cooldown: 15m
    then:
      - { action: write, ga: 7/7/1, value: true, verify: { ga: 7/7/2 } }
  ```

  An unknown lock state never matches, so the rule stays off until the lock state is known.
- **Stagger big loads:** a `delay: 30s` between switching two of them on, instead of both at once.
- **Not on battery:** with a [grid monitor](#grid-monitor-power-outages), add `if: { grid: up }` so heavy loads never
  start while the house runs on a UPS or battery or the grid is out of spec, and bring them back last after an outage (`event: up, for: 15m`).
- **Try new rules with a `log` action first**, then switch the real load.

**Heat pumps have no common API.** Each brand has its own Modbus register list, often only through a gateway
(Stiebel Eltron ISG, Daikin, Nibe and Lambda built in), or a cloud API (Viessmann, Vaillant, Panasonic, Buderus/Bosch)
that knx-actions doesn't use. Buderus, Bosch, Junkers and Nefit: see [EMS-ESP](#buderus-bosch-junkers-via-ems-esp) below. Easiest first:

1. **A KNX gateway for the heat pump**, if the vendor sells one: then it's plain group addresses.
2. **SG Ready**: almost every German heat pump has it. It's just **two contacts**, so any KNX switch
   actuator drives it, no API needed:

   | Contact 1 | Contact 2 | State |
   | --- | --- | --- |
   | closed | open | 1: blocked (utility lock) |
   | open | open | 2: normal |
   | open | closed | 3: recommended on (e.g. PV surplus: heat the buffer/hot water more) |
   | closed | closed | 4: forced on |

   Which terminal is contact 1 or 2 differs by vendor: check the manual.

   ```yaml
   - name: PV surplus -> heat pump SG Ready state 3
     when: { type: modbus, host: 192.168.1.70, unit: 240, sunspec: meter.W, every: 30s, below: -2000, for: 10m }  # exporting > 2 kW
     cooldown: 20m                                          # no state change more often than every 20 minutes
     then:
       - action: write
         ga: 7/6/2                                          # actuator channel on contact 2
         value: true
         verify: { ga: 7/6/12, onFail: [{ action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "SG Ready contact did not close: {{error}}" }] }

   - name: No surplus -> back to normal
     when: { type: modbus, host: 192.168.1.70, unit: 240, sunspec: meter.W, every: 30s, above: 0, for: 10m }       # importing again
     cooldown: 20m
     then:
       - action: write
         ga: 7/6/2
         value: false
         verify: { ga: 7/6/12, onFail: [{ action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "SG Ready contact did not open: {{error}}" }] }
   ```

   `for` and `cooldown` in minutes keep the compressor from cycling. SG Ready is a *request*: the heat pump
   still applies its own run and pause times. Leave state 1 (utility lock) to the utility's control box, and
   use state 4 (forced on) only if the manual allows it for your setup.

   **Heating rod on PV surplus**, with hysteresis, confirmation, a max runtime and an off rule:

   ```yaml
   - name: PV surplus -> heating rod on (max 2 h)
     when: { type: modbus, host: 192.168.1.70, unit: 240, sunspec: meter.W, every: 30s, below: -3500, for: 5m }  # exporting > 3.5 kW (rod: 3 kW)
     cooldown: 15m
     then:
       - action: write
         ga: 7/3/1
         value: true
         verify: { ga: 7/3/2, onFail: [{ action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Heating rod did not switch on: {{error}}" }] }
       - { action: delay, for: 2h }                         # max runtime (set one in the actuator channel too)
       - action: write
         ga: 7/3/1
         value: false
         verify: { ga: 7/3/2, onFail: [{ action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Heating rod did NOT switch off: {{error}}" }] }

   - name: Surplus gone -> heating rod off
     when: { type: modbus, host: 192.168.1.70, unit: 240, sunspec: meter.W, every: 30s, above: 0, for: 2m }      # importing: rod uses more than PV gives
     then:
       - action: write
         ga: 7/3/1
         value: false
         verify: { ga: 7/3/2, onFail: [{ action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Heating rod did NOT switch off: {{error}}" }] }
   ```

   With the rod on, the meter shows 3 kW less export, so the on threshold (3.5 kW export) is above the rod's
   own power: switching on doesn't push the reading into the off range.
3. **Modbus TCP with the vendor's register list** ([Modbus TCP](#modbus-tcp)). Start with read-only triggers;
   write setpoints only after checking register, format and scale against the manual, and limit them with
   `above`/`below` on the trigger. Some heat pumps store holding registers in flash: don't write them every
   minute (use `cooldown`, and write only on change).

#### Buderus, Bosch, Junkers via EMS-ESP

Buderus heat pumps (and Bosch, Junkers, Nefit boilers and heat pumps) talk on the **EMS bus** inside the unit. Their
LAN/internet module only connects to the vendor cloud (MyBuderus / HomeCom): no local API, no Modbus TCP. The
open-source **[EMS-ESP](https://emsesp.org)** gateway (a small board on the EMS service jack or bus) reads that bus and
publishes everything on **MQTT** and a **REST API**: flow/return/outdoor/hot water temperatures, compressor state and
power, energy counters, modes. knx-actions reads both with existing triggers.

Field names depend on the EMS-ESP version and on what your unit reports: check them once in the EMS-ESP web UI, or
with an MQTT client on `ems-esp/#` (the base topic is `ems-esp` by default). The names below are examples.

```yaml
# MQTT (recommended): EMS-ESP publishes the boiler/heat pump values as one JSON message, e.g. ems-esp/boiler_data
- name: Heat pump flow temperature
  when: { type: mqtt, topic: ems-esp/boiler_data, path: curflowtemp }    # fires when the value changes
  then:
    - { action: log, message: "flow {{value}} °C" }

- name: Hot water below 40 °C
  when: { type: mqtt, topic: ems-esp/boiler_data, path: dhw.curtemp, below: 40, for: 10m }
  cooldown: 2h
  then:
    - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Hot water at {{value}} °C" }

- name: Heat pump energy - every kWh
  when: { type: mqtt, topic: ems-esp/boiler_data, path: nrgconstotal, increase: 1 }   # kWh counter
  then:
    - { action: log, message: "heat pump used +{{increase}} kWh" }

# REST, without a broker: one value per URL, the reading is in "value"
- name: Outdoor temperature from the heat pump
  when: { type: http, url: http://ems-esp.local/api/boiler/outdoortemp, every: 5m, path: value }
  then:
    - { action: log, message: "outside {{value}} °C" }
```

- `ems-esp/boiler_data` holds the boiler/heat pump values; thermostat and mixer circuits have their own topics
  (`ems-esp/thermostat_data`, `ems-esp/mixer_data`, ...).
- EMS-ESP also takes **commands** (setpoints, modes, one-time hot water charge) via MQTT and REST. Those change the heat
  pump's settings, so treat them like any heavy load ([safety](#safety-with-heavy-loads)): `cooldown`, plausible values
  only, and never work around a utility lock. Use `mqtt` / `webhook` actions with the topics and URLs from the EMS-ESP
  docs, and try them with a `log` action first.
- SG Ready (above) works with Buderus heat pumps too, without any gateway.

**PV without Modbus:** some inverters offer a local HTTP API, which the [`http` trigger](#polling-http-apis)
polls directly. Example: Fronius Solar API (enable it in the inverter's web UI; check the field names once in a browser):

```yaml
- name: Fronius PV power -> KNX (DPT 14.056, W)
  when:
    type: http
    url: http://192.168.1.70/solar_api/v1/GetPowerFlowRealtimeData.fcgi
    every: 1m
    path: Body.Data.Site.P_PV                            # W; P_Grid (< 0: feeding in), P_Load
  then:
    - { action: write, ga: 7/3/10, value: "{{value.Body.Data.Site.P_PV}}" }
```

### Recipes: wallboxes

Wallboxes have no common local API. Most speak one of: **Modbus TCP** (ABL, Alfen, Mennekes, Webasto, Vestel,
KEBA, boxes with a Phoenix Contact controller, each with its own register list), a **local HTTP/MQTT API**
(go-e, openWB, Tinkerforge WARP, cFos), or **OCPP** to a backend. Some vendors sell a KNX gateway; then
it's plain group addresses. knx-actions reads all of the local ones with existing triggers, so "car plugged
in", "charging started" and "charging done" become events, and writes them with `mqtt`, `webhook` and
`modbus` actions.

**OCPP:** if the box can be pointed at an OCPP 1.6J backend (most can, in the web UI or the installer app),
knx-actions can be that backend: status, sessions and meter values as triggers, start/stop and the current limit
as an action, one config for every brand. See [OCPP wallboxes](#ocpp-wallboxes) (incl. PV surplus and cheapest
hours). It replaces the vendor cloud for that box; if you need the cloud or evcc to control the box, use the
recipes below instead.

**Leave the charging control to the wallbox or to evcc.** PV-surplus charging needs a minimum current (6 A),
careful phase switching and hysteresis; a home-made loop that writes the current every few seconds wears
contactors and the car's charger. Use knx-actions for events, modes and limits, not to regulate the current.
The [safety rules for heavy loads](#safety-with-heavy-loads) apply: `if: { grid: up }`, `cooldown`, never
work around the grid operator's control box (§14a in Germany), and register the wallbox as required.

**evcc (recommended):** [evcc](https://evcc.io) is an open-source charge controller that talks to 100+
wallboxes and does PV-surplus charging properly. It publishes its state on MQTT and takes commands there, so
one recipe covers almost every wallbox. Enable MQTT in evcc (`mqtt:` in `evcc.yaml`, same broker as
knx-actions); loadpoints are numbered from 1. Check the topics once with `mosquitto_sub -t 'evcc/#' -v`.

```yaml
- name: Car plugged in -> garage light
  when: { type: mqtt, topic: evcc/loadpoints/1/connected, value: true }
  if: { between: [sunset, sunrise] }
  then:
    - { action: write, ga: 1/5/1, value: true }

- name: Charging started -> KNX status
  when: { type: mqtt, topic: evcc/loadpoints/1/charging }       # fires on every change: true / false
  then:
    - { action: write, ga: 7/7/10, value: "{{value}}" }

- name: Charging stopped -> push
  when: { type: mqtt, topic: evcc/loadpoints/1/charging, value: false, for: 5m }   # stopped for 5 minutes
  cooldown: 1h                                                   # in PV mode, clouds pause charging too
  then:
    - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Car stopped charging" }

- name: Charge power -> KNX display (DPT 14.056, W)
  when: { type: mqtt, topic: evcc/loadpoints/1/chargePower }
  then:
    - { action: write, ga: 7/7/11, value: "{{value}}" }

- name: KNX button -> evcc PV charging
  when: { type: telegram, ga: 7/7/1, value: false }              # DPT 1.001: off = PV only
  cooldown: 30s
  then:
    - { action: mqtt, topic: evcc/loadpoints/1/mode/set, payload: pv }

- name: KNX button -> evcc fast charging
  when: { type: telegram, ga: 7/7/1, value: true }               # on = charge now, at full power
  cooldown: 30s
  then:
    - { action: mqtt, topic: evcc/loadpoints/1/mode/set, payload: now }

- name: Grid unstable -> stop charging
  when: { type: grid, event: unstable }                          # needs the grid monitor
  then:
    - { action: mqtt, topic: evcc/loadpoints/1/mode/set, payload: "off" }

- name: Grid stable again for 15 min -> back to PV charging
  when: { type: grid, event: up, for: 15m }
  then:
    - { action: mqtt, topic: evcc/loadpoints/1/mode/set, payload: pv }
```

evcc modes are `off`, `pv`, `minpv` and `now`. `charging` turns `false` whenever charging pauses, also when
clouds stop PV charging; for "car full", watch `vehicleSoc` (if evcc knows the car) instead. More values (`chargedEnergy` in Wh for the session, `vehicleSoc`,
site-wide `evcc/site/gridPower` and `pvPower`) work the same way.

**go-e Charger (HTTP API v2):** enable "HTTP API v2" in the go-e app. `/api/status?filter=car,wh` returns the
car state (`car`: 1 idle, 2 charging, 3 waiting for the car, 4 complete, 5 error) and the energy since plugging in
(`wh`, Wh); `/api/set?frc=1` forces charging off, `frc=0` gives control back (`frc=2` forces it on). After an
outage the box may start charging on its own before the grid counts as up; the rules below stop it then and
release it after 15 stable minutes.

```yaml
- name: go-e charging complete -> push
  when: { type: http, url: "http://192.168.1.80/api/status?filter=car,wh", every: 30s, path: car, value: 4 }
  then:
    - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Car full, {{value.wh}} Wh charged" }

- name: go-e error -> push
  when: { type: http, url: "http://192.168.1.80/api/status?filter=car", every: 30s, path: car, value: 5, for: 1m }
  then:
    - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Wallbox reports an error" }

- name: Grid unstable -> go-e off
  when: { type: grid, event: unstable }
  then:
    - { action: webhook, url: "http://192.168.1.80/api/set?frc=1", method: GET }

- name: Power back after an outage -> keep go-e off for now
  when: { type: grid, event: up, from: down }                    # during the outage the box has no power to talk to
  then:
    - { action: webhook, url: "http://192.168.1.80/api/set?frc=1", method: GET }

- name: Grid stable for 15 min -> go-e back to normal
  when: { type: grid, event: up, for: 15m }
  then:
    - { action: webhook, url: "http://192.168.1.80/api/set?frc=0", method: GET }
```

**openWB, Tinkerforge WARP and others with MQTT:** they publish their state on MQTT too, with their own topic
names. Find the topic for the charging state with `mosquitto_sub -t '#' -v` while plugging in, then use an `mqtt`
trigger with `value` (and `path` for JSON payloads), like the evcc recipes.

**Modbus wallboxes:** most expose the **charging state** in one register, often coded after IEC 61851:
A = no car, B = car connected, C = charging, (D = charging with ventilation), E/F = error. Some use letters, most
numbers; the meaning is in the wallbox's Modbus documentation. A `modbus` trigger with `value` fires when the
box enters that state:

```yaml
- name: Wallbox - car connected
  when: { type: modbus, host: 192.168.1.81, unit: 1, kind: input, register: 100, every: 10s, value: 2 }   # register and value: from the manual
  then:
    - { action: write, ga: 1/5/1, value: true }

- name: Wallbox - charging power to KNX
  when: { type: modbus, host: 192.168.1.81, unit: 1, kind: input, register: 120, format: uint32, every: 30s }   # W, from the manual
  then:
    - { action: write, ga: 7/7/11, value: "{{value}}" }
```

- Poll every 10–30 s; many wallbox controllers handle only one Modbus connection, so don't run a second
  Modbus client (evcc, a vendor tool) against the same box at the same time, or let only one of them write.
- Writing the current setpoint (`modbus` action) is possible, but some boxes store it in flash or need it
  refreshed within a timeout, or they fall back to a safe current. Read the manual first, keep the value within
  the box's and the circuit's limits, and limit how often you write (`cooldown`).
- Some boxes switch Modbus off by default or need a "remote control" mode enabled in their settings.

**Not covered:** EEBus, and cloud-only APIs (Easee, Zaptec, Wallbox). OCPP: see [OCPP wallboxes](#ocpp-wallboxes)
(the box talks to *one* backend, so knx-actions then replaces the vendor cloud or company billing).

### Recipes: Shelly, Zigbee2MQTT, Tasmota

No extra integration needed: these speak HTTP or MQTT, so `webhook`, `mqtt` and MQTT triggers cover them.
Many devices publish JSON objects; match one field with `path`.

**Shelly** (Gen2+ / Plus / Pro, local RPC over HTTP; MQTT can be switched on in the Shelly web UI):

```yaml
- name: KNX switch -> Shelly relay (garden pump)
  when: { type: telegram, ga: 7/0/1 }
  then:
    - { action: webhook, url: "http://192.168.1.60/rpc/Switch.Set", body: { id: 0, on: "{{value}}" } }

- name: Shelly relay state -> KNX status object        # Shelly MQTT: <prefix>/status/switch:0
  when: { type: mqtt, topic: shelly-pump/status/switch:0, path: output }
  then:
    - { action: write, ga: 7/0/2, value: "{{value.output}}" }
```

**Zigbee2MQTT** (Zigbee buttons, sensors and lamps next to KNX):

```yaml
- name: Zigbee button single press -> KNX hallway light on
  when: { type: mqtt, topic: zigbee2mqtt/hall_button, path: action, value: single }
  then:
    - { action: write, ga: 1/1/2, value: true }

- name: Zigbee balcony sensor -> KNX temperature (DPT 9.001)
  when: { type: mqtt, topic: zigbee2mqtt/balcony_sensor, path: temperature }
  then:
    - { action: write, ga: 4/2/1, value: "{{value.temperature}}" }

- name: KNX button -> Zigbee lamp toggle
  when: { type: telegram, ga: 1/1/5, value: true }
  then:
    - { action: mqtt, topic: zigbee2mqtt/desk_lamp/set, payload: { state: TOGGLE } }
```

**Tasmota** (plain `ON`/`OFF` payloads):

```yaml
- name: KNX switch -> Tasmota plug
  when: { type: telegram, ga: 7/1/1, value: true }
  then:
    - { action: mqtt, topic: cmnd/coffee_plug/POWER, payload: "ON" }

- name: Tasmota plug state -> KNX status
  when: { type: mqtt, topic: stat/coffee_plug/POWER, value: "ON" }
  then:
    - { action: write, ga: 7/1/2, value: true }
```

### Recipes: door intercoms and cameras

Doorbells, intercoms and security cameras tell others about a button press or motion in one of these ways:

| Device | How | Here |
|---|---|---|
| Reolink cameras, Reolink Video Doorbell | Webhook: HTTP POST with JSON on motion / AI detection (newer firmware; not for cameras behind an NVR) | `webhook` trigger, `path: alarm.type` |
| Akuvox, DoorBird, 2N, Hikvision, Dahua intercoms | "Action URL" / HTTP notification: a plain GET to a URL you enter, per event | `webhook` trigger on a hook with `get: true`, `query` |
| Most IP cameras and NVRs, Reolink behind an NVR | ONVIF events | `onvif` trigger ([ONVIF events](#onvif-events)) |
| Frigate, Scrypted, ring-mqtt, eufy-security-ws (cloud doorbells: Ring, Nest, Eufy) | MQTT | `mqtt` trigger |

**Akuvox** (door phones like R20, R25, R26, E12, E21, R29, X912): set the Action URLs in the web UI
(Phone → Action URL, older firmware; or per feature: Intercom → Motion → Action to Execute → HTTP). Pressing the
button starts a SIP call, so "Make Call" is the doorbell. Akuvox sends GET, so the hook needs `get: true`:

```yaml
webhooks:
  intercom: { token: "${INTERCOM_TOKEN}", get: true }

rules:
  # Action URL "Make Call": http://knx-actions:8080/hooks/intercom?token=<token>&event=call&to=$remote
  - name: Doorbell -> gong + hall light
    when: { type: webhook, hook: intercom, query: event, value: call }
    then:
      - { action: write, ga: 1/1/2, value: true }

  # Motion: http://knx-actions:8080/hooks/intercom?token=<token>&event=motion
  - name: Intercom motion after dark -> porch light 5 minutes
    when: { type: webhook, hook: intercom, query: event, value: motion }
    if: { between: [sunset, sunrise] }
    mode: restart
    then:
      - { action: write, ga: 1/1/3, value: true }
      - { action: delay, for: 5m }
      - { action: write, ga: 1/1/3, value: false }

  # Relay Triggered: http://knx-actions:8080/hooks/intercom?token=<token>&event=relay&state=$relay1status
  - name: Door opened by the intercom -> KNX status
    when: { type: webhook, hook: intercom, query: event, value: relay }
    then:
      - { action: write, ga: 1/1/4, value: true }

  # The other way round: open the door from KNX (Akuvox HTTP API; user/password set on the device)
  - name: KNX button -> open the door
    when: { type: telegram, ga: 1/1/5, value: true }
    then:
      - { action: webhook, method: GET, url: "http://192.168.1.70/fcgi/OpenDoor?action=OpenDoor&DoorNum=1", headers: { Authorization: "Basic ${INTERCOM_BASIC}" } }
```

**Reolink** (cameras on current firmware, Video Doorbell; battery cameras only have this): web UI → Settings →
Surveillance → Push → Webhook (the Doorbell 2nd Gen also in the app), URL
`http://knx-actions:8080/hooks/frontcam?token=<token>`. The default body is JSON with `alarm.type`,
`alarm.channelName` and the time; log one call to see your camera's type names:

```yaml
webhooks:
  frontcam: { token: "${FRONTCAM_TOKEN}" }

rules:
  - name: Front camera -> log the call (to see the fields)
    when: { type: webhook, hook: frontcam }
    then:
      - { action: log, message: "{{body}}" }

  - name: Front camera motion -> driveway light
    when: { type: webhook, hook: frontcam }
    cooldown: 2m
    then:
      - { action: write, ga: 1/2/1, value: true }
```

Cameras behind a Reolink NVR or Home Hub don't send webhooks: use [ONVIF events](#onvif-events) on the recorder.

### Recipes: push and chat messages

All of these are a `webhook` with the right URL and body. Secrets come from the environment; quote them
when they sit inside `{ }`.

ntfy, Pushover, Telegram and Gotify also have their own action: [`notify`](#push-messages-and-acknowledgment)
(named targets, acknowledgment, escalation). Plain email has its own action: [`email`](#email-smtp-imap).


**Push apps:**

```yaml
# ntfy: the body is the message
- { action: webhook, url: "https://ntfy.sh/my-knx-alerts", headers: { Title: "Doorbell" }, body: "Someone is at the door" }

# Pushover
- action: webhook
  url: https://api.pushover.net/1/messages.json
  body: { token: "${PUSHOVER_TOKEN}", user: "${PUSHOVER_USER}", message: "Water alarm in the basement!" }

# Telegram bot
- action: webhook
  url: "https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage"
  body: { chat_id: "${TELEGRAM_CHAT}", text: "Window open and it's raining ({{value}})" }

# Gotify (self-hosted)
- action: webhook
  url: "https://gotify.example.org/message?token=${GOTIFY_TOKEN}"
  body: { title: "KNX", message: "Water alarm in the basement!", priority: 8 }
```

**Slack** ([incoming webhook](https://api.slack.com/messaging/webhooks): create a Slack app, enable incoming
webhooks, pick the channel):

```yaml
- action: webhook
  url: "${SLACK_WEBHOOK_URL}"                            # https://hooks.slack.com/services/...
  body: { text: ":rotating_light: Water alarm in the basement ({{ga}})" }
```

**Discord** (channel settings → Integrations → Webhooks):

```yaml
- action: webhook
  url: "${DISCORD_WEBHOOK_URL}"                          # https://discord.com/api/webhooks/<id>/<token>
  body: { content: "Doorbell rang" }
```

**Microsoft Teams**: the old "Incoming Webhook" connectors are retired. Use a **Workflow** instead: in the
channel, *Workflows* → template *"Post to a channel when a webhook request is received"*, then copy its URL.
It expects an Adaptive Card:

```yaml
- action: webhook
  url: "${TEAMS_WEBHOOK_URL}"
  body:
    type: message
    attachments:
      - contentType: application/vnd.microsoft.card.adaptive
        content:
          type: AdaptiveCard
          version: "1.4"
          body:
            - { type: TextBlock, weight: Bolder, text: "KNX alarm" }
            - { type: TextBlock, wrap: true, text: "Living room is {{value}} °C" }
```

**Signal** via a self-hosted [signal-cli-rest-api](https://github.com/bbernhard/signal-cli-rest-api) container
(registered to a spare number):

```yaml
- action: webhook
  url: http://signal-api:8080/v2/send
  body: { number: "${SIGNAL_SENDER}", recipients: ["${SIGNAL_RECIPIENT}"], message: "Garage door still open" }
```

**WhatsApp** has no simple official way in. The WhatsApp Business (Cloud) API needs a Meta business account
and pre-approved message templates for messages you start. For alarms, ntfy, Telegram or Signal are the easier
choice. For personal use, the free third-party service [CallMeBot](https://www.callmebot.com/blog/free-api-whatsapp-messages/)
works with a `GET` (register your number there for an API key; keep the text URL-safe, `+` for spaces):

```yaml
- action: webhook
  method: GET
  url: "https://api.callmebot.com/whatsapp.php?phone=${WA_PHONE}&apikey=${WA_APIKEY}&text=Water+alarm+in+the+basement"
```

### Recipes: Sonos

Sonos speakers take UPnP commands on port 1400 of the local network: plain HTTP POSTs with an XML body. The
[webhook](#webhooks) action sends them as they are; headers you set replace its default JSON `content-type`.
Give each speaker a fixed IP (DHCP reservation). The Sonos app shows the IPs under *Settings → System →
About My System*.

```yaml
vars:
  sonos-volume: &sonos-volume
    content-type: 'text/xml; charset="utf-8"'
    soapaction: '"urn:schemas-upnp-org:service:RenderingControl:1#SetVolume"'
  sonos-play: &sonos-play
    content-type: 'text/xml; charset="utf-8"'
    soapaction: '"urn:schemas-upnp-org:service:AVTransport:1#Play"'
  sonos-pause: &sonos-pause
    content-type: 'text/xml; charset="utf-8"'
    soapaction: '"urn:schemas-upnp-org:service:AVTransport:1#Pause"'

rules:
  - name: KNX dimmer object -> kitchen Sonos volume (0-100 %, DPT 5.001)
    when: { type: telegram, ga: 6/2/1 }
    then:
      - action: webhook
        url: http://192.168.1.60:1400/MediaRenderer/RenderingControl/Control
        headers: *sonos-volume
        body: |
          <?xml version="1.0" encoding="utf-8"?>
          <s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>
          <u:SetVolume xmlns:u="urn:schemas-upnp-org:service:RenderingControl:1"><InstanceID>0</InstanceID><Channel>Master</Channel><DesiredVolume>{{value}}</DesiredVolume></u:SetVolume>
          </s:Body></s:Envelope>

  - name: KNX button -> kitchen Sonos play
    when: { type: telegram, ga: 6/2/2, value: true }
    then:
      - action: webhook
        url: http://192.168.1.60:1400/MediaRenderer/AVTransport/Control
        headers: *sonos-play
        body: |
          <?xml version="1.0" encoding="utf-8"?>
          <s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>
          <u:Play xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID><Speed>1</Speed></u:Play>
          </s:Body></s:Envelope>

  - name: Everyone left -> pause the living room Sonos
    when: { type: telegram, ga: 8/1/9, value: false }   # e.g. "house occupied" from an alarm system
    then:
      - action: webhook
        url: http://192.168.1.61:1400/MediaRenderer/AVTransport/Control
        headers: *sonos-pause
        body: |
          <?xml version="1.0" encoding="utf-8"?>
          <s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>
          <u:Pause xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID></u:Pause>
          </s:Body></s:Envelope>
```

A play/pause switch on one GA is two rules: `value: true` with Play, `value: false` with Pause.

- **Groups:** play, pause and track commands go to the group's **coordinator** (the speaker the group was
  started from). Volume works per speaker.
- A command that doesn't fit the speaker's state (pause while nothing plays) answers HTTP 500. The action then
  logs an error, which is harmless.
- Playing an announcement and then resuming the music needs a saved state and more calls than a webhook
  can do. For that, run a Sonos HTTP bridge such as
  [node-sonos-http-api](https://github.com/jishi/node-sonos-http-api) next to knx-actions and call its
  endpoints with `method: GET`, or use Home Assistant ([Home Assistant](#home-assistant)).

### Verified writes

Add `verify` to a `write` to make sure the actuator actually switched, using its status group address:

```yaml
- action: write
  ga: 1/1/2
  value: false
  verify: { ga: 1/1/12, timeout: 5s, retries: 2 }
```

Each attempt: write → wait `timeout` for a status telegram (write or response) on `verify.ga` with the expected
value → if none came (e.g. status is only sent on change and the relay was already off), send a read to the
status GA and wait `timeout` again → still nothing: log a warning and retry the write.
After `retries` + 1 failed attempts the action fails and the rule logs an error.

| `verify` field | Default | |
| --- | --- | --- |
| `ga` | required | status GA, must be in `groupAddresses` |
| `value` | written value | expected status value (if status uses a different DPT/meaning) |
| `interface` | write's interface | |
| `timeout` | `"5s"` | per wait |
| `retries` | `2` | extra attempts after the first |
| `read` | `true` | send a read when no status arrives on its own |
| `onFail` | – | actions to run when all attempts failed, e.g. a webhook alert. `{{error}}` holds the reason; the trigger's placeholders still work. |

Matching rules run in parallel, so a rule waiting on a verify doesn't delay other rules. Actions inside one rule
still run in order: a later action starts only after the verified write is confirmed or has given up.

**Adding an action type:** extend `Action` in [src/core/config.ts](src/core/config.ts) and add a `case` in [src/core/actions.ts](src/core/actions.ts).

### KNX Secure

Add `secure` to an interface. KNX/IP Secure runs over **`TunnelTCP`** (secure tunnelling) or **`Multicast`**
(secure routing); there is no secure UDP tunnel. Telegrams to Data Secure group addresses are decrypted and
encrypted automatically, so rules see plain values as usual.

```yaml
interfaces:
  # Secure tunnelling with the ETS keyring (recommended: also gives Data Secure keys)
  - name: house
    host: 192.168.1.11
    protocol: TunnelTCP
    secure:
      keyring: /secrets/knx/project.knxkeys
      keyringPassword: ${KNX_KEYRING_PASSWORD}
      tunnelAddress: 1.1.254               # optional: omit to try every tunnel in the keyring
      requireDeviceAuthentication: true    # refuse a gateway that can't prove it's the real one

  # Secure tunnelling without a keyring (IP channel secured; Data Secure only via groupKeys)
  - name: house2
    host: 192.168.1.12
    protocol: TunnelTCP
    secure:
      tunnelUserId: 2
      tunnelPassword: ${KNX_TUNNEL_PASSWORD}
      tunnelAddress: 1.1.254

  # Secure routing: keyring must contain the backbone key
  - name: routing
    host: 224.0.23.12
    protocol: Multicast
    physAddr: 1.1.250
    secure:
      keyring: /secrets/knx/project.knxkeys
      keyringPassword: ${KNX_KEYRING_PASSWORD}
```

| `secure` field | |
| --- | --- |
| `keyring`, `keyringPassword` | ETS keyring export (`.knxkeys`) and its password. The file must exist at startup. |
| `tunnelAddress` | Individual address of the secure tunnel (e.g. `1.1.254`). Omit with a keyring to auto-select. |
| `tunnelUserId`, `tunnelPassword` | Manual tunnel credentials from ETS (user ID is per tunnel; a wrong one fails with `Secure Session Status = 1`). With a keyring, `tunnelPassword` overrides the keyring's. |
| `deviceAuthenticationPassword` | Gateway authentication code, if not in the keyring. |
| `requireDeviceAuthentication` | Refuse to connect when the gateway can't be authenticated. Default `false`; turn it on. |
| `strictSecurity` | Drop plain telegrams to Data Secure GAs and Data Secure telegrams from unknown senders. Default `false`. |
| `groupKeys` | Data Secure keys `{ "1/1/1": "<32 hex chars or base64>" }`, win over keyring keys. |

Keep secrets out of the config with `${VAR}` ([see above](#secrets-from-environment-variables)) and the keyring
out of git (`*.knxkeys` and `secrets/` are gitignored).

- **Compose:** put the keyring in `./secrets/` and uncomment the keyring volume in `compose.yaml`.
- **Helm:** `kubectl create secret generic knx-keyring --from-file=project.knxkeys`, set
  `knxKeyring.secretName: knx-keyring` (mounted read-only at `/secrets/knx`), and pass the password with `envFrom`.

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

The config file is watched: save it and the change is live in about a second. `kill -HUP <pid>` reloads too.
An **invalid file changes nothing**: the error is logged, the running config stays in use, and
`knx_actions_config_reloads_total{result="error"}` counts it.

- **Applied live:** rules, `groupAddresses`, `location`/`timezone`, `presence` (with `routers` and `owntracks`), `callMonitor`, `grid`, `prices`, `weather`, `dryRun`.
- **Need a restart:** `interfaces`, `mqtt`, `http` and `ocpp.port` (adding or removing `ocpp` too). A reload logs that and keeps the old values; the rest of `ocpp` applies live, connected wallboxes stay connected.
- **Kept:** the KNX and MQTT connections and the known bus values. Presence, the grid monitor and the
  price/weather feeds are kept when their section didn't change; a changed one starts fresh (grid assumed up,
  everyone home for `awayAfter`). Rules that didn't change keep their cooldown, `increase` starting point and
  price block. Runs in progress continue, and `mode: restart` still cancels them.
- **Notify alerts** waiting for an ack keep escalating when their rule didn't change; a changed or removed rule
  drops its alert ([push messages](#push-messages-and-acknowledgment)). A restart loses them.
- **Start over:** pending `for` waits and poll baselines (the first poll after a reload only sets the baseline).
- Docker Compose mounts the `config/` folder, not the file, because editors replace the file on save and
  a single-file mount would keep showing the old one. Helm rolls the pod on a config change by default; set
  `restartOnConfigChange: false` to reload in place once the kubelet updated the ConfigMap (up to about a minute).
- `CONFIG_WATCH=false` turns watching off (reload with `SIGHUP` only).

## HTTP

- `GET /healthz` – liveness
- `GET /status` – interface connection state, known values of `if.state` GAs (`state`), who is home (`presence`), presence routers (`routers`), OwnTracks zone names per person (`owntracks`; distance, age, battery and accuracy only with `presence.owntracks.distance: true`, coordinates only with `coordinates: true`), FRITZ!Box calls (`calls`), grid monitor state (`grid`), current price (`prices`), latest weather values (`weather`), reachability monitors (`monitors`), nearest aircraft (`aircraft`), `renewables`, `space`, `earthquakes`, `warnings`, `departures`, newer release `release` (next departure per stop), `rss` (latest item per feed), `mail` (IMAP connection per account and mailbox), `webhooks` (hook URLs), `alerts` (notify alerts waiting for an ack: rule, sent to, escalation step, next step or timeout at), `ocpp` (wallboxes: connection, connector status, power, session energy), `sunPosition`, `circadian` (current [circadian light](#circadian-light) values), `dryRun`, loaded rules (incl.
  `paused`, the next run of schedule rules `next`, when it last fired `lastFired` (since start), remaining cooldown `lockedForSeconds`, runs in progress `running`, last poll result `poll`, `increase`/`for`
  state `tracking`)
- `GET /history` – recorded keys and row count; `?key=ga:1/2/3&window=24h&bucket=1h`: statistics and averages per bucket ([history](#history-recorded-values))
- `GET /trace` (`?rule=<name>`) – the last 20 decisions per rule ([trace](#dry-run-and-trace))
- `POST /hooks/<name>` – incoming webhook with the hook's token ([incoming webhooks](#incoming-webhooks))
- `POST /owntracks` – OwnTracks HTTP mode, Basic auth; 404 without `presence.owntracks.http` ([OwnTracks](#owntracks-geofencing))
- `POST /ack/<id>?token=...` – acknowledge a notify alert; `GET` shows a page with an *Acknowledge* button ([push messages](#push-messages-and-acknowledgment))
- `POST /simulate` – feed a made-up telegram, MQTT message, weather values, monitor event, aircraft list, space values, warnings, earthquakes, webhook call, notify alert event (`{ "notify": "Water leak", "event": "ack" }`), RSS items, a mail, departures or OwnTracks zone/distance events to a dry-run copy of the rules ([simulate](#dry-run-and-trace))
- `POST /mcp` – tools for AI assistants, with a bearer token; 404 without `mcp` in the config ([MCP](#ai-assistants-mcp))
- `GET /metrics` – Prometheus metrics:

| Metric | Labels | |
| --- | --- | --- |
| `knx_actions_telegrams_total` | `interface`, `event` | telegrams received |
| `knx_actions_mqtt_messages_total` | | MQTT messages received |
| `knx_actions_rule_fired_total` | `rule` | |
| `knx_actions_rule_skipped_total` | `rule`, `reason` | `reason="cooldown"` |
| `knx_actions_rule_cancelled_total` | `rule` | runs canceled because the rule fired again (`mode: restart`) |
| `knx_actions_polls_total` | `rule`, `result` | http/modbus polls, `result="ok"\|"error"` |
| `knx_actions_actions_total` | `action`, `result` | `result="ok"\|"error"` |
| `knx_actions_verify_total` | `result` | `confirmed`, `confirmed_by_read`, `failed` |
| `knx_actions_verify_retries_total` | | repeated write attempts |
| `knx_actions_modbus_verify_total` | `result` | Modbus writes read back: `confirmed`, `failed` |
| `knx_actions_presence_scans_total` | `result` | ARP table reads for presence, `result="ok"\|"error"` |
| `knx_actions_router_polls_total` | `router`, `result` | [presence router](#presence-from-routers) polls, `result="ok"\|"error"` |
| `knx_actions_router_up` | `router` | gauge, 1 while the router answers |
| `knx_actions_owntracks_messages_total` | `result` | [OwnTracks](#owntracks-geofencing) messages: `accepted`, `inaccurate`, `stale`, `unknown`, `invalid`, `unauthorized` |
| `knx_actions_calls_total` | `event` | [call monitor](#phone-calls-fritzbox-call-monitor) events: `ring`, `call`, `connect`, `disconnect` |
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
| `knx_actions_webhook_calls_total` | `hook`, `result` | [incoming webhooks](#incoming-webhooks), `result="ok"\|"unauthorized"\|"not_found"\|"bad_request"` (unknown names: empty `hook`) |
| `knx_actions_mail_sent_total` | `account`, `result` | mails sent by `email` actions, `result="ok"\|"error"` |
| `knx_actions_mail_received_total`, `knx_actions_mail_matched_total` | `account` | new messages in watched mailboxes; those that fired a `mail` rule |
| `knx_actions_mail_connection_errors_total` | `account`, `protocol` | connect, TLS, login and timeout errors, `protocol="smtp"\|"imap"` |
| `knx_actions_mail_connected` | `account`, `mailbox` | gauge, 1 while the IMAP connection works (only with `mail` triggers) |
| `knx_actions_warning_fetches_total` | `source`, `result` | warning fetches per source |
| `knx_actions_notifications_total` | `target`, `provider`, `result` | [push messages](#push-messages-and-acknowledgment) sent, `result="ok"\|"error"` |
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
| `knx_actions_history_writes_total` | `result` | values written to the [history](#history-recorded-values), `result="ok"\|"error"` |
| `knx_actions_history_errors_total` | `op` | history store failures, `op="open"\|"write"\|"read"\|"prune"` |
| `knx_actions_history_rows` | | gauge, rows in the history store (only with `history`) |
| `knx_actions_anomalies_total` | `rule` | anomalies detected by [anomaly](#anomalies-and-leaks) triggers (after their `for`) |
| `knx_actions_rule_locked_seconds` | `rule` | gauge, remaining cooldown |
| `knx_actions_update_available` | `current`, `latest` | gauge, 1 when a newer release exists ([update check](#security-and-updates)) |
| `knx_actions_start_time_seconds` | | gauge |

Alert ideas: `knx_actions_interface_connected == 0` for 5m, `increase(knx_actions_verify_total{result="failed"}[1h]) > 0`,
`increase(knx_actions_actions_total{result="error"}[15m]) > 0`, `increase(knx_actions_polls_total{result="error"}[30m]) > 3`.

Helm adds `prometheus.io/scrape` pod annotations by default (`metrics.podAnnotations`), and can create a
`ServiceMonitor` for the Prometheus Operator (`metrics.serviceMonitor.enabled: true`).

#### Dashboards (Grafana, Perses, Home Assistant)

[dashboards/](dashboards/) has the same dashboard for [Grafana](https://grafana.com) and [Perses](https://perses.dev),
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

Both JSON files are generated from one panel list, [dashboards/panels.ts](dashboards/panels.ts). Change that file and
run `bun run dashboards`. `bun test` fails when the JSON is out of date or a panel queries a metric the server doesn't expose.

**Home Assistant** reads `GET /status` instead of Prometheus: [dashboards/home-assistant/](dashboards/home-assistant/) has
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
| `STATE_PATH` | `./data/state.json` (image: `/data/state.json`) | where [variables](#house-mode-variables) are saved; empty: memory only |
| `HISTORY_PATH` | `history.db` next to `STATE_PATH` | the [history](#history-recorded-values) database; memory only when `STATE_PATH` is empty |
| `CONFIG_WATCH` | `true` | `false`: don't watch the config file ([reload](#config-reload) with `SIGHUP` only) |

## Deploy

Every push to `main` is tested and released automatically (GitHub Actions, [.github/workflows/ci.yml](.github/workflows/ci.yml)):

| Artifact | Where |
| --- | --- |
| Image (amd64 + arm64, e.g. Raspberry Pi 4/5) | `ghcr.io/kc1r74p/knx-actions`, tags `0.1.7`, `0.1`, `latest`, `sha-<commit>` |
| Helm chart | `oci://ghcr.io/kc1r74p/charts/knx-actions` (chart version = app version) |
| Git tag | `v0.1.7` |

Versions count up by themselves: the patch number increases with every release. For a new minor/major
version, set `"version"` in [package.json](package.json) (e.g. `0.2.0`); the next release starts there.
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
  an [`rss` rule](#news-feeds-rss-atom) on `https://github.com/kc1r74p/knx-actions/releases.atom`.

### Networking note

- **Presence** ([ARP](#presence-who-is-home)) and **Wake-on-LAN** need host networking too, or a
  [macvlan](#lan-requirement) network: they talk to the LAN directly, and presence must be in the phones' subnet.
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
  own bus and no coupling to the main one. Add it under `interfaces` and pick it with `interface:` in triggers,
  conditions and actions; telegram-triggered actions default to the interface the telegram came from, schedules
  and other triggers to the first one.
- **Don't** put an extra interface on the outdoor line just to get around its coupler: that interface (and its
  network) would be reachable from the garden. For outdoor devices, use the coupler's filter and, where the
  devices support it, KNX Data Secure ([KNX Secure](#knx-secure)).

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
interfaces:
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
- Config changes apply on save ([Config reload](#config-reload)); `interfaces`, `mqtt` and `http` need a restart.

## Maintenance

Meant to run without a maintainer:

- **Dependabot** ([.github/dependabot.yml](.github/dependabot.yml)) proposes updates weekly: npm packages of the
  server and the importer, the Docker base image (which also sets the Bun version CI uses) and GitHub Actions,
  with Conventional Commit messages (`chore(deps)`, `chore(cli)`, `build(deps)`, `ci(deps)`).
- **Auto-merge:** when CI is green (tests, typecheck, license check, helm lint, image build), the update is merged
  automatically. Exception: major updates of runtime dependencies (knxultimate, mqtt, suncalc) get a comment and
  wait for a human, because no test can replace a real KNX bus. Set `HOLD_RUNTIME_MAJORS: "false"` in
  [ci.yml](.github/workflows/ci.yml) to merge those too.
- **Release:** every merged change is released as a new patch version (image + Helm chart + git tag). A daily run
  re-tests `main` and releases anything not released yet, which covers merges that don't trigger workflows themselves.
- **Housekeeping:** after each release only the newest **5 releases** of the image and the chart are kept in GHCR
  (multi-arch aware, so kept images stay complete); older ones are deleted. Git tags are kept forever. Change `KEEP`
  in [ci.yml](.github/workflows/ci.yml); pin to a recent version or a series tag like `0.1`, not an old one.
- **License guard:** an update that pulls in a non-permissive license fails `bun run licenses`, so it isn't merged.
- **Vulnerability scans:** Trivy on every PR image and daily on the released image ([Security and updates](#security-and-updates)).
- **Claude review and agent** ([claude-code-review.yml](.github/workflows/claude-code-review.yml),
  [claude.yml](.github/workflows/claude.yml)): every PR from this repository gets a review from Claude (inline comments,
  or one summary comment). Dependabot and fork PRs are skipped. Mention `@claude` in an issue or PR comment to ask
  questions or have it make changes; only users with write access can trigger it. Needs the
  [Claude GitHub App](https://github.com/apps/claude) and the `CLAUDE_CODE_OAUTH_TOKEN` secret (`claude setup-token`).

Things that still need a person: held major updates, a failing CI run (Dependabot rebases and retries, but a real
break needs a fix), and renewing `AUTOMERGE_TOKEN` before it expires.

## License

MIT, see [LICENSE](LICENSE).

## Dev

```sh
bun test         # rule engine tests (no KNX needed)
bun run typecheck
bun run licenses # all production deps (server + cli/) must be permissively licensed (MIT-compatible)
bun run check    # validate config/config.yaml without starting
bun run config-keys   # after changing a config type in src/core/config.ts (the test fails until you do)
cd cli && bun test && bun run typecheck   # the .knxproj importer
```

Commits and PR titles follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/):
`<type>(<scope>): <subject>`, e.g. `feat(grid): add unstable state` or `fix(modbus): handle short responses`.
Types: `feat`, `fix`, `docs`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`. Breaking changes
(config fields, defaults, metrics, rule behavior) get a `!` (`feat(config)!: ...`) and a `BREAKING CHANGE:` footer
saying what to change. PRs are squash-merged, so the PR title becomes the commit on `main`. Scopes and
details: [CLAUDE.md](CLAUDE.md#commits-and-prs). Versions are still set by CI, not by
commit types.
