# knx-actions

KNX automation rules server: Bun + TypeScript, `knxultimate` is the only runtime dependency.
Rules are Outlook-style: `when` (telegram | schedule) → `if` (conditions) → `then` (actions). User docs: README.md (overview, quick start, contents) + `docs/*.md` (config, triggers, conditions, actions, integrations, notifications, speech, energy-devices, devices, feeds, monitors, recipes, operations).

## Commands

- `bun test` – unit tests (no KNX bus needed)
- `bun run typecheck` – `tsc --noEmit`; run it and the tests after every change
- `bun run licenses` – fails if any production dependency (transitively) isn't permissively licensed; run after adding/upgrading deps
- `bun run config-keys` – regenerate `src/core/config-keys.ts` after changing a config type (the test fails until you do)
- `bun run check [file]` – validate a config without starting (`src/core/check.ts`, CLI `check-cli.ts`)
- `bun run dev` – runs with `config/config.yaml` (gitignored; copy from `config/config.example.yaml`)
- `helm lint helm/knx-actions` – after chart changes
- `docker build -t knx-actions .`

## Scope

The core is the KNX bus + the rule engine (`when`/`if`/`then`) + generic inputs and outputs (telegram, schedule, mqtt, webhook, http, variables) + the tools to trust it
(dry run, trace, simulate, check). Everything else is an optional **integration**, off unless configured. [docs/overview.md](docs/overview.md) is the
reference; the rule for a new feature, in this order: (1) can it be a **recipe** over the existing blocks? then it is docs and an example, not code
(a JSON value from a URL is the `http` trigger, a device with an HTTP or MQTT API is a recipe over `webhook`/`mqtt`); (2) a generic building block any rule
could use? core; (3) a client with its own logic for a device, protocol or data source? one optional file under `integrations/`, `feeds/` or `monitors/`;
(4) a long-running server or client unrelated to rules? ask first, it may be a sidecar (like `tts/`). Say in the PR why a recipe wasn't enough.

### Layers

`operators/` is pure (no IO). `core/` is the engine, config, actions and the wiring (`runtime.ts`, `config-validate*.ts`, `index.ts`). `integrations/`, `feeds/` and
`monitors/` are the extras: they talk to the outside world, report through callbacks, and may use only the core's shared vocabulary (`config`, `events`,
`log`, `metrics`, `template`), never the engine, actions or runtime. `src/boundaries.test.ts` enforces this as a ratchet: the allowed cross-layer imports are
listed there, a new one fails until it is added on purpose (or, better, the shared code moves down a layer, like `topicMatches` moved to `operators/match.ts`),
and an entry whose import is gone fails too, so the lists only shrink. New pure matching logic goes to `operators/`, not into the integration file it belongs to.

## Layout

One folder level under `src/`; tests sit next to the code (`*.test.ts`). `src/index.ts` is the entry point.

- `core/` – config, rule engine, events, actions, runtime (reload), variables, template, trace, metrics, log.
- `operators/` – pure matching and condition logic (`match.ts`, `conditions.ts`), time specs / sun / moon (`sun.ts`). No IO.
- `integrations/` – devices and protocols: KNX, MQTT, Modbus/SunSpec, http/modbus polling, Hue, WLED, Wake-on-LAN, NUT (UPS), ONVIF, routers (presence), OwnTracks, FRITZ!Box call monitor.
- `feeds/` – data from the internet: prices/renewables, weather, warnings, earthquakes, space, aircraft, calendars, holidays, water, stocks, departures, rss.
- `monitors/` – local state machines with their own timers: grid, presence, reachability, power limit.

- Config is three files, import everything from `./config` (it re-exports the other two): `src/core/config-types.ts` (the `Config` type and
  every config interface, constants, small helpers like `parseDuration()`), `src/core/config-validate.ts` (`validate()`,
  `unknownFields()`; all config errors are caught here at startup; the passes are in `config-validate-{sections,rules,conditions,actions}.ts`,
  shared names in `config-validate-context.ts`, field checks in `config-validate-util.ts`) and `src/core/config.ts` (`parseConfig()`: YAML via built-in `Bun.YAML`, or
  JSON by extension; `${VAR}` substitution, `loadConfig()`).
  Unknown fields: `unknownFields()` walks the config against `config-keys.ts`, generated from the types by
  `scripts/gen-config-keys.ts` (TypeScript compiler, dev only). Free-form fields are `unknown`/`Record<string, unknown>` in the types.
- `include` (config.ts `applyIncludes()`, before `${VAR}` substitution): files/patterns relative to the main file, files of a pattern in name order; an included file holds `rules` (appended) and the `INCLUDE_MERGE` sections
  (`groupAddresses`, `groups`, `entities`, `variables`, `appliances`; merged by key, a duplicate names both files), anything else is an error. `loadConfig`, `check.ts` and `readRaw()` (change detection + MCP raw view = merged JSON) share it;
  index.ts watches the config folder recursively. A new section that should be includable goes into `INCLUDE_MERGE`.
- `src/core/config-names.ts` – `resolveNames()`: first step of `validate()`; rewrites group address NAMES (`ga: Garden light`, the `name` of a `groupAddresses` entry, exact then case/space-insensitive, unique) to addresses in the
  known places only (trigger/condition/action `ga`/`gas`, `verify.ga`, `since.ga`, sequence steps, appliances, grid checks, powerLimit, history.record, entity fields), never free-form payloads. Everything after it sees addresses;
  new config fields that take a group address must be added there. Unknown name → error with "did you mean".
- `src/core/config-groups.ts` – `expandGroups()`: second step of `validate()` (after `resolveNames()`); top-level `groups` (name -> addresses) used as `group: name` become plain config: `write`/`read` -> one action per member (no `verify`),
  telegram trigger / aggregate -> `gas` list (`telegramSource()` matches any of `gas`), `if.state` -> one entry per member, `match: any` -> an `if.any` block. The engine knows nothing about groups.
- `src/core/engine.ts` – `RuleEngine` (event handlers), minute scheduler; it extends `engine-timed.ts` (tick-driven triggers), which extends `engine-base.ts` (rule state, tracking, conditions, cooldown locks, parallel rule firing). `src/core/events.ts` – event types
  (`KnxTelegram`, `TriggerEvent`, ...). Pure logic in `src/operators/`: `match.ts` (`matchesTelegram`, `matchesValue`, `pollStep()`),
  `conditions.ts` (`conditionFailure()`, `conditionsMet`).
