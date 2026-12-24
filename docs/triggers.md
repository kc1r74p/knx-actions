# Triggers

- [Times](#times)
- [Sun position (shading)](#sun-position-shading)
- [Circadian light](#circadian-light)
- [Changes from a value (from)](#changes-from-a-value-from)
- [Energy counters and durations](#energy-counters-and-durations)
- [Watchdogs and sequences](#watchdogs-and-sequences)

## Times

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

## Sun position (shading)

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

## Circadian light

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
- `/status` shows the current values (`circadian`). Check a rule with [dry run or simulate](operations.md#dry-run-and-trace).

## Changes from a value (from)

A `telegram` trigger with `value: false` fires on every `false` the bus sends, also on the repeats of a device that sends its state cyclically. `from` makes it
a **change**: fire only when the value goes from A to B.

```yaml
- name: Roof window closed (it was open)
  when: { type: telegram, ga: 2/3/1, from: true, value: false }      # open -> closed

- name: Away -> home
  when: { type: variable, name: mode, from: away, value: home }      # not sleep -> home

- name: Z2M door contact opened
  when: { type: mqtt, topic: zigbee2mqtt/front_door, path: contact, from: true, value: false }

- name: Blinds left the fully closed position
  when: { type: telegram, ga: 3/1/1, from: 100 }                     # no value: any change away from 100
```

- `from` is an exact match of the **previous value this rule saw** for that address (or MQTT topic and path); `value` / `above` / `below` is the new one.
  Without them any change away from `from` fires.
- **The first value after a start is only the baseline** (nothing is known before it), so a restart never fires a "change". A repeat of the same value is no change.
  The previous value is what the trigger itself saw: with the default `event: write` that is the writes (not the answers to reads), and it is kept across config reloads of an unchanged rule.
- Works on `telegram` (one `ga`, not `gas` or `group`), `mqtt` (a topic without wildcards) and `variable` (the previous value comes with the change). It can't be combined with `for`,
  `increase`, `rise` or `drop`, and `from` and `value` can't be equal. For the other sources `rise` / `drop` ("2 degrees within 5 minutes") and `for` cover what a change means there.
- `/trace` says `baseline`, `no change: still ...` or `no match: changed from 50, not from 100`, so you can see why it did not fire.

## Energy counters and durations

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
still switches off if the meter stops sending or knx-actions is down. See [safety with heavy loads](recipes.md#safety-with-heavy-loads).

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

## Watchdogs and sequences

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

**`presses`: a button as a number.** Counts telegrams on one address until it stays quiet for `gap` (default `1s`,
`200ms` to `10s`), then fires once with `{{count}}`. A wall button becomes a timer or a picker.

```yaml
- name: Egg timer - one press per minute
  when: { type: presses, ga: 1/1/1, gap: 1500ms }          # the gong sounds that long after the last press, plus the minutes
  mode: restart                                            # press again to set a new time
  then:
    - { action: delay, for: "{{count}}m" }
    - { action: sound, speaker: kitchen, sound: alarm }
```

- `value` counts only those telegrams (`value: true` for a button that sends true and false per press). Without it
  every write counts, which fits a button set to toggle.
- A normal `telegram` rule on the same address still fires on every single press: use an address of its own, or a
  long-press object.
- A reload or restart drops a count in progress.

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
