# Conditions

- [Conditions on bus state](#conditions-on-bus-state)
- [Aggregates (several GAs)](#aggregates-several-gas)
- [Toggle a KNX light](#toggle-a-knx-light)
- [Combining conditions (any, not)](#combining-conditions-any-not)
- [Recent events (fired, seen)](#recent-events-fired-seen)
- [House mode (variables)](#house-mode-variables)
- [History (recorded values)](#history-recorded-values)
- [Anomalies and leaks](#anomalies-and-leaks)
- [Room climate (dew point, mold, airing)](#room-climate-dew-point-mold-airing)
- [Derived values (virtual sensors)](#derived-values-virtual-sensors)
- [Compare two values](#compare-two-values)

## Conditions on bus state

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

## Aggregates (several GAs)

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

## Toggle a KNX light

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
  "on", a double tap ([sequence](triggers.md#watchdogs-and-sequences)) or a toggle that depends on more (time, presence).
- Dimmers: the same with the dimmer's status (`above: 0` = on). Hue and WLED have a built-in `on: toggle`
  ([Hue](integrations.md#philips-hue), [WLED](integrations.md#wled)).

## Combining conditions (any, not)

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

## Recent events (fired, seen)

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

## House mode (variables)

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
- In a [dry run](operations.md#dry-run-and-trace), `set` is only logged (the variable keeps its value).
- Publish the mode for other systems with an `mqtt` action in a `variable` rule (retained).

## History (recorded values)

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
    - { poll: PV power }                    # every value of an http / modbus / snmp / p1 trigger rule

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
| `stat` | `avg` (default; time-weighted: each value holds until the next), `mean` (plain average of the values), `min`, `max`, `sum`, `count`, `first`, `last`, `delta` (last - first, e.g. a meter's consumption), `slope` (the trend: a straight line through the samples, in units **per hour**; see below). |
| `ago` | Shift back: the window ends (or the value is taken) that long ago, e.g. `ago: 24h` = same time yesterday. |
| `change` | With `ago`: compare now with `ago` earlier (now minus then); with a `window`, the statistic of both windows. |
| `above` / `below` | The comparison. Nothing recorded (yet) = unknown: doesn't hold. |

**Trends with `stat: slope`.** The average says where a value is, the slope says where it is going: air pressure falling 1 hPa an hour, a room heating up 3 K an hour, a battery draining faster than usual.
It is a least-squares line through the recorded samples of the `window` (the value that held at the start counts as a sample), in the value's unit per hour: negative is falling.
It needs at least two samples with time between them, otherwise it is unknown (and doesn't hold, also not inside `not`). A value recorded only on change (a GA that sends when it changes) is fine; a longer window smooths noise.

```yaml
- name: Air pressure falling fast
  when: { type: schedule, every: 30m }
  if: { history: [{ ga: Air pressure, window: 3h, stat: slope, below: -1 }] }     # more than 1 hPa an hour down
  cooldown: 6h
  then:
    - { action: notify, to: phone, message: "Pressure is falling: a storm may be coming" }
```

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

## Anomalies and leaks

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

## Room climate (dew point, mold, airing)

A humidity threshold alone says little: 60 % is fine at 18 °C and a mold risk at a cold wall. `if.climate` computes the physical
value from a room's temperature and humidity addresses (Magnus formula) and compares it like any other value (`value`, `above`, `below`):

| `field` | Value | Typical use |
| --- | --- | --- |
| `dewPoint` (default) | Dew point in °C | Cellar dehumidifier, "condensation on the window", cooling ceilings that must stay above it |
| `absoluteHumidity` | Water in the air, g/m³ | Compare rooms, bathroom fan until it is dry again |
| `moldRisk` | Relative humidity **at the coldest wall** in %; needs `surface` (that wall's temperature GA). 80 and more feeds mold | "Air out now" alerts |
| `airing` | Indoor minus outdoor absolute humidity, g/m³; needs the [weather](feeds.md#weather-and-forecast) feed (outdoor temperature and humidity). Above 0: the outside air is drier | "Is opening the window worth it?" |

```yaml
- name: Mold risk at the north wall
  when: { type: schedule, every: 30m }
  if:
    climate:
      - { temperature: 2/1/1, humidity: 2/1/2, field: moldRisk, surface: 2/1/3, above: 80 }   # GAs or their names
    state: [{ ga: 2/2/1, value: false }]                                                     # window closed
  then:
    - { action: notify, to: phone, message: "Humidity at the north wall is {{value}} %: air out" }

- name: Air out the bedroom
  when: { type: schedule, every: 1h }
  if: { climate: [{ temperature: 2/4/1, humidity: 2/4/2, field: airing, above: 1.5 }] }       # outside is 1.5 g/m³ drier
  then:
    - { action: log, message: "Opening the window would dry the bedroom" }
```

- The addresses must be in `groupAddresses` (the DPT decodes them); `interface` picks the interface. They are read after
  each (re)connect like `if.state`. Names work like everywhere.
- Unknown values (no telegram yet, humidity 0 or above 100) never match, also not inside `not`.
- The formulas are good for -45 to 60 °C. A sensor's own error counts: 3 % humidity is about 0.6 °C of dew point.


## Derived values (virtual sensors)

A value the house doesn't measure but you can compute: net power from the grid, the share of the consumption the PV covers, a heat pump's COP,
the flow/return difference. `derived` names a formula over other values; rules react to it like to any sensor.

```yaml
derived:
  grid_import:                         # W; negative while exporting
    expr: "house - pv"
    inputs: { house: House power, pv: PV power }            # group addresses by address or name
  self_sufficiency:
    expr: "clamp(pv / max(house, 1) * 100, 0, 100)"
    inputs: { house: House power, pv: PV power }
    round: 0
  heat_pump_cop:
    expr: "heat / power"
    inputs: { heat: Heat pump heat, power: Heat pump power }
    round: 1
  feels_like:                          # other kinds of input: a weather field, a variable, another derived value
    expr: "t - wind * 0.1 + offset + grid / 100000"
    inputs: { t: { weather: temperature }, wind: { weather: wind }, offset: { variable: comfort_offset }, grid: { derived: grid_import } }

rules:
  - name: Exporting more than 3 kW for 5 minutes
    when: { type: derived, derived: grid_import, every: 30s, below: -3000, for: 5m }
    then:
      - { action: write, ga: 7/3/1, value: true }                  # {{value}} is the number: -3412

  - name: The sun covers the house
    when: { type: schedule, every: 15m }
    if: { derived: [{ name: self_sufficiency, above: 95 }] }       # the value now
    then:
      - { action: log, message: "PV covers the house" }
```

- **Formula:** numbers, the names of `inputs`, `+ - * / % ^`, parentheses and `min`, `max`, `avg`, `sum`, `abs`, `sqrt`, `floor`, `ceil`, `round(x, digits)`, `pow`,
  `clamp(x, lo, hi)`. `^` is a power and binds tighter than a minus: `-2 ^ 2` is `-4`. It is a small parser of its own, not `eval`:
  a config can compute, never run code. Longer than 300 characters or nested deeper than 40 levels is refused.
- **Inputs:** a group address (address or name, must be in `groupAddresses`), `{ ga, interface }`, `{ weather: field }`, `{ variable: name }` (a number or
  boolean; text is unknown) or `{ derived: name }` (no circles: validation refuses `a` using `b` using `a`). Booleans count as 1 and 0. Addresses are read after each (re)connect like `if.state`.
- **Unknown, never zero:** while an input has no value yet, or the result isn't a finite number (a division by zero, `sqrt(-1)`), the derived value is unknown:
  a trigger doesn't fire, `if.derived` doesn't hold (also not inside `not`). That is why a COP of "power 0" is unknown while the compressor is off.
- **`round`** digits of the result, default 6 (so `0.1 + 0.2` is `0.3`).
- **Trigger:** `type: derived` is computed every `every` (at least `1s`) and fires like an `http` poll: when it enters `value` / `above` / `below` (with `for`), else on every change; the first value is the baseline.
  Also `increase`, `since`, `rise`, `drop`. `{{value}}` is the number. `history.record: [{ poll: <rule> }]` records it, and `anomaly` can learn from that.
- **Condition:** `if.derived: [{ name, above | below | value }]`. `/status` shows the derived values known now (`derived`).
- Values that depend on a GA are only as fresh as the bus: a sensor that sends every 10 minutes gives a COP that is up to 10 minutes old.

## Compare two values

`if.state` compares a value with a number. To compare two **live** values (inside against outside, a room against its setpoint, the PV against the house) you need their difference or
ratio. `if.compare` is a formula (the same as for [derived values](#derived-values-virtual-sensors)) over named inputs, compared on the spot, with no entry in `derived`:

```yaml
- name: Airing helps - the outside is cooler than the living room by 3 K
  when: { type: schedule, every: 30m }
  if:
    compare:
      - expr: "inside - outside"
        inputs: { inside: Living room temperature, outside: { weather: temperature } }
        above: 3
  then:
    - { action: log, message: "open the windows" }

- name: PV exceeds the house by 500 W
  when: { type: schedule, every: 5m }
  if: { compare: [{ expr: "pv - house", inputs: { pv: PV power, house: House power }, above: 500 }] }
  then:
    - { action: write, ga: 7/3/1, value: true }
```

- Fields: `expr`, `inputs`, `round` (digits, default 6) like a derived value, plus `value` / `above` / `below`. Inputs are a group address (address or name), `{ ga, interface }`, `{ weather: field }`, `{ variable: name }` or `{ derived: name }`.
- An input without a value (or a result that isn't a number, like a division by zero) is unknown, and an unknown value never matches, also not inside `not`.
- For a comparison you want to use in several rules, or as a trigger, give it a name in [`derived`](#derived-values-virtual-sensors) instead.
