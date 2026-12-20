# Feeds (data from the internet)

- [Calendars and holidays](#calendars-and-holidays)
- [Electricity prices](#electricity-prices)
- [Renewable share (green hours)](#renewable-share-green-hours)
- [Weather and forecast](#weather-and-forecast)
- [Official warnings](#official-warnings)
- [Lightning](#lightning)
- [Earthquakes](#earthquakes)
- [River levels](#river-levels)
- [Stocks and indices](#stocks-and-indices)
- [Public transport departures](#public-transport-departures)
- [News feeds (RSS, Atom)](#news-feeds-rss-atom)
- [Aurora and the ISS](#aurora-and-the-iss)
- [Aircraft and drones (ADS-B)](#aircraft-and-drones-ads-b)

## Calendars and holidays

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
      - { action: write, ga: 2/0/1, value: 4 }                    # HVAC mode (DPT 20.102): 4 = building protection (3 = economy)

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

## Electricity prices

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
| `nordpool` | Day-ahead prices from [Nord Pool](https://www.nordpoolgroup.com) (Nordics, Baltics, and more), no key, per kWh in `currency` (default `EUR`) | `zone`: delivery area, e.g. `SE3`, `NO1`, `DK1`, `FI`, `EE`, `LV`, `LT`; `currency`: `EUR`, or the area's own (`SEK`, `NOK`, `DKK`) |
| `octopus` | [Octopus Energy Agile](https://octopus.energy/smart/agile/) (UK), half-hourly prices **including VAT**, GBP per kWh, no key | `zone`: your region letter A-P without I and O (`C` = London; the letter is the last character of your tariff code), `product`: default `AGILE-24-10-01`, Octopus renames Agile about once a year |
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

Heavy loads still follow [Safety with heavy loads](recipes.md#safety-with-heavy-loads): a cheap hour is no reason to skip
`verify`, delays between big consumers or your connection's limits.

- **`cheapest` / `expensive`** (a duration from `15m` to `24h`): the stretch of that length in a row, inside
  `within` (a daily window that may wrap midnight; default: the whole calendar day). The rule fires at its
  **start** (`event: start`, default) or **end** (`event: end`), once per window. If the service (re)starts in
  the middle of the block, `start` fires right away.
- The block is picked from the prices known at that moment and fixed once it starts. If the window's prices
  aren't all known yet (a window that starts before 13:00 the day before), it's picked among the known ones.
- **`below` / `above`**: fires when a price slot starts that enters the range (`end`: that leaves it).
- **`if.price: { below: 0.10 }`**: the current slot's price, in any rule. Unknown prices never match.
- **`if.price: { cheapest: 30 }`**: the current price is among the cheapest 30 % of the next 24 hours (time-weighted, so
  hourly and quarter-hour slots mix). `expensive: 20` is the dearest 20 %. `of: "12h"` changes the look-ahead (`1h` to
  `48h`, default `24h`). It follows the day, not an absolute number: on a cheap day "cheap" still means something, on an
  expensive one nothing runs at a price you'd never pay. Combine with `below` to add a ceiling. Unknown while prices
  are known for less than half of the look-ahead (late in the evening, before tomorrow's prices arrive), and then it never
  matches, also not inside `not`.

  ```yaml
  - name: Charge the boiler in the cheap part of the day, but never above 25 ct
    when: { type: schedule, every: 15m }
    if: { price: { cheapest: 30, below: 0.25 }, state: [{ ga: 5/1/1, below: 55 }] }   # boiler below 55 °C
    then:
      - { action: write, ga: 5/1/2, value: true }
  ```
- Placeholders: `{{price}}` (the slot's price or the block's average), `{{start}}`, `{{end}}` (ISO times), `{{event}}`.
- Checked once a minute like schedules, so a block that started and ended while the service was down is missed.
- Prices are fetched at start and every `every` (`1h`, at least `5m`), retried after 5 minutes on errors.
  `/status` shows the current price and how far ahead prices are known (`prices`), and the picked block per
  rule (`tracking.priceBlock`).

### Fixed tariff windows

A grid fee with time slots (peak / off-peak, a "module 3" tariff, a night rate) is not a price feed: the times are fixed.
Name them once in the top-level `tariffs` and ask for them with `if.tariff`. No `prices` needed.

```yaml
tariffs:
  peak:  { between: ["07:00", "20:00"], days: [mon, tue, wed, thu, fri] }
  night:                                                       # a list: any window counts
    - { between: ["22:00", "06:00"] }                          # wraps midnight
    - { days: [sat, sun] }                                     # no `between`: the whole day

rules:
  - name: Heat the boiler off-peak
    when: { type: schedule, every: 30m }
    if: { not: { tariff: peak } }
    then:
      - { action: write, ga: 5/1/2, value: true }
```

- A window takes `between` (two times; `sunrise`/`sunset` work with `location`; wraps midnight), `days` and `months`
  (`["nov..mar"]`). All it names must hold. Without `between` it is the whole day.
- A night window belongs to the day it **starts** on: `{ between: ["22:00", "06:00"], days: [fri] }` runs until Saturday morning.
- `if.tariff: peak` or a list `[peak, night]` (any of them). Combine with `not` for "off-peak". An unknown name is a config error.

## Renewable share (green hours)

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

## Weather and forecast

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
| `air.uv` | | UV index now (needs `weather.air: true`) |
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

- The trigger works like a [polled value](integrations.md#polling-http-apis): the first fetch after start only sets the
  baseline; with `value`/`above`/`below` it fires when the value enters the range, without them on every change.
  `for` (must hold this long) is checked at each fetch, so use multiples of `every`.
- **`if.weather: [{ field, value? | above? | below? }]`**: all entries must hold; unknown values never match.
- Placeholders: `{{field}}`, `{{value}}`.
- **The PV estimate is rough**: the day's irradiation on flat ground × `kwp` × `factor` (default `0.8`). It
  ignores tilt, orientation, shading and snow on the panels. It's good for "sunny day or not" decisions, not
  for planning to the kWh. Tune `factor` against what your inverter reports.
- Open-Meteo's free API is for non-commercial use (see their terms); `url` points to a self-hosted instance
  or a paid plan. `/status` shows the latest values (`weather`).

## Official warnings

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

## Lightning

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

## Earthquakes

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

## River levels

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

## Stocks and indices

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

## Public transport departures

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

## News feeds (RSS, Atom)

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

## Aurora and the ISS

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

## Aircraft and drones (ADS-B)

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
  `knx_actions_aircraft_fetches_total`. Test without flying, in [dry run](operations.md#dry-run-and-trace):
  `curl -s localhost:8080/simulate -d '{"aircraft": [{"hex": "a1b2c3", "lat": 52.5205, "lon": 13.4049, "alt_geom": 300}]}'`
  (readsb fields; `alt_geom` in feet).

**Drones:** most drones don't transmit ADS-B. DJI "AirSense" only *receives* it. In the US, small drones
generally may not transmit ADS-B Out (14 CFR 107.53), and in the EU drones broadcast **Remote ID** over Wi-Fi
or Bluetooth instead, which an ADS-B receiver doesn't see. Check the rules for your drone and country. For your
own drone, its telemetry (ArduPilot/PX4 MAVLink, a dock or ground station publishing the position to MQTT) is
often the better source.

**Not for safety:** ADS-B positions can be ~10 m off or drop out, and polling adds up to `every` of delay.
Landing lights and notifications are fine; collision avoidance or anything airspace-related is not.
