# knx-actions

> **Your light switch has been holding back. Time to give it ambition.**

![knx-actions in 40 seconds: sunset, a presence sensor and the sunrise trigger KNX, WLED and MQTT actions; one good-night button does the rest](docs/promo/knx-actions.gif)

<sub>[MP4 version](docs/promo/knx-actions.mp4) · [how it's made](docs/promo/README.md)</sub>

Ever wanted your hallway switch to launch nukes?\
Your fridge to snitch on midnight snackers?\
Your bathroom light to deploy to production, but only on Fridays after 17:00?

**Search no more.** knx-actions turns every button, sensor and thermostat on your KNX bus into a trigger for
whatever you can imagine.

- 🔘 **Press a button** → close the blinds, ping a webhook, publish to MQTT, wake up Home Assistant
- 🌡️ **Too hot?** → blinds down and a passive-aggressive push notification, at most once every 2 hours
- 🌇 **Sunset minus 30 minutes** → garden lights on, adjusted for the seasons, no cron arithmetic required
- ✅ **"Did the light actually turn off?"** → it checks, retries, and tattles on the relay if it didn't

It works like Outlook mail rules for your building: *when* something happens, *if* conditions hold,
*then* run actions. One small container, one config file, no cloud, no subscription.

<sub>Nukes and Friday deploys sold separately /s. Please do NOT connect your house to anything that can end the
world (or your job). The authors accept no responsibility for lights turned on at 3 a.m. by over-eager rules.</sub>

Built with [Bun](https://bun.sh) and [knxultimate](https://github.com/Supergiovane/KNXUltimate) (KNX/IP tunnelling UDP/TCP, routing, KNX Secure).

## Quick start

```sh
bun install
cp config/config.example.yaml config/config.yaml   # edit: your gateway IP, group addresses, rules
bun run dev                                          # or: docker compose up --build
curl localhost:8080/status
```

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

**Must have**

- **A working KNX installation**, programmed with ETS: devices linked to group addresses. knx-actions sends and
  listens on group addresses; it does not program devices.
- **The DPTs of your group addresses**, from the ETS project. The `.knxproj` export plus the
  [importer](#start-from-your-ets-project) saves the typing.
- **A KNX IP interface (or IP router) and one connection to it.** knx-actions opens a single tunnel (`TunnelUDP`,
  the default) and keeps it, so it needs **one free tunnel slot**; ETS or a visualisation use slots of their own.
  IP routers offer tunnel slots too, so no special hardware is needed. (Routing via multicast is an alternative
  for IP routers, not a requirement.)
  - For **KNX Secure**: a secure-capable gateway and the keyring export (`.knxkeys`) from ETS.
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
| Webhooks | outbound HTTP(S) from the host to the target |
| `sunrise`/`sunset`/`dawn`/`dusk` | `location` (latitude/longitude) in the config |
| Metrics | Prometheus (or anything that scrapes `/metrics`) |
| `.knxproj` import | Bun on the machine that runs the importer ([cli/](cli/)) |

## Contents

- **[Config](#config):** [YAML tips](#yaml-tips) · [Times](#times) · [Placeholders](#placeholders) · [Secrets](#secrets-from-environment-variables)
- **Actions and integrations:** [Webhooks](#webhooks) · [WLED](#wled) · [Philips Hue](#philips-hue) · [MQTT](#mqtt) · [Home Assistant](#home-assistant) · [Shelly, Zigbee2MQTT, Tasmota, push](#recipes-shelly-zigbee2mqtt-tasmota-push-messages) · [DALI](#dali)
- **KNX:** [Verified writes](#verified-writes) · [KNX Secure](#knx-secure)
- **Running it:** [HTTP](#http) · [Env](#env) · [Deploy](#deploy) · [Proxies and tunnels](#proxies-port-forwards-and-tunnels) · [Caveats](#caveats-poc) · [Maintenance](#maintenance) · [Dev](#dev)

## Config

A YAML file, `CONFIG_PATH` (default `./config/config.yaml`). The commented
[config/config.example.yaml](config/config.example.yaml) shows every feature. (`.json` files still load.)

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
| `interfaces[]` | `name`, `host` (IP or hostname), `port` (3671), `protocol`: `TunnelUDP` \| `TunnelTCP` \| `Multicast` (+ `physAddr` for Multicast), `localAddress` (source IP, optional), `secure` ([KNX Secure](#knx-secure)). See [Proxies](#proxies-port-forwards-and-tunnels). |
| `groupAddresses` | GA → `dpt` (+ `name`). Needed to decode values and for writes. The DPT can't be read from the bus; take it from your ETS export ([importer](#start-from-your-ets-project)). Without a DPT, rules see the raw hex. |
| `when` telegram | `interface`, `ga`, `event` (`write` default, `response`, `read`, or an array), `value` (exact), `above` / `below` (numeric) |
| `when` mqtt | `topic` (filter, `+`/`#` allowed), `value` / `above` / `below`, `path` (match one field of a JSON payload, e.g. `action` or `state.temperature`). Payload is JSON-parsed when possible (`true`, `21.5`, `{...}`), else a string. |
| `location` | `{ latitude: 52.52, longitude: 13.405 }`. Needed for sun times. |
| `when` schedule | `at`: a [time](#times), daily, in `timezone` |
| `if` | `between: [time, time]` (wraps midnight, e.g. `[sunset, sunrise]`), `days: [mon, ...]` |
| `cooldown` | Lock time after the rule fired: `90s`, `30m`, `2h`, `1h30m`, `1d`. Triggers during the lock are skipped (logged). |
| `vars` | Anything; ignored by the server. A home for YAML anchors (see above). |
| `then[]` | `write {ga, value, dpt?, interface?, verify?}`, `read {ga, interface?}`, `log {message}`, `webhook {url, method?, headers?, body?, timeout?}`, `mqtt {topic, payload?, retain?, qos?}`, `wled {host, timeout?, on?, brightness?, preset?, color?, effect?, segment?, transition?, state?}` ([WLED](#wled)), `hue {bridge, key, light? | room? | zone? | scene?, on?, brightness?, color?, kelvin?, transition?, state?, timeout?}` ([Hue](#philips-hue)) |

Actions default to the interface the telegram came from (MQTT and schedules: the first interface).

### Times

`schedule.at` and `if.between` accept:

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

### Placeholders

Action fields (`value`, `message`, `topic`, `payload`, webhook `url`/`headers`/`body`) can use values from the triggering event:
telegrams have `{{ga}} {{value}} {{src}} {{interface}} {{event}}`, MQTT messages `{{topic}} {{value}} {{payload}}`.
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

### Recipes: Shelly, Zigbee2MQTT, Tasmota, push messages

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

**Push messages** (secrets from the environment, quoted because they sit inside `{ }`):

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
```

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

**Adding an action type:** extend `Action` in [src/config.ts](src/config.ts) and add a `case` in [src/actions.ts](src/actions.ts).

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

## HTTP

- `GET /healthz` – liveness
- `GET /status` – interface connection state + loaded rules (incl. remaining cooldown `lockedForSeconds`)
- `GET /metrics` – Prometheus metrics:

| Metric | Labels | |
| --- | --- | --- |
| `knx_actions_telegrams_total` | `interface`, `event` | telegrams received |
| `knx_actions_mqtt_messages_total` | | MQTT messages received |
| `knx_actions_rule_fired_total` | `rule` | |
| `knx_actions_rule_skipped_total` | `rule`, `reason` | `reason="cooldown"` |
| `knx_actions_actions_total` | `action`, `result` | `result="ok"\|"error"` |
| `knx_actions_verify_total` | `result` | `confirmed`, `confirmed_by_read`, `failed` |
| `knx_actions_verify_retries_total` | | repeated write attempts |
| `knx_actions_interface_connected` | `interface` | gauge, 1/0 |
| `knx_actions_mqtt_connected` | | gauge, 1/0 (only with MQTT) |
| `knx_actions_rule_locked_seconds` | `rule` | gauge, remaining cooldown |
| `knx_actions_start_time_seconds` | | gauge |

Alert ideas: `knx_actions_interface_connected == 0` for 5m, `increase(knx_actions_verify_total{result="failed"}[1h]) > 0`,
`increase(knx_actions_actions_total{result="error"}[15m]) > 0`.

Helm adds `prometheus.io/scrape` pod annotations by default (`metrics.podAnnotations`), and can create a
`ServiceMonitor` for the Prometheus Operator (`metrics.serviceMonitor.enabled: true`).

## Env

| Var | Default | |
| --- | --- | --- |
| `CONFIG_PATH` | `./config/config.yaml` | `.yaml`/`.yml`, or `.json` |
| `PORT` | `8080` (or `http.port`) | |
| `TZ` | container default | fallback when config has no `timezone` |
| `KNX_LOGLEVEL` | `error` | knxultimate internal logs |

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

### Networking note

- **Multicast (routing)** needs host networking: multicast does not cross Docker bridge / pod networks.
- **Tunnelling (UDP and TCP)** should also work from a bridge network or a normal pod: knxultimate connects in
  NAT mode (it announces `0.0.0.0:0`, so the gateway replies to the packet's source address).
  Not yet verified against real hardware, which is why compose and Helm still default to host networking.
  If you only tunnel, you can try removing `network_mode: host` / setting `hostNetwork: false`.

Keep a single replica: KNX interfaces have few tunnel slots, and two instances would double every action.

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

- Telegrams we send ourselves are ignored (no self-triggering), but if two configured interfaces sit on the
  same bus, a write via one is seen as a real telegram on the other. Avoid rules that can ping-pong.
- KNX Secure is wired and checked against a real ETS test keyring, but not yet tested against secure hardware.
  A wrong keyring password is logged and retried every 5s (auto-reconnect); watch `knx_actions_interface_connected`.
- Cooldowns are kept in memory: a restart clears them.
- Config is read once at startup; restart to reload (Helm does this automatically on config change).

## Maintenance

Meant to run without a maintainer:

- **Dependabot** ([.github/dependabot.yml](.github/dependabot.yml)) proposes updates weekly: npm packages of the
  server and the importer, the Docker base image (which also sets the Bun version CI uses) and GitHub Actions.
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

**One-time setup on GitHub** (repository *Settings*):

1. *Code security*: enable **Dependabot alerts** and **Dependabot security updates** (security fixes then come
   immediately instead of weekly, and go through the same auto-merge).
2. Optional but recommended, *Secrets and variables → Dependabot*: add `AUTOMERGE_TOKEN`, a fine-grained personal
   access token for this repository with read/write on *Contents*, *Pull requests* and *Workflows*. Without it,
   GitHub Actions updates (they change `.github/workflows`) can't be merged automatically and get a comment
   instead, and other merges are released by the daily run rather than immediately.
3. After the first release: make the `knx-actions` image and chart packages **public** (*Packages*).

Things that still need a person: held major updates, a failing CI run (Dependabot rebases and retries, but a real
break needs a fix), and renewing `AUTOMERGE_TOKEN` before it expires.

## License

MIT, see [LICENSE](LICENSE).

## Dev

```sh
bun test         # rule engine tests (no KNX needed)
bun run typecheck
bun run licenses # all production deps (server + cli/) must be permissively licensed (MIT-compatible)
cd cli && bun test && bun run typecheck   # the .knxproj importer
```
