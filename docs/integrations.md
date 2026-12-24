# Integrations

- [KNX Secure](#knx-secure)
- [MQTT](#mqtt)
- [Home Assistant](#home-assistant)
- [Entities (Home Assistant discovery)](#entities-home-assistant-discovery)

More integrations:

- [Messages: webhooks, push, email, calls](notifications.md): [Webhooks](notifications.md#webhooks), [Incoming webhooks](notifications.md#incoming-webhooks), [Push messages and acknowledgment](notifications.md#push-messages-and-acknowledgment), [Camera snapshots](notifications.md#camera-snapshots), [Email (SMTP, IMAP)](notifications.md#email-smtp-imap), [Phone calls (FRITZ!Box call monitor)](notifications.md#phone-calls-fritzbox-call-monitor)
- [Speech and sounds](speech.md): [Speech (text to speech)](speech.md#speech-text-to-speech)
- [Energy devices: wallboxes, Modbus, smart meters](energy-devices.md): [OCPP wallboxes](energy-devices.md#ocpp-wallboxes), [Modbus TCP](energy-devices.md#modbus-tcp), [Smart meter P1 (DSMR)](energy-devices.md#smart-meter-p1-dsmr)
- [Devices and protocols](devices.md): [ONVIF events](devices.md#onvif-events), [Polling HTTP APIs](devices.md#polling-http-apis), [SNMP](devices.md#snmp), [WLED](devices.md#wled), [Philips Hue](devices.md#philips-hue), [Wake-on-LAN](devices.md#wake-on-lan), [TCP and UDP](devices.md#tcp-and-udp), [DALI](devices.md#dali)

## KNX Secure

Add `secure` to an interface. KNX/IP Secure runs over **`TunnelTCP`** (secure tunnelling) or **`Multicast`**
(secure routing); there is no secure UDP tunnel. Telegrams to Data Secure group addresses are decrypted and
encrypted automatically, so rules see plain values as usual.

```yaml
knxInterfaces:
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

Keep secrets out of the config with `${VAR}` ([see above](config.md#secrets-from-environment-variables)) and the keyring
out of git (`*.knxkeys` and `secrets/` are gitignored).

- **Compose:** put the keyring in `./secrets/` and uncomment the keyring volume in `compose.yaml`.
- **Helm:** `kubectl create secret generic knx-keyring --from-file=project.knxkeys`, set
  `knxKeyring.secretName: knx-keyring` (mounted read-only at `/secrets/knx`), and pass the password with `envFrom`.

## MQTT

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
- Local broker for testing: `docker compose --profile mqtt up -d` ([config/mosquitto.conf](../config/mosquitto.conf), anonymous access, dev only).

## Home Assistant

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

## Entities (Home Assistant discovery)

`entities` makes KNX lights, covers, sensors and scenes appear in Home Assistant by themselves, with no YAML on the HA side
(HA's [MQTT discovery](https://www.home-assistant.io/integrations/mqtt/#mqtt-discovery)). From HA they reach Alexa, Google Home
and Apple Home: [Recipes: voice assistants](recipes.md#recipes-voice-assistants-alexa-google-home-apple). The [ETS importer](../cli/README.md#proposed-entities)
proposes the entities for your project (`--entities`).

```yaml
mqtt:
  url: mqtt://broker:1883               # the broker Home Assistant's MQTT integration uses
  discovery: {}                         # on; options: prefix (homeassistant), base (knx-actions), node, name

groupAddresses:                         # every GA used below needs its dpt (from ETS)
  1/1/2:  { name: Kitchen light,        dpt: "1.001" }
  1/1/12: { name: Kitchen light status, dpt: "1.001" }
  # ...

entities:
  kitchen_light:
    type: light
    name: Kitchen light                 # what you say: "Alexa, turn on the kitchen light"
    area: Kitchen
    command: 1/1/2                      # written when HA says ON / OFF
    state: 1/1/12                       # the actuator's status object, so HA shows the real state (also for the wall switch)
    brightness: { command: 4/1/1, state: 4/1/2 }          # 0-100 % (DPT 5.001), optional
    colorTemp: { command: 4/1/5, state: 4/1/6 }           # kelvin (DPT 7.600), optional; min / max: 2200 / 6500
  living_blinds:
    type: cover
    name: Living room blinds
    move: 3/1/1                         # up/down (DPT 1.008: true = down)
    stop: 3/1/2                         # optional
    position: { command: 3/1/3, state: 3/1/4 }            # 0-100 %, optional
  living_temperature: { type: sensor, name: Living room temperature, state: 2/1/1, unit: "°C", class: temperature, precision: 1 }
  basement_window: { type: binary_sensor, name: Basement window, state: 8/0/4, class: window }
  movie_night: { type: scene, name: Movie night, command: 5/1/3, value: 2 }   # KNX scene 3 (0-based: 2)
  living_heating:                       # a thermostat: "set the living room heating to 21 degrees"
    type: climate
    name: Living room heating
    area: Living room
    setpoint: { command: 2/2/11, state: 2/2/12 }          # target temperature (DPT 9.001)
    temperature: 2/2/21                                   # current room temperature, optional
    enable: { command: 2/2/9, state: 2/2/10 }             # on / off, optional
    preset: { command: 2/2/1, state: 2/2/31 }             # HVAC mode (DPT 20.102), optional
    active: 2/2/41                                        # true while the valve is open: HA shows "heating", optional
```

### Entity types

| `type` | Fields | Notes |
| --- | --- | --- |
| `light` | `command`, `state?`, `brightness? { command, state? }`, `colorTemp? { command, state?, min?, max? }` | `command` takes `ON` / `OFF`. Brightness is 0-100 %, color temperature kelvin. |
| `switch` | `command`, `state?` | Plugs, pumps, anything on/off. |
| `cover` | `move?`, `stop?`, `position? { command, state? }`, `invert?` | `OPEN` writes `move` = false (up), `CLOSE` true (down), `STOP` writes `stop`. KNX position 0 % is open, HA's 100 % is open: **inverted by default**, `invert: false` turns that off. Needs `move` and/or `position`; with only `position`, open and close write 0 / 100 %. |
| `sensor` | `state`, `unit?`, `class?`, `precision?` | `class` is HA's device class (`temperature`, `humidity`, `power`, `energy`, ...). |
| `binary_sensor` | `state`, `class?`, `invert?` | Window / door contacts, motion. `class`: `window`, `door`, `motion`, ... |
| `scene` | `command`, `value` | Activating it writes `value` to the scene GA. KNX scenes are 0-based: scene 3 = `2`. |
| `climate` | `setpoint { command, state? }`, `temperature?`, `enable? { command, state? }`, `preset? { command, state? }`, `active?`, `kind?`, `min?`, `max?`, `step?` | A thermostat: heating, floor heating, AC. See below. |

**Climate:** `setpoint` is the target temperature (DPT 9.001), written when someone says "set the living room to 21"; the value is rounded to
`step` (0.5) and must be inside `min`..`max` (10..30 °C), anything else is ignored. The other fields are optional and add what the thermostat has:

| Field | HA / voice assistants | KNX |
| --- | --- | --- |
| `temperature` | the current room temperature ("what is the temperature") | DPT 9.001 |
| `enable` | the modes `off` and `heat` (or `cool` with `kind: cool`) | on / off, DPT 1.001 or 1.003 (`true` = on). Without it the thermostat counts as always on |
| `preset` | presets `comfort`, `away`, `eco`, `protection`; none = Auto | the HVAC mode, DPT 20.102: 0 Auto, 1 Comfort, 2 Standby, 3 Economy, 4 Building protection |
| `active` | the action: `heating` / `cooling` while true, `idle` otherwise | a GA that is true while the valve is open or the unit runs, DPT 1.001 |

Alexa and Google (through Home Assistant Cloud) and Apple Home show it as a thermostat with a target temperature and modes; the presets are
for HA's own UI and automations (Alexa and Google don't use them). The target is the thermostat's own setpoint object: some thermostats store a
received setpoint permanently, so don't write it every few minutes from a rule.

Every entity also takes `name` (required, unique), `area?` (HA's suggested area) and `interface?` (default: the first).

### How it behaves

- **Two directions:** a telegram on a `state` GA is published to `knx-actions/<id>/state` (retained); a command from HA, an app or a
  voice assistant goes to `knx-actions/<id>/set` and becomes a bus write (in a dry run it is only logged).
- **No `state` GA:** the entity assumes the command worked and shows it as the new state. A wall switch then can't update it:
  give it its status object when you have one.
- **After a start** the state GAs are read from the bus once, and HA shows the values as soon as they arrive.
- **One device per entity,** named like the entity, so voice assistants hear "Kitchen light" and not "KNX house Kitchen light".
  Names must be unique (the check says which two clash); an assistant may refuse names it hears too similar.
- **Availability:** `knx-actions/status` is `online` while connected and `offline` (the broker's last will) when not: the entities
  show as unavailable instead of stale.
- **Reload:** entities are applied on a config reload. One you removed is deleted from HA (an empty retained discovery message).
  Entities of a knx-actions that is no longer running stay in HA until you delete them there. `mqtt` itself (also `discovery`) needs a restart.
- **Rules:** entities and rules coexist. A rule that writes the same GA changes the state in HA through its status object,
  and the `mqtt` trigger sees HA's commands on `knx-actions/<id>/set` too (rules can react to what people say).
- Not (yet) supported: fans, locks, alarm panels, RGB lights, climate with a fan speed or swing. They take more fields each;
  `mqtt` rules and the HA YAML route still work for them.