- `src/core/actions.ts` – action dispatch + verified writes. Talks to the outside world only through `ActionContext`. One `ACTIONS` table, one entry per action type with `dry` (the dry-run line; none = it changes
  nothing and runs anyway) and `run`: `dryRunText()` and `runAction()` just look the entry up (`fade`: `fadeSteps()` in `operators/fade.ts`, one write per step, whole numbers, `readOnConnectFor()` reads its start address), and the table is typed so an `Action` without an entry doesn't compile.
  `rule` action → `ctx.setRuleEnabled()`: paused names in `Shared.paused` (index.ts; kept across reloads, never saved: by design a restart runs every rule as configured); `RuleEngine.active()` skips them.
  `ctx.dryRun`: `dryRunText()` describes changing actions (secrets left out) and `runAction` returns that text instead of running them; log/delay/read still run.
- `src/integrations/knx.ts` – `KnxHub`: one long-lived `KNXClient` per interface, decodes telegrams by DPT, write/read/waitFor (index.ts wraps these into the `ActionContext`). `knxInterfaces` is optional (`loadConfig` defaults it to `[]`): the hub then opens nothing, write/read throw, and `validate()` refuses KNX-only features (telegram trigger, write/read, `if.state`, `since`, ga grid checks).
- `src/integrations/waiters.ts` – await "next telegram matching X" with timeout (used by verify).
- `src/integrations/mqtt.ts` – `MqttBridge` (subscribe for triggers, publish for actions, mirror telegrams), `topicMatches()`.
- `src/integrations/wled.ts` – WLED JSON API action (host inline, like a webhook url): `wledState()` maps friendly fields (on/brightness %/preset/color/effect/segment/transition) to `/json/state`, `sendWled()` POSTs it.
- `src/integrations/hue.ts` – Philips Hue action via the bridge's local CLIP v2 API (HTTPS, self-signed cert accepted): names → ids looked up on the bridge and cached (refresh once on a miss), `hueBody()` maps friendly fields; `src/integrations/hue-cli.ts` (`bun run hue pair|list`) gets the app key and lists names.
- `src/integrations/poll.ts` – `Pollers`: one loop per `http`/`modbus` trigger rule; edge detection is the pure `pollStep()` in `operators/match.ts` (first poll = baseline, fire on entering the value/above/below range, else on change).
- `src/integrations/modbus.ts` – hand-written Modbus TCP client (FC1-6, FC16), one short connection per request, serialized per host; `modbusRead`/`modbusWrite` for trigger and action (writes return the value the device should hold, after scale/rounding). `sunspecWrite()` writes RW SunSpec points (only storage 124: `WRITABLE`/`encodePoint()` in `sunspec.ts`). Modbus `verify` (`writeModbus()` in `actions.ts`) reads back after `after` and compares; mismatch → `onFail`, action fails. Tests run against fake devices (`modbus.test.ts`, `sunspec.test.ts`).
- `src/integrations/sunspec.ts` – pure SunSpec point tables (inverter 101-103/111-113, meter 201-204/211-214, storage 124 int only; float layouts derived from the int ones) + `decodePoint()`. Discovery (`SunS` at 40000/0/50000, model chain, cached per host+unit) and `sunspecRead()` live in `modbus.ts`; `modbus` trigger field `sunspec: W` / `meter.TotWhImp` / `storage.ChaState`.
- `if.state` / `delay`: `KnxHub` keeps the last value per interface+GA (bus writes/responses + own writes) and reads `if.state` GAs after each connect; `RuleEngine` tracks runs per rule (`mode: restart` aborts the earlier run via `AbortSignal`, observed by `delay` and between actions).
- `increase`/`since`/`for` on triggers: per-rule `Track` state in `RuleEngine` (`step()`, `count()`, `resetBaselines()`); polls do `for` in `pollStep()` and hand every new value to the engine for `increase`. First value = baseline everywhere (no firing after a restart).
- `src/integrations/wol.ts` – Wake-on-LAN action: `magicPacket()` + UDP broadcast via `node:dgram` (needs host networking).
- `src/monitors/presence.ts` – `Presence`: `if.home`/`if.away`. Home = any of the person's devices (or the person, by a direct
  sighting) seen within `awayAfter`; everyone home for `awayAfter` after start; nothing seen (unreadable table, dead router) → away.
  **Sources all go through `report(source, Sighting[])`** (`{ mac?, person?, ip?, name? }`; unknown MACs/people ignored; `via` in
  `/status` = last source). Built in: ARP (`scan()`: `/proc/net/arp`, probe last known IPs via UDP, sweep the subnet every 5 min
  while a device is missing; on by default only without routers, `presence.arp`) and routers (`poll(name)` per
  `presence.routers` entry, own `every`; a failure re-reports the last list for `keepFor`, then `onFail: away` (age out) or
  `home` (report all MACs)). A new source calls `report()` from its own feed (`keep` = how long a person sighting counts,
  default `awayAfter`) and validates its config in the `presence` block. `forget(person, source)`: a source knows the person
  left: only that source's own report stops counting; other sources (Wi-Fi/router/ARP, start grace) age out normally (away takes up to `awayAfter`; a person without devices has no other source, so they're away at once).
  ARP is on by default only without routers and with at least one MAC. IO injected (`PresenceIO`, router factory) for tests.
- `src/integrations/owntracks.ts` – `OwnTracks` (`presence.owntracks`): messages from MQTT (`onMqtt()`, `<topic>/<user>/<device>[/event]`,
  index.ts hands every message over; the bridge never logs payloads of `ownTracksTopics()`) or `POST /owntracks`
  (`handleOwnTracksHttp()`, Basic auth per user, reply `[]`). Per person: last fix (`tst` out-of-order and `acc` > `maxAccuracy`
  dropped), zones (config circles with hysteresis: leave only when the accuracy circle is outside; app regions via `transition`),
  distance from home (`distanceM()` from `feeds/aircraft.ts`). Home zone → `Presence.report(keep: keepFor)`, leaving → `forget()`. `/status.owntracks`: zone names only; flags `distance`/`coordinates` (default false) add fix details.
  Emits `ZoneEvent` (no coordinates) → `RuleEngine.onZone()`: `zone` triggers (enter/leave; `distance` edges via `pollStep()`,
  per rule+person, first fix = baseline); `if.zone`/`if.distance` via `ctx.zones`/`ctx.distance`. Rebuilt with presence or `location`.
- `src/integrations/routers.ts` – `RouterSource` (`list()` → connected `RouterClient[]`), `createRouter()` per `type`, injectable
  `HttpIO` (fetch, self-signed TLS accepted, Set-Cookie list). One file per brand, parsers pure, tests against fake devices
  (`routers.test.ts`): `router-fritzbox.ts` (TR-064 Hosts, Digest via `digestAuth()` from `onvif.ts`, host list path or
  entry by entry), `router-glinet.ts` (4.x JSON-RPC challenge login; hand-written md5/sha256/sha512 Unix crypt), `router-unifi.ts`
  (Integration API with `X-API-KEY`, or web UI login on UniFi OS / self-hosted), `router-openwrt.ts` (ubus `iwinfo assoclist`:
  Wi-Fi only), `router-pfsense.ts` (pfREST `arp_table`, OPNsense `get_arp`/`getArp`). Re-login once on an expired session.
