# Energy devices: wallboxes, Modbus, smart meters

- [OCPP wallboxes](#ocpp-wallboxes)
- [Modbus TCP](#modbus-tcp)
  - [PV inverters and meters (SunSpec)](#sunspec-pv-inverters-and-meters)
- [Smart meter P1 (DSMR)](#smart-meter-p1-dsmr)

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

## Modbus TCP

Heat pumps, PV inverters, battery storage, wallboxes and energy meters often speak Modbus TCP and nothing else.
knx-actions reads registers with the `modbus` trigger (polled, same firing rules as the
[`http` trigger](devices.md#polling-http-apis)) and writes them with the `modbus` action.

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
  [`http` trigger](devices.md#polling-http-apis), e.g. `url: http://192.168.1.62/api/v1/data` with `path: active_power_w` (check the field names once in a browser).
- **Not supported:** SML (the binary protocol of German meters). Read it with an IR head and Tasmota's SML driver and use
  the `mqtt` trigger on its `tele/<name>/SENSOR` message. A meter's own Modbus port (Eastron SDM, Carlo Gavazzi) is the [`modbus` trigger](#modbus-tcp).
- Read-only: nothing is ever sent to the meter.
