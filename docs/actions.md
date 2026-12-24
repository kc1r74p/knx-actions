# Actions

- [Delays and run mode](#delays-and-run-mode)
- [Pause and resume rules](#pause-and-resume-rules)
- [Repeat (blink)](#repeat-blink)
- [Escalation ladder](#escalation-ladder)
- [Scripts (named lists of actions)](#scripts-named-lists-of-actions)
- [Fade (dimming ramps)](#fade-dimming-ramps)
- [Verified writes](#verified-writes)

## Delays and run mode

`delay` waits before the next action, e.g. a staircase light that switches itself off. `for` is a duration, and may
use a placeholder of the trigger (`"{{count}}m"`, see the [`presses` trigger](triggers.md#watchdogs-and-sequences)):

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
e.g. from a KNX button, a house mode or an [incoming webhook](notifications.md#incoming-webhooks):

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

## Escalation ladder

`escalate` runs steps at growing delays, as long as a condition still holds: a quiet nudge first, louder ones later,
and nothing at all once the problem is gone. The door left open, a window open while it freezes, the freezer
warm, a tap running.

```yaml
- name: Front door open too long
  when: { type: telegram, ga: 2/3/1, value: true }                 # contact: open
  then:
    - action: escalate
      while: { state: [{ ga: 2/3/1, value: true }] }               # still open: the ladder goes on
      steps:
        - after: 30s
          then: [{ action: sound, speaker: hall, sound: chime }]
        - after: 2m
          then: [{ action: say, speaker: [hall, kitchen], text: "The front door has been open for two minutes" }]
        - after: 10m
          then: [{ action: notify, to: phone, message: "Front door open for 10 minutes", priority: high }]
        - after: 30m
          then: [{ action: email, to: me@example.com, subject: "Front door", body: "Open for half an hour" }]
```

- `after` counts from the start of the `escalate` action (not from the step before) and must rise from step to step; `0s`
  runs at once. A step's `then` is any list of actions.
- `while` is any [`if` block](conditions.md) (`state`, `variable`, `home`, `any`, `not`, ...). It is checked
  every 2 seconds while waiting and right before each step: when it stops holding (or can't be evaluated, an unknown
  value never matches) the ladder ends and the trace says why. Without `while` the ladder always runs to the end.
  `seen` isn't allowed there. The rule's own `if` is only checked at the start.
- A new firing of the rule restarts the ladder (`mode: restart`, the default); `mode: parallel` starts a second one.
  A rule that is paused or reloaded away stops its running ladders.
- A step whose action fails doesn't stop the later steps (an escalation that gives up when the speaker is off would be
  useless): the remaining steps run, and the action fails at the end naming what went wrong.
- Several rules can share one door: put the ladder in the rule that opens, nothing in the rule that closes. The close
  telegram changes the state and the `while` ends the ladder by itself.
- A [notify with `ack`](notifications.md#push-messages-and-acknowledgment) has its own escalation to people until someone
  acknowledges; `escalate` is the general form for anything: sounds, lights, speech, mail.
- **Dry run:** nothing waits; it logs `escalate: after 30s: ..., after 2m: ...` with what each step would change.

## Scripts (named lists of actions)

The alarm sequence (all lights on, a push, a spoken warning) is the same in the smoke, water and intrusion rules. A script is that list with a name, and `call` uses it:

```yaml
scripts:
  alarm:                                         # a plain list: no parameters
    - { action: write, ga: All lights (central), value: true }
    - { action: say, speaker: kitchen, text: "Alarm: {{ga}}" }
    - { action: notify, to: phone, message: "Alarm from {{ga}}", priority: urgent }
  flash:                                         # with parameters
    params: { light: null, times: 3 }            # a mapping: names and defaults; null = no default, required. (A list of names means all required.)
    then:
      - action: repeat
        times: "{{times}}"
        every: 400ms
        then:
          - { action: write, ga: "{{light}}", value: true }
          - { action: delay, for: 300ms }
          - { action: write, ga: "{{light}}", value: false }

rules:
  - name: Smoke alarm
    when: { type: telegram, ga: Smoke alarm, value: true }
    then:
      - { action: call, script: alarm }
      - { action: call, script: flash, with: { light: Staircase light, times: 10 } }
```

- **Inlined at load.** Every `call` is replaced by the script's actions before anything else looks at the config, so the dry run, the trace, `maxFires` and the engine see plain actions: there is no "script run" at run time, and no way for a call to fail late.
  `call` works anywhere a list of actions does: in `then`, inside `repeat`, `escalate` steps, `verify.onFail` and `ack.escalate`.
- **Parameters** are filled in as `{{name}}` in the script, from `with`. A string that is exactly one placeholder (`times: "{{times}}"`) keeps the value's type (a number stays a number); inside longer text it is written out.
  Group address names work as values (`light: Staircase light`). A missing required parameter, or one the script doesn't have, is an error that names the call.
- **Other `{{placeholders}}` stay for the run**, so `{{ga}}`, `{{value}}` and the rest of the trigger's event work inside a script as in the rule that calls it. Name a parameter like a placeholder the script also needs (`value`) and the parameter wins: pick another name.
- **Scripts may call scripts**; a circle (`a` calls `b` calls `a`) or more than 8 levels is an error, also in a script no rule uses. Unknown script names say what exists (`scripts has: alarm, flash`).
- A script is a list of actions only: no trigger, no conditions. For a reusable rule over many rooms, use `groups` or YAML anchors; for the same actions in many rules, `call`.
- Included files may hold `scripts` too: they merge by key like `groups`.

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
