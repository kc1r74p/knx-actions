# Config

- [What can be used where](#what-can-be-used-where)
- [Without KNX](#without-knx)
- [YAML tips](#yaml-tips)
- [Group address names](#group-address-names)
- [Groups of group addresses](#groups-of-group-addresses)
- [Splitting the config into files](#splitting-the-config-into-files)
- [Placeholders](#placeholders)
- [Secrets from environment variables](#secrets-from-environment-variables)

A YAML file, `CONFIG_PATH` (default `./config/config.yaml`). The commented
[config/config.example.yaml](../config/config.example.yaml) shows every feature. (`.json` files still load.)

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

knxInterfaces:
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

## What can be used where

A rule is **`when`** (one trigger) → **`if`** (any number of conditions, all must hold) → **`then`** (actions).
What each piece can be used for:

| Source | `when` trigger | `if` condition | `then` action | Example |
| --- | :---: | :---: | :---: | --- |
| **KNX bus** ([bus state](conditions.md#conditions-on-bus-state), [aggregates](conditions.md#aggregates-several-gas), [verified writes](actions.md#verified-writes)) | `telegram`, `aggregate` | `state`, `aggregate`, `seen` | `write`, `read` | Button → garden light, only at night |
| [Times](triggers.md#times) | `schedule` | `between`, `days`, `months`, `date`, `seasons` | | Blinds up at sunrise, weekdays only |
| [Calendars and holidays](feeds.md#calendars-and-holidays) | `calendar` | `calendar`, `holiday`, `schoolHoliday` | | Bin goes out tomorrow → reminder at 19:00 |
| [House mode](conditions.md#house-mode-variables) | `variable` | `variable` | `set` | Mode "sleep" → all lights off, blinds down |
| [Sun position](triggers.md#sun-position-shading) | `sun` | `sun` | | Shade the south facade while the sun is on it |
| [Circadian light](triggers.md#circadian-light) | | | `{{circadian.*}}` in any action | Lights warm at night, cool white at noon |
| [Presence](monitors.md#presence-who-is-home) (ARP, [routers](monitors.md#presence-from-routers)) | | `home`, `away` | | Push alert on motion while nobody is home |
| [OwnTracks](monitors.md#owntracks-geofencing) (geofencing) | `zone` | `zone`, `distance` | | 10 km from home and approaching → heating on |
| [Grid monitor](monitors.md#grid-monitor-power-outages) | `grid` | `grid` | | Outage: emergency light on, NAS shut down |
| [UPS](monitors.md#ups-nut) | `ups` | `ups` | | On battery for a minute → heating rod off |
| [Power limit (§14a)](monitors.md#power-limit-14a) | `limit` | `limited` | | Grid operator limit → wallbox to minimum first |
| [Appliances](monitors.md#appliances-washer-dryer-dishwasher) (from power draw) | `appliance` | `appliance` | | Washer done → push, again in 30 minutes if not emptied |
| [Electricity prices](feeds.md#electricity-prices) | `price` | `price` | | Dishwasher in tonight's cheapest 3 hours |
| [Renewable share](feeds.md#renewable-share-green-hours) | `renewable` | `renewable` | | Charge the car in the greenest hours |
| [Weather and forecast](feeds.md#weather-and-forecast) | `weather` | `weather` | | Storm ahead → awnings up |
| [Official warnings](feeds.md#official-warnings) | `warning` | `warning` | | Thunderstorm warning → roof windows closed |
| [Earthquakes](feeds.md#earthquakes) | `earthquake` | | | Strong quake nearby → all lights on |
| [River levels](feeds.md#river-levels) | `water` | `water` | | Rhine above 7 m → basement pump on |
| [Stocks](feeds.md#stocks-and-indices) | `stock` | `stock` | | DAX down 3 % today → LED strip red |
| [Public transport](feeds.md#public-transport-departures) | `departure` | | | Train 5 minutes late → push, hallway LED orange |
| [News feeds](feeds.md#news-feeds-rss-atom) | `rss` | | | Grid operator posts an outage → push |
| [Aurora and the ISS](feeds.md#aurora-and-the-iss) | `space` | `space` | | Aurora possible → push and a green light |
| [Moon](feeds.md#aurora-and-the-iss) | `moon` | `moon` | | Bright moon → path lights dimmer |
| [Reachability](monitors.md#reachability-internet-servers) | `reachable` | `reachable`, `unreachable` | | Internet down → LED strip red |
| [Aircraft](feeds.md#aircraft-and-drones-ads-b) | `aircraft` | | | Drone approaching → landing pad lights on |
| [Watchdog](triggers.md#watchdogs-and-sequences) (KNX, MQTT) | `silent` | | | Weather station silent for 30 minutes → push |
| [Sequences](triggers.md#watchdogs-and-sequences) (KNX, MQTT) | `sequence` | | | Door, then hall motion → someone came in |
| [Button presses](triggers.md#watchdogs-and-sequences) | `presses` | | | Press 7 times → 7 minute egg timer |
| [Bus load](triggers.md#watchdogs-and-sequences) | `busload` | | | Telegram storm (rule loop) → push |
| [MQTT](integrations.md#mqtt) | `mqtt` | `seen` | `mqtt` | Zigbee button → KNX hallway light |
| [HTTP](devices.md#polling-http-apis) ([webhooks](notifications.md#webhooks)) | `http` (poll) | | `webhook` | Wallbox done → push to your phone |
| [Incoming webhooks](notifications.md#incoming-webhooks) | `webhook` | | | Phone shortcut "Leaving" → house mode away |
| [Push messages](notifications.md#push-messages-and-acknowledgment) (ntfy, Pushover, Telegram, Gotify) | `notify` | | `notify`, `ack` | Water leak → phone; no ack in 5 minutes → partner, then all lights flash |
| [Entities](integrations.md#entities-home-assistant-discovery) (lights, covers, sensors, scenes → Home Assistant, Alexa, Google, Apple) | | | | Kitchen light: "Alexa, turn on the kitchen light" |
| [Speech](speech.md#speech-text-to-speech) (text to speech and sounds: Sonos, MQTT, HTTP speakers) | | | `say`, `sound` | Washing machine done → the kitchen speaker says so |
| [ONVIF events](devices.md#onvif-events) (cameras, NVRs, intercoms) | `onvif` | | | Person at the front door → hall light on |
| [OCPP wallboxes](energy-devices.md#ocpp-wallboxes) (central system) | `ocpp` | `ocpp` | `ocpp` | Car full → push; current limit from the PV surplus |
| [Email](notifications.md#email-smtp-imap) (SMTP, IMAP) | `mail` | | `email` | Alarm system mail → KNX alarm; water alarm → email |
| [Phone calls](notifications.md#phone-calls-fritzbox-call-monitor) (FRITZ!Box) | `call` | | | Phone rings → lights flash, music quieter |
| [Modbus TCP](energy-devices.md#modbus-tcp) | `modbus` (poll) | | `modbus` | PV surplus → heating rod on |
| [WLED](devices.md#wled) | | | `wled` | Doorbell → LED strip blinks red |
| [Philips Hue](devices.md#philips-hue) | | | `hue` | KNX scene → Hue scene Relax |
| [Wake-on-LAN](devices.md#wake-on-lan) | | | `wol` | Cinema scene → wake the media PC |
| [TCP and UDP](devices.md#tcp-and-udp) | | | `tcp`, `udp` | Cinema scene → receiver on, input DVD |
| [Smart meter P1](energy-devices.md#smart-meter-p1-dsmr) (DSMR) | `p1` (poll) | | | Drawing more than 5 kW for 2 minutes → push |
| Flow | | | `log`, [`delay`](actions.md#delays-and-run-mode), [`repeat`](actions.md#repeat-blink), [`rule`](actions.md#pause-and-resume-rules) | Staircase light off after 3 minutes |

[`verify`](actions.md#verified-writes) checks a KNX actuator's status object after a `write` (retry, `onFail` actions). Other actions
aren't verified: check their result yourself, e.g. with a trigger on the device's MQTT state topic.

Conditions combine with [`if.any` and `if.not`](conditions.md#combining-conditions-any-not) (or, not). Something that's only
a trigger (an MQTT topic, a Modbus register, an aircraft) can still gate a rule: let it `set` a
[variable](conditions.md#house-mode-variables) and check that with `if.variable`. Value triggers also take `for`, `increase`
and `rise`/`drop` ([counters, durations, rates](triggers.md#energy-counters-and-durations)).

## Without KNX

`knxInterfaces` is optional. Leave it out (or empty) and knx-actions runs as a small rule engine for everything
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
actions, `if.state`, `since`, and `ga` grid checks. Adding KNX later is one `knxInterfaces` entry plus a restart.

## YAML tips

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
| `circadian` | Optional: `minKelvin` (`2200`), `maxKelvin` (`5500`), `minBrightness` (`20` %), `maxBrightness` (`100` %), `sleep` (`[from, to]` or `{ from, to, kelvin?, brightness? }`, [times](triggers.md#times)). Needs `location`. See [Circadian light](triggers.md#circadian-light). |
| `knxInterfaces[]` | Optional ([without KNX](#without-knx)). `name`, `host` (IP or hostname), `port` (3671), `protocol`: `TunnelUDP` \| `TunnelTCP` \| `Multicast` (+ `physAddr` for Multicast), `localAddress` (source IP, optional), `secure` ([KNX Secure](integrations.md#knx-secure)). See [Proxies](operations.md#proxies-port-forwards-and-tunnels). |
| `include` | list of files or patterns (`rules/*.yaml`) whose `rules`, `groupAddresses`, `groups`, `entities`, `variables` and `appliances` are added. See [Splitting the config](#splitting-the-config-into-files). |
| `groups` | name → list of group addresses or `groupAddresses` names; used as `group: name` in `write`, `read`, `telegram` triggers, `aggregate` and `if.state`. See [Groups](#groups-of-group-addresses). |
| `groupAddresses` | GA → `dpt` (+ `name`, which rules can use instead of the address: [Group address names](#group-address-names)). Needed to decode values and for writes. The DPT can't be read from the bus; take it from your ETS export ([importer](../README.md#start-from-your-ets-project)). Without a DPT, rules see the raw hex. |
| `dryRun` | `true`: actions that change something are logged, not run. See [Dry run](operations.md#dry-run-and-trace). |
| `listen` | `{ token, keep? }`: recent bus telegrams with names and values at `GET /telegrams` and `bun run listen` for commissioning; off without it. See [Listen mode](operations.md#listen-mode). |
| `mcp` | `{ token }`: serves read-only tools for AI assistants at `POST /mcp`; off without it. See [AI assistants (MCP)](operations.md#ai-assistants-mcp). |
| `when` telegram | `interface`, `ga` (or `gas`: a list, any of them; or `group`: a [group](#groups-of-group-addresses)), `event` (`write` default, `response`, `read`, or an array), `from` (the value before: fire on a [change](triggers.md#changes-from-a-value-from) only), `value` (exact), `above` / `below` (numeric), `increase` / `since` / `for` / `rise` / `drop` + `within` ([energy counters and durations](triggers.md#energy-counters-and-durations)) |
| `when` schedule | `at`: a [time](triggers.md#times), daily, or `every`: `15m`, `2h` (counted from midnight), in `timezone` |
| `when` mqtt | `topic` (filter, `+`/`#` allowed), `from` ([change](triggers.md#changes-from-a-value-from)), `value` / `above` / `below`, `path` (match one field of a JSON payload, e.g. `action` or `state.temperature`). Payload is JSON-parsed when possible (`true`, `21.5`, `{...}`), else a string. `increase` / `since` / `for` as for telegrams. |
| `when` http | `url`, `every` (e.g. `30s`, `10m`), `method` (`GET`), `headers`, `body`, `timeout` (`10s`), `path`, `value` / `above` / `below`, `increase` / `since` / `for`. Polls the URL; see [Polling HTTP APIs](devices.md#polling-http-apis). |
| `when` snmp | `host` (`host:port`, default 161), `oid` (numeric), `every`, `community` (`public`), `version` (`"2c"`, or `"1"`), `timeout`, `scale`, `value` / `above` / `below`, `increase` / `since` / `for`. Polls one SNMP value; see [SNMP](devices.md#snmp). |
| `when` p1 | `host` (`host:port`, default 23), `field` (a name like `power`, or an OBIS code), `every`, `timeout` (`15s`), `scale`, `value` / `above` / `below`, `increase` / `since` / `for`. Reads one value of a smart meter's P1 telegram; see [Smart meter P1](energy-devices.md#smart-meter-p1-dsmr). |
| `when` modbus | `host`, `register` or `sunspec` ([SunSpec](energy-devices.md#sunspec-pv-inverters-and-meters)), `every`, `unit`, `kind`, `format`, `wordOrder`, `scale`, `timeout`, `value` / `above` / `below`, `increase` / `since` / `for`. Polls a register; see [Modbus TCP](energy-devices.md#modbus-tcp). |
| `when` sun | `azimuth: [from, to]`, `elevation: {above?, below?}`, `event`: `enter` (default) \| `leave`. See [Sun position](triggers.md#sun-position-shading). |
| `when` grid | `event`: `down` \| `unstable` \| `up`, `from` (up only: `down` \| `unstable`), `for` (only after the state lasted that long; staged reconnect). See [Grid monitor](monitors.md#grid-monitor-power-outages). |
| `when` price | `cheapest` / `expensive` (a duration, `15m`-`24h`) + `within` (`[time, time]`, default the whole day), or `below` / `above` (per kWh); `event`: `start` (default) \| `end`. See [Electricity prices](feeds.md#electricity-prices). |
| `when` renewable | `greenest` (a duration) + `within`, or `above` / `below` (%); `event`: `start` \| `end`. See [Renewable share](feeds.md#renewable-share-green-hours). |
| `when` weather | `field` (e.g. `gusts`, `nextHour.rainChance`, `today.pv`), `value` / `above` / `below`, `for`. See [Weather and forecast](feeds.md#weather-and-forecast). |
| `when` warning | `severity` (minimum, `moderate`), `match` (text), `source`, `event`: `start` (default) \| `end`. See [Official warnings](feeds.md#official-warnings). |
| `when` earthquake | `magnitude` (minimum), `within` (`300km`). See [Earthquakes](feeds.md#earthquakes). |
| `when` space | `field` (`kp`, `iss.visible`, ...), `value` / `above` / `below`, `for`. See [Aurora and the ISS](feeds.md#aurora-and-the-iss). |
| `when` reachable | `monitor` (a name from `monitors`), `event`: `down` \| `up`. See [Reachability](monitors.md#reachability-internet-servers). |
| `when` limit | `event`: `start` (default) | `end` | `change`. See [Power limit](monitors.md#power-limit-14a). |
| `when` maintenance | `item` (a name from `maintenance`; left out: any item). Fires when an item becomes due, and again every `remind`. Placeholders `{{item}}`, `{{name}}`, `{{runtime}}`, `{{cycles}}`, `{{reason}}`, `{{overdue}}`. See [Maintenance counters](monitors.md#maintenance-counters). |
| `when` appliance | `appliance` (a name from `appliances`), `event`: `done` (default) \| `start` \| `reset`. See [Appliances](monitors.md#appliances-washer-dryer-dishwasher). |
| `when` ocpp | `charger` (a name from `ocpp.chargers`), `event`: `connected` \| `disconnected` \| `status` \| `start` \| `stop` \| `meter`, `connector`, `status` / `from` (status), `idTag` (start/stop), `field` + `value` / `above` / `below` / `for` (meter). See [OCPP wallboxes](energy-devices.md#ocpp-wallboxes). |
| `when` variable | `name`, `from` (optional, the value before), `value` (optional). See [House mode](conditions.md#house-mode-variables). |
| `when` water | `gauge`, `field` (`level` cm, default, or `trend`), `value` / `above` / `below`, `for`. See [River levels](feeds.md#river-levels). |
| `when` webhook | `hook` (a name from `webhooks`), `path` (body field, optional) or `query` (URL parameter, optional), `value` / `above` / `below` (optional: without them every call fires). See [Incoming webhooks](notifications.md#incoming-webhooks). |
| `when` onvif | `camera` (a name from `onvif`), `detect` (`motion`, `person`, `vehicle`, `animal`, `face`, `package`, `visitor`, `line`, `intrusion`, `tamper`, `input`, `any`; default any), `topic` (text in the topic, optional), `source` (a source value such as an NVR channel's token, optional), `event` (`start`, default, or `end`). See [ONVIF events](devices.md#onvif-events). |
| `when` notify | `rule` (the rule whose `notify` alert it is, optional: any), `event`: `ack` (default) \| `escalate` \| `timeout`. See [Push messages](notifications.md#push-messages-and-acknowledgment). |
| `when` mail | `account` (a name from `mail`; needed with several imap accounts), `mailbox` (`INBOX`), `from` / `subject` / `body` (text, case-insensitive, or a `/regex/`; optional), `markSeen` (`false`), `moveTo` (a folder, optional). See [Email](notifications.md#email-smtp-imap). |
| `when` zone | `zone` + `event` (`enter`, default, or `leave`), or `distance` (`{ below?, above? }`, m from home, fires on entering the range); `person` (optional, default anyone). Needs `presence.owntracks`. See [OwnTracks](monitors.md#owntracks-geofencing). |
| `when` network | `router` (a name from `presence.routers`, default any), `ignore` (MACs or their first bytes). Fires when a device that is in nobody's `presence.people` shows up on a router (`event: new`). See [New devices](monitors.md#new-devices-on-the-network). |
| `when` call | `event` (`ring`, default, `call`, `connect`, `disconnect`), `from` / `to` (number or list, quoted; `"0171*"` prefix, `anonymous`), `answered` (`true` / `false`, disconnect only: `false` = missed call). Needs `callMonitor`. See [Phone calls](notifications.md#phone-calls-fritzbox-call-monitor). |
| `when` rss | `feed` (a name from `rss`), `match` (text in title or summary, optional). See [News feeds](feeds.md#news-feeds-rss-atom). |
| `when` departure | `stop` (a name from `departures.stops`), `field` (`delay` minutes, default, `cancelled`, `in`), `value` / `above` / `below` + `for` (optional). See [Departures](feeds.md#public-transport-departures). |
| `when` stock | `symbol` (a name from `stocks`), `field` (`price`, default, or `change` in % against the previous close), `value` / `above` / `below` + `for`, or `rise` / `drop` (number or `"3%"`) + `within`. See [Stocks](feeds.md#stocks-and-indices). |
| `when` ups | `ups`, `field` (`onBattery`, `battery.charge`, ...), `value` / `above` / `below`, `for`. See [UPS](monitors.md#ups-nut). |
| `when` calendar | `calendar`, `match`, `event`: `start` (default) | `end`, `offset` (`"-12h"`). See [Calendars](feeds.md#calendars-and-holidays). |
| `when` moon | `phase`: `new` | `first-quarter` | `full` | `last-quarter`. See [the moon](feeds.md#aurora-and-the-iss). |
| `when` presses | `ga` (+ `interface`), `value` (count only these), `gap` (`1s`, 200ms-10s): fires once the address is quiet for `gap`, with `{{count}}`. See [presses](triggers.md#watchdogs-and-sequences). |
| `when` busload | `above` (telegrams per second), `interface`, `window` (`10s`, 1s-60s), `event`: `start` (default) | `end`. See [Watchdogs and sequences](triggers.md#watchdogs-and-sequences). |
| `when` sequence | `steps` (each: `ga` + `interface`/`event`, or `topic` + `path`; `value` / `above` / `below`), `within` (`100ms`-`1h`, from the first step). See [Watchdogs and sequences](triggers.md#watchdogs-and-sequences). |
| `when` derived | `derived` (a name from `derived`), `every` (at least `1s`), `value` / `above` / `below`, `for`. A computed value fires like a polled one; see [Derived values](conditions.md#derived-values-virtual-sensors). |
| `when` aggregate | `gas` (2+), `interface`, `fn`: `min` | `max` | `avg` | `sum` | `count` (+ `match`), `value` / `above` / `below`, `for`. See [Aggregates](conditions.md#aggregates-several-gas). |
| `when` silent | `ga` (+ `interface`) or `topic`, `after` (at least `1m`), `event`: `silent` (default) | `back`. See [Watchdogs](triggers.md#watchdogs-and-sequences). |
| `when` anomaly | A recorded source (`ga`, `weather`, `space`, `ups` + `field`, `water`, `stock`, `poll`), `direction` (`above`, default, \| `below` \| `both`), `sigma` (default 3) and/or `factor`, `min` (smallest deviation), `window` (`15m`), `learn` (`14d`), `samples` (days before it arms, 7), `weekend` (learn weekends apart), `for`, `event`: `start` (default) \| `end`, `immediate` (fire at once if already unusual at start/reload). Needs `history`. See [Anomalies and leaks](conditions.md#anomalies-and-leaks). |
| `when` aircraft | `within` (`100m`, `2km`), `hex` or `callsign` (optional), `below` (altitude, optional), `event`: `enter` (default) \| `leave`. See [Aircraft](feeds.md#aircraft-and-drones-ads-b). |
| `if` | `between: [time, time]` (wraps midnight, e.g. `[sunset, sunrise]`), `days: [mon, ...]`, `months: [nov..mar]`, `date: ["12-01", "01-06"]`, `seasons: [winter]` ([dates](triggers.md#times)), `state: [{ga \| group (+ match: all \| any), value? \| above? \| below?, interface?}]` ([bus state](conditions.md#conditions-on-bus-state)), `home: [person, ...]` (any of them home), `away: [person, ...]` (all of them away) ([presence](monitors.md#presence-who-is-home)), `zone: {person: zone \| [zone, ...]}`, `distance: {person: {above?, below?}}` (m from home) ([OwnTracks](monitors.md#owntracks-geofencing)), `ocpp: {charger: status | [statuses]}` ([OCPP](energy-devices.md#ocpp-wallboxes)), `grid: up \| unstable \| down` ([grid monitor](monitors.md#grid-monitor-power-outages)), `price: {below?, above?, cheapest? \| expensive? (+ of?)}` ([prices](feeds.md#electricity-prices)), `tariff: name \| [names]` ([tariff windows](feeds.md#fixed-tariff-windows)), `derived: [{name, value? \| above? \| below?}]` ([derived values](conditions.md#derived-values-virtual-sensors)), `compare: [{expr, inputs, round?, value? \| above? \| below?}]` ([compare two values](conditions.md#compare-two-values)), `climate: [{temperature, humidity, field?, surface?, value? \| above? \| below?}]` ([room climate](conditions.md#room-climate-dew-point-mold-airing)), `weather: [{field, value? \| above? \| below?}]` ([weather](feeds.md#weather-and-forecast)), `reachable` / `unreachable: [monitor, ...]` ([reachability](monitors.md#reachability-internet-servers)), `sun: {azimuth?, elevation?}` ([sun](triggers.md#sun-position-shading)), `renewable: {above?, below?}` ([renewables](feeds.md#renewable-share-green-hours)), `warning: {severity?, match?, source?}` ([warnings](feeds.md#official-warnings)), `space: [{field, ...}]` ([space](feeds.md#aurora-and-the-iss)), `moon: {illumination?: {above?, below?}, waxing?}` ([moon](feeds.md#aurora-and-the-iss)), `ups: [{ups, field, value? | above? | below?}]` ([UPS](monitors.md#ups-nut)), `water: [{gauge, field?, value? | above? | below?}]` ([river levels](feeds.md#river-levels)), `stock: [{symbol, field?, value? | above? | below?}]` ([stocks](feeds.md#stocks-and-indices)), `calendar: {calendar, match?}`, `holiday` / `schoolHoliday: true | false` ([calendars](feeds.md#calendars-and-holidays)), `limited: true | false` ([power limit](monitors.md#power-limit-14a)), `appliance: {name: idle | running | done | [states]}` ([appliances](monitors.md#appliances-washer-dryer-dishwasher)), `variable: {name: value | {above?, below?}}` ([house mode](conditions.md#house-mode-variables)), `aggregate: [{gas, fn, match?, value? | above? | below?}]` ([aggregates](conditions.md#aggregates-several-gas)), `seen: [{ga | topic, value?, within}]`, `fired: {rule, within}` ([recent events](conditions.md#recent-events-fired-seen)), `history: [{ga | weather | space | ups | water | stock | poll, field?, window?, stat?, ago?, change?, above? | below?}]` ([history](conditions.md#history-recorded-values)), `anomaly: [{source, direction?, sigma?, factor?, min?, window?, learn?, samples?, weekend?}]` ([anomalies](conditions.md#anomalies-and-leaks)), `any: [block, ...]` / `not: block` ([combining](conditions.md#combining-conditions-any-not)). All must hold. |
| `then[]` | `write {ga \| group, value, dpt?, interface?, verify?}` (a `group` is one write per member), `read {ga \| group, interface?}`, `fade {ga, to, over, from? \| state?, every?, dpt?, interface?}` ([a ramp](actions.md#fade-dimming-ramps)), `say {speaker, text, volume?, voice?}` and `sound {speaker, sound \| file \| url, volume?}` ([speech](speech.md#speech-text-to-speech)), `log {message}`, `tcp {host, send \| hex, expect?, timeout?}` and `udp {host, send \| hex, timeout?}` ([bytes to a device](devices.md#tcp-and-udp)), `webhook {url, method?, headers?, body?, timeout?}`, `mqtt {topic, payload?, retain?, qos?}`, `wled {host, timeout?, on?, brightness?, preset?, color?, cct?, effect?, segment?, transition?, state?}` ([WLED](devices.md#wled)), `hue {bridge, key, light? | room? | zone? | scene?, on?, brightness?, color?, kelvin?, transition?, state?, timeout?}` ([Hue](devices.md#philips-hue)), `delay {for}` ([Delays](actions.md#delays-and-run-mode)), `repeat {times, every?, then}` ([Repeat](actions.md#repeat-blink)), `call {script, with?}` ([Scripts](actions.md#scripts-named-lists-of-actions)), `escalate {steps: [{after, then}], while?}` ([Escalation ladder](actions.md#escalation-ladder)), `modbus {host, register | sunspec, value, unit?, kind?, format?, wordOrder?, scale?, timeout?, verify?}` ([Modbus](energy-devices.md#modbus-tcp)), `wol {mac, address?, port?}` ([Wake-on-LAN](devices.md#wake-on-lan)), `set {variable, value}` ([house mode](conditions.md#house-mode-variables)), `rule {rule, enabled}` ([pause a rule](actions.md#pause-and-resume-rules)), `email {to, subject, body?, account?, attach?}` ([email](notifications.md#email-smtp-imap)), `notify {to, message, title?, priority?, click?, tags?, attach?, ack?}`, `ack {rule}`, `serviced {item}` ([maintenance](monitors.md#maintenance-counters)) ([push messages](notifications.md#push-messages-and-acknowledgment)), `ocpp {charger, command, connector?, idTag?, limit? | gridPower?, unit?, phases?, profile?, ...}` ([OCPP wallboxes](energy-devices.md#ocpp-wallboxes)) |
| `maxFires` | `{ count, per, notify? }`: a circuit breaker. More than `count` runs within `per` pauses the rule (like the `rule` action), says so in the trace, the log and `/status`, and pushes to the `notify` target(s). See [Rule safety](operations.md#rule-safety-circuit-breaker-and-persisted-state). |
| `cooldown` | Lock time after the rule fired: `90s`, `30m`, `2h`, `1h30m`, `1d`. Triggers during the lock are skipped (logged). |
| `mode` | `restart` (default) or `parallel`: what happens when the rule fires while an earlier run is still busy, e.g. in a `delay` ([Delays](actions.md#delays-and-run-mode)). |
| `ups` | name → `host` (NUT server, `host:port`, default port 3493), `ups` (NUT name, `ups`), `every` (`5s`). See [UPS](monitors.md#ups-nut). |
| `powerLimit` | `ga` (+ `interface`) or `mqtt` (`topic`, `path`, `limitPath`), `invert`, `limit` (`4200` W), `timeout`, `failsafe`. See [Power limit](monitors.md#power-limit-14a). |
| `maintenance` | name → `ga` (+ `interface`, `above`), `runtime` (`500h`) and/or `cycles` (`200`), `remind` (`7d`), `name`: counters of running time and starts that say when something is due for service. See [Maintenance counters](monitors.md#maintenance-counters). |
| `appliances` | name → one source: `ga` (+ `interface`), `mqtt` (`topic`, `path`), `modbus {…}` or `http` (`url`, `path`, `headers`, `timeout`) + `every` (`10s`); `start` (W), `startAfter` (`1m`), `finish` (W, default `start`), `finishAfter` (`5m`), `standby` (W), `reset` (`ga` + `interface`/`value`, `after`). See [Appliances](monitors.md#appliances-washer-dryer-dishwasher). |
| `tariffs` | name → window or list of windows `{ between?, days?, months? }`: fixed time slots for `if.tariff` (peak, off-peak, night). See [Fixed tariff windows](feeds.md#fixed-tariff-windows). |
| `scripts` | name → a list of actions, or `{ params, then }`; used by the `call` action and inlined when the config loads. See [Scripts](actions.md#scripts-named-lists-of-actions). |
| `derived` | name → `{ expr, inputs, round? }`: values computed from group addresses, weather fields, variables and other derived values. See [Derived values](conditions.md#derived-values-virtual-sensors). |
| `snapshots` | name → `{ url, headers?, timeout? }`: camera pictures for `attach` on `notify` and `email`. See [Camera snapshots](notifications.md#camera-snapshots). |
| `persist` | `{ paused?, maxAge? }`: keep cooldowns, when rules last ran and the `maxFires` counts across restarts. See [Rule safety](operations.md#rule-safety-circuit-breaker-and-persisted-state). |
| `variables` | name → `values`, `default`. Saved to `STATE_PATH`. See [House mode](conditions.md#house-mode-variables). |
| `history` | `record` (list of `{ ga }` (address or name), `{ weather }`, `{ space }`, `{ ups, field }`, `{ water, field? }`, `{ stock, field? }`, `{ poll: <rule> }`), `retention` (`30d`), `raw` (keep every value this long, then averages; default: `retention`), `bucket` (`5m`), `token` (protects `GET /history`). Saved next to `STATE_PATH`. See [History](conditions.md#history-recorded-values). |
| `water` | `gauges` (name → `source`: `pegelonline` | `ea` | `usgs`, `station`), `every` (`15m`). See [River levels](feeds.md#river-levels). |
| `updates` | `check` (`true`), `every` (`24h`, at least `1h`): daily check for a newer release. See [Security and updates](operations.md#security-and-updates). |
| `webhooks` | name → `{ token, get? }` (token: at least 16 characters; `get: true` also accepts GET): `POST /hooks/<name>` fires its `webhook` rules. See [Incoming webhooks](notifications.md#incoming-webhooks). |
| `notify` | `targets` (name → `quiet: { from, to, allow?, drop? }` ([quiet hours](notifications.md#push-messages-and-acknowledgment)) and one of `ntfy {topic, url?, token?, priority?, tags?, click?, actions?}`, `pushover {token, user, device?, sound?, retry?, expire?}`, `telegram {token, chat}`, `gotify {url, token, priority?}`), `ackUrl` (public base URL of this server, for ack links), `timeout` (`10s` per send). See [Push messages](notifications.md#push-messages-and-acknowledgment). |
| `entities` | id → `{ type: light \| switch \| cover \| sensor \| binary_sensor \| scene, name, area?, interface?, ... }` with `command`, `state`, `brightness`, `colorTemp`, `move`, `stop`, `position`, `invert`, `unit`, `class`, `precision`, `value`, and for `climate` `setpoint`, `temperature`, `enable`, `preset`, `active`, `kind`, `min`, `max`, `step`, as the type needs. Needs `mqtt.discovery` (`{}`, or `{ prefix: homeassistant, base: knx-actions, node: knx-actions, name: KNX house }`; a change needs a restart). See [Entities](integrations.md#entities-home-assistant-discovery). |
| `speech` | `speakers` (name → `{ type: sonos, host, volume?, resume? }` \| `{ type: mqtt, topic, payload?, retain? }` \| `{ type: http, url, method?, headers?, body?, timeout? }`), `engine` (`{ type: piper (default) \| openai, url, voice?, speaker?, speed?, model?, format?, apiKey?, timeout? }`), `baseUrl` (this server as the speakers reach it). `baseUrl` is needed by sonos speakers, `engine` by `say` on them. The `sound` action plays built-in sounds, files and URLs on sonos speakers. See [Speech](speech.md#speech-text-to-speech). |
| `mail` | name → `user`, `password`, `from`, `ca?`, `smtp` and/or `imap` (`host`, `port`, `tls`: `implicit` \| `starttls` \| `none`, `user?`, `password?`, `ca?`, `timeout` (`30s`); imap also `idle` (`true`), `every` (`1m`)): accounts for `email` actions and `mail` triggers. See [Email](notifications.md#email-smtp-imap). |
| `rss` | name → `{ url, every }` (`15m`, at least `5m`): RSS 2.0 or Atom. See [News feeds](feeds.md#news-feeds-rss-atom). |
| `ocpp` | `port` (`9000`, restart), `heartbeat` (`5m`), `timeout` (`15s`), `idTags` (accepted cards; default all), `chargers` (name → `{ id?, password?, idTag? }`). See [OCPP wallboxes](energy-devices.md#ocpp-wallboxes). |
| `onvif` | name → `{ host, port?, user?, password?, path? }` (port `80`, path `/onvif/device_service`): ONVIF devices whose events `onvif` triggers use. See [ONVIF events](devices.md#onvif-events). |
| `departures` | `provider` (`motis`, default, or `hafas`), `url` (default Transitous; required for hafas), `every` (`2m`, at least `1m`), `stops` (name → `{ stop, line?, direction?, walk? }`). See [Departures](feeds.md#public-transport-departures). |
| `stocks` | `symbols` (name → Yahoo Finance symbol: `AAPL`, `SAP.DE`, `"^GDAXI"`, `EURUSD=X`, `BTC-EUR`), `every` (`5m`, at least `1m`). See [Stocks](feeds.md#stocks-and-indices). |
| `calendars` | name → `url` (ICS, `https://` / `webcal://`), `headers`, `every` (`15m`). See [Calendars](feeds.md#calendars-and-holidays). |
| `holidays` | `country`, `region`, `school`, `every` (`1d`). See [Calendars and holidays](feeds.md#calendars-and-holidays). |
| `presence` | `people` (name → list of device MACs), `every` (`15s`, ARP probe interval, min `5s`), `awayAfter` (`10m`, at least twice `every` and twice each router's `every`), `arp` (default `true` without routers, `false` with), `routers` (name → `{ type, host, user?, password?, apiKey?, apiSecret?, site?, every?, keepFor?, onFail? }`, see [Presence from routers](monitors.md#presence-from-routers)), `owntracks` (`users` (user or user/device → person), `topic` (`owntracks`), `http` (user → password, enables `POST /owntracks`), `zones` (name → `{ latitude?, longitude?, radius? }`, `home` defaults to `location`, radius `100`), `maxAccuracy` (`200` m), `keepFor` (`1d`), `distance` (`false`), `coordinates` (`false`); see [OwnTracks](monitors.md#owntracks-geofencing); a person may have `[]` MACs then). See [Presence](monitors.md#presence-who-is-home). |
| `callMonitor` | `host` (the FRITZ!Box), `port` (`1012`). See [Phone calls](notifications.md#phone-calls-fritzbox-call-monitor). |
| `grid` | `checks` (each: `modbus {…}` or `ga` (+ `interface`, `maxAge`), plus `measure: voltage \| frequency` or `value` / `above` / `below`, `name`), `region` (`eu`, `uk`, `au`, `na`, `nz`, `cn`, `in`, `kr`, `jp-east`, `jp-west`), `limits` (`voltage`, `frequency`, `outage`), `every` (`2s`), `downAfter` (`5s`), `unstableAfter` (`10s`), `upAfter` (`1m`), `unreachable` (`down` \| `ignore`). See [Grid monitor](monitors.md#grid-monitor-power-outages). |
| `prices` | `source` (`energy-charts` \| `awattar` \| `tibber` \| `nordpool` \| `octopus`), `zone`, `token` (Tibber), `currency` (Nord Pool), `product` (Octopus), `every` (`1h`). See [Electricity prices](feeds.md#electricity-prices). |
| `renewables` | `country` (`de`), `every` (`15m`). See [Renewable share](feeds.md#renewable-share-green-hours). |
| `weather` | `every` (`15m`), `pv` (`kwp`, `factor` `0.8`), `air` (`true`: air quality + pollen), `url`. Needs `location`. See [Weather and forecast](feeds.md#weather-and-forecast). |
| `warnings` | `sources` (`dwd`, `nina` + `region`, `meteoalarm` + `country` + `area`, `nws`), `every` (`5m`). See [Official warnings](feeds.md#official-warnings). |
| `earthquakes` | `every` (`1m`). Needs `location`. See [Earthquakes](feeds.md#earthquakes). |
| `space` | `every` (`1m`). Needs `location`. See [Aurora and the ISS](feeds.md#aurora-and-the-iss). |
| `monitors` | name → `targets` (`host:port` or `http(s)://` URLs), `every` (`30s`), `timeout` (`5s`), `downAfter` (`1m`), `upAfter` (`30s`). See [Reachability](monitors.md#reachability-internet-servers). |
| `aircraft` | `url` (readsb/tar1090 `aircraft.json`, adsb.lol, OpenSky), `every` (`2s`), `lostAfter` (`30s`), `center` (default `location`). See [Aircraft](feeds.md#aircraft-and-drones-ads-b). |
| `vars` | Anything; ignored by the server. A home for YAML anchors (see above). |

Actions default to the interface the telegram came from (MQTT and schedules: the first interface).

## Group address names

Anywhere a rule takes a group address you can write the **name** from `groupAddresses` instead of the number. Rules then read like what they do,
and renumbering a group address in ETS means changing one line:

```yaml
groupAddresses:
  1/1/1: { name: Hallway button, dpt: "1.001" }
  1/1/2: { name: Garden light, dpt: "1.001" }
  1/1/12: { name: Garden light status, dpt: "1.001" }

rules:
  - name: Hallway button switches the garden light at night
    when: { type: telegram, ga: Hallway button, value: true }
    if: { between: [sunset, sunrise] }
    then:
      - { action: write, ga: Garden light, value: true, verify: { ga: Garden light status } }
```

- It works wherever a group address is expected: `ga` in triggers, conditions and actions (also `verify.ga`, `since.ga`, sequence steps), the `gas` list of
  `aggregate`, `appliances`, `grid.checks`, `powerLimit`, `history.record`, and the fields of an [entity](integrations.md#entities-home-assistant-discovery) (`command`, `state`, ...).
  Free-form values are never touched: the body of a `webhook` or the payload of an `mqtt` action stay as written.
- A name matches the whole `name` of one entry, ignoring case and extra spaces. The addresses and the names can be mixed.
- An unknown name is an error that suggests the closest one (`did you mean "Garden light"?`). A name that two entries share is an error too: use the address there.
- Names are looked up once, when the config loads: the engine, the trace and `/status` all show the address. The importer writes the ETS names into `groupAddresses` for you.

## Groups of group addresses

`groups` gives a name to a list of group addresses (or of `groupAddresses` names), so a rule that touches "all lights" says so once:

```yaml
groups:
  all-lights: [Kitchen light, Living room light, 1/5/1]       # names or addresses
  rooms: [Living room temperature, Bedroom temperature, Hall temperature]

rules:
  - name: Everything off at 23:30
    when: { type: schedule, at: "23:30" }
    then:
      - { action: write, group: all-lights, value: false }     # one write per member, in order

  - name: A light was switched on - note it
    when: { type: telegram, group: all-lights, value: true }   # a telegram of any member
    then:
      - { action: log, message: "{{ga}} is on" }

  - name: Goodnight only when every light is off
    when: { type: telegram, ga: Bedtime button, value: true }
    if: { state: [{ group: all-lights, value: false }] }       # every member; match: any = at least one
    then:
      - { action: log, message: "all lights are off" }
```

| Where | `group` means |
| --- | --- |
| `write` / `read` action | one action per member, in the order of the group. `verify` can't be used (a status address belongs to one address): write the members one by one when you need it |
| `telegram` trigger | any member sends a telegram: one rule, one cooldown. Same as `gas: [a, b, c]`. Not with `ga`, `for`, `increase`, `since`, `rise` or `drop` (they follow one address) |
| `aggregate` (trigger and `if.aggregate`) | the `gas` list |
| `if.state` entry | every member has that state (`match: all`, the default), or at least one (`match: any`). `match: any` becomes an `if.any` block, so it can't sit next to another `any` in the same `if` |

The groups are expanded when the config loads: the engine, the trace and `/status` see single addresses and plain actions. A group must list at least one address, no address twice, and every
member must be in `groupAddresses` where the use needs a DPT (a write, a state check).

## Splitting the config into files

A big config is easier to keep when the rules of a room, or the group addresses of the ETS project, have their own files:

```yaml
# config/config.yaml
knxInterfaces: [{ name: house, host: 192.168.1.10 }]
mqtt: { url: mqtt://broker:1883 }
include:
  - addresses.yaml          # groupAddresses and groups, e.g. the importer's output
  - rules/*.yaml            # one file per room, in file name order

# config/rules/10-hallway.yaml
rules:
  - name: Hallway button switches the garden light at night
    when: { type: telegram, ga: Hallway button, value: true }
    then: [{ action: write, ga: Garden light, value: true }]
```

- Paths are relative to the main file; a pattern (`rules/*.yaml`) takes its files in name order (`10-hallway.yaml` before `20-living-room.yaml`). A file name without a wildcard must exist, a pattern may match nothing.
- An included file may hold **`rules`** (added after the main file's) and the name → config sections **`groupAddresses`, `groups`, `entities`, `variables`, `appliances` and `scripts`** (merged by key; the same key in two files is an error that names both).
  Everything else (`knxInterfaces`, `mqtt`, `http`, the feeds, `include` itself) stays in the main file, so there is one place for connections and secrets.
- Names, groups and `${VAR}` work across files, because the files are merged before anything is checked: a rule in one file can use a group address name or a group defined in another.
- The rules are one list as before: rule names must be unique over all files, `bun run check` reads the included files too and lists them, and [`/trace`, `/status` and MCP](operations.md#config-reload) show the merged config.
- **Reload:** the config folder is watched recursively, so saving any included file reloads (an invalid file still changes nothing). Keep the included files inside the config folder.
- **Docker** mounts the whole `config/` folder, so includes just work. **Helm**: the chart's `config` value is a single file; to include files, mount your own ConfigMap or volume at the config path.

Example: [`examples/split-config/`](../examples/split-config/config.yaml).

## Placeholders

Action fields (`value`, `message`, `topic`, `payload`, webhook `url`/`headers`/`body`) can use values from the triggering event:
telegrams have `{{ga}} {{value}} {{src}} {{interface}} {{event}}`, MQTT messages `{{topic}} {{value}} {{payload}}`,
http polls `{{url}} {{status}} {{value}} {{body}}`, modbus polls `{{host}} {{unit}} {{register}} {{value}}` (`{{sunspec}}` instead of `{{register}}` with SunSpec), grid triggers `{{event}} {{from}} {{reason}} {{downFor}} {{since}}`,
`increase` triggers add `{{increase}} {{baseline}}`, and anomaly triggers have `{{value}} {{expected}} {{deviation}} {{sigmas}} {{days}} {{source}} {{event}}` ([anomalies](conditions.md#anomalies-and-leaks)). `{{circadian.kelvin}}` etc. work in every rule ([circadian light](triggers.md#circadian-light)).
A field that is exactly `"{{value}}"` keeps the raw type (boolean, number, object), so it can be written to KNX
as is. Dotted paths work: `{{value.brightness}}`. In YAML, always quote them: `value: "{{value}}"`.

## Secrets from environment variables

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