- `src/integrations/callmonitor.ts` – FRITZ!Box call monitor (TCP 1012, `#96*5*`): `CallTracker` (pure: lines → `CallEvent`,
  per connection id), `CallMonitor` (reconnect 5 s → 60 s, `CallIO` injectable, tests against a local TCP server) →
  `RuleEngine.onCall()`; `callMismatch()`/`numberMatches()` for `type: call` (`from`/`to`, prefix `*`, `anonymous`, `answered`).
- `src/monitors/grid.ts` – `GridMonitor`: polls `grid.checks` (modbus/SunSpec values or GAs via `hub.stateAt`; `maxAge` on GA checks: stale = failing, read at half), states up/unstable/down: a failing check for `downAfter` → down, a `measure` check outside the region range (`src/monitors/gridlimits.ts`, pure: eu/uk/au/na/nz/cn/in/kr/jp, `limits` overrides) for `unstableAfter` → unstable, all normal for `upAfter` → up (wait restarts on fail/off); assumed up at start. `RuleEngine.onGrid()` fires `type: grid` rules (`for` = staged timer, `from` filter on up) and cancels pending timers + running actions of the other events; `if.grid` via `ActionContext.grid`. IO injected (`GridIO`) for tests.
- `src/feeds/feed-base.ts` – what the feeds share: `PeriodicFeed` (abstract: implement `refresh()` and `delay(result)`, `start()`/`stop()` come with it; `RefreshLoop` is the loop, used
  directly by `rss` and `calendar` for one loop per named feed), `Failures` (log a failure once per new message per source; `ok()`, `get()`, `entries()`) and `getJson()`/`getText()` (a GET with a timeout;
  a non-2xx answer is `HTTP 503`, or `<host or name> -> HTTP 503` with `name`). A new feed extends `PeriodicFeed`; its `defaultIO.fetch` is one `getJson(...)` line. `weather` and `SlotFeed` log every failure on purpose.
- `src/feeds/prices.ts` – day-ahead prices (energy-charts, aWATTar, Tibber parsers; per kWh), pure `bestBlock()` (cheapest/expensive stretch at slot boundaries, full coverage) and `windowAt()` (daily window, wraps midnight); `PriceFeed` fetches hourly. `RuleEngine.priceHits()` (in `onTick`): a block is fixed once it starts (`PriceRun`), below/above fire on a slot's first minute.
- `src/feeds/weather.ts` – Open-Meteo feed for `location`: `parseOpenMeteo()` flattens to `WEATHER_FIELDS` (`gusts`, `nextHour.rain`, `today.pv`, ...); `WeatherFeed` → `RuleEngine.onWeather()`, edges via `pollStep()` (state in the engine).
- `src/monitors/reachability.ts` – reachability `Monitors` (top-level `monitors`): TCP connect / HTTP 2xx-3xx probes, a round is ok when any target answers; down after `downAfter`, up after `upAfter` (assumed up at start, like grid). `RuleEngine.onMonitor()` fires `reachable` rules and cancels the other event's runs; `if.reachable`/`if.unreachable` via `ctx.reachable`. No ICMP (raw sockets). IO injected (`MonitorIO`) for tests.
- `src/feeds/aircraft.ts` – ADS-B `AircraftFeed` (top-level `aircraft`): `parseAircraft()` reads readsb/tar1090 (`aircraft`), adsb.lol/adsb.fi (`ac`) and OpenSky (`states`) JSON, adds the haversine distance from the center; stale positions (`lostAfter`) dropped, a dead receiver empties the list once. `RuleEngine.onAircraft()`: per-rule inside/outside, `enter`/`leave` on change, first list = baseline.
- `src/feeds/warnings.ts` – official warnings normalized to `Warning` (id, source, event, severity, headline): `nws`, `dwd` (Bright Sky), `nina` (BBK dashboard by ARS), `meteoalarm` (country feed, area filter). `WarningFeed` drops expired ones, a failing source keeps its last list. `RuleEngine.onWarnings()`: `start` per new matching id, `end` when none match; `matchingWarnings()` also backs `if.warning`.
- `src/feeds/quakes.ts` – USGS `all_hour` GeoJSON → `Quake` with distance; `RuleEngine.onQuakes()` fires per new id (first list = baseline).
- `src/feeds/space.ts` – `SpaceFeed`: NOAA Kp (`kp`) and wheretheiss.at ISS (`iss.elevation/distance/sunlit/visible`, elevation from ground distance + altitude). `space` triggers share the weather path (`RuleEngine.onValues()`).
- Renewable share: `RenewableFeed` in `prices.ts` (energy-charts `/signal`, share as the slot value, on the shared `SlotFeed`); `renewable` triggers go through `priceHits()` (`greenest` = the max block).
- Sun position: `sunPosition()`/`sunMatches()` in `sun.ts` (suncalc 2, compass degrees); `sun` triggers via `RuleEngine.sunHits()` in `onTick`, `if.sun` in `conditionFailure()`. `repeat` action in `actions.ts` (nested actions validated recursively).
- Circadian light: pure `circadian()` in `operators/circadian.ts` (kelvin from sun elevation between the day's lowest
  point, at least 0°, and solar noon; brightness fades 0° to -6°; `sleep` window = minimum or its own kelvin/brightness; `cct` = WLED white channel 0-255 over min..maxKelvin). `runAction()` adds
  `circadian` to the event only for actions that use `{{circadian...}}` (`ctx.circadian()`); also on `/status`.
- Engine-only triggers (no feed): `silent` (`heardAt`/`silentNow`, checked in `onTick`), `sequence` (`advance()`),
  `presses` (`press()`: count per rule, fires after a quiet `gap`),
  `busload` (telegram times per interface, `busHits()` on telegrams and ticks), `moon` (`moonHits()`, `moonNow()`/`moonPassed()`
  in `sun.ts`), `rise`/`drop` on value triggers (`rate()`, samples in `Track`). New event kinds carry `kind` (generic trace line).
- `src/operators/dates.ts` – `if.months` (ranges wrap the year), `if.date` (month-days, wraps New Year), `if.seasons` (meteorological, flipped
  for negative latitude). `src/operators/aggregate.ts` – `aggregate()` (min/max/avg/sum/count, unknown values left out) for
  `if.aggregate` and the `aggregate` trigger (`aggregateStep()` in the engine, edges via `pollStep()`; GAs read on connect).
- `if.seen` / `if.fired`: the engine records `seenAt` (only watched entries, keyed by `seenKey()`, before the rules run) and
  `firedAt` (set in `hit()`); in memory, carried over on reload. `conditionBlocks()` walks nested any/not blocks.
