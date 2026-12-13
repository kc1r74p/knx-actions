# Actions

- [Delays and run mode](#delays-and-run-mode)
- [Pause and resume rules](#pause-and-resume-rules)
- [Repeat (blink)](#repeat-blink)
- [Fade (dimming ramps)](#fade-dimming-ramps)
- [Verified writes](#verified-writes)

## Delays and run mode

`delay` waits before the next action, e.g. a staircase light that switches itself off:

```yaml
- name: Staircase light, 3 minutes
  when: { type: telegram, ga: 1/2/1, value: true }        # staircase button
  then:
    - { action: write, ga: 1/2/2, value: true }
    - { action: delay, for: 3m }                          # "500ms", "30s", "1h30m" also work
    - { action: write, ga: 1/2/2, value: false }
```

What if the button is pressed again during those 3 minutes? That's the rule's `mode`:

| `mode` | Behavior |
| --- | --- |
| `restart` (default) | the earlier run is canceled and the rule starts over: each press gives another full 3 minutes |
| `parallel` | runs overlap: every run finishes on its own. Use it for rules that fire for many GAs (no `ga` filter), so one GA doesn't cancel another's run |

A canceled run stops before its next action (an action already in progress, such as a webhook or a verified
write, finishes first). `cooldown` still applies: a locked rule doesn't fire, so it doesn't restart either.
`/status` shows `running` per rule. Delays live in memory: a restart drops runs that are waiting.

## Pause and resume rules

The `rule` action pauses another rule (`enabled: false`) or resumes it (`enabled: true`) while knx-actions runs,
e.g. from a KNX button, a house mode or an [incoming webhook](integrations.md#incoming-webhooks):

```yaml
- name: Vacation mode -> hallway motion light off
  when: { type: variable, name: mode, value: vacation }
  then:
    - { action: rule, rule: "Hallway motion -> light", enabled: false }

- name: Button 5/1/9 switches the doorbell push on/off
  when: { type: telegram, ga: 5/1/9 }
  then:
    - { action: rule, rule: "Doorbell -> push", enabled: "{{value}}" }   # true resumes, false pauses
```

- Only in memory: a pause lasts until it is resumed or knx-actions restarts (then every rule runs as configured).
  Config reloads keep it. `/status` shows `paused: true`.
- `enabled: true` only lifts a pause: a rule with `enabled: false` in the file stays off.
- A paused rule ignores its trigger completely (no trace entries, no counting for `increase`/`for`); after a resume it
  goes on from the state it had.
- `enabled` may be a `{{placeholder}}`: `true`, `1`, `"on"`, `"yes"` resume, anything else pauses.

## Repeat (blink)

`repeat` runs a list of actions several times, `every` apart. Use it to flash a light for the doorbell
(e.g. for people who can't hear it), an alarm or a status, using any KNX lamp, no LED controller needed:

```yaml
- name: Doorbell -> hallway light flashes 3 times
  when: { type: telegram, ga: 7/1/1, value: true }
  then:
    - action: repeat
      times: 3              # 1-100
      every: 400ms          # pause between rounds (optional)
      then:
        - { action: write, ga: 1/1/2, value: true }
        - { action: delay, for: 400ms }
        - { action: write, ga: 1/1/2, value: false }
```

`mode: restart` cancels a running repeat when the rule fires again. Mind the bus load: KNX TP carries about
50 telegrams per second in total, so a few hundred milliseconds per step is plenty. Not every actuator or lamp
type (LED drivers, relays) likes fast switching for long.

## Fade (dimming ramps)

`fade` ramps a value from one level to another over minutes: a wake-up light that rises with the sun, a living room that dims out
when you say goodnight. Most KNX dimmers can't ramp that slowly on their own, so knx-actions writes the steps.

```yaml
- name: Wake-up light on workdays - bedroom up to 60 % over 15 minutes
  when: { type: schedule, at: "06:30" }
  if: { days: [mon, tue, wed, thu, fri], holiday: false }
  then:
    - { action: fade, ga: Bedroom dimmer, from: 0, to: 60, over: 15m }

- name: Goodnight - living room dims out over 10 minutes
  when: { type: telegram, ga: Goodnight button, value: true }
  then:
    - { action: fade, ga: Living room dimmer, state: Living room dimmer status, to: 0, over: 10m }
    - { action: write, ga: Living room light, value: false }          # then switch it off for real
```

| Field | |
| --- | --- |
| `ga` | the dimming value address (a percent, DPT 5.001; a color temperature in kelvin works as well) |
| `to` | the target (a number or a `{{placeholder}}`, e.g. `{{value}}` from a webhook) |
| `over` | how long the ramp takes: 1 second to 24 hours |
| `from` | the start. Left out: the last known value of `ga`, or of `state` (the dimmer's **status** address, which is usually the better source, because the command address only shows what was last sent) |
| `every` | the shortest time between two writes (default `2s`, at least `1s`). The ramp has one step per unit of change, but never more than one per `every`: 0 to 100 over 10 s with `every: 2s` is 5 steps |
| `dpt`, `interface` | like `write` |

- The steps are whole numbers, evenly spread, the first one at once and the last exactly `to`. At most 1,000 writes per fade.
- **A fade takes its time, and the rule run lasts that long.** With the default `mode: restart` a second press starts the fade over, and a rule that
  fires again (or `rule` pausing) cancels it where it is: the light stays at the level it reached. Use `mode: parallel` only if overlapping fades are what you want.
- Without `from` or `state` the start value must be known: addresses used this way are read from the bus on connect. If it is still unknown the action fails and says so.
- A dry run only logs what it would do.
- Mind the bus load: 50 telegrams per second is the limit of KNX TP in total; 1 step every few seconds is nothing.

## Verified writes

Add `verify` to a `write` to make sure the actuator actually switched, using its status group address:

```yaml
- action: write
  ga: 1/1/2
  value: false
  verify: { ga: 1/1/12, timeout: 5s, retries: 2 }
```

Each attempt: write → wait `timeout` for a status telegram (write or response) on `verify.ga` with the expected
value → if none came (e.g. status is only sent on change and the relay was already off), send a read to the
status GA and wait `timeout` again → still nothing: log a warning and retry the write.
After `retries` + 1 failed attempts the action fails and the rule logs an error.

| `verify` field | Default | |
| --- | --- | --- |
| `ga` | required | status GA, must be in `groupAddresses` |
| `value` | written value | expected status value (if status uses a different DPT/meaning) |
| `interface` | write's interface | |
| `timeout` | `"5s"` | per wait |
| `retries` | `2` | extra attempts after the first |
| `read` | `true` | send a read when no status arrives on its own |
| `onFail` | – | actions to run when all attempts failed, e.g. a webhook alert. `{{error}}` holds the reason; the trigger's placeholders still work. |

Matching rules run in parallel, so a rule waiting on a verify doesn't delay other rules. Actions inside one rule
still run in order: a later action starts only after the verified write is confirmed or has given up.

**Adding an action type:** extend `Action` in [src/core/config-types.ts](../src/core/config-types.ts), validate it in [src/core/config-validate.ts](../src/core/config-validate.ts) and add an entry to the `ACTIONS` table in [src/core/actions.ts](../src/core/actions.ts) (what it does in a dry run, and how to run it; the compiler refuses an action without one).
