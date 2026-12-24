# Recipes

- [Recipes: heat pumps and PV](#recipes-heat-pumps-and-pv)
- [Recipes: wallboxes](#recipes-wallboxes)
- [Recipes: PV inverters and batteries over Modbus (Victron, Huawei)](#recipes-pv-inverters-and-batteries-over-modbus-victron-huawei)
- [Recipes: Shelly, Zigbee2MQTT, Tasmota](#recipes-shelly-zigbee2mqtt-tasmota)
- [Recipes: weather stations (Ecowitt)](#recipes-weather-stations-ecowitt)
- [Recipes: door intercoms and cameras](#recipes-door-intercoms-and-cameras)
- [Recipes: push and chat messages](#recipes-push-and-chat-messages)
- [Recipes: Sonos](#recipes-sonos)
- [Recipes: air conditioning](#recipes-air-conditioning)
- [Recipes: voice assistants (Alexa, Google Home, Apple)](#recipes-voice-assistants-alexa-google-home-apple)
- [Recipes: floor heating](#recipes-floor-heating)
- [Recipes: media players (Plex, Jellyfin, Spotify)](#recipes-media-players-plex-jellyfin-spotify)
- [Recipes: Starlink](#recipes-starlink)
- [Recipes: DIY ideas](#recipes-diy-ideas)
- [Recipes: LaMetric Time](#recipes-lametric-time)
- [Recipes: Stream Deck](#recipes-stream-deck)
- [Recipes: air quality meters](#recipes-air-quality-meters)
- [Recipes: more local devices](#recipes-more-local-devices)

## Recipes: heat pumps and PV

### Safety with heavy loads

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
- **Not on battery:** with a [grid monitor](monitors.md#grid-monitor-power-outages), add `if: { grid: up }` so heavy loads never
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
3. **Modbus TCP with the vendor's register list** ([Modbus TCP](energy-devices.md#modbus-tcp)). Start with read-only triggers;
   write setpoints only after checking register, format and scale against the manual, and limit them with
   `above`/`below` on the trigger. Some heat pumps store holding registers in flash: don't write them every
   minute (use `cooldown`, and write only on change).

### Buderus, Bosch, Junkers via EMS-ESP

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

**PV without Modbus:** some inverters offer a local HTTP API, which the [`http` trigger](devices.md#polling-http-apis)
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

## Recipes: wallboxes

Wallboxes have no common local API. Most speak one of: **Modbus TCP** (ABL, Alfen, Mennekes, Webasto, Vestel,
KEBA, boxes with a Phoenix Contact controller, each with its own register list), a **local HTTP/MQTT API**
(go-e, openWB, Tinkerforge WARP, cFos), or **OCPP** to a backend. Some vendors sell a KNX gateway; then
it's plain group addresses. knx-actions reads all of the local ones with existing triggers, so "car plugged
in", "charging started" and "charging done" become events, and writes them with `mqtt`, `webhook` and
`modbus` actions.

**OCPP:** if the box can be pointed at an OCPP 1.6J backend (most can, in the web UI or the installer app),
knx-actions can be that backend: status, sessions and meter values as triggers, start/stop and the current limit
as an action, one config for every brand. See [OCPP wallboxes](energy-devices.md#ocpp-wallboxes) (incl. PV surplus and cheapest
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

**KEBA KeContact P20 / P30 (UDP, port 7090):** the box takes short text commands over UDP once its UDP interface is switched on (DIP
switch, see the manual). The [`udp` action](devices.md#tcp-and-udp) sends them; it doesn't read the answer, so use it for commands and
get the state from the box's Modbus or from evcc.

```yaml
- name: Grid unstable -> KEBA down to 6 A
  when: { type: grid, event: unstable }
  then:
    - { action: udp, host: "192.168.1.82:7090", send: "curr 6000" }      # milliamps, 6000-32000

- name: Night -> KEBA enabled
  when: { type: schedule, at: "22:00" }
  then:
    - { action: udp, host: "192.168.1.82:7090", send: "ena 1" }          # "ena 0" disables charging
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

**Not covered:** EEBus, and cloud-only APIs (Easee, Zaptec, Wallbox). OCPP: see [OCPP wallboxes](energy-devices.md#ocpp-wallboxes)
(the box talks to *one* backend, so knx-actions then replaces the vendor cloud or company billing).

## Recipes: PV inverters and batteries over Modbus (Victron, Huawei)

SMA, Fronius, SolarEdge and others speak [SunSpec](energy-devices.md#sunspec-pv-inverters-and-meters), where you name the value and
the register table is built in. **Victron** and **Huawei** have their own register lists, so you give the register, its format and
its scale in a plain [`modbus` trigger](energy-devices.md#modbus-tcp). The tables below are a starting point; **check the register
numbers, units and signs against the manual of your firmware** (they change between models and versions) and against the vendor's app once.

**Victron (Cerbo GX, Venus OS):** switch on *Settings -> Services -> Modbus/TCP*. The `system` service (the whole installation) is unit `100`
on port 502, registers are holding registers; Victron's "CCGX-Modbus-TCP-register-list" has every register.

| Value | Register | Format, scale | Note |
| --- | --- | --- | --- |
| Battery voltage | 840 | `uint16`, `scale: 0.1` | V |
| Battery current | 841 | `int16`, `scale: 0.1` | A, positive = charging |
| Battery power | 842 | `int16` | W, positive = charging |
| Battery state of charge | 843 | `uint16` | % |
| Grid power L1, L2, L3 | 820, 821, 822 | `int16` | W, positive = from the grid |
| Consumption L1, L2, L3 | 817, 818, 819 | `uint16` | W |
| PV power on the DC side | 850 | `uint16` | W |

```yaml
- name: Victron battery state of charge -> KNX (DPT 5.001)
  when: { type: modbus, host: 192.168.1.90, unit: 100, register: 843, every: 30s }
  then:
    - { action: write, ga: 7/8/1, value: "{{value}}" }

- name: Battery below 15 % -> heating rod off
  when: { type: modbus, host: 192.168.1.90, unit: 100, register: 843, every: 30s, below: 15, for: 5m }
  then:
    - { action: write, ga: 7/3/1, value: false, verify: { ga: 7/3/11 } }

- name: Grid import above 3 kW for 5 minutes -> push
  when: { type: modbus, host: 192.168.1.90, unit: 100, register: 820, format: int16, every: 15s, above: 3000, for: 5m }
  then:
    - { action: notify, to: phone, message: "Importing {{value}} W on L1" }
```

Writing (the ESS grid setpoint) is possible with the [`modbus` action](energy-devices.md#modbus-tcp), but a wrong value drains or overcharges the
battery: read the register list's notes on it first, keep a `cooldown`, and see [Safety with heavy loads](#safety-with-heavy-loads).

**Huawei SUN2000 (with or without LUNA2000 battery):** Modbus TCP is off by default and has to be switched on by the installer (on the inverter
or the SDongle; port 502, unit `0` or `1`, try both). 32-bit values need `format: int32` or `uint32`.

| Value | Register | Format, scale | Note |
| --- | --- | --- | --- |
| Active power (AC out) | 32080 | `int32` | W |
| Input power (PV) | 32064 | `int32` | W |
| Daily energy yield | 32114 | `uint32`, `scale: 0.01` | kWh |
| Meter active power | 37113 | `int32` | W, Huawei counts feed-in as positive: check against the app |
| Battery charge / discharge power | 37001 | `int32` | W, positive = charging |
| Battery state of charge | 37004 | `uint16`, `scale: 0.1` | %; newer firmware also has it at 37760 |

```yaml
- name: Huawei PV input power -> KNX (DPT 14.056, W)
  when: { type: modbus, host: 192.168.1.91, unit: 1, register: 32064, format: int32, every: 30s }
  then:
    - { action: write, ga: 7/8/2, value: "{{value}}" }
```

- **One client at a time:** inverters and GX devices handle only a few Modbus connections. Don't poll faster than you need (15-30 s), and keep
  Home Assistant, evcc and knx-actions from all polling the same registers.
- **Growatt, Sungrow, Kostal and others:** the same way. Take the register, format and scale from the vendor's "Modbus protocol" PDF.
  Many sit behind an RS485 gateway: the register numbers are the same, the host is the gateway.

## Recipes: Shelly, Zigbee2MQTT, Tasmota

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

**Shelly Gen1** (Shelly 1, 1PM, 2.5, Plug S, ...; HTTP is the plain relay URL, MQTT uses `shellies/<id>/...`):

```yaml
- name: KNX switch on -> Shelly Gen1 relay
  when: { type: telegram, ga: 7/0/3, value: true }
  then:
    - { action: webhook, method: GET, url: "http://192.168.1.61/relay/0?turn=on" }

- name: KNX switch off -> Shelly Gen1 relay
  when: { type: telegram, ga: 7/0/3, value: false }
  then:
    - { action: webhook, method: GET, url: "http://192.168.1.61/relay/0?turn=off" }

- name: Shelly Gen1 power -> KNX (DPT 14.056, W)
  when: { type: mqtt, topic: shellies/shelly1pm-ABC123/relay/0/power }
  then:
    - { action: write, ga: 7/0/4, value: "{{value}}" }

# the same over MQTT: { action: mqtt, topic: shellies/shelly1pm-ABC123/relay/0/command, payload: "on" }   (or "off", "toggle")
```

**A Shelly input or button into a rule** works with its action URLs (Gen1) or webhooks (Gen2) in the Shelly's web UI. Each one is a plain GET to
an [incoming webhook](notifications.md#incoming-webhooks) with `get: true`; put your own `event` parameter in the URL and filter on it:

```yaml
webhooks:
  shelly: { token: "${SHELLY_HOOK_TOKEN}", get: true }

rules:
  - name: Shelly button long press -> all lights off
    when: { type: webhook, hook: shelly, query: event, value: long }       # http://knx-actions:8080/hooks/shelly?token=...&event=long
    then:
      - { action: write, ga: 1/0/0, value: false }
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

**Tasmota, more:** sensor values come in `tele/<topic>/SENSOR` as JSON, availability in `tele/<topic>/LWT` (`Online` / `Offline`); the
HTTP command interface is a GET.

```yaml
- name: Tasmota plug power -> KNX (DPT 14.056, W)
  when: { type: mqtt, topic: tele/coffee_plug/SENSOR, path: ENERGY.Power }
  then:
    - { action: write, ga: 7/1/3, value: "{{value}}" }

- name: Tasmota plug offline -> push
  when: { type: mqtt, topic: tele/coffee_plug/LWT, value: Offline }
  then:
    - { action: notify, to: phone, message: "Coffee plug is offline" }

- name: KNX scene -> Tasmota over HTTP (no MQTT)
  when: { type: telegram, ga: 7/1/4, value: true }
  then:
    - { action: webhook, method: GET, url: "http://192.168.1.62/cm?cmnd=Power%20On" }      # add &user=admin&password=${TASMOTA_PW} if set
```

**ESPHome** (MQTT: `<topic_prefix>/<domain>/<name>/state`, switches and lights take `.../command`; the prefix defaults to the node name, the name is lower case with underscores):

```yaml
- name: ESPHome door contact open -> KNX
  when: { type: mqtt, topic: garage-node/binary_sensor/garage_door/state, value: "ON" }
  then:
    - { action: write, ga: 2/1/5, value: true }

- name: ESPHome door contact closed -> KNX
  when: { type: mqtt, topic: garage-node/binary_sensor/garage_door/state, value: "OFF" }
  then:
    - { action: write, ga: 2/1/5, value: false }

- name: KNX -> ESPHome relay
  when: { type: telegram, ga: 7/2/1, value: true }
  then:
    - { action: mqtt, topic: garage-node/switch/pump/command, payload: "ON" }

# without MQTT: ESPHome's web_server has a REST API (GET /sensor/<id> -> {"value": 21.3, ...}, POST /switch/<id>/turn_on)
- name: ESPHome temperature (REST) -> KNX
  when: { type: http, url: "http://192.168.1.63/sensor/garage_temperature", path: value, every: 1m }
  then:
    - { action: write, ga: 4/3/1, value: "{{value}}" }
```

## Recipes: weather stations (Ecowitt)

Ecowitt gateways (GW1100, GW2000, WS3910, ...) and consoles that offer the same upload upload to a "custom server": in the WS View Plus app under
*Weather Services -> Customized*, choose the **Ecowitt** protocol, enter your knx-actions host, the port (`8080` by default), the upload
interval and a path. That is an HTTP POST with form fields (`tempf`, `humidity`, `windspeedmph`, `windgustmph`, `uv`, `rainratein`,
`dailyrainin`, `baromrelin`, `soilmoisture1`, ... in US units, plus the station's `PASSKEY`), which is exactly an
[incoming webhook](notifications.md#incoming-webhooks). Form values are text; `above` and `below` read them as numbers.

```yaml
webhooks:
  weather: { token: "${WEATHER_HOOK_TOKEN}" }      # at least 16 characters

rules:
  - name: Gust above 35 mph -> awning in
    when: { type: webhook, hook: weather, path: windgustmph, above: 35 }
    then:
      - { action: write, ga: 3/1/1, value: true }                          # awning up
  - name: Station humidity -> KNX (DPT 9.007)
    when: { type: webhook, hook: weather, path: humidity }
    then:
      - { action: write, ga: 4/2/6, value: "{{value}}" }
  - name: Rain rate above 0 -> windows closed warning
    when: { type: webhook, hook: weather, path: rainratein, above: 0 }
    then:
      - { action: notify, to: phone, message: "It started to rain" }
```

- **The token:** the gateway can't send a header, so the token goes in the path field: `/hooks/weather?token=<token>`. Whether the app accepts a
  `?` in that field depends on the app version: test it once (the call shows up in the log and `/status`). If it refuses, let a reverse proxy
  (Caddy, nginx) rewrite a fixed path to `/hooks/weather` and add the `Authorization` header, and keep the port on your LAN.
- **Every update fires every rule without a filter** (every 16 to 60 seconds, as set in the app): give rules a `path` with `above` / `below` / `value`,
  and a `cooldown` on the ones that act. The webhook trigger has no `for`; to wait out a gust, write the value to a KNX object and use that.
- **Temperatures are in °F** in the Ecowitt protocol (`tempf`: 68 °F = 20 °C), wind in mph, rain in inches. Put the converted numbers in your
  thresholds, or take °C from the [`weather` feed](feeds.md#weather-and-forecast) for the same place.
- For a local-only path without a custom server, the gateway's own HTTP API (`http://<gateway>/get_livedata_info`) is a JSON document you can poll
  with an [`http` trigger](devices.md#polling-http-apis); its list layout is awkward (values with units in text), so the push is easier.

## Recipes: door intercoms and cameras

Doorbells, intercoms and security cameras tell others about a button press or motion in one of these ways:

| Device | How | Here |
|---|---|---|
| Reolink cameras, Reolink Video Doorbell | Webhook: HTTP POST with JSON on motion / AI detection (newer firmware; not for cameras behind an NVR) | `webhook` trigger, `path: alarm.type` |
| Akuvox, DoorBird, 2N, Hikvision, Dahua intercoms | "Action URL" / HTTP notification: a plain GET to a URL you enter, per event | `webhook` trigger on a hook with `get: true`, `query` |
| Most IP cameras and NVRs, Reolink behind an NVR | ONVIF events | `onvif` trigger ([ONVIF events](devices.md#onvif-events)) |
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

Cameras behind a Reolink NVR or Home Hub don't send webhooks: use [ONVIF events](devices.md#onvif-events) on the recorder.

## Recipes: push and chat messages

All of these are a `webhook` with the right URL and body. Secrets come from the environment; quote them
when they sit inside `{ }`.

ntfy, Pushover, Telegram and Gotify also have their own action: [`notify`](notifications.md#push-messages-and-acknowledgment)
(named targets, acknowledgment, escalation). Plain email has its own action: [`email`](notifications.md#email-smtp-imap).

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

**Apprise** ([apprise-api](https://github.com/caronc/apprise-api)) is one self-hosted container that sends to more than 90 services (Matrix,
Mattermost, Rocket.Chat, Home Assistant notifications, SMS gateways, email, ...) from one HTTP call. The service URLs, with their secrets,
stay in the Apprise container's config, not in knx-actions:

```yaml
# docker compose: apprise next to knx-actions
#   apprise: { image: caronc/apprise:latest, ports: ["8000:8000"], volumes: ["./apprise:/config"] }
# then create a config key "knx" in its web UI (http://host:8000/config) with your service URLs, optionally tagged

- action: webhook
  url: http://apprise:8000/notify/knx
  body: { title: "KNX", body: "Water alarm in the basement!", type: failure }      # type: info | success | warning | failure
```

Add `tag: urgent` to the body to reach only the URLs with that tag. It's for sending: acknowledgment and escalation stay with the
[`notify` action](notifications.md#push-messages-and-acknowledgment).

## Recipes: Sonos

Sonos speakers take UPnP commands on port 1400 of the local network: plain HTTP POSTs with an XML body. The
[webhook](notifications.md#webhooks) action sends them as they are; headers you set replace its default JSON `content-type`.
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
- **Announcements** (text to speech, with the old volume and music put back afterwards) are the [`say` action](speech.md#speech-text-to-speech).
  Playing other clips and resuming needs more calls than a webhook can do: use `say` with your own audio server, run a Sonos HTTP bridge such as
  [node-sonos-http-api](https://github.com/jishi/node-sonos-http-api) next to knx-actions and call its
  endpoints with `method: GET`, or use Home Assistant ([Home Assistant](integrations.md#home-assistant)).

## Recipes: air conditioning

There is no common standard for air conditioners, so the way in depends on the unit. Easiest first:

1. **A KNX HVAC gateway** (Intesis, MDT, Zennio, ekinex, ...), if one exists for your unit: then it's plain group
   addresses (on/off, setpoint, mode, fan) and `write`/`telegram` work as they do for any other device. Objects and
   data point types differ per gateway: use the ones from its manual.
2. **A Modbus gateway or module**: the `modbus` action, with the register list from the vendor.
3. **An IR dongle**, for any unit with a remote. An ESP32 or ESP8266 with an IR LED next to the indoor unit, running
   [Tasmota](https://tasmota.github.io/docs/Tasmota-IR/) (`IRHVAC`) or ESPHome (`climate_ir`), about 5-10 EUR. Both know
   100+ AC makes (IRremoteESP8266), run locally and take their commands over MQTT, which knx-actions already speaks.
   One dongle per room, with line of sight to the unit. Raw-code blasters (Broadlink, Zmote) also work, but one learned
   code per temperature and mode is clumsy.
4. **The unit's own local API** (e.g. Daikin's HTTP interface) through the `webhook` action. Cloud-only apps
   (MELCloud, ...) are not an option here.

There is no dedicated AC action yet: everything below uses the generic `mqtt`, `webhook` and `write` actions.
[`examples/18-air-conditioning.yaml`](../examples/18-air-conditioning.yaml) has a complete set of rules (thermostat,
PV surplus, pre-cooling, cheap prices, open window, away, night, maximum runtime).

### Safety with air conditioners

knx-actions does not protect the compressor, and an IR command can't be confirmed. Keep the unit's own protection
(minimum run and pause times) and its remote as the authority, and add:

- **Stable signal and hysteresis:** `for: 5m` on the trigger, and an off threshold 1-2 degrees away from the on threshold.
- **Pause between switchings:** `cooldown` of at least 10-15 minutes on every rule that switches the unit on or off.
  Don't send a new setpoint on every temperature change: change it on events (PV surplus, price block), with a `cooldown`.
- **Always an off rule and a maximum runtime.**
- **Windows:** switch off when a window is open (`for: 2m`), cooling an open room wastes energy and can cause condensation.
- **Stay within your circuit's allowed power;** split systems often need their own fuse.

### Tasmota IR dongle

`IRHVAC` takes the whole state as JSON each time (`Vendor`, `Model`, `Power`, `Mode`, `Temp`, `FanSpeed`, `SwingV`, `Quiet`,
`Econo`, ...), because an IR frame carries all of it at once. Find your `Vendor` and `Model` in the Tasmota IR documentation.

```yaml
- name: AC living room - cool to 24
  when: { type: telegram, ga: 2/1/1, above: 26, for: 5m }
  if: { variable: { ac: off }, state: [{ ga: 2/3/2, value: false }] }    # not running, window closed
  cooldown: 15m                                                         # compressor pause
  then:
    - action: mqtt
      topic: cmnd/ir-living/IRHVAC
      payload: { Vendor: DAIKIN, Model: 1, Power: "On", Mode: Cool, Temp: 24, FanSpeed: Auto }
    - { action: set, variable: ac, value: cool }
```

**IR is one way.** The unit can't report back, so a lost frame or someone using the remote leaves knx-actions with the
wrong picture. Keep the intended state in a [variable](conditions.md#house-mode-variables) (`ac: off | cool | ...`),
use it in `if.variable`, and send the state again every hour while it should be running. If the room has a power
meter or a temperature sensor, it tells you whether the unit really runs.

### KNX HVAC gateway

```yaml
- name: AC living room - cool to 24 (KNX gateway)
  when: { type: telegram, ga: 2/1/1, above: 26, for: 5m }
  cooldown: 15m
  then:
    - { action: write, ga: 2/4/3, value: 3 }               # mode: cool (DPT 20.105 standard table; many gateways differ)
    - { action: write, ga: 2/4/2, value: 24 }              # setpoint, DPT 9.001
    - { action: write, ga: 2/4/1, value: true, verify: { ga: 2/4/11 } }   # power on, confirmed by the status object
```

## Recipes: voice assistants (Alexa, Google Home, Apple)

What you want is usually one of three things. Pick the row, then the path below.

| I want ... | Path |
| --- | --- |
| "Alexa / Hey Google / Siri, turn on the kitchen light", dim it, close the blinds, ask for the temperature, with the lights as devices in the assistant's app | [A: Home Assistant and `entities`](#a-lights-as-devices-through-home-assistant-recommended) |
| "Hey Siri, movie night" / "I'm leaving", or a phone automation (arrive, leave, NFC tag) that runs rules | [B: Apple Shortcuts](#b-apple-shortcuts-siri-and-phone-automations) |
| Alexa without Home Assistant | [C: Alexa without Home Assistant (fauxmo)](#c-alexa-without-home-assistant) |
| Google Assistant phrases without Home Assistant | [D: Google without Home Assistant (IFTTT)](#d-google-assistant-without-home-assistant) |
| The house **speaking** on an Echo, Google or HomePod speaker | [E: speech on assistant speakers](#e-speech-on-echo-google-and-homepod-speakers) |

[`examples/20-voice-assistants.yaml`](../examples/20-voice-assistants.yaml) (entities) and
[`examples/21-voice-shortcuts-and-webhooks.yaml`](../examples/21-voice-shortcuts-and-webhooks.yaml) (rules for B-E) have everything
to copy. **Safety first:** a voice assistant can be triggered by anyone in earshot, a TV or a guest. Don't expose doors, locks,
garage doors, heaters or anything dangerous. Alexa and Google can ask for a voice PIN on locks and garage doors, use it, or leave them out.

### A: lights as devices through Home Assistant (recommended)

The only path where lights, blinds, sensors and scenes are real **devices** in the assistants' apps, with state, brightness,
groups and rooms, and the same set-up works for all three assistants.

1. **A broker and HA's MQTT integration** on the same broker knx-actions uses (the Mosquitto add-on, or `docker compose --profile mqtt up -d`).
2. **knx-actions:** add `mqtt.discovery: {}` and an `entities:` block (see [Entities](integrations.md#entities-home-assistant-discovery)
   and the example). Restart once (the `mqtt` section needs it); after that, entity changes apply on save.
3. **Check HA:** the entities show up under *Settings → Devices & services → MQTT*, one device each, named like the entity.
   Switch one from HA: the actuator must click. Use its wall switch: HA must follow (that needs the `state` GA).
4. **Hand them to the assistants,** all through Home Assistant, not knx-actions:
   - **Apple Home:** HA's *HomeKit Bridge* integration (local, free). Choose the entities, scan its pairing code in the Home app.
   - **Alexa and Google Home:** the easy way is *Home Assistant Cloud* (Nabu Casa, paid): switch on the Alexa / Google toggle and
     choose which entities to expose. Without it you run your own cloud skill (Alexa Smart Home skill, Google Home action): public
     HTTPS, an account-linking setup and a developer account. HA's docs describe both; that is a project of its own.
5. **Say it:** "turn on the kitchen light", "set the kitchen light to 40 percent", "close the living room blinds",
   "what is the living room temperature", "activate movie night" (scenes), "turn off all lights" (assistant groups),
   "set the living room heating to 21 degrees" (a `climate` entity: heating, floor heating or AC thermostat).

Notes:
- The name you give the entity is the name you say. Keep them short, distinct and pronounceable ("Kitchen light", not "KL OG 02").
  Alexa and Google group by room: set `area`.
- The assistants see HA's names, not the group addresses. Renaming in HA (or the assistant's app) is fine and only changes what you say.
- A rule can react to voice commands too: HA's command arrives on `knx-actions/<id>/set` (`when: { type: mqtt, topic: knx-actions/kitchen_light/set, value: "ON" }`).
- It adds HA to the chain (broker, HA, then cloud or HomeKit). If HA is down, voice stops working; the wall switches never depend on it.

### B: Apple Shortcuts, Siri and phone automations

No Home Assistant needed: an iPhone / iPad / Mac / HomePod runs a shortcut, the shortcut calls a knx-actions
[webhook](notifications.md#incoming-webhooks), a rule does the rest. **The shortcut's name is the Siri phrase:** "Hey Siri, movie night".

1. knx-actions: a hook and a rule per scene (below).
2. Shortcuts app → new shortcut → action **Get Contents of URL**: URL `https://knx.example.org/hooks/phone` (or `http://<host>:8080/hooks/phone`
   at home), *Method* POST, *Headers* `Authorization` = `Bearer <your token>`, *Request Body* JSON with `scene` = `movie`.
3. Name it "Movie night". Say it, tap it, or put it on the home screen. HomePod and Apple Watch run shortcuts too.
4. **Personal automations** run the same shortcut by themselves: *When I arrive / leave* (a place), *Time of day*, *NFC tag* (stick one on the
   bedside table: "Good night"), *CarPlay connects*, *Charger connected*. No need to open anything.

```yaml
webhooks:
  phone: { token: "${PHONE_TOKEN}" }                    # openssl rand -hex 32

rules:
  - name: Shortcut "Movie night"
    when: { type: webhook, hook: phone, path: scene, value: movie }
    then:
      - { action: write, ga: 5/1/3, value: 2 }          # KNX scene 3
  - name: Shortcut "Good night" (NFC tag at the bed)
    when: { type: webhook, hook: phone, path: scene, value: night }
    then:
      - { action: set, variable: mode, value: sleep }
      - { action: write, ga: 1/0/0, value: false }      # all lights off
```

Away from home the shortcut needs a public HTTPS URL: put knx-actions behind a reverse proxy that exposes **only `/hooks/`**, or let the
shortcut call it only over your VPN. The token is the password: keep it out of screenshots and shared shortcuts.

### C: Alexa without Home Assistant

Echo devices discover cheap "smart plugs" on the LAN. [fauxmo](https://github.com/n8henrie/fauxmo) pretends to be a few of them
and makes an HTTP call when Alexa switches one. Point that at a knx-actions hook that allows GET. A small Python service next to
knx-actions (or on the same host); Alexa sees plugs, not dimmable lights.

```json
{
  "FAUXMO": { "ip_address": "auto" },
  "PLUGINS": {
    "SimpleHTTPPlugin": {
      "DEVICES": [
        { "name": "kitchen light", "port": 52001, "method": "GET",
          "on_cmd":  "http://localhost:8080/hooks/alexa?token=<token>&cmd=kitchen_on",
          "off_cmd": "http://localhost:8080/hooks/alexa?token=<token>&cmd=kitchen_off" },
        { "name": "movie night", "port": 52002, "method": "GET",
          "on_cmd":  "http://localhost:8080/hooks/alexa?token=<token>&cmd=movie",
          "off_cmd": "http://localhost:8080/hooks/alexa?token=<token>&cmd=movie_off" }
      ]
    }
  }
}
```

```yaml
webhooks:
  alexa: { token: "${ALEXA_TOKEN}", get: true }        # get: true: fauxmo can only call URLs

rules:
  - name: Alexa - kitchen light on
    when: { type: webhook, hook: alexa, query: cmd, value: kitchen_on }
    then:
      - { action: write, ga: 1/1/2, value: true }
  - name: Alexa - kitchen light off
    when: { type: webhook, hook: alexa, query: cmd, value: kitchen_off }
    then:
      - { action: write, ga: 1/1/2, value: false }
```

"Alexa, turn on the movie night" works like a switch: it can be a scene (on = scene, off = another rule).

- Put `fauxmo` on the same LAN as the Echo (host networking in Docker; discovery is multicast). The token travels in the URL
  between two services on one host: keep it on `localhost`.
- **Untested here:** fauxmo's options change between versions, and Amazon has restricted unknown plug emulation on some newer Echo
  models and firmware. Check fauxmo's README and try a plug first. If discovery fails, use path A.

### D: Google Assistant without Home Assistant

Google no longer lets you add an own smart-home device with a few lines: its route is a cloud action (developer account, OAuth, a public server).
The light-weight way is **IFTTT**: applet "If *Google Assistant*: say a simple phrase, then *Webhooks*: make a web request".

- URL `https://knx.example.org/hooks/phone?token=<token>` (POST, content type JSON, body `{"scene": "movie"}`): the same hook as in B.
- It needs knx-actions reachable from the internet (reverse proxy, **only `/hooks/`**), and a plan that allows the applets you need:
  IFTTT has limited what the free plan includes, check its current terms. Phrases, not devices: "Hey Google, movie night", no dimming by percent.
- For real Google Home devices use path A.

### E: speech on Echo, Google and HomePod speakers

The [`say` action](speech.md#speech-text-to-speech) speaks on Sonos and on anything that takes text. For assistant speakers, hand the text to
Home Assistant, which knows how to talk to them (its own `tts.speak` for Google and Apple/AirPlay speakers, an Alexa add-on for Echo):

```yaml
speech:
  speakers:
    echo:    { type: http, url: http://ha.local:8123/api/services/notify/alexa_media_kitchen_echo, headers: { Authorization: "Bearer ${HA_TOKEN}" }, body: { message: "{{text}}", data: { type: tts } } }
    google:  { type: http, url: http://ha.local:8123/api/services/tts/speak, headers: { Authorization: "Bearer ${HA_TOKEN}" }, body: { entity_id: tts.home_assistant_cloud, media_player_entity_id: media_player.kitchen_display, message: "{{text}}" } }
    homepod: { type: http, url: http://ha.local:8123/api/services/tts/speak, headers: { Authorization: "Bearer ${HA_TOKEN}" }, body: { entity_id: tts.piper, media_player_entity_id: media_player.homepod_living, message: "{{text}}" } }
```

The service and entity names here are examples: take yours from HA (*Developer tools → Actions*). The Alexa one needs the community "Alexa Media Player"
add-on, which is unofficial and has broken before. Announcements on these speakers don't return the music to where it was: that is up to HA.

## Recipes: floor heating

Hydronic floor heating on KNX: a room thermostat per room, and a **heating actuator** (6-12 channels) that opens the thermal
valves. The thermostat measures, decides and sends its controller value to the actuator. **Keep it that way.** knx-actions does not
replace the control loop: it changes the thermostats' *mode* (and the central *enable*) when something happens in the house.

**Voice and app control:** a [`climate` entity](integrations.md#entities-home-assistant-discovery) per room puts each thermostat into Home Assistant (and, through
it, Alexa, Google Home and Apple Home) with its target temperature, current temperature, on/off, the HVAC mode as a preset, and "heating" while the valve is open.
[`examples/20-voice-assistants.yaml`](../examples/20-voice-assistants.yaml) has one; the rules below then add the automation on top.

[`examples/22-floor-heating.yaml`](../examples/22-floor-heating.yaml) has the rules: away and vacation, an open window, workdays and holidays,
the summer lockout, frost, PV surplus and cheap electricity, and watchdogs.

### The objects

Names and data point types differ per thermostat brand: take them from its application manual. Common ones:

| Object | DPT | Use |
| --- | --- | --- |
| HVAC mode | 20.102 | `0` Auto (the thermostat's own schedule), `1` Comfort, `2` Standby, `3` Economy, `4` Building protection (frost only) |
| Heating enable / disable | 1.003 | `true` enabled, `false` disabled. Often central (all thermostats listen to one GA) |
| Mode switches | 1.001 | Some thermostats have separate comfort / standby / economy / protection switches instead of 20.102 |
| Setpoint (comfort, base) | 9.001 | Writing it repeatedly can wear the thermostat's memory on some models: prefer a mode change |
| Setpoint shift | 6.010 or 9.002 | Depends on the model |
| Room temperature, floor temperature | 9.001 | In: triggers and watchdogs |
| Window contact | 1.019 | In: open window |
| Actuator fault, valve error | 1.001 | In: short circuit, valve fault (if your actuator reports it) |

A **central "all rooms" HVAC mode GA** that every thermostat listens to is the common way: one `write` changes the whole house.
Per-room GAs are for exceptions (a window, a bathroom that warms up before the alarm).

### What to automate, and what not

- **Away and vacation:** economy after a few hours away (not at once), building protection on vacation, the thermostats' `Auto` when you are back.
- **Open window:** that room to building protection after a few minutes, back to `Auto` when closed (only in house mode "home": don't undo an away or vacation mode).
- **Workdays and holidays:** warm the bathroom floor before the alarm on workdays (`if.holiday: false`), not on holidays or weekends.
- **Summer lockout:** disable heating (central enable) when the outdoor temperature average of two days is above about 18 °C, enable it again below 14 °C
  (a gap, so it doesn't flip). Needs `history` on the outdoor temperature. **Always a frost rule next to it**, so a cold night in May turns heating back on.
- **PV surplus and cheap hours** (heat pump or electricity): a mode change to Comfort for a while stores heat in the screed, like a battery.
  No setpoint is written, a `cooldown` keeps it from flipping, and a safety net ends it if a restart dropped the waiting `delay`.
- **Watchdogs:** a thermostat that stopped sending, a room that stays cold for hours, an actuator fault, a floor sensor above its limit.
- **Don't** automate setbacks of a few degrees for a few hours: a screed floor needs hours to warm and cool, so they save nothing and the room is
  cold when you need it. Use the thermostat's own night schedule, and the rules above for the exceptions.
- **Valve protection** (the monthly purge against stuck valves) is a setting of the actuator: use that, not a rule.

### Safety

- **Frost protection must stay.** The summer lockout always comes with the frost rule; building protection is the lowest mode, not "off".
- Keep the hardware limits: the thermostat's floor temperature limit, the manifold's high-limit thermostat, the heat source's own protection.
  knx-actions is convenience, not a safety device.
- A boost needs a stable signal (`for`), a `cooldown`, and an end (a `delay` plus a daily safety net, because a restart drops a waiting `delay`).
- **Electric floor heating** (mats switched or PWM-controlled by an actuator) is a different thing: it draws kilowatts per room. Read
  [Safety with heavy loads](#safety-with-heavy-loads), stagger the rooms, and don't use the PV-battery trick without limits.


## Recipes: media players (Plex, Jellyfin, Spotify)

Lights that follow the film, a quiet kitchen when the music stops. The player is a trigger, no code needed in knx-actions:
[`examples/23-media-players.yaml`](../examples/23-media-players.yaml) has the rules.

| Player | How it reaches knx-actions | Notes |
| --- | --- | --- |
| **Plex** | The [`http` trigger](devices.md#polling-http-apis) polls `/status/sessions` with `Accept: application/json`; `path: MediaContainer.Metadata.0.Player.state` is `playing` / `paused` / `buffering`, `MediaContainer.size` the number of sessions | Needs your `X-Plex-Token` (`${PLEX_TOKEN}`). No Plex Pass needed; Plex's own webhooks are multipart and are not used. `Metadata.0` is the first session only; while nothing plays the key is missing, which never matches `value: playing` |
| **Jellyfin / Emby** | The **Webhook** plugin POSTs JSON to `/hooks/<name>` (`PlaybackStart`, `PlaybackStop`, ...: the plugin lists its notification types) | Put a bearer token header in the plugin's destination. Template fields: `{{NotificationType}}`, `{{DeviceName}}`, `{{Name}}`, `{{NotificationUsername}}` (the plugin's own syntax) |
| **Spotify Connect** | `librespot` or `spotifyd` run an `onevent` script on every player event; the script POSTs `{"event": "$PLAYER_EVENT"}` to `/hooks/spotify` | No Spotify login in knx-actions (their API needs OAuth with refresh tokens). Works for a speaker you run yourself, not for the Spotify app playing elsewhere |
| **Kodi, MPD, Volumio, Music Assistant** | Their MQTT or HTTP status: an [`mqtt`](triggers.md) trigger or the `http` poll again | Kodi: JSON-RPC `Player.GetActivePlayers` with a POST body in the `http` trigger |
| **Sonos** | Not a trigger (it can't push). Poll with an `http` trigger on `node-sonos-http-api` (`/<room>/state`, `path: playbackState`) | `say` and `sound` already put the music back after an announcement |

- Use `for` to ride out short gaps (a new episode starting is not "stopped"), and `mode: restart` for timers that a new "playing" should reset.
- Poll the server's LAN address every 5 to 10 seconds; Plex and Jellyfin answer in milliseconds. Don't poll cloud APIs this fast.
- A webhook's token is the password to fire the rule: keep `/hooks/` on your LAN, and nothing safety-relevant (doors, locks) behind a media event.


### Lights that dance to the music (WLED audio reactive)

[WLED](devices.md#wled) has effects that react to sound (marked with a note symbol in its effect list: Gravimeter, Freqmap, Ripple Peak, ...). Analysing
the audio is done **on the WLED side**, not by knx-actions: that is real-time work (dozens of packets a second) tied to an audio device, which a rule
engine should stay out of. What knx-actions does is the part only it knows: *when* the stripe should react, and what it shows the rest of the time.

Two ways to give WLED the sound (see the WLED docs, "Audio Reactive" and "Sync interfaces"):

| Source of the sound | Set up |
| --- | --- |
| **WLED listens itself** | An ESP32 build with the Audio Reactive usermod and a microphone (I2S, e.g. INMP441) or a line-in. Nothing else needed |
| **The music machine sends it** | The computer or Pi that plays the music (the one running librespot, Plex Amp, Kodi, ...) runs a sender such as WLEDAudioSync, which sends WLED's sound sync packets over UDP (multicast `239.0.0.1`, port `11988`). Set the stripe's Sync Interfaces to **receive** sound. The sender and the stripe must be on the same network segment; knx-actions isn't in this path |

Then save two presets on the stripe (one with an audio-reactive effect, one for normal light) and let the player events switch them:

```yaml
- name: Music plays - stripe goes audio reactive
  when: { type: webhook, hook: spotify, path: event, value: playing }
  if: { between: [sunset, "01:00"] }
  then:
    - { action: wled, host: 192.168.1.50, preset: 7 }       # preset 7: Gravimeter, saved in WLED

- name: Music stopped - stripe back to normal
  when: { type: webhook, hook: spotify, path: event, value: stopped }
  then:
    - { action: wled, host: 192.168.1.50, preset: 1 }       # preset 1: warm white
```

- The preset holds the effect, its colors, speed and sensitivity; change them in WLED, not in the rules. Without presets, `effect: <id>` and `state: { ... }` in the
  `wled` action set the effect and any raw [JSON API](https://kno.wled.ge/interfaces/json-api/) field.
- A paused player usually isn't "stopped": use `paused` for a calmer preset, and `for` to ride out the gap between two tracks.
- The same events can start a party mode (`set` a [variable](conditions.md#house-mode-variables)) that other rules look at: dim the ceiling, close the blinds.
- Audio-reactive effects need an ESP32 build of WLED (not the ESP8266). A sender that isn't running makes the effect sit still: the stripe doesn't know why, and neither does knx-actions.


## Recipes: Starlink

The dish knows more than "the internet is down": its state, how much of the sky is blocked, latency, packet loss and its own alerts.
Its local API is **gRPC** on `192.168.100.1` (protobuf, not JSON over HTTP), so an `http` trigger can't read it, and knx-actions doesn't speak it:
hand-written protobuf for an undocumented API that changes with the firmware isn't worth carrying. A community tool does the talking and
publishes the values to MQTT, and knx-actions reads them like any other MQTT device. [`examples/27-starlink.yaml`](../examples/27-starlink.yaml) has the rules.

```yaml
# compose.yaml next to knx-actions: starlink-grpc-tools by sparky8512 (a separate program, built from its repository)
  starlink:
    build: https://github.com/sparky8512/starlink-grpc-tools.git
    restart: unless-stopped
    network_mode: host          # reaches the dish at 192.168.100.1 and your MQTT broker
    command: ["python3", "dish_grpc_mqtt.py", "--hostname", "192.168.1.5", "status", "alert_detail"]   # broker; check the tool's README (-h) for the current flags
```

1. **Reach the dish.** `192.168.100.1` answers on the dish's own network. Behind the Starlink router that is the default; with a third-party router or
   bypass mode you need a route to `192.168.100.0/24` out of the WAN port (many routers have a "Starlink" setting for it), and the machine running the sidecar must use it.
2. **Look at what it publishes:** `mosquitto_sub -h <broker> -t 'starlink/#' -v`. The example uses topics like
   `starlink/dish_status/<dish id>/state` and field names such as `fraction_obstructed`, `pop_ping_latency_ms`, `pop_ping_drop_rate` and `alert_is_heating`:
   these come from the tool's output, which can change between its versions, so copy the real ones from your own `mosquitto_sub`.
3. **Write the rules** on those topics with the [`mqtt` trigger](triggers.md): `value: SEARCHING` + `for: 3m`, `above: 0.05` + `for: 10m`, ... A trigger with `for`
   needs one topic (the dish's id in it), no wildcard. The `silent` trigger takes a wildcard and tells you the sidecar or the dish stopped talking.

What is worth doing with it:

- **Failover:** the dish searching for satellites for a few minutes switches on an LTE backup router (a KNX switch channel that powers it), and off again once it is connected for a while.
- **Blame the right thing:** the dish's state, the [`reachable` monitor](monitors.md#reachability-internet-servers) and `if.ups` together say whether it is the dish, the provider, the router or a power cut at home.
- **Obstruction and snow:** a rising `fraction_obstructed`, with a cold outdoor temperature (`if.weather`), is snow or ice on the dish before the connection suffers.
- **History:** the sidecar tool also exports to InfluxDB and Prometheus; use those for graphs. knx-actions' own [history](conditions.md#history-recorded-values) records KNX, weather and polled values, not MQTT payloads.
- The dish **can't be switched off or rebooted** from here: the tool reads the status, and the dish's own app is for settings. A reboot is a KNX switch actuator on its power supply (a dish restarts on its own after power returns, and takes minutes to find the satellites again).

## Recipes: DIY ideas

Small, playful rules over the normal blocks, all in [`examples/31-diy-ideas.yaml`](../examples/31-diy-ideas.yaml).

| Idea | Blocks |
| --- | --- |
| Bus countdown lamp: green, yellow, red as your bus nears | [`departure`](feeds.md#public-transport-departures) `field: in`, `wled` |
| Caller theme songs: a jingle per person | `call` trigger, [`sound`](speech.md#sounds-the-sound-action) with your own `file` |
| Plane spotter voice: the house names the flight overhead | [`aircraft`](feeds.md#aircraft-and-drones-ads-b), `say` |
| Laundry line advisor: hang it out, or not | [`appliance`](monitors.md#appliances-washer-dryer-dishwasher), `if.weather` `nextHour.rain`, `say` |
| Thirsty plant drama | `mqtt` soil sensor with `for`, `say` |
| Egg timer on a wall button: 7 presses, 7 minutes | [`presses`](triggers.md#watchdogs-and-sequences), `delay: { for: "{{count}}m" }` |

**Non-smart devices can be made smart as long as you can measure them.** A washer without any network still says when
it is done, because a metering actuator or a smart plug sees its power draw. The same works for a coffee machine, a
3D printer, a pump or a charger ([appliances](monitors.md#appliances-washer-dryer-dishwasher),
[maintenance counters](monitors.md#maintenance-counters)); contacts, soil or vibration sensors do it for other things.
Mind the rating of the plug or channel before you put a heavy load behind it.

## Recipes: LaMetric Time

The [LaMetric Time](https://lametric.com) clock takes notifications over its local HTTP API, so it is a `webhook` action:
icon, text, sound, priority. Rules: [`examples/32-lametric-and-stream-deck.yaml`](../examples/32-lametric-and-stream-deck.yaml).

1. Get the device's API key (devices page of your LaMetric developer account) and its IP address.
2. Put the login into the environment: `LAMETRIC_BASIC=$(printf 'dev:<API key>' | base64 -w0)`.
3. Send:

```yaml
- action: webhook
  url: http://192.168.1.70:8080/api/v2/device/notifications
  headers: { Authorization: "Basic ${LAMETRIC_BASIC}" }
  body:
    priority: info                              # info | warning | critical
    model:
      frames: [{ icon: 2867, text: "{{value}} C" }]   # icon numbers: see the gallery below
      sound: { category: notifications, id: cat }
```

Find icon numbers in the [LaMetric icon gallery](https://developer.lametric.com/icons).

`cycles: 0` in `model` keeps a message until it is dismissed on the clock. Plain HTTP on port 8080 is for your own
network; the clock's HTTPS port has a self-signed certificate, which the `webhook` action refuses. First-generation
clocks may log in differently.

## Recipes: Stream Deck

A Stream Deck hangs on a PC, knx-actions runs on a server. The keys only need to call an
[incoming webhook](notifications.md#incoming-webhooks); nothing of knx-actions is installed on the PC.

```
POST http://<server>:8080/hooks/deck
Authorization: Bearer <DECK_TOKEN>
Content-Type: application/json

{"key": "night"}
```

- **Elgato's app:** use a plugin that sends HTTP requests with headers and a body (for example API Ninja or Web Requests).
  The built-in "Website" action can only GET: then set `get: true` on the hook and use
  `http://<server>:8080/hooks/deck?token=<token>&key=night` with `query: key` instead of `path: key` in the rules.
  The token is then part of the URL, so it can end up in logs.
- **[Bitfocus Companion](https://bitfocus.io/companion)** (free, open source; runs on the PC or on a small server with the
  Stream Deck plugged into it): its "Generic HTTP" connection sends the request above. It can also show state:
  create a custom variable there, let a rule set it (`POST http://<companion>:8000/api/custom-variable/<name>/value?value=...`)
  and color the key from the variable. Companion only listens locally by default: change its GUI interface setting if
  knx-actions runs on another machine. Its HTTP API has no password, so keep it inside your network.
- **Safety:** whoever sits at the desk can press the keys. No doors, locks or garage doors.

## Recipes: air quality meters

Meters with a local API or Zigbee need no cloud: an [`http`](devices.md#polling-http-apis) or `mqtt` trigger reads them.
Rules: [`examples/33-air-quality.yaml`](../examples/33-air-quality.yaml). For outdoor air without any sensor see
[weather and forecast](feeds.md#weather-and-forecast) (`air.pm25`, pollen).

| Meter | How knx-actions reads it | Useful fields |
| --- | --- | --- |
| [AirGradient](https://github.com/airgradienthq/arduino/blob/master/docs/local-server.md) | `GET http://<meter>/measures/current` | `rco2` (ppm), `pm02` (PM2.5, ug/m3), `tvocIndex`, `atmp`, `rhum` |
| Awair | `GET http://<meter>/air-data/latest`, with the Local API switched on in the Awair app (newer firmware may not offer it) | `score` (0-100), `co2`, `voc` (ppb), `pm25`, `temp`, `humid` |
| [IKEA VINDSTYRKA](https://www.zigbee2mqtt.io/devices/E2112.html) | Zigbee2MQTT topic `zigbee2mqtt/<name>` | `pm25`, `voc_index` (100 = normal), `temperature`, `humidity` |

- Field names differ between firmware versions: look at what your meter really sends (`curl`, `mosquitto_sub`) first.
- Some VINDSTYRKA firmware stops reporting; a [`silent` trigger](triggers.md#watchdogs-and-sequences) on its topic tells you.
- Keep a gap between the on and off thresholds and use `for`, so the ventilation doesn't flap.
- These meters are comfort sensors. They are no replacement for smoke or carbon monoxide detectors.

## Recipes: more local devices

Rules for all of these: [`examples/34-diy-devices.yaml`](../examples/34-diy-devices.yaml). Topics, field names and
endpoints differ between firmware versions, so check what your device really sends first.

| Device | Over | Example | Set-up |
| --- | --- | --- | --- |
| [AWTRIX 3](https://github.com/Blueforcer/awtrix3/blob/main/docs/api.md) pixel clock (Ulanzi TC001) | `webhook` to `/api/notify`, `/api/custom` | CO2 page, doorbell | give it a fixed IP |
| 3D printer with [Moonraker](https://moonraker.readthedocs.io/en/latest/printer_objects/) | `http` | done, failed, power off once cold | allow the server in Moonraker's trusted clients, or send `X-Api-Key` |
| Robot vacuum with [Valetudo](https://valetudo.cloud/pages/integrations/mqtt/) | `mqtt` | clean when away, home when a door opens | switch on MQTT in Valetudo |
| mmWave presence sensor (ESPHome) | `mqtt` | light stays on while you sit still | add `mqtt:` to the ESPHome config |
| Garage door with [ratgdo](https://paulwieland.github.io/ratgdo/01_features.html) | `mqtt` | open at night: say so | MQTT firmware |
| Denon / Marantz receiver | [`tcp`](devices.md#tcp-and-udp) | cinema button | enable network control; one client at a time |
| [Nanoleaf](https://support.nanoleaf.me/hc/en-us/articles/41105798500628-API-Quick-Start-Guide) | `webhook` `PUT` | doorbell light | hold the power button, then `POST /api/v1/new` for a token |
| Balcony solar with [OpenDTU](https://www.opendtu.solar/firmware/mqtt_topics/) | `mqtt` | "good time for the dishwasher" | set the MQTT base topic |
| Meter IR reader with [Tasmota SML](https://tasmota.github.io/docs/Smart-Meter-Interface/) | `mqtt` | live grid power on the bus | some meters need a PIN before they report power |
| Boiler on eBUS with [ebusd](https://github.com/john30/ebusd/wiki/3.3.-MQTT-client) | `mqtt` | burner starting too often | `--mqttjson`; message names depend on the boiler |
| [AdGuard Home](https://github.com/AdguardTeam/AdGuardHome) | `webhook`, `http` | pause blocking, warn when left off | `ADGUARD_BASIC` = base64 of `user:password` |
| Soil sensor and irrigation valve | `mqtt`, KNX | water if dry and no rain | maximum on-time in the actuator |

- **Garage doors:** tell, don't close. A rule can't see who stands under the door.
- **Printers:** switching the socket off is no fire protection; keep the printer's own safety features and a smoke detector.
- **Water:** a restart of knx-actions drops a waiting `delay`, so the valve needs its own time limit in the actuator.
- go-e and other wallboxes: see [wallboxes](#recipes-wallboxes).
