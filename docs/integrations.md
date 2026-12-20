# Integrations

- [KNX Secure](#knx-secure)
- [MQTT](#mqtt)
- [Home Assistant](#home-assistant)
- [Entities (Home Assistant discovery)](#entities-home-assistant-discovery)
- [Webhooks](#webhooks)
- [Incoming webhooks](#incoming-webhooks)
- [Push messages and acknowledgment](#push-messages-and-acknowledgment)
- [Camera snapshots](#camera-snapshots)
- [Speech (text to speech)](#speech-text-to-speech)
- [ONVIF events](#onvif-events)
- [OCPP wallboxes](#ocpp-wallboxes)
- [Email (SMTP, IMAP)](#email-smtp-imap)
- [Phone calls (FRITZ!Box call monitor)](#phone-calls-fritzbox-call-monitor)
- [Polling HTTP APIs](#polling-http-apis)
- [Modbus TCP](#modbus-tcp)
- [SNMP](#snmp)
- [Smart meter P1 (DSMR)](#smart-meter-p1-dsmr)
- [WLED](#wled)
- [Philips Hue](#philips-hue)
- [Wake-on-LAN](#wake-on-lan)
- [TCP and UDP](#tcp-and-udp)
- [DALI](#dali)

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

## Webhooks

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

## Incoming webhooks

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
  a URL (door intercoms, cameras; see [door intercoms and cameras](recipes.md#recipes-door-intercoms-and-cameras)); other
  methods get `405`.
- Body: JSON, form fields (`application/x-www-form-urlencoded`, all text: `above` / `below` read numeric text as numbers) or plain text, up to 64 KB. `path` picks a field
  (`state`, `data.temp`), `value` / `above` / `below` filter on it; without `path` they apply to the whole body.
- `query` instead of `path` filters on a URL parameter (`query: event` for `/hooks/door?event=call`). Parameters are
  text; with `value: 1`, `value: true` or `above`/`below` they are compared as numbers or booleans.
- Placeholders: `{{hook}}`, `{{body}}`, `{{body.<field>}}`, `{{query.<param>}}` (URL parameters, the token left out),
  `{{value}}` (the `path` field or `query` parameter).
- From outside your home network: put it behind a reverse proxy with HTTPS (Caddy, Traefik, a tunnel) and expose
  only `/hooks/`, never `/simulate`, `/status` or `/mcp`. Each hook has its own token, so one leaked token can't
  start the others.

## Push messages and acknowledgment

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
- **Quiet hours:** a target can have `quiet: { from: "22:30", to: "07:00" }` (times, or sun times like `sunset` and `sunrise+30m`, wrapping midnight):
  a message without an `ack` that comes in during that window **waits** and arrives when it ends, as one digest (a single message as it was, several as
  one list with the time of each, sent quietly). Nothing buzzes at 3 a.m. for "washer done".
  - A message of priority `allow` or higher (default `high`) goes through at once; `allow: urgent` lets only urgent ones through. Set `priority` on the action.
  - **An alert with an `ack` is never held**: a water leak must reach someone. Escalation steps aren't held either.
  - `drop: true` throws what comes in during quiet hours away instead of holding it.
  - Held messages are in memory (at most 50 per target): a restart loses them. `/status` shows them as `notifyHeld`; the counter
    `knx_actions_notifications_total` has `held` and `dropped` results.
  - Several targets can share a window with a YAML anchor: `quiet: &night { from: "22:30", to: "07:00" }` and `quiet: *night`.
- The action: `to` (a target or a list), `message`, `title`, `priority` (`low` / `normal` / `high` / `urgent`, mapped
  per provider; overrides the target's), `click` (URL to open), `tags` (ntfy). Text fields take
  [placeholders](config.md#placeholders). A failed target fails the action (the others are still sent); `knx_actions_notifications_total`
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
- Alerts live in memory: they survive a [config reload](operations.md#config-reload) when their rule didn't change (a changed
  or removed rule drops its alert silently) and are lost on restart. `/status` lists open alerts under `alerts`.
- [Dry run](operations.md#dry-run-and-trace) only describes the message (no secrets) and opens no alert.
- From outside: expose only `/ack/` (and `/hooks/`) through the reverse proxy, never `/status`, `/simulate` or `/mcp`.

## Camera snapshots

A push that says "someone rang" is better with a picture. `snapshots` names a URL that answers with a picture, and `attach: <name>` on a
`notify` or `email` action sends it along. The picture is fetched when the message is sent and never stored.

```yaml
snapshots:
  door:  { url: "http://frigate.local:5000/api/front_door/latest.jpg" }                                   # Frigate's latest frame
  gate:  { url: "http://192.168.1.60/snapshot.jpg", headers: { Authorization: "Basic ${GATE_CAM_AUTH}" }, timeout: 5s }   # an IP camera that wants a login
  event: { url: "http://frigate.local:5000/api/events/{{payload.after.id}}/snapshot.jpg" }               # {{...}} comes from the trigger event

rules:
  - name: Doorbell - push with a picture
    when: { type: telegram, ga: Doorbell, value: true }
    then:
      - { action: notify, to: phone, title: "Front door", message: "Someone rang", attach: door }

  - name: Frigate sees a person
    when: { type: mqtt, topic: frigate/events, path: after.label, value: person }
    cooldown: 2m
    then:
      - { action: notify, to: phone, title: "{{payload.after.camera}}", message: "Person detected", attach: event }
      - { action: email, to: me@example.com, subject: "Person at {{payload.after.camera}}", attach: event }
```

| Where | What happens |
| --- | --- |
| ntfy | The picture is the body of a `PUT` to the topic, the message, title, priority and tags go in headers (non-ASCII text is encoded as RFC 2047, which ntfy understands). Acknowledge buttons ride along as an `Actions` header: whether a picture message keeps them depends on your ntfy server version |
| Pushover | A multipart message with the picture as `attachment` (Pushover's limit is 5 MB) |
| Telegram | `sendPhoto`; the text is the caption (cut at Telegram's 1024 characters) |
| Gotify | No attachments: the message goes without the picture, with a log line |
| `email` | `multipart/mixed`: the text, then the picture as an attachment |

- **A camera that is down never stops the message.** The text gets `(no snapshot: <reason>)` appended and the trace says why. The reasons don't contain the URL (a token may be in it): a wrong status (`frigate.local:5000 -> HTTP 404`), a timeout, an answer that isn't a jpeg, png, gif or webp picture (a login page), or a picture over 5 MB.
- **Placeholders** in `url` are filled from the trigger event (`{{payload.after.id}}` of a Frigate MQTT event). `attach` itself is a fixed name, not a placeholder.
- **Quiet hours** hold messages as text only: the held message is a digest, it doesn't carry pictures. An `ack` alert repeats its pictures with each step.
- **Dry run** says `+ snapshot door` and fetches nothing.
- The camera must be reachable from knx-actions (the same network, or host networking), with plain HTTP(S) and Basic or token auth through `headers`. Digest auth and RTSP streams aren't supported: use the camera's snapshot URL, or go2rtc / Frigate in front of it.

## Speech (text to speech)

The `say` action speaks a text on speakers, so the house can talk to people: "The washing machine is done", "Someone is at
the front door", "The garage door has been open for 10 minutes".

```yaml
speech:
  baseUrl: http://192.168.1.5:8080          # this server as the speakers reach it: they fetch the audio there
  engine: { url: "http://localhost:5000", voice: en_US-joe-medium }   # Piper's HTTP server (see below)
  speakers:
    kitchen: { type: sonos, host: 192.168.1.60, volume: 35 }
    living:  { type: sonos, host: 192.168.1.61 }
    hall:    { type: mqtt, topic: speakers/hall/say }                  # gets the text, e.g. an ESPHome speaker

rules:
  - name: Washing machine done - say it in the kitchen
    when: { type: appliance, appliance: washer }
    then:
      - { action: say, speaker: kitchen, text: "The washing machine is done" }

  - name: Doorbell - everywhere, a bit louder
    when: { type: telegram, ga: 1/3/1, value: true }
    then:
      - { action: say, speaker: [kitchen, living, hall], text: "Someone is at the front door", volume: 50 }
```

### The speakers

| `type` | What happens | Needs |
| --- | --- | --- |
| `sonos` | The text becomes audio (the engine), this server serves it at `/tts/<random id>.wav`, and the speaker is told to play that URL over UPnP (port 1400). Afterwards the old volume comes back and a queue or radio station that was playing resumes where it was. Also plays [sounds](#sounds-the-sound-action). | `speech.baseUrl`; the speaker's IP; for `say`: `speech.engine` |
| `upnp` | Any other UPnP/DLNA media renderer (Denon/Marantz HEOS and many AV receivers, Kodi, Yamaha MusicCast, smart TVs, ...) with the same flow as `sonos`: `url` is the renderer's **device description** (e.g. `http://192.168.1.70:49152/description.xml`; the control URLs are read from it once). Volume and the previous source come back afterwards. Plays [sounds](#sounds-the-sound-action) too. A renderer that can't be reached or has no `AVTransport` service says so in the error. | `speech.baseUrl`; `url`; for `say`: `speech.engine` |
| `mqtt` | Publishes the text to `topic`. `payload` defaults to the text; set an object to send JSON. Placeholders: `{{text}}`, `{{volume}}`, `{{speaker}}`. `retain` optional. | the top-level `mqtt` |
| `http` | Sends the text to `url` (`method` POST, `headers`, `body` default `{ "text": "..." }`, `timeout` `10s`); same placeholders. Fits Home Assistant `tts.speak`, node-sonos-http-api (`/sayall/{{text}}`), anything with a REST call. | nothing else |

`mqtt` and `http` speakers hand the text to something that does the speaking, so they need no engine.

### The `say` action

| Field | |
| --- | --- |
| `speaker` | a name from `speech.speakers`, or a list (they speak at the same time) |
| `text` | up to 600 characters; `{{placeholders}}` work (`"Garage open for {{minutes}} minutes"`) |
| `volume` | 0-100; a Sonos returns to its old volume afterwards. Default: the speaker's `volume`, else unchanged |
| `voice` | for this announcement only: overrides `engine.voice` |

- **Order:** announcements on one speaker run one after another (the action waits until its text was spoken). More than
  5 waiting on one speaker are dropped with an error.
- **Failures:** if one speaker fails, the others still speak, and the action fails naming the speaker (the rule's
  trace and the log show it). For something that must reach people, add a `notify` as well.
- **Quiet hours:** a plain condition does it: `if: { between: ["08:00", "22:00"] }`, or a house-mode variable.
- **Dry run:** only logs `say kitchen at 35 %: "..."`. Nothing is synthesized or sent.
- **Sonos groups:** a speaker that is a group member (it plays another speaker's stream) is refused, because changing
  its source would take it out of the group. Use the group's coordinator (the speaker the group was started from).
- Metrics: `knx_actions_speeches_total{speaker,result}`, `knx_actions_speech_synth_total{result}` (a repeated text is `cached`).

- **UPnP renderers:** find the description URL in your router's device list, the renderer's web UI, or with a UPnP browser
  (it is the `LOCATION` of the device). The renderer must be able to fetch `speech.baseUrl`. Not every renderer restores what it
  played: a radio stream it can't resume stays stopped (set `resume: false` to leave it alone). Tested against a fake renderer, not
  on every brand: please report what yours answers. Snapcast, AirPlay and Chromecast aren't supported (they can't be told to play a URL
  without extra software on their side).

### Sounds: the `sound` action

A chime before an announcement, a doorbell, an alarm: the `sound` action plays a sound on **Sonos** and **UPnP** speakers, with the same
volume handling and "music comes back afterwards" as `say`. It needs no TTS engine, only a sonos speaker and `speech.baseUrl`.

```yaml
rules:
  - name: Doorbell - chime in the kitchen and living room
    when: { type: telegram, ga: 1/3/1, value: true }
    then:
      - { action: sound, speaker: [kitchen, living], sound: doorbell, volume: 50 }

  - name: Water leak - alarm in every room, then say it
    when: { type: telegram, ga: 8/0/3, value: true }
    then:
      - { action: sound, speaker: [kitchen, living, bedroom], sound: alarm, volume: 70 }
      - { action: say, speaker: [kitchen, living, bedroom], text: "Water leak in the basement", volume: 70 }
```

Exactly one of:

| Field | What is played |
| --- | --- |
| `sound` | a built-in sound, generated in code (no files, nothing to license): `chime` (a soft ding-dong), `doorbell` (louder, twice), `beep` (one short beep), `alarm` (two alternating tones, about 3 seconds), `success` (three rising notes). May be a `{{placeholder}}`, e.g. from a webhook |
| `file` | your own file: an absolute path to an `mp3`, `wav`, `flac`, `ogg`, `m4a` or `aac` file, up to 10 MB. This server serves it to the speaker, like the speech audio. In Docker the folder must be mounted: `./config:/config` is, so `/config/sounds/doorbell.mp3` works. **No placeholders in the path:** an incoming message must never pick which file is read |
| `url` | an `http(s)` URL the speaker fetches itself (a clip on your NAS). The speaker plays it to its end (at most 2 minutes), so no live radio streams |

Also `speaker` (a sonos speaker or a list) and `volume` (0-100; default the speaker's own). Only `sonos` and `upnp` speakers play sounds: MQTT and
HTTP speakers get text, so use `say` or an `mqtt` / `webhook` action for them.

- **One after another:** sounds and announcements to one speaker queue in order (a `sound` then a `say` is "chime, then the words").
  Each of them restores the music afterwards, so between the two it may flicker back for a moment; a sound with the words in one clip isn't possible yet.
- **Dry run:** only logs `sound kitchen, living: doorbell at 50 %`.
- Metrics: the same `knx_actions_speeches_total{speaker,result}` as `say`.

### The engine

`speech.engine` is needed by `say` on `sonos` speakers (`sound` doesn't need it). Two kinds:

| `type` | `url` | Fields |
| --- | --- | --- |
| `piper` (default) | the base URL of [Piper's HTTP server](https://github.com/OHF-Voice/piper1-gpl/blob/main/docs/API_HTTP.md) (`/synthesize` is added) | `voice` (a voice name; left out: the one the server was started with), `speaker` (multi-speaker voices), `speed` (1 = normal, 1.25 = faster) |
| `openai` | the full endpoint of an OpenAI-compatible server (`.../v1/audio/speech`), local or a cloud API | `model` (`tts-1`), `voice` (`alloy`), `format` (`mp3` default, or `wav`), `speed`, `apiKey` (`${TTS_API_KEY}`) |

Both take `timeout` (`30s`). Audio is cached: the same text and voice is made once while the clip is kept (10 minutes).

**A cloud engine sends your texts to that company.** Texts contain what happens in your house ("front door", names, who
is home). The default is a local Piper for that reason.

### Local engine: Piper in a container

[Piper](https://github.com/OHF-Voice/piper1-gpl) is a fast local neural voice that runs on a Raspberry Pi. The repository
has a `tts/` folder with a small Dockerfile that builds it from PyPI on your machine, and an optional compose service:

```sh
docker compose --profile tts up -d --build      # first start downloads the voice (about 60 MB) into ./tts-data
curl -X POST -H 'Content-Type: application/json' -d '{"text":"Hello"}' -o test.wav localhost:5000/synthesize
```

`PIPER_VOICE` in `compose.yaml` picks the voice (`en_US-joe-medium` by default, `de_DE-thorsten-medium` for German;
[all voices](https://github.com/OHF-Voice/piper1-gpl/blob/main/docs/VOICES.md)). The port is published on `127.0.0.1`
only, and knx-actions (host networking) reaches it at `http://localhost:5000`. With Kubernetes, run the same image as
its own deployment and use its service URL.

**Licenses:** Piper itself is GPL-3.0. It runs as a separate program that knx-actions only talks to over HTTP; nothing
of it is in the knx-actions image or chart, which stay MIT. **Voices have their own licenses**, and many popular
ones (the `lessac` family) limit use to research and non-commercial use. For a home that is usually fine, but read the
voice's `MODEL_CARD` and Piper's [voice licensing](https://github.com/OHF-Voice/piper1-gpl/blob/main/docs/LICENSING.md)
notes, especially if you use it in a business. The default voices above have a chain of CC0 recordings.

### How the Sonos gets the audio

The speaker downloads the clip from this server, so `baseUrl` must be an address the **speaker** can reach (the LAN IP of
the host and the `http.port`, `http://192.168.1.5:8080`), not `localhost`. The URL contains a random 32-character id, lives for
10 minutes and answers GET/HEAD only; nobody who wasn't told the URL can fetch a clip. Don't expose `/tts/` to the internet.
If a Sonos stays silent, open the URL from the log's error message in a browser on another device.

## ONVIF events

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
- Battery cameras sleep: they report through their hub (Reolink Home Hub) or a [webhook](recipes.md#recipes-door-intercoms-and-cameras), not directly.

Simulate: `curl -X POST -d '{"onvif": "frontdoor", "topic": "RuleEngine/MyRuleDetector/PeopleDetect", "event": "start"}' http://knx-actions:8080/simulate`.

## OCPP wallboxes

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

**PV surplus charging.** The [safety rules](recipes.md#safety-with-heavy-loads) apply, and a dedicated charge controller
(evcc, see [Recipes: wallboxes](recipes.md#recipes-wallboxes)) handles phase switching and hysteresis better. For a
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

**Cheapest hours.** With [electricity prices](feeds.md#electricity-prices), charge in the cheapest block of the night and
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

The same with the [renewable share](feeds.md#renewable-share-green-hours) (`type: renewable, greenest: 4h`) charges in the
greenest hours instead.
## Email (SMTP, IMAP)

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
- The first connect after a start is the baseline: only mail that arrives later fires (like [RSS](feeds.md#news-feeds-rss-atom)).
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
## Phone calls (FRITZ!Box call monitor)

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

## Polling HTTP APIs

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
- Weather and electricity prices have built-ins that share one fetch for all rules: [Weather and forecast](feeds.md#weather-and-forecast),
  [Electricity prices](feeds.md#electricity-prices).
- `/status` shows the last polled value and error per rule (`poll`).

## Modbus TCP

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

### SunSpec (PV inverters and meters)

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

## SNMP

Printers, switches, NAS boxes, UPS network cards, heat pump gateways and many industrial devices expose values over SNMP.
The `snmp` trigger asks one OID (SNMP v1 or v2c GET over UDP, port 161) every `every` and fires like the
[`http` trigger](#polling-http-apis): when the value enters `value` / `above` / `below`, else on every change; the first poll is
the baseline. `for`, `increase` / `since` and `rise` / `drop` work too.

```yaml
rules:
  - name: Printer toner low
    when:
      type: snmp
      host: 192.168.1.40                              # "host:port", default port 161
      oid: "1.3.6.1.2.1.43.11.1.1.9.1.1"              # prtMarkerSuppliesLevel, first supply (% on most printers)
      community: "${PRINTER_COMMUNITY}"               # default "public"
      every: 1h
      below: 15
    then:
      - { action: notify, to: phone, message: "Toner is at {{value}} %" }

  - name: NAS too hot
    when: { type: snmp, host: 192.168.1.20, oid: "1.3.6.1.4.1.6574.1.2.0", every: 5m, above: 55, for: 10m }   # Synology system temperature
    then:
      - { action: say, speaker: kitchen, text: "The NAS is at {{value}} degrees" }

  - name: Switch port 12 (access point) went down
    when: { type: snmp, host: 192.168.1.2, oid: "1.3.6.1.2.1.2.2.1.8.12", every: 30s, value: 2 }   # ifOperStatus: 1 up, 2 down
    then:
      - { action: notify, to: phone, message: "Access point lost its link" }
```

- `oid` is numeric; a scalar value ends in `.0`. Tables (`ifOperStatus.12`) are asked by their full OID: there is no walk.
  How to find the number for what you want to read: [Finding the OID](#finding-the-oid) below.
- **Values:** integers, counters, gauges and time ticks are numbers; text that is a number ("42.5") counts as one; other text stays text
  (`value: "OK"`). `scale` multiplies a number (tenths of a degree: `scale: 0.1`).
- `version` `"2c"` (default) or `"1"`; quote it. `timeout` `5s`. **SNMPv3 (users, keys) is not supported.**
- **Safety:** v1/v2c send the community in clear text. Use a read-only community, restrict it to this machine's IP in the device, keep the
  device on your LAN, and put a non-default community in `${VAR}`. The trigger only reads; knx-actions never sets an OID.
- An answer that doesn't come ("no answer in 5000 ms") is a wrong host or community or UDP 161 blocked; "no such object" is a wrong OID.
  Failures are logged and counted in `knx_actions_polls_total{result="error"}`; `/status` shows the last value per rule.
- Needs UDP to the device: fine with host networking, and with the default bridge network too (replies come back to the same port).
- `history.record: [{ poll: "<rule name>" }]` records the values over time like any poll.
- Tested against a fake agent. If your device answers something odd, please report the OID and what it returned.

### Finding the OID

An OID is the address of one value, like `1.3.6.1.2.1.1.5.0` (the device's name). Three ways to find yours, easiest first:

1. **Ask the device: walk it.** One command lists everything the device offers, with names and values, and you search it for the
   thing you know ("toner", "temp", "battery"). Any machine with the `net-snmp` tools, or without installing anything, in Docker:

   ```bash
   # everything (a few hundred lines; -On prints the numbers you need, drop it to see names)
   docker run --rm --network host alpine sh -c "apk add -q net-snmp-tools && snmpwalk -v2c -c public -On 192.168.1.40" | tee walk.txt
   # then look for the value you want
   grep -i -E "toner|black|level" walk.txt
   # a printer's supplies only:  snmpwalk -v2c -c public -On 192.168.1.40 1.3.6.1.2.1.43.11
   ```

   Values change when the device does: walk twice (say with the door open and closed, the printer idle and printing) and
   compare the two files (`diff walk1.txt walk2.txt`) to see which OID is the one that moves. On Linux or macOS with `net-snmp` installed, drop the Docker
   part. Windows: use the Docker line, WSL, or a point-and-click tool below.
2. **A MIB browser**: a program that walks the device and shows it as a tree with the descriptions from the vendor's MIB files,
   so you click the value and copy its OID. Free ones: [iReasoning MIB Browser](https://www.ireasoning.com/mibbrowser.shtml) (personal edition),
   [Paessler SNMP Tester](https://www.paessler.com/tools/snmptester) (Windows). The vendor's MIB file (Downloads or Support page of the device)
   makes the names readable.
3. **Look a name up on a website.** You know the object's name (from a manual or forum), and want its number:
   - [oid-base.com](https://oid-base.com) / [oid-info.com](https://oid-info.com): search "prtMarkerSuppliesLevel" or any OID and get the number, description and
     the standard it is from.
   - [mibbrowser.online](https://mibbrowser.online) and the [Circitor MIB database](https://www.circitor.fr/Mibs/Mib.php): search the object name or browse by vendor.
   - Cisco devices: the [Cisco SNMP Object Navigator](https://snmp.cloudapps.cisco.com/Support/SNMP/do/BrowseOID.do).
   - Offline, with a MIB file loaded: `snmptranslate -On -m +ALL IF-MIB::ifOperStatus.12` prints `.1.3.6.1.2.1.2.2.1.8.12`.

Before you start: SNMP is **off by default** on many devices (printers often on, NAS and routers usually not). Switch it on in the
device's settings, set a read-only community (v1/v2c), and test with `snmpget -v2c -c <community> <host> 1.3.6.1.2.1.1.5.0` (the name): if that answers,
the trigger will too. "No answer" is a wrong community, SNMP off, or a firewall on UDP 161.

Common ones (standard MIBs, the same on every brand that implements them; `<n>` is an index: 1 for the first):

| What | OID | Value |
| --- | --- | --- |
| Device name | `1.3.6.1.2.1.1.5.0` | text |
| Uptime | `1.3.6.1.2.1.1.3.0` | time ticks, 1/100 s |
| Network port status | `1.3.6.1.2.1.2.2.1.8.<n>` | `1` up, `2` down (`<n>` is the port's `ifIndex`; the names are at `1.3.6.1.2.1.2.2.1.2.<n>`) |
| Traffic counters | `1.3.6.1.2.1.2.2.1.10.<n>` in, `.16.<n>` out | bytes, ever growing: use `increase`, not `above` |
| CPU load per core | `1.3.6.1.2.1.25.3.3.1.2.<n>` | % |
| Printer supply level | `1.3.6.1.2.1.43.11.1.1.9.1.<n>` | in units of the supply's capacity (`...8.1.<n>`); `-1` other, `-2` unknown, `-3` "some left" |
| UPS charge, runtime | `1.3.6.1.2.1.33.1.2.4.0` %, `1.3.6.1.2.1.33.1.2.3.0` minutes | UPS-MIB (RFC 1628) |
| UPS output source | `1.3.6.1.2.1.33.1.4.1.0` | `3` normal, `5` on battery |
| Synology temperature, status | `1.3.6.1.4.1.6574.1.2.0`, `1.3.6.1.4.1.6574.1.1.0` | degrees, `1` normal |

Vendor values start with `1.3.6.1.4.1.<enterprise number>` (`6574` Synology, `9` Cisco, `2636` Juniper, `14988` MikroTik, ...): their MIB file or
a walk is the way to find them.

## Smart meter P1 (DSMR)

Smart meters in the Netherlands, Belgium and Luxembourg (DSMR 2 to 5) and a few elsewhere have a **P1 port**: a serial
line that sends a text telegram every 1 to 10 seconds with the power right now, the meter readings, the voltage per
phase and the gas meter. With a **P1 reader** that serves that line on a TCP port, the `p1` trigger reads one value
per poll, like `snmp` does for an OID. It fires when the value enters `value` / `above` / `below`, else on every change; the
first poll is the baseline.

```yaml
- name: Power draw above 5 kW for 2 minutes -> warn
  when: { type: p1, host: 192.168.1.61, field: power, scale: 1000, every: 10s, above: 5000, for: 2m }   # kW -> W
  then:
    - { action: notify, to: phone, message: "Drawing {{value}} W from the grid" }

- name: Smart meter power -> KNX (DPT 14.056, W)
  when: { type: p1, host: 192.168.1.61, field: power, scale: 1000, every: 10s }
  then:
    - { action: write, ga: 7/7/20, value: "{{value}}" }
```

| Field | |
| --- | --- |
| `host` | the reader's IP or name, `host:port`; the port defaults to `23` (the ESP readers' telnet port) |
| `field` | a name from the list below or an OBIS code like `1-0:1.7.0` (the code in the telegram, any value the meter sends) |
| `every` | at least `1s`; a DSMR 4 meter sends every 10 s, DSMR 5 every second, so `every: 10s` is plenty for most rules |
| `timeout` | how long to wait for a complete telegram, default `15s` |
| `scale` | the value times this: the meter says kW and kWh, `scale: 1000` gives W and Wh |
| `value` / `above` / `below`, `increase` / `since` / `for` | as for every [value trigger](triggers.md) |

| Name | OBIS | Unit |
| --- | --- | --- |
| `power`, `powerExport` | `1-0:1.7.0`, `1-0:2.7.0` | kW taken from / fed into the grid now |
| `import1`, `import2`, `export1`, `export2` | `1-0:1.8.1`, `1-0:1.8.2`, `1-0:2.8.1`, `1-0:2.8.2` | kWh meter readings, tariff 1 (low) and 2 (normal) |
| `tariff` | `0-0:96.14.0` | 1 or 2 |
| `powerL1`, `powerL2`, `powerL3` | `1-0:21.7.0`, `1-0:41.7.0`, `1-0:61.7.0` | kW per phase |
| `voltageL1` .. `voltageL3` | `1-0:32.7.0`, `1-0:52.7.0`, `1-0:72.7.0` | V |
| `currentL1` .. `currentL3` | `1-0:31.7.0`, `1-0:51.7.0`, `1-0:71.7.0` | A |
| `gas` | `0-1:24.2.1` | m³ (the meter updates it every 5 minutes, some only hourly) |

The placeholders are `{{value}}`, `{{field}}`, `{{obis}}` and `{{host}}`. `history.record` takes `{ poll: <rule name> }`, and
`if.poll` works, like for the other poll triggers.

**A reader:** an ESP32/ESP8266 "P1 reader" with a telnet or TCP output (many firmwares, around 15 EUR), a Raspberry Pi with the
USB P1 cable and `ser2net` (115200 baud 8N1 for DSMR 4 and 5, 9600 baud 7E1 for DSMR 2 and 3), or any serial-to-Ethernet
converter. The reader gets the data from the meter's RJ12 port; the meter's P1 port is read-only and powers the reader.

- A telegram with a **CRC** (DSMR 4 and 5) is checked; a bad one is skipped and the next one counts. Telegrams without a CRC (DSMR 2 and 3) are taken as they are.
- One short connection per poll. Many readers (`ser2net` by default) take **one connection at a time**: if Home Assistant or
  another tool keeps the connection open, this fails with a timeout. Let only one program read the reader, or use a reader that takes several.
- **HomeWizard P1 dongle:** it has no raw TCP port, but a local HTTP API (switch it on in the app): use the
  [`http` trigger](#polling-http-apis), e.g. `url: http://192.168.1.62/api/v1/data` with `path: active_power_w` (check the field names once in a browser).
- **Not supported:** SML (the binary protocol of German meters). Read it with an IR head and Tasmota's SML driver and use
  the `mqtt` trigger on its `tele/<name>/SENSOR` message. A meter's own Modbus port (Eastron SDM, Carlo Gavazzi) is the [`modbus` trigger](#modbus-tcp).
- Read-only: nothing is ever sent to the meter.

## WLED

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
[YAML tips](config.md#yaml-tips)); `host: 192.168.1.50` works just as well.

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

## Philips Hue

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

## Wake-on-LAN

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

## TCP and UDP

For any device with a simple network protocol: AV receivers (Denon, Marantz, Yamaha), projectors (PJLink), relay boards, Art-Net and
DMX nodes, KEBA wallboxes, serial devices behind a converter (`ser2net`, Waveshare, USR: the TCP port is the serial line). The `tcp` action
opens a connection, sends the bytes and closes; the `udp` action sends one datagram.

```yaml
- name: Cinema scene -> receiver on, input DVD
  when: { type: telegram, ga: 5/0/1, value: 2 }
  then:
    - { action: tcp, host: "192.168.1.40:23", send: "PWON\r" }                        # Denon / Marantz telnet
    - { action: delay, for: 3s }
    - { action: tcp, host: "192.168.1.40:23", send: "SIDVD\r" }

- name: Projector off (PJLink), and make sure it understood
  when: { type: telegram, ga: 5/0/2, value: false }
  then:
    - { action: tcp, host: "192.168.1.41:4352", send: "%1POWR 0\r", expect: "%1POWR=OK" }   # the action fails when it doesn't answer OK

- name: Art-Net: set channels 1-4 of universe 0
  when: { type: telegram, ga: 5/0/3, value: true }
  then:
    - { action: udp, host: "192.168.1.70:6454", hex: "41 72 74 2d 4e 65 74 00 00 50 00 0e 00 00 00 00 00 04 ff 80 00 ff" }
```

| Field | |
| --- | --- |
| `host` | `ip:port` or `name:port`. **The port is required and there are no placeholders in it:** an incoming message must not pick where to send. |
| `send` | the text, UTF-8. Use "double quotes" in YAML for `\r` and `\n`. May hold `{{placeholders}}`. |
| `hex` | bytes instead of text: `"50 57 4F 4E 0D"`, `"0x50,0x57"` or `"50574f4e0d"`. May hold placeholders that render to hex digits. Give exactly one of `send` and `hex`; at most 4096 bytes. |
| `expect` | `tcp` only: wait for a reply that contains this text. The action fails (and the failure is logged and counted) when it doesn't come before `timeout`. Without it the connection closes right after sending. |
| `timeout` | default `3s` |

- **UDP** is fire and forget: no reply is read. A broadcast address (`192.168.1.255:6454`, Art-Net's `2.255.255.255`) works with
  host networking, like [Wake-on-LAN](#wake-on-lan).
- **TCP** sends once per connection. A device that wants a login or several commands on one connection isn't covered; for most
  receivers and projectors, one command per connection works. PJLink with a password (class 1 authentication) is not supported.
- A [dry run](operations.md#dry-run-and-trace) shows the text that would be sent, including anything secret you put in it; nothing is sent.
- To read values from such a device, use its HTTP or MQTT interface, or the [`modbus`](#modbus-tcp) / [`snmp`](#snmp) triggers.

## DALI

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

The [importer](../README.md#start-from-your-ets-project) picks these DPTs up from the ETS project like any other.

```yaml
- name: DALI lamp failure -> push message
  when: { type: telegram, ga: 8/7/1, value: true }       # gateway's "lamp failure" object (DPT 1.005)
  cooldown: 1d
  then:
    - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "DALI lamp failure in the office" }
```

DALI without KNX needs a DALI gateway with an IP side; if it offers MQTT or HTTP, use the recipes above.