- `if.any`/`if.not`: recursive in `conditionFailure()` (a block failing only on "unknown" makes `not` fail) and in
  `checkIf()` inside `validate()`; `readOnConnectFor()` walks nested `state`.
- `src/feeds/calendar.ts` – ICS parser (TZID via `Intl`, all-day, RRULE subset, EXDATE, RECURRENCE-ID) + `expand()`; `CalendarFeed`.
  `src/feeds/holidays.ts` – Nager.Date public + OpenHolidays school holidays (`HolidayFeed`).
- `src/integrations/ups.ts` – NUT client (`LIST VAR`, `node:net`), `UpsMonitor`; `src/feeds/water.ts` – PEGELONLINE/EA/USGS gauges (cm),
  `WaterFeed`. Both deliver to `RuleEngine.onSource()` (edges via `pollStep()`, `if.ups`/`if.water` via `ctx.source`).
- `src/feeds/stocks.ts` – Yahoo Finance chart endpoint (no key, unofficial): `parseYahoo()` → price, change % vs previous close;
  `StockFeed` → `RuleEngine.onSource("stock")`, which also runs `rate()` for rise/drop. rise/drop accept `"3%"` everywhere (`rateAmount()`).
- `src/feeds/departures.ts` (MOTIS/Transitous default, or hafas-rest-api; `nextDeparture()` by line/direction/walk; User-Agent = project URL, never user data)
  → `RuleEngine.onSource("departure")`; its events carry all values (`extras()`). `src/feeds/rss.ts`: tolerant
  RSS/Atom extractor (no XML lib), first fetch = baseline, seen ids per feed → `RuleEngine.onRss()`.
- `src/core/hooks.ts` – incoming webhooks `POST /hooks/<name>` (`handleWebhook()`): per-hook token (Bearer or `?token=`,
  timing-safe; unknown hook = 401 too, empty metric label), JSON/form/text body ≤ 64 KB, 202 then `RuleEngine.onWebhook()`.
  POST only unless the hook has `get: true` (intercom "Action URLs"; method checked after the token); trigger `query`
  filters on a URL parameter instead of a body field (`queryValue()` compares numbers/booleans).
  Not to be confused with the outgoing `webhook` action (`actions.ts`, tests in `webhook.test.ts`).
