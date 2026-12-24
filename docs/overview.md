# Overview: the core and the extras

- [The idea](#the-idea)
- [What a rule is](#what-a-rule-is)
- [The core](#the-core)
- [The extras](#the-extras)
- [Where does a new thing go?](#where-does-a-new-thing-go)
- [What it deliberately is not](#what-it-deliberately-is-not)

## The idea

KNX is open on the wire, but the logic in a KNX building mostly lives in hardware: a logic module here, a scene controller
there, a gateway per brand. knx-actions moves that logic into **one YAML file** that a small container runs. The sensors and
actuators stay where they are and keep doing what hardware should do: switching loads and running the safety functions.

## What a rule is

```yaml
- name: Hallway button switches the garden light at night
  when: { type: telegram, ga: 1/1/1, value: true }      # WHEN something happens
  if: { between: [sunset, sunrise] }                    # IF these hold (all optional)
  then:                                                 # THEN run these actions, in order
    - { action: write, ga: 1/1/2, value: true }
```

That is the whole model. [`examples/00-start-here.yaml`](../examples/00-start-here.yaml) has three rules to start from. Everything else in
this project is either something that can be a trigger (a *when*), something a rule can check (an *if*), or something it can do (a *then*).

## The core

What makes it a KNX rule engine, and what everything else leans on:

| Part | What it is |
| --- | --- |
| The bus | KNX/IP tunnelling and routing, KNX Secure, decoding by DPT, `write`, `read`, verified writes, the last known value of every group address |
| Rules | `when` / `if` / `then`, `cooldown`, run `mode`, `delay`, `repeat`, placeholders (`{{value}}`), pausing rules |
| Time | `schedule` (times, intervals, sunrise and sunset), `between`, `days`, dates and seasons |
| Generic inputs | `telegram`, `mqtt`, `webhook` (incoming), `http` (poll a JSON value), `variable` (house mode), `silent`, `sequence`, `aggregate`, counters and durations (`for`, `increase`, `rise`, `drop`) |
| Generic outputs | `write`, `mqtt`, `webhook` (outgoing), `log`, `set` |
| Trust | `dryRun`, the decision trace (`/trace`), `/simulate`, `bun run check`, config reload without a restart, metrics, the read-only MCP server |

If it isn't in this table, it is an extra.

## The extras

Everything else is an **integration**: it connects the rule engine to a device, a protocol or a data source. Extras are off unless
their section is in the config, are hand-written (no new runtime dependencies), and each one is a page in these docs, an
example and tests against a fake. They fall into six families:

| Family | Triggers and checks | Page |
| --- | --- | --- |
| **Bus watching** | `busload`, `anomaly`, `appliance` (washer, dryer), history | [Triggers](triggers.md), [Conditions](conditions.md) |
| **Home context** | presence and routers, OwnTracks `zone`, calendars and holidays, sun position, circadian light, `moon` | [Monitors](monitors.md), [Feeds](feeds.md), [Triggers](triggers.md) |
| **Energy** | `price`, `renewable`, `grid`, `ups`, `limit` (§14a), `ocpp` wallboxes, Modbus and SunSpec | [Feeds](feeds.md), [Monitors](monitors.md), [Energy devices](energy-devices.md) |
| **The world outside** | `weather`, `warning`, `earthquake`, `water`, `space`, `stock`, `departure`, `aircraft`, `rss` | [Feeds](feeds.md) |
| **Devices and messages** | `notify` (ntfy, Pushover, Telegram, Gotify) with acknowledgment, `email` and `mail`, `call` (FRITZ!Box), `onvif`, `say` and `sound` (Sonos), `wled`, `hue`, `wol`, `tcp`, `udp` | [Messages](notifications.md), [Speech](speech.md), [Devices](devices.md) |
| **Other systems** | MQTT discovery (`entities`) for Home Assistant, Alexa, Google and Apple, Home Assistant, Shelly, Zigbee2MQTT, Tasmota | [Integrations](integrations.md), [Recipes](recipes.md) |

The complete list, with links to every feature: [Features](features.md).

## Where does a new thing go?

The project grew from two triggers to 35. These questions keep it from growing without limit. Ask them in order:

1. **Can it be a rule with the existing blocks?** (`telegram`, `schedule`, `mqtt`, `webhook`, `http`, `variable`.) Then it is a **recipe** in
   [Recipes](recipes.md) or an [example](../examples/README.md), not code. Reading a JSON value from a URL and acting on a threshold is the
   `http` trigger, not a new feed. A device with an HTTP or MQTT API is a recipe over `webhook` and `mqtt`.
2. **Is it a generic building block any rule could use?** (a condition, a counter, a new way to match values.) Then it is **core**.
3. **Does it need a client for a device, a protocol or a data source with its own logic** (price blocks, a state machine, a handshake)?
   Then it is an **integration**: one file under `integrations/`, `feeds/` or `monitors/`, optional, no new runtime dependency, with
   validation, docs, an example, and tests against a fake. Say in the pull request why a recipe wasn't enough.
4. **Is it a long-running server or client unrelated to rules?** (a wallbox protocol, a camera stack.) Ask first. It may be better as a
   small program next to knx-actions that talks MQTT or a webhook, like the optional text-to-speech container in [`tts/`](../tts/).

A feature also needs its **off switch** (unconfigured means it does nothing), an entry in the validation, and a counter if it can fail.

## How the code is layered

`operators/` is pure logic (matching, conditions, time). `core/` is the engine, the config, the actions and the wiring. The extras (`integrations/`, `feeds/`, `monitors/`)
talk to the outside world and report through callbacks; they use only the core's shared vocabulary and never the engine. A test
([`src/boundaries.test.ts`](../src/boundaries.test.ts)) keeps it that way: it lists the few cross-layer imports that exist, fails on a new one, and fails when a listed
one is gone, so the list only shrinks. The one-line version for contributors is in [CLAUDE.md](../CLAUDE.md).

## What it deliberately is not

- **Not a safety system.** The actuators and their hardware limits keep the safety functions. [Recipes](recipes.md) say this wherever a rule switches
  a heavy load.
- **Not a cloud service.** No account, no subscription. Cloud-only vendor APIs are not integrated (MELCloud and the like).
- **Not an editor or a dashboard for the house.** The config is a text file, and a visualization or Home Assistant is a better UI.
- **Not ETS.** It doesn't program devices; it reads and writes group addresses. The [importer](../cli/README.md) reads your ETS project once.
- **Not a place for things that only one house needs** and that a recipe covers.
