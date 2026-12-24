# Devices and protocols

- [ONVIF events](#onvif-events)
- [Polling HTTP APIs](#polling-http-apis)
- [SNMP](#snmp)
- [WLED](#wled)
- [Philips Hue](#philips-hue)
- [Wake-on-LAN](#wake-on-lan)
- [TCP and UDP](#tcp-and-udp)
- [DALI](#dali)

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
- To read values from such a device, use its HTTP or MQTT interface, or the [`modbus`](energy-devices.md#modbus-tcp) / [`snmp`](#snmp) triggers.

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