- `src/integrations/notify.ts` – push providers (ntfy JSON publish, Pushover, Telegram send-only, Gotify): pure
  `notifyRequest()` + `sendNotify()`; Pushover emergency receipt poll/cancel. `src/core/alerts.ts` – `Alerts` (owned by
  index.ts, `Shared.alerts`): `notify` with `ack` opens one alert per rule (`ctx.rule`, set per run by the engine),
  timers run `ack.escalate` steps (`to` / `then`, actions under the alert's own AbortController: an ack aborts them),
  then `timeout`. Quiet hours (`targets.<n>.quiet`, pure window math in `operators/quiet.ts`): `send()` holds a message without ack during the window (priority < `allow`, default high) and `release()` sends one digest
  when it ends (or `drop`); alerts with ack are never held; held messages are in memory, max 50 per target, `/status.notifyHeld`. Ack via `/ack/<id>?token=` (`handleAck()`: POST acks, GET only shows a confirm page), Pushover
  receipt, or the `ack` action; events → `RuleEngine.onNotify()` (`notify` trigger). `reconcile()` on reload drops
  alerts of changed rules; lost on restart.
- `src/integrations/speech.ts` + `sonos.ts` – `say` action (top-level `speech`: `engine`, `baseUrl`, `speakers`). `Speech` (kept across reloads when
  `speech` is unchanged; one in-order queue per speaker, max 5 waiting): `sonos` speakers get audio, `mqtt`/`http` speakers get the text
  (`{{text}}`, `{{volume}}`, `{{speaker}}`). Engine: `synthesize()` → Piper's `POST <url>/synthesize` (default, WAV, `speed` → `length_scale`)
  or an OpenAI-compatible `/v1/audio/speech`. `AudioStore` (owned by index.ts, `Shared.audio`): random-id clips for 10 min, served at
  `/tts/<id>.<ext>` (GET/HEAD/Range); same text+voice made once. `sonosAnnounce()`: UPnP SOAP on port 1400 (snapshot volume, URI, track, position →
  SetAVTransportURI(clip) + Play → poll until it stops → restore volume, queue + seek or radio); a group member (`x-rincon:`) is refused.
  `sound` action (`Speech.sound()`, `SoundSpec`): sonos only; a built-in sound (`sounds.ts`: generated sine tones as WAV, made once), a `file` (read once per mtime+size, up to 10 MB;
  never a placeholder in the path: an incoming message must not pick a file) or a `url`, served/played like speech audio. `say` and `sound` share `onSpeakers()` (queue per speaker, one aggregated error); `say` needs `speech.engine`, `sound` doesn't.
  Tests run against a fake Sonos and fake engine (`sonos.test.ts`, `speech.test.ts`, `sounds.test.ts`). `tts/` = optional Piper container (GPL-3.0, built from
  PyPI by the user, compose profile `tts`); never bundle Piper in the image, it only talks HTTP. Voices have their own licenses (docs say so).
- `src/integrations/ha-discovery.ts` – top-level `entities` + `mqtt.discovery`: Home Assistant MQTT discovery (light, switch, cover, sensor,
  binary_sensor, scene, climate). Pure `buildEntities()` → discovery payloads (one HA device per entity, `name: null`, so assistants hear the plain
  name), command handlers (topic → `Write`, with an `echo` state when there is no status GA) and state routes (`<interface>|<ga>` → topic +
  converter; cover position inverted by default). `HaDiscovery`: nothing is sent until `connected()` (MqttBridge `onConnect`, also the
  last-will `<base>/status` offline), `configure()` on reload removes entities that are gone (empty retained config), `onTelegram()` →
  retained states, `onMessage()` → `runAction(write)` (a dry run only logs). Command topics are in `mqttTopics()`, state GAs in
  `readOnConnectFor()`. `climate`: setpoint (rounded to `step`, kept in `min`..`max`), current temperature, optional enable (modes off/heat|cool; without it a template shows the one mode), preset = DPT 20.102 (Auto = "none"), `active` = action topic. Not done: fan, lock, RGB, climate fan speed / swing. Recipes for Alexa/Google/Apple: docs/recipes.md "voice assistants".
- `src/integrations/onvif.ts` – `OnvifFeed` (top-level `onvif`): per device GetSystemDateAndTime (clock offset for the
  WS-UsernameToken digest) → GetCapabilities → CreatePullPointSubscription → PullMessages long poll, Renew every 60 s
  (a refused Renew = rely on pulls), HTTP Digest on 401, backoff 5 s → 60 s. Device-reported URLs keep only path+query
  (`local()`). Edges per topic+source (`messageState()`); `Initialized` = baseline on the first subscription, compared
  after a reconnect; stateless events start each time. `DETECTS`/`onvifMatches()` → `RuleEngine.onOnvif()`. Hand-written
  SOAP; tests run against a fake device (`onvif.test.ts`).
- `src/integrations/ocpp.ts` – `OcppServer` (top-level `ocpp`): OCPP 1.6J central system, own `Bun.serve` port with
  WebSocket (`/ocpp/<id>`, last path segment = charge point id, subprotocol `ocpp1.6`, Basic auth per charger = security
  profile 1). Owned by index.ts like the hub (`Shared.ocpp`): boxes stay connected across reloads, `reconfigure()`
  applies chargers/idTags; `ocpp.port` (or adding/removing `ocpp`) needs a restart (`restartNeeded()`). Hand-written
  framing; handles Boot/Heartbeat/Status/Authorize/Start/Stop/MeterValues (`parseMeterValues()`), first status per
  connector = baseline. `command()` (ocpp action via `ctx.ocpp`) awaits the CALLRESULT with timeout; `limit` skips
  an unchanged profile (cache reset by `clear` = ClearChargingProfile by our ids 1000+/2000+connector, empty filter
  on a CALLERROR), `gridPower` = own power + export - reserve. `RuleEngine.onOcpp()` (meter field edges via
  `pollStep()` per rule+connector), `if.ocpp` via `ctx.ocppStatus`. Tests: fake charge point client (`ocpp.test.ts`;
  use `.then/catch` rather than `expect().rejects` on commands: it blocks the server's socket reads).
- Mail (top-level `mail`: accounts with `smtp` and/or `imap`): `src/integrations/mail.ts` (socket `Reader` with
  lines/literals + timeouts, `openSocket`/`startTls`, MIME: encoded words, QP, base64, charsets, `bodyText()`),
  `smtp.ts` (`email` action via `ctx.sendMail`: EHLO with address literal, STARTTLS, AUTH PLAIN/LOGIN, dot-stuffing,
  `buildMessage()`), `imap.ts` (`MailFeed`: one connection per account+mailbox from enabled rules, kept on reload by
  `key`; baseline = UIDNEXT-1, IDLE re-sent every 10 min or NOOP polling, BODY.PEEK so mail stays unread).
  `RuleEngine.onMail()` returns at once what fired rules want (`markSeen`/`moveTo`, nothing in a dry run) + `done`.
  Filters: `textPattern()` in `operators/match.ts` (substring or `/regex/`). Tests use fake servers on port 0;
  TLS paths aren't in the tests (no private key in the repo; Bun has no server-side STARTTLS).
- `src/core/updates.ts` – `UpdateCheck`: daily GET of the repo's `tags.atom` (parsed with `feeds/rss.ts`), newest semver vs
  `APP_VERSION` → `/status.release` (not `update`: a dict method in Jinja/HA templates), gauge `update_available`. Owned by
  index.ts; `updates` is a restart field. Dev builds don't check.
- `src/core/variables.ts` – `Variables` (house mode etc.): owned by index.ts (outlives reloads, `Shared.variables`), saved
  atomically to `STATE_PATH`; `set` action, `if.variable`, `RuleEngine.onVariable()`.
- `src/core/history.ts` – `History` (top-level `history`): values over time in `bun:sqlite`, owned by index.ts (outlives
  reloads, `Shared.history`), file `HISTORY_PATH` or `history.db` next to `STATE_PATH` (`:memory:` in tests / when
  unusable; a damaged file is moved aside). Fed by `KnxHub.onValue` (bus + own writes), feed callbacks in runtime.ts
  (`onValues`) and `Pollers` (`onPoll`, every polled value). Writes queued, flushed per second in one transaction
  (queries flush first); hourly `prune()` folds rows older than `raw` into `bucket` averages, deletes past `retention`.
  Read API (epoch ms): `stats(key, from, to)` (count/sum/mean, time-weighted `avg`, min/max/first/last/delta),
  `valueAt(key, at)`, `points(key, from, to)`, `series(key, from, to, bucketMs)`; `record(key, value, at?)` for any
  key; `getModel(name)`/`setModel(name, json)` for learned parameters. Keys via `historyKey()` (`ga:1/2/3`,
  `weather:<f>`, `poll:<rule>`, ...). Pure parts in `src/operators/history.ts` (`summarize()`, `historyValue()` for
  `if.history`, reached through `ActionContext.history`). Errors never throw: logged once, `history_errors_total`.
  Statements are prepared and finalized by hand (`Database.transaction()`/`query()` keep the file locked on Windows).
  `GET /history` in index.ts.
- `src/operators/anomaly.ts` – `anomaly` trigger / `if.anomaly`: `learnModel()` (per local hour, optionally weekday/weekend:
  median + 1.4826 x MAD of time-weighted `window` pieces of the last `learn` days, today left out), `isAnomalous()`
  (direction, sigma/factor, `min` floor, armed after `samples` days). `Baselines` caches models per key+settings and
  relearns once a day (in memory, `Runtime.baselines`, kept across reloads) → `ActionContext.anomaly`.
  `RuleEngine.anomalyHits()` in `onTick` (first check = baseline, `for`, start/end, `anomalies_total`).
- `src/monitors/powerlimit.ts` – `PowerLimit` (§14a): relay GA or MQTT bridge, `timeout` failsafe; index.ts feeds it telegrams/MQTT
  before the engine; `RuleEngine.onLimit()` (start/end cancel each other), `if.limited`. No EEBus (SHIP needs client certs).
- `src/monitors/maintenance.ts` – `Maintenance` (top-level `maintenance`): per item the time an on/off or power GA was on (`above`) and its starts, from telegrams; `tick()` every minute (due without a telegram, `remind`, save every 10 min);
  due -> `MaintenanceEvent` -> `RuleEngine.onMaintenance()` (`maintenance` trigger, per item or any); `serviced` action resets (`ctx.serviced`). Owned by index.ts (outlives reloads, `Shared.maintenance`), saved to `maintenance.json`
  next to `STATE_PATH` (the run going on is saved as run time; downtime isn't counted; `configure()` forgets removed items). GAs in `readOnConnectFor()`. Gauges in index.ts.
- `src/monitors/appliance.ts` – `Appliances` (top-level `appliances`): washer/dryer/dishwasher from power draw (ga, mqtt, modbus/http
  polled), idle → running (`start` for `startAfter`) → done (`finish` for `finishAfter`) → idle (`reset.ga`/`after`, `standby` after done).
  Readings held, energy integrated; first reading above start = resumed run (no start event). index.ts feeds telegrams/MQTT;
  `carryOver()` keeps unchanged appliances on reload; `RuleEngine.onAppliance()` (events cancel each other), `if.appliance`.
- `src/core/listen.ts` + `listen-cli.ts` � listen mode (top-level `listen.token`, off without it): `TelegramLog` ring buffer (`keep`, default 200, in memory) filled in index.ts from the hub's telegram callback (bus only, echoes are dropped by the hub), `GET /telegrams` (JSON, `?since=<id>`, or SSE with `?follow=1`; Bearer or `?token=`, timing-safe; idle timeout lifted for the stream), `ruleSnippet()`/`formatEntry()`. `bun run listen [url] [--first] [--ga]` tails it.
- `src/core/lint.ts` - `lintConfig()`: advice on a valid config (identical rules, rules writing one GA differently on the same event, two telegram rules starting each other without cooldown/value filter, a rule writing its own trigger GA with 2+ interfaces, unused `groupAddresses`). `bun run check` prints it (`CheckResult.warnings`), MCP tool `lint` adds the runtime part (`neverFired` from `lastFired()`, `neverSeen` GAs). Never an error.
- Conditions added late: `if.price` `cheapest`/`expensive` (`operators/pricerank.ts`, time-weighted share of the next `of` window, unknown below half coverage), `if.tariff` + top-level `tariffs` (`operators/tariff.ts`, night windows belong to their start day; `ctx.tariff()` built in runtime.ts), `if.climate` (`operators/climate.ts`: dewPoint, absoluteHumidity, moldRisk at a `surface` GA, airing vs the weather feed; GAs go through `config-names.ts` and `readOnConnectFor()`).
- `network` trigger: `Presence.noticeStrangers()` (in `poll()`) calls `onNewDevice` for a router client that is in nobody's `people` (first poll per router = baseline, in memory) -> `RuleEngine.onNetwork()`, `networkMismatch()` in `operators/match.ts` (`router`, `ignore` MAC prefixes). `/trace` masks the last 3 bytes of the MAC.
- `upnp` speaker (`speech.speakers`, `type: upnp`, `url` = device description): `upnpCaller()` in `sonos.ts` reads the AVTransport/RenderingControl control URLs once, then the same `sonosAnnounce()` flow as Sonos. Snapcast/AirPlay/Chromecast can't be told to play a URL: not supported.
- `cli/src/diff.ts` - `knxproj2yaml --diff <config>`: `diffProject()` (added / removed + who uses it / renamed + who uses the old name / DPT changed; an ETS main-type-only DPT "5" matches "5.001"), `formatDiff()` adds a block to paste; exit code 1 when different.
- `escalate` action (`actions.ts`): steps `{ after, then }` from the action's start, optional `while` conditions re-checked every 2 s and before each step through `ctx.holds()` (the engine sets it per run from `whyConditions()`, the same lookups as the rule's `if`); a step that fails doesn't stop the next, the action fails at the end; dry run describes the ladder and waits for nothing. `while` can't use `seen` (nothing watches it).
- `snmp` trigger (a poll trigger like `http`/`modbus`, `Pollers`): `integrations/snmp.ts` hand-written BER, v1/v2c GET over `node:dgram`, `snmpRead()` (numeric text becomes a number, `scale`); no v3, no walk, never a SET. Tests against a fake UDP agent (`snmp.test.ts`). Event `{ host, oid, value }`.
- `p1` trigger (a poll trigger like `snmp`, `Pollers`): `integrations/p1.ts` reads a smart meter's DSMR telegram from a P1 reader's TCP port (default 23; one short connection per poll): `findTelegram()` ("/" to the "!" line, CRC16 checked when present, a bad one skipped), `parseTelegram()` (last (...) group of each OBIS line, unit dropped; DSMR 2/3 gas on the next line), `P1_FIELDS` friendly names, `p1Read()` (`scale`). Event `{ host, obis, field, value }`. No SML (binary): that's Tasmota + `mqtt`. Tests against a fake reader (`p1.test.ts`).
- `tcp` / `udp` actions: pure `operators/netsend.ts` (`splitHostPort()`, `parseHex()`, `payloadBytes()`, limit 4096), IO in `integrations/netsend.ts` (`sendTcp` closes after sending or waits for `expect`; `sendUdp` sets broadcast), reached through `ActionContext.socket` (set in runtime.ts, so `actions.ts` imports no extra). The host is never a placeholder (an incoming message must not pick the target). Dry run shows the text.
- `prices` sources `nordpool` (`parseNordpool()`, today + tomorrow; tomorrow's failure/204 is fine, `currency`) and `octopus` (`parseOctopus()`, Agile pence incl. VAT to pounds, `product`); `weather.air` also gives `air.uv`. A webhook form body is text: `above`/`below` in `onWebhook()` read numeric text as numbers.
- `backup/` - optional sidecar like `tts/`: restic + rclone + sqlite on Alpine (separate programs, never in the knx-actions image), compose profile `backup`; `backup.sh` makes a consistent `history.db` copy with `sqlite3 .backup` (WAL), backs up `/config` + `/data`, prunes, optional `BACKUP_PING_URL`. Docs: operations.md "Backup". Media players (Plex/Jellyfin/Spotify) are a recipe over `http` + webhooks (`examples/23-media-players.yaml`), not code.
- `maxFires` (rule field): `RuleEngine.tripped()` in `hit()` after `acquire()` (only runs that start count; never in a shadow/dry-run copy): over `count` within `per` -> `ctx.setRuleEnabled(name, false)` + trace + `rule_tripped_total` + optional `notify`; `trips()` on `/status`. `fireTimes`/`trippedAt` carry over on reload.
- `persist` (top-level, a restart-field): `core/persist.ts` `Persist` (atomic JSON `runtime.json` next to `STATE_PATH`, written every 10 s only when it changed and at shutdown, never from a dry-run instance); `RuleEngine.snapshot()`/`restore()` = cooldown ends, `firedAt`, `fireTimes`, trips (+ paused names with `persist.paused`). Pending delays and trigger baselines are NOT kept, on purpose.
- `derived` (top-level): `operators/expr.ts` hand-written formula parser/evaluator (no eval; -2^2 = -4; unknown name or non-finite result = undefined), `core/derived.ts` `Derived` (inputs: GA, `{weather}`, `{variable}`, `{derived}`; cycles refused in `checkDerived()`), the `derived` trigger is a poll trigger (the runtime passes `Pollers` a `pollFn` that asks `Derived`), `if.derived` via `ctx.derived()`, GA inputs in `config-names.ts` and `readOnConnectFor()`.
- `snapshots` (top-level) + `attach` on `notify`/`email`: `integrations/snapshot.ts` `fetchSnapshot()` (image/* only, 5 MB, errors without the URL), `ctx.snapshot()` renders `{{placeholders}}` of the trigger into the URL, `picture()` in `actions.ts` never lets a failing camera stop the message (`(no snapshot: ...)` in the text); `notifyUpload()` in `notify.ts` (ntfy PUT with RFC 2047 headers, Pushover/Telegram multipart, Gotify can't), `buildMessage()` in `smtp.ts` makes multipart/mixed; quiet-hour digests carry no pictures.
- `scripts` + `call`: `core/config-scripts.ts` `expandScripts()` is the FIRST step of `validate()` (before `resolveNames()`): every `call` (in `then`, repeat, escalate steps, verify.onFail, ack.escalate) is replaced by the script's actions with `{{param}}` filled in (only declared params; a string that is exactly one placeholder keeps the value's type; mapping params: null = required); circles and depth > 8 are errors, also in unused scripts. The engine never sees `call` (its ACTIONS entry only logs an error). `scripts` is an INCLUDE_MERGE section.
- `from` on `telegram`/`mqtt`/`variable` triggers: `RuleEngine.step()` keeps `lastValue` per rule + source (first value = baseline, a repeat = no change; carried over on reload); `onVariable` compares the event's `previous`.
- `if.compare`: a formula without a name, evaluated by `Derived.evaluate()` (same inputs/rounding as `derived`, parse cached by expr) via `ctx.compute()`; validated by the shared `checkDerivedDef()`.
- `stat: slope` (`if.history`): `slopePerHour()` in `operators/history.ts`, least squares through the window's rows plus the value that held at its start; < 2 points or no time between = unknown.
- `src/core/trace.ts` – per-rule ring buffer of engine decisions (`/trace`); reasons come from `conditionFailure()` in `operators/conditions.ts` (`conditionsMet` = no failure).
- `src/core/http.ts` – the routes behind `http.token` (`/status`, `/trace`, `/simulate`, `/metrics`, `/history`) and `/healthz`; `index.ts` adds the routes with their own secrets. A new endpoint that shows house data goes through `readRoutes()`.
- `src/core/runtime.ts` – `buildRuntime()`: everything a config reload swaps (engine, pollers, presence + routers, grid, feeds, call monitor); a new part is made with `keepOrMake(<status key>, ...)`, which puts it on `parts` (shutdown and `/status` walk that list). Unchanged sections keep their instance; `RuleEngine.carryOver()` keeps cooldowns/baselines/price blocks of unchanged rules. Hub and MQTT bridge outlive it (`reconfigure()`, `setTopics()`); `knxInterfaces`/`mqtt`/`http`/`ocpp.port` changes need a restart (`restartNeeded()`).
- `src/operators/sun.ts` – time specs (`HH:MM`, `sunrise`/`sunset`/`dawn`/`dusk` ± offset) → minutes of the day (`resolveTime`), via suncalc. `schedule.every` (minutes from midnight, `everyMatches()`) and `nextRun()` (`/status` `next`) live here too.
- `src/core/metrics.ts` – tiny Prometheus registry (`metrics.*` counters, `gauge()` collected at scrape time), served at `/metrics`. New behavior that can fail should get a counter.
- `src/core/template.ts` – `{{placeholder}}` rendering for action fields; exact `"{{x}}"` keeps the raw type.
- `src/index.ts` – wiring (hub, mqtt, current runtime), config reload (folder watch + `SIGHUP`, serialized, invalid file keeps the running config) + HTTP (`/healthz`, `/status`, `/trace`, `POST /simulate`, `POST /mcp`, `/metrics`).
- `src/core/simulate.ts` – `simulate()`: a made-up event on `RuleEngine.dryRunCopy()` (live state copied, own trace, `dryRun` ctx, reads no-op, metrics untouched; `dispose()` aborts leftover delays), so it works outside dry run too. Used by `/simulate` and MCP.
- `src/core/mcp.ts` – MCP server (Streamable HTTP, JSON replies, hand-written JSON-RPC, no SDK): on only with `mcp.token` (bearer, timing-safe; foreign `Origin` → 403). Read-only tools only: status, state, list_rules, get_rule, recent, validate_rule (`checkDraft()` = `validate()` on the running config + draft), simulate. Rules shown from the raw file (`${VAR}` unfilled, `redact()` for inline secrets); `maskEnv()` turns env values used by the config back into `${NAME}` in every reply. A tool that changes something needs its own opt-in (allowlist), never a default.
- `dashboards/` – Grafana + Perses dashboards for `/metrics`, both generated from `panels.ts` (`bun run dashboards`;
  the test fails on stale JSON or a metric the server doesn't expose). New metrics: add a panel there if useful.
  `dashboards/home-assistant/`: hand-written HA package (REST sensors on `/status`) + Lovelace dashboard; renaming
  `/status` fields breaks it.
- `cli/` – standalone `.knxproj` → YAML importer (own package.json, not in the Docker image; `cd cli && bun test`).
  Own ZIP reader (ZipCrypto + WinZip AES) and XML reader, DPT hints from knxultimate's `dptlib`. Its test checks the
  output with the server's `parseConfig()`/`validate()`: keep both in step when the config format changes.
  `suggest.ts` proposes `entities` from GA names, group range names and DPTs (German + English words; doors, locks, garage doors, alarms, heaters are never
  switchable; ETS functions/rooms are not read, their layout isn't verified); the starter config has them commented, `--entities` prints the block.
  Its test uncomments the block and runs the server's `validate()`.
  Never commit real `.knxproj` files (customer data); tests build fixtures in code (`cli/src/testzip.ts`).

## Conventions

- Keep it minimal: no new runtime deps without a strong reason; hand-written validation, no schema libs.
- US English in all docs, comments, log and error messages (behavior, color, canceled, analyzer, fulfill). Existing identifiers like the metric `knx_actions_rule_cancelled_total` keep their names.
- The project is MIT: new dependencies must be permissively licensed (MIT/ISC/BSD/Apache-2.0/...). No GPL/LGPL/AGPL/SSPL. Check with `bun run licenses`.
- New action type: add to the `Action` union in `config-types.ts`, validate it in `validate()` (`config-validate.ts`), add an entry to `ACTIONS` in `actions.ts` (`dry` + `run`; the compiler insists), document it in the matching `docs/` page (`docs/actions.md`, `docs/notifications.md`, `docs/devices.md`, ...), update `config/config.example.yaml` (with comments) and the Helm `values.yaml` example if relevant.
- New features are documented in the matching `docs/` page (and in the README documentation table when you add a page); keep `bun run docs:links` green.
- A new trigger, condition, action or top-level section needs a rule or section in `examples/` or `config/config.example.yaml` (active, not commented): `config.test.ts` "feature coverage of the examples" fails until it has one.
- New config fields must be validated in `validate()` and documented in the tables of the matching `docs/` page; run `bun run config-keys` (an unknown field is a config error, so a field missing from the types is refused).
- Rule engine and actions must stay testable without KNX: inject behavior via `ActionContext`; test with stubs/fakes (see `src/core/verify.test.ts`).
- Config is YAML, maintained by humans: keep `config.example.yaml` commented. Docs/examples use YAML; quote `{{placeholders}}`, `${VAR}` inside `{ }`, colors (`"#ff0000"`) and DPTs (`"1.001"`). `parseConfig()` rejects unquoted `{{...}}` (YAML turns it into a `[object Object]` key).
- `${VAR}` in any config string is replaced from the environment at load (`substituteEnv`). Never put real secrets in examples; use `${VAR}`.
- Durations in config are strings like `"5s"`, `"30m"`, `"1h30m"` → `parseDuration()`.
- Time logic uses local `Date` getters; the zone comes from `config.timezone` (sets `process.env.TZ`) or `TZ`.

## knxultimate pitfalls

Full notes: `node_modules/knxultimate/AGENTS.md`. The important ones:

- Ignore `echoed` indications (our own telegrams), otherwise rules can loop.
- DPTs can't be read from the bus; they come from `groupAddresses` in the config.
- `ipAddr` must be an IP literal (the lib does integer math on it): hostnames are resolved in `resolveHost()` (`src/integrations/knx.ts`) first.
- UDP tunnelling uses NAT mode (NULL HPAI), so it works through port forwards; only Multicast needs host networking.
- Don't pass `undefined` option values to `KNXClient` (e.g. `physAddr`): it breaks the library defaults.
- `strictDatapoints: true` is set on purpose: invalid values throw instead of being sent as garbage.
- KNX Secure only over `TunnelTCP`/`Multicast`; our `secure` config is mapped to the lib's `secureTunnelConfig` in `clientOptions()` (`src/integrations/knx.ts`). A public test keyring for local checks: KNXUltimate repo `examples/Secure Test.knxkeys`, password `passwordprogetto` (never commit keyrings).
- Never send test telegrams to a real bus with made-up group addresses: writes switch real devices.

## Commits and PRs

[Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) for every commit and PR title (history before the switch isn't rewritten):

- Format: `<type>(<scope>): <subject>`, scope optional. Subject: imperative, lower case, no period, ≤ 72 chars. Body: what and why, wrapped at 72.
- Types: `feat` (new behavior/config), `fix` (bug), `docs` (README, `docs/`, CLAUDE.md, comments only), `refactor`, `perf`, `test`, `build` (Dockerfile, deps, package.json), `ci` (workflows, Dependabot), `chore` (anything else), `revert`.
- Scopes: the area touched, e.g. `rules`, `config`, `actions`, `knx`, `mqtt`, `poll`, `modbus`, `sunspec`, `grid`, `presence`, `hue`, `wled`, `wol`, `metrics`, `cli`, `helm`, `docker`, `deps`. One scope; leave it out when a change spans many.
- Breaking changes (config field renamed/removed, changed defaults, renamed metrics, changed rule behavior): `!` after the type/scope **and** a `BREAKING CHANGE: <what to do>` footer.
- Trailers (`Co-Authored-By: ...`) go in the footer, after a blank line.
- PR titles use the same format: PRs are squash-merged (merge commits are off), so the title becomes the commit on `main`. Rebase merge is allowed for PRs whose commits are all conventional. Branch names `<type>/<short-desc>`, e.g. `feat/grid-unstable`.
- Dependabot is configured to match (`chore(deps)`, `chore(deps-dev)`, `chore(cli)`, `build(deps)`, `ci(deps)`).
- Versions still come from CI (patch bump per merge, minor/major via package.json); commit types don't bump versions.

Examples: `feat(grid): add unstable state with per-region limits`, `fix(modbus): retry on stale transaction id`,
`docs: add safety notes for heavy loads`, `feat(config)!: rename grid.unstable metric` + `BREAKING CHANGE: ...`.

## CI / releases

- `.github/workflows/ci.yml`: PRs run tests + typecheck + licenses + cli tests + helm lint + docker build; every push to `main` also releases: next version `X.Y.<patch+1>` (X.Y from package.json `version`, patch from the last `vX.Y.*` tag), multi-arch image and Helm chart to GHCR, then the git tag. Bump minor/major only via package.json.
- Dependabot (`.github/dependabot.yml`: bun `/` and `/cli`, docker, github-actions) + the `automerge` job: green Dependabot PRs merge themselves; runtime-dependency majors are held for a human (`HOLD_RUNTIME_MAJORS`). A daily scheduled run releases untagged `main` (merges via `GITHUB_TOKEN` don't trigger workflows). The Bun version comes from the Dockerfile `FROM oven/bun:<x.y.z>-slim` (pinned so Dependabot can bump it); keep it pinned.
- Claude: `claude-code-review.yml` reviews PRs (code-review plugin, `--comment`; skips Dependabot/fork PRs), `claude.yml` answers `@claude` mentions. Auth: `CLAUDE_CODE_OAUTH_TOKEN` secret + Claude GitHub App. Both follow this file.
- Security: PR images are scanned with Trivy (fixable CRITICAL fails), the `scan` job scans the released `:latest` after
  each release and daily → SARIF to code scanning. Third-party actions with a history of hijacked tags are pinned by
  commit SHA (trivy-action). Releases: buildx SBOM + provenance, `actions/attest-build-provenance`. The Dockerfile runs
  `apt-get upgrade` (Debian fixes). Compose/Helm run hardened (read-only rootfs, `cap_drop: ALL`, no-new-privileges,
  uid 1000 + fsGroup); keep new features within that (write only to `/data` or `/tmp`).
- `cleanup` job: keeps the newest `KEEP` (5) releases in GHCR. Image via `dataaxiom/ghcr-cleanup-action` (multi-arch aware; `actions/delete-package-versions` would count per-platform manifests as versions and can break kept images), chart via `actions/delete-package-versions`.
- The image gets the version as build arg `VERSION` → env `APP_VERSION` (startup log, `/status`).

## Deploy constraints

- Host networking (`network_mode: host` / `hostNetwork: true`) is the default; it's required for Multicast. Tunnelling should work without it (NAT mode), not yet verified on hardware.
- The image runs one ahead-of-time compiled executable (`bun build --compile --aot`, Dockerfile `build` stage), not `bun src/index.ts`: about a third of the idle memory. It unpacks the native addon of serialport (a knxultimate dependency) to `BUN_TMPDIR=/data` and loads it from there, because `/tmp` is `noexec` in the hardened setups; keep `/data` executable. A new native dependency would need the same.
- Exactly one replica (`Recreate` strategy): gateways have few tunnel slots, and two instances would run every action twice.
