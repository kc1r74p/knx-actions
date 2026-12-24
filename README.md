# knx-actions

![knx-actions in a minute: a push alert when there's motion and nobody's phone is home, a heating rod on stable PV surplus, a verified write that catches a stuck relay, a power outage handled on a UPS with a staged return, more (wallbox, laundry, Wake-on-LAN, WLED), and an AI assistant explaining over MCP why the garden light stayed off](docs/promo/knx-actions.gif)

**We have software. Let's use it.** KNX is an open standard on the wire, but the *logic* in a KNX building still
mostly lives in hardware: a logic module here, a presence or scene controller there, a gateway per brand, each
with its own vendor-specific parameters in ETS, its own app, and often its own license. Want "blinds down when
it's hot, but only if the window is closed and nobody is home"? That's usually another device, another vendor's
feature list, or another visit from the integrator.

**knx-actions** moves that logic into software. One small open-source container listens to your bus and does
what you write in one file. The sensors and actuators you already have stay where they are; rules,
conditions, delays, schedules and connections to everything else (MQTT, webhooks, Modbus, WLED, Hue,
Wake-on-LAN, ...) come on top. And if you'd rather ask than read logs, your AI assistant can look in over
[MCP](docs/operations.md#ai-assistants-mcp): it explains why a rule did or didn't fire, and drafts and tests new rules for you,
read-only, so it never switches anything itself. The goal: **open up KNX so you can fulfill almost every
wish for next to nothing**, with as little vendor lock-in and cost as possible. All it takes is a KNX/IP interface you probably
already have, a small Linux machine (a Raspberry Pi will do) and plain YAML: no cloud, no subscription, no
proprietary logic box. Hardware keeps doing what hardware should: switching loads and running the safety
functions in the actuators.

It works like Outlook mail rules for your building: *when* something happens, *if* conditions hold, *then* run actions.

```yaml
rules:
  - name: Hallway button switches the garden light at night
    when: { type: telegram, ga: Hallway button, value: true }   # WHEN a telegram arrives (a name from groupAddresses, or 1/1/1)
    if: { between: [sunset, sunrise] }                          # IF it is dark
    then:
      - { action: write, ga: Garden light, value: true }        # THEN write to another group address

  - name: Staircase light for 3 minutes
    when: { type: telegram, ga: Staircase button, value: true }
    then:
      - { action: write, ga: Staircase light, value: true }
      - { action: delay, for: 3m }                              # actions run in order and can wait
      - { action: write, ga: Staircase light, value: false }
```

That is the whole model. The rest of this project is more things that can be a *when*, an *if* or a *then*, and the tools to try them
safely (`dryRun`, a decision trace, `simulate`). The core and what is an extra: [Overview](docs/overview.md).

The language itself has a few tools that keep rules short: [`from`](docs/triggers.md#changes-from-a-value-from) fires on a change, not on every repeat; [`scripts`](docs/actions.md#scripts-named-lists-of-actions)
and `call` share an alarm sequence between rules; [`derived`](docs/conditions.md#derived-values-virtual-sensors) and [`if.compare`](docs/conditions.md#compare-two-values) compute values the house doesn't measure;
[`escalate`](docs/actions.md#escalation-ladder) is a ladder of actions that stops when the problem is gone; and [`maxFires`](docs/operations.md#rule-safety-circuit-breaker-and-persisted-state) pauses a rule that runs away.

<sub>Please do NOT connect your house to anything that can end the
world (or your job). The authors accept no responsibility for lights turned on at 3 a.m. by over-eager rules.</sub>

## Quick start

```sh
bun install
cp examples/00-start-here.yaml config/config.yaml   # three rules: change the gateway IP and the group addresses to yours
bun run check                                         # is it valid? (no KNX needed)
bun run dev                                           # or: docker compose up --build   (add dryRun: true to try it without switching)
curl localhost:8080/status                            # and /trace: what every rule decided, and why
```

Next: [one example file per feature](examples/README.md), the full commented [`config/config.example.yaml`](config/config.example.yaml), and
the [importer](#start-from-your-ets-project) for your group addresses.

### A bigger rule

A rule, to get a feel for it: *when* the front door opens, *if* it's night and the alarm is armed, *then* switch
on the hallway light (and make sure it really is on), blink the LED stripe red, send a push message, and switch the
light off again after 10 minutes.

```yaml
rules:
  - name: Front door opens at night while armed
    when: { type: telegram, ga: 9/0/1, value: true }      # door contact (DPT 1.019): open
    if:
      between: ["22:00", sunrise]                         # at night (sun times need `location`)
      state:
        - { ga: 9/1/1, value: true }                      # alarm armed (last known value of that GA)
    cooldown: 10m                                         # one alert per 10 minutes, not one per bounce
    then:
      - action: write                                     # hallway light on ...
        ga: 1/1/2
        value: true
        verify:                                           # ... confirmed by the actuator's status object,
          ga: 1/1/12                                      #     retried twice, else tell someone
          retries: 2
          onFail:
            - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Hallway light stuck: {{error}}" }
      - { action: wled, host: 192.168.1.50, on: true, color: "#ff0000", effect: 1 }   # WLED effect 1 = blink
      - action: webhook
        url: https://ntfy.sh/my-knx-alerts
        headers: { Title: Front door }
        body: "Front door opened at night (device {{src}})"
      - { action: delay, for: 10m }
      - { action: write, ga: 1/1/2, value: false }
```

The group addresses go into `groupAddresses` with their DPTs ([Config](docs/config.md#config)), or let the
[importer](#start-from-your-ets-project) write them for you.

### Start from your ETS project

Typing every group address and DPT by hand is no fun. [`cli/`](cli/) holds a standalone importer that reads
your ETS export (`.knxproj`, ETS4/5/6, password-protected too) and writes a starter config: all group addresses
with name and DPT, grouped like in ETS, each with a comment listing the values knx-actions will see for it, plus a commented
proposal of `entities` (lights, blinds, thermostats, sensors guessed from the names) for Home Assistant, Alexa, Google and Apple.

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

## The core, and the extras

The **core** is the KNX bus, the rule engine (`when` / `if` / `then`, cooldowns, delays, verified writes), time, a few generic inputs
(MQTT, webhooks, HTTP polling, house-mode variables) and the tools to trust it. Everything else is an optional **extra**, off unless its
section is in the config: energy (prices, grid, wallboxes, Modbus), home context (presence, calendars), the world outside (weather,
warnings), devices and messages (push, Sonos, Hue, WLED, mail), and other systems (Home Assistant, Alexa, Google, Apple).
[Overview](docs/overview.md) has the full picture and the rule for where a new feature goes; [Features](docs/features.md) lists everything.

## Requirements

**Must have** (for KNX; without it, knx-actions still runs for the other integrations: [Without KNX](docs/config.md#without-knx))

- **A working KNX installation**, programmed with ETS: devices linked to group addresses. knx-actions sends and
  listens on group addresses; it does not program devices.
- **The DPTs of your group addresses**, from the ETS project. The `.knxproj` export plus the
  [importer](#start-from-your-ets-project) saves the typing.
- **A KNX IP interface (or IP router) and one connection to it.** knx-actions opens a single tunnel (`TunnelUDP`,
  the default) and keeps it, so it needs **one free tunnel slot**; ETS or a visualization use slots of their own.
  IP routers offer tunnel slots too, so no special hardware is needed. (Routing via multicast is an alternative
  for IP routers, not a requirement.)
  - For **KNX Secure**: a secure-capable gateway and the keyring export (`.knxkeys`) from ETS.
  - **Where it sits matters:** line couplers only pass the group addresses in their filter tables. Put the interface
    on the main line (or use an IP router as coupler), so it sees the outdoor and other lines too. See
    [lines and couplers](docs/operations.md#lines-couplers-and-more-than-one-interface).
- **A host that runs containers**, always on (rules only fire while it runs):
  - Docker with Compose (a mini PC, NAS or Raspberry Pi is plenty: the default limits are 256 MiB RAM and 10m CPU), or
  - a Kubernetes cluster with Helm 3 (exactly one replica, see [Deploy](docs/operations.md#deploy)), or
  - Bun 1.3+ to run it straight from the repo.
  - The host doesn't have to be at home: a cloud VM or a hosted cluster works too, as long as it can reach the
    IP interface, e.g. through a site-to-site VPN or WireGuard into the home network. Keep the link stable
    (knx-actions reconnects, but rules can't fire while it's down) and never expose port 3671 to the internet.
- **Network access to the interface**: the host must reach its IP on port 3671 (UDP, or TCP for `TunnelTCP`).
  Being in the same network is simplest, but a routed network, VPN or port forward works too
  ([Proxies](docs/operations.md#proxies-port-forwards-and-tunnels)). Only the optional multicast routing needs the host in the
  router's own network with host networking.
- **Correct time**: the host clock synced (NTP) and the timezone set, or schedules fire at the wrong time.

**Optional**, per feature

| For | You need |
| --- | --- |
| MQTT triggers/actions, Home Assistant | an MQTT broker speaking MQTT v5 (Mosquitto 2, the HA add-on, EMQX, …) |
| WLED actions | WLED controllers reachable over HTTP from the host |
| Hue actions | a Hue bridge (v2, square) reachable over HTTPS from the host |
| Webhooks, `http` triggers | outbound HTTP(S) from the host to the target |
| Modbus TCP | the device's Modbus TCP port (502) reachable from the host, and its register list |
| Wake-on-LAN | host networking (the default) and the target in the same network; WoL enabled in its BIOS/OS |
| `sunrise`/`sunset`/`dawn`/`dusk` | `location` (latitude/longitude) in the config |
| Metrics | Prometheus (or anything that scrapes `/metrics`) |
| `.knxproj` import | Bun on the machine that runs the importer ([cli/](cli/)) |

## Documentation

| Page | What is in it |
| --- | --- |
| [Overview](docs/overview.md) | the idea, what a rule is, the core and the extras, what it is not |
| [Features](docs/features.md) | everything it can do, with links |
| [Config](docs/config.md) | the file, what can be used where, YAML tips, placeholders, secrets, without KNX |
| [Triggers](docs/triggers.md) | times, sun, circadian light, changes (`from`), counters and durations, watchdogs and sequences |
| [Conditions](docs/conditions.md) | bus state, aggregates, any/not, recent events, house mode, history and trends, anomalies, room climate, derived values, compare |
| [Actions](docs/actions.md) | delay, rule, repeat, escalation ladder, scripts (`call`), fade, verified writes |
| [Integrations](docs/integrations.md) | KNX Secure, MQTT, Home Assistant, entities |
| [Messages](docs/notifications.md) | webhooks in and out, push with acknowledgment, camera snapshots, email, phone calls |
| [Speech and sounds](docs/speech.md) | `say` and `sound` on Sonos and other speakers |
| [Energy devices](docs/energy-devices.md) | OCPP wallboxes, PV inverters and batteries (Modbus TCP, SunSpec), smart meter (P1) |
| [Devices and protocols](docs/devices.md) | ONVIF, HTTP polling, SNMP, WLED, Hue, Wake-on-LAN, TCP/UDP, DALI |
| [Feeds](docs/feeds.md) | calendars, prices, weather, warnings, lightning, earthquakes, water, stocks, departures, RSS, space, aircraft |
| [Monitors](docs/monitors.md) | presence, OwnTracks, grid, UPS, power limit, appliances, reachability |
| [Examples](examples/README.md) | copy-paste configs per feature: lights, blinds, PV, prices, presence, outages, wallbox, notifications, ... |
| [Recipes](docs/recipes.md) | heat pumps and PV, wallboxes, Shelly/Zigbee2MQTT/Tasmota, intercoms, push messages, Sonos, air conditioning, voice assistants, floor heating, media players, Starlink |
| [Operations](docs/operations.md) | dry run and trace, MCP, reload, HTTP, env, deploy, security, networking, rule safety (`maxFires`, `persist`), backup, caveats, maintenance, dev |
