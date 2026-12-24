# Messages: webhooks, push, email, calls

- [Webhooks](#webhooks)
- [Incoming webhooks](#incoming-webhooks)
- [Push messages and acknowledgment](#push-messages-and-acknowledgment)
- [Camera snapshots](#camera-snapshots)
- [Email (SMTP, IMAP)](#email-smtp-imap)
- [Phone calls (FRITZ!Box call monitor)](#phone-calls-fritzbox-call-monitor)

## Webhooks

```yaml
- action: webhook
  url: https://ntfy.sh/my-knx-alerts
  method: POST                                     # default POST
  headers:
    Authorization: Bearer ${NTFY_TOKEN}
    Title: KNX
  body: "Living room is {{value}} °C"              # string: sent as is; object: JSON
  timeout: 10s                                     # default 10s
```

Without `body` the trigger event is sent as JSON (`{"trigger": {...}}`). Non-2xx responses and timeouts fail
the action (logged). This covers ntfy, Gotify, Pushover, Slack/Discord/Teams webhooks, n8n, Home Assistant
webhooks, IFTTT and the like.

## Incoming webhooks

Let anything start a rule with one HTTP call: an iPhone Shortcut or NFC tag automation, IFTTT, Home Assistant, a
cron job, a script on your NAS, another service's webhook.

```yaml
webhooks:
  doorbell: { token: "${DOORBELL_TOKEN}" }       # at least 16 characters: openssl rand -hex 32
  phone: { token: "${PHONE_TOKEN}" }

rules:
  - name: Doorbell (from the intercom's webhook) -> lights blink
    when: { type: webhook, hook: doorbell }       # every call
    then:
      - { action: repeat, times: 3, every: 1s, then: [{ action: write, ga: 1/1/2, value: true }, { action: delay, for: 500ms }, { action: write, ga: 1/1/2, value: false }] }

  - name: Phone shortcut "Leaving" -> house mode away
    when: { type: webhook, hook: phone, path: mode, value: away }   # only when the body's "mode" is "away"
    then:
      - { action: set, variable: mode, value: away }
```

```sh
curl -X POST -H "Authorization: Bearer $PHONE_TOKEN" -H "content-type: application/json" \
     -d '{"mode": "away"}' http://knx-actions:8080/hooks/phone
```

- `POST /hooks/<name>` with the hook's token, as `Authorization: Bearer <token>` or `?token=<token>` (for services
  that can't set headers; URLs end up in logs and histories, so prefer the header). Answers `202` right away, the
  rules run in the background; a wrong token or unknown hook gets `401`. POST only by default: link previews and
  prefetching would fire a GET by accident. `get: true` on a hook also accepts GET, for devices that can only call
  a URL (door intercoms, cameras; see [door intercoms and cameras](recipes.md#recipes-door-intercoms-and-cameras)); other
  methods get `405`.
- Body: JSON, form fields (`application/x-www-form-urlencoded`, all text: `above` / `below` read numeric text as numbers) or plain text, up to 64 KB. `path` picks a field
  (`state`, `data.temp`), `value` / `above` / `below` filter on it; without `path` they apply to the whole body.
- `query` instead of `path` filters on a URL parameter (`query: event` for `/hooks/door?event=call`). Parameters are
  text; with `value: 1`, `value: true` or `above`/`below` they are compared as numbers or booleans.
- Placeholders: `{{hook}}`, `{{body}}`, `{{body.<field>}}`, `{{query.<param>}}` (URL parameters, the token left out),
  `{{value}}` (the `path` field or `query` parameter).
- From outside your home network: put it behind a reverse proxy with HTTPS (Caddy, Traefik, a tunnel) and expose
  only `/hooks/`, never `/simulate`, `/status` or `/mcp`. Each hook has its own token, so one leaked token can't
  start the others.

## Push messages and acknowledgment

The `notify` action sends a push message to named targets: [ntfy](https://ntfy.sh), [Pushover](https://pushover.net),
Telegram (a bot, send only) or [Gotify](https://gotify.net). With `ack` it waits for a human to acknowledge, and
escalates when nobody does: more targets, then actions (all lights flash, a siren).

```yaml
notify:
  ackUrl: https://knx.example.org             # public URL of this server (reverse proxy), for the ack links
  targets:
    phone:   { ntfy: { topic: "${NTFY_TOPIC}", token: "${NTFY_TOKEN}", tags: [house] } }
    partner: { pushover: { token: "${PUSHOVER_TOKEN}", user: "${PUSHOVER_USER}" } }
    family:  { telegram: { token: "${TELEGRAM_TOKEN}", chat: "${TELEGRAM_CHAT}" } }
    nas:     { gotify: { url: https://gotify.example.org, token: "${GOTIFY_TOKEN}" } }

rules:
  - name: Water leak
    when: { type: telegram, ga: 8/0/1, value: true }
    then:
      - action: notify
        to: phone
        title: Water leak
        message: "Basement sensor {{ga}}: water!"
        priority: urgent
        ack:
          within: 5m                          # wait for an ack before each step
          escalate:
            - { to: partner }                 # 5 minutes without ack: the partner gets it too
            - then:                           # 5 more minutes: flash all lights until someone acknowledges
                - action: repeat
                  times: 100
                  every: 2s
                  then: [{ action: write, ga: 1/0/0, value: true }, { action: delay, for: 1s }, { action: write, ga: 1/0/0, value: false }]

  - name: Basement door opened -> someone is on it
    when: { type: telegram, ga: 8/0/2, value: true }
    then:
      - { action: ack, rule: Water leak }     # stops the escalation (and the flashing)

  - name: Leak acknowledged -> tell the others
    when: { type: notify, rule: Water leak, event: ack }
    then:
      - { action: notify, to: family, message: "Water leak acknowledged by {{by}}" }
```

- Targets: exactly one provider each. Secrets (`token`, `user`, `chat`, a private `topic`) come from `${VAR}`.
  - `ntfy`: `url` (server, default `https://ntfy.sh`), `topic`, `token` (access token), `priority` (`1`-`5` or
    `min`/`low`/`default`/`high`/`max`/`urgent`), `tags`, `click` (URL), `actions` (up to 3 buttons:
    `{ action: view | http, label, url, method?, headers?, body?, clear? }`; the ack button counts).
  - `pushover`: `token` (application), `user` (user or group key), `device`, `sound`, `retry` (`1m`, at least `30s`)
    and `expire` (`1h`, at most `3h`) for emergency messages.
  - `telegram`: `token` (from @BotFather), `chat` (chat id). Send only: the bot doesn't read replies.
  - `gotify`: `url`, `token` (application token), `priority` (`0`-`10`).
- **Quiet hours:** a target can have `quiet: { from: "22:30", to: "07:00" }` (times, or sun times like `sunset` and `sunrise+30m`, wrapping midnight):
  a message without an `ack` that comes in during that window **waits** and arrives when it ends, as one digest (a single message as it was, several as
  one list with the time of each, sent quietly). Nothing buzzes at 3 a.m. for "washer done".
  - A message of priority `allow` or higher (default `high`) goes through at once; `allow: urgent` lets only urgent ones through. Set `priority` on the action.
  - **An alert with an `ack` is never held**: a water leak must reach someone. Escalation steps aren't held either.
  - `drop: true` throws what comes in during quiet hours away instead of holding it.
  - Held messages are in memory (at most 50 per target): a restart loses them. `/status` shows them as `notifyHeld`; the counter
    `knx_actions_notifications_total` has `held` and `dropped` results.
  - Several targets can share a window with a YAML anchor: `quiet: &night { from: "22:30", to: "07:00" }` and `quiet: *night`.
- The action: `to` (a target or a list), `message`, `title`, `priority` (`low` / `normal` / `high` / `urgent`, mapped
  per provider; overrides the target's), `click` (URL to open), `tags` (ntfy). Text fields take
  [placeholders](config.md#placeholders). A failed target fails the action (the others are still sent); `knx_actions_notifications_total`
  counts each send.
- `ack`: `within` (at least `10s`) is the wait before each escalation step and after the last one; a step's own
  `after` replaces it. Steps run in order: `{ to: ... }` sends the same message to more targets (with their own ack
  links), `{ then: [actions] }` runs actions. No ack after the last step: the alert times out. An ack at any point
  ends the alert and aborts escalation actions still running (a `repeat` stops blinking).
- How to acknowledge:
  - **ntfy**: an *Acknowledge* button on the notification. It `POST`s to `<ackUrl>/ack/<id>?token=...` from the
    phone, so `ackUrl` must be reachable from there (reverse proxy with HTTPS, or a VPN).
  - **Telegram**, **Gotify**: an *Acknowledge* link button (Telegram) or tapping the message (Gotify) opens the ack
    page; it has a button that acknowledges. A plain `GET` never acknowledges: link previews and prefetching would.
  - **Pushover**: sent as an emergency message (priority 2): Pushover repeats it every `retry` until someone taps
    *Acknowledge* in the app (or `expire`). knx-actions polls the receipt every 15 s. Needs no `ackUrl`. An ack
    elsewhere cancels the repeats.
  - **A rule**: the `ack` action acknowledges the open alert of a rule (the door was opened, a button was pressed).
- `validate` refuses `ack` with an ntfy, Telegram or Gotify target (also in `escalate`) without `notify.ackUrl`.
  Each alert has its own random id and token in the link; it works once, for that alert only.
- One open alert per rule: when the rule fires again while its alert waits for an ack, nothing new is sent and the
  escalation keeps going (a sensor that repeats "leak" can't restart it). `mode: restart` cancels a run still
  sending, not an alert that went out; acknowledge it or let it time out.
- `notify` trigger: `event: ack` (default), `escalate` (each step) or `timeout`; `rule` limits it to one rule's alerts.
  Placeholders: `{{rule}}`, `{{id}}`, `{{title}}`, `{{message}}`, `{{by}}` (ack: the target, or the rule with the
  `ack` action), `{{step}}` (steps run so far), `{{to}}` (escalate: the step's targets).
- Alerts live in memory: they survive a [config reload](operations.md#config-reload) when their rule didn't change (a changed
  or removed rule drops its alert silently) and are lost on restart. `/status` lists open alerts under `alerts`.
- [Dry run](operations.md#dry-run-and-trace) only describes the message (no secrets) and opens no alert.
- From outside: expose only `/ack/` (and `/hooks/`) through the reverse proxy, never `/status`, `/simulate` or `/mcp`.

## Camera snapshots

A push that says "someone rang" is better with a picture. `snapshots` names a URL that answers with a picture, and `attach: <name>` on a
`notify` or `email` action sends it along. The picture is fetched when the message is sent and never stored.

```yaml
snapshots:
  door:  { url: "http://frigate.local:5000/api/front_door/latest.jpg" }                                   # Frigate's latest frame
  gate:  { url: "http://192.168.1.60/snapshot.jpg", headers: { Authorization: "Basic ${GATE_CAM_AUTH}" }, timeout: 5s }   # an IP camera that wants a login
  event: { url: "http://frigate.local:5000/api/events/{{payload.after.id}}/snapshot.jpg" }               # {{...}} comes from the trigger event

rules:
  - name: Doorbell - push with a picture
    when: { type: telegram, ga: Doorbell, value: true }
    then:
      - { action: notify, to: phone, title: "Front door", message: "Someone rang", attach: door }

  - name: Frigate sees a person
    when: { type: mqtt, topic: frigate/events, path: after.label, value: person }
    cooldown: 2m
    then:
      - { action: notify, to: phone, title: "{{payload.after.camera}}", message: "Person detected", attach: event }
      - { action: email, to: me@example.com, subject: "Person at {{payload.after.camera}}", attach: event }
```

| Where | What happens |
| --- | --- |
| ntfy | The picture is the body of a `PUT` to the topic, the message, title, priority and tags go in headers (non-ASCII text is encoded as RFC 2047, which ntfy understands). Acknowledge buttons ride along as an `Actions` header: whether a picture message keeps them depends on your ntfy server version |
| Pushover | A multipart message with the picture as `attachment` (Pushover's limit is 5 MB) |
| Telegram | `sendPhoto`; the text is the caption (cut at Telegram's 1024 characters) |
| Gotify | No attachments: the message goes without the picture, with a log line |
| `email` | `multipart/mixed`: the text, then the picture as an attachment |

- **A camera that is down never stops the message.** The text gets `(no snapshot: <reason>)` appended and the trace says why. The reasons don't contain the URL (a token may be in it): a wrong status (`frigate.local:5000 -> HTTP 404`), a timeout, an answer that isn't a jpeg, png, gif or webp picture (a login page), or a picture over 5 MB.
- **Placeholders** in `url` are filled from the trigger event (`{{payload.after.id}}` of a Frigate MQTT event). `attach` itself is a fixed name, not a placeholder.
- **Quiet hours** hold messages as text only: the held message is a digest, it doesn't carry pictures. An `ack` alert repeats its pictures with each step.
- **Dry run** says `+ snapshot door` and fetches nothing.
- The camera must be reachable from knx-actions (the same network, or host networking), with plain HTTP(S) and Basic or token auth through `headers`. Digest auth and RTSP streams aren't supported: use the camera's snapshot URL, or go2rtc / Frigate in front of it.

## Email (SMTP, IMAP)

Send mail with the `email` action, and start rules on incoming mail with a `mail` trigger: the parcel service's
"out for delivery" mail, an alarm system or a device that can only send mail, an invoice. Both talk to your mail
server directly (no mail library, no cloud service in between).

```yaml
mail:
  home:
    user: alerts@example.com                  # login for smtp and imap
    password: "${MAIL_PASSWORD}"              # an app password where the provider has them
    from: "House <alerts@example.com>"         # default: user
    smtp: { host: smtp.example.com }           # port 465, implicit TLS
    imap: { host: imap.example.com }           # port 993, IMAP IDLE

rules:
  - name: Parcel out for delivery -> porch light and push
    when: { type: mail, from: "@parcels.example.com", subject: "out for delivery" }
    then:
      - { action: write, ga: 1/1/2, value: true }
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "{{subject}}: {{text}}" }

  - name: Alarm system mail -> KNX alarm
    when: { type: mail, from: alarm@example.org, subject: "/^ALARM zone \\d+/", markSeen: true }
    then:
      - { action: write, ga: 7/0/1, value: true }

  - name: Invoice -> log and file it
    when: { type: mail, subject: "/invoice|rechnung/i", moveTo: Invoices }
    then:
      - { action: log, message: "invoice from {{from}}: {{subject}}" }

  - name: Water alarm -> email
    when: { type: telegram, ga: 6/0/1, value: true }
    then:
      - action: email
        to: [owner@example.org, "Neighbor <neighbor@example.org>"]
        subject: "Water alarm in the basement"
        body: |
          The water sensor ({{ga}}) reported water.
          Main valve is being closed.
```

- Accounts: `smtp` (for `email` actions) and/or `imap` (for `mail` triggers). `tls`: `implicit` (default; ports
  465/993), `starttls` (587/143) or `none` (only for a local relay without a password: a password over `none` is
  refused). The port follows `tls` and the other way round. Certificates are always checked (there is no switch to
  turn that off). `smtp`/`imap` can set their own `user` and `password`; `ca` is the path of a PEM file with the CA
  that signed the server certificate (private CA or self-signed certificate: use that certificate itself). Set it on
  the account or per `smtp`/`imap`; the file must be readable at startup. With `ca` only that CA is trusted; `timeout` per command (`30s`).
- `email`: `to` is an address, a list, or comma-separated (`{{placeholders}}` allowed), `subject`, `body` (plain
  text), `account` (needed when more than one account has `smtp`). Sent as UTF-8 text (quoted-printable), with
  Date and Message-ID; one connection per mail, AUTH PLAIN or LOGIN. A dry run logs the recipients and subject.
- `mail` trigger: `account` (needed when more than one account has `imap`), `mailbox` (`INBOX`), filters `from`
  (sender as `Name <address>`), `subject`, `body` (the decoded text, first 16 KB): text, case-insensitive, or a
  `/regex/` (with flags: `/alarm/i`). All given filters must match. One run per message.
- After a rule fired: `markSeen: true` marks the message read, `moveTo: Folder` moves it (off by default; not in a
  dry run). Without them the mail stays unread: messages are fetched with `BODY.PEEK`.
- The first connect after a start is the baseline: only mail that arrives later fires (like [RSS](feeds.md#news-feeds-rss-atom)).
  Mail that arrives while the connection is down fires after the reconnect (backoff 5 s up to 5 minutes).
- New mail is noticed at once with IMAP IDLE (re-sent every 10 minutes); servers without IDLE are polled every
  `imap.every` (`1m`, at least `10s`), `idle: false` polls anyway. One connection per watched account and mailbox.
- Placeholders: `{{from}}` (`Name <address>`), `{{address}}`, `{{subject}}`, `{{text}}` (the text, whitespace
  collapsed, at most 500 characters; HTML mail is turned into text), `{{date}}` (ISO), `{{mailbox}}`, `{{account}}`,
  `{{uid}}`.
- Use a separate mailbox or an app password: the password sits in the environment of the container. Gmail,
  Outlook.com and iCloud need an app password (or OAuth, which isn't supported).
- `/status` `mail` shows per account and mailbox whether it is connected, `idle` or `poll`, the last message and
  errors; `knx_actions_mail_connected` is 1 per working mailbox.

Simulate: `curl -X POST -d '{"mail": "home", "from": "Parcel <noreply@example.com>", "subject": "Out for delivery", "text": "Arrives 10-12"}' http://knx-actions:8080/simulate`.

## Phone calls (FRITZ!Box call monitor)

The FRITZ!Box reports every call on a TCP port (1012). Turn it on once by dialing `#96*5*` from a phone connected
to the box (`#96*4*` turns it off). knx-actions only listens; nothing is changed on the box.

```yaml
callMonitor:
  host: 192.168.178.1

rules:
  - name: Phone rings -> flash the living room light
    when: { type: call, event: ring, to: "0309876543" }        # only calls to the home number
    then:
      - action: repeat
        times: 3
        every: 400ms
        then:
          - { action: write, ga: 1/1/1, value: true }
          - { action: delay, for: 400ms }
          - { action: write, ga: 1/1/1, value: false }

  - name: Missed call -> push
    when: { type: call, event: disconnect, answered: false }
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Missed call from {{caller}}" }

  - name: Grandma or the office calls -> hallway LED blue
    when: { type: call, from: ["0301234567", "0171*"] }
    then:
      - { action: wled, host: 192.168.1.60, color: "#0000ff" }
```

- `event`: `ring` (incoming call rings, default), `call` (an outgoing call starts), `connect` (answered),
  `disconnect` (over; `{{duration}}` in seconds, `answered` tells a missed call from a finished one).
- `from` / `to`: a number or a list, **quoted** (YAML drops leading zeros from unquoted numbers). Spaces, `-`,
  `/` and brackets are ignored; `"0171*"` matches a prefix; `anonymous` matches a hidden number. For outgoing
  calls `from` is your own number used and `to` the number dialed.
- Placeholders: `{{caller}}`, `{{callee}}`, `{{event}}`, `{{direction}}` (`in` / `out`), `{{line}}` (`SIP0`, ...),
  `{{extension}}`, `{{duration}}`, `{{answered}}`, `{{id}}` (the box's connection id), `{{time}}`.
- A lost connection is retried (5 s, doubling up to a minute); `knx_actions_callmonitor_connected` is 1 while it's
  open, `knx_actions_calls_total` counts events. `/status` `calls` shows the calls going on and the last event.
- **Numbers are masked** wherever the server shows them without a login (`/status`, `/trace`): first 3 and last 3
  characters stay, the rest becomes `*` (`030****567`; numbers of up to 8 characters are fully masked, `anonymous`
  and hidden numbers stay as they are). Rules and their placeholders (`{{caller}}`) get the real number; in dry
  run, the rendered action text in `/trace` shows what you put into the action.
- A call that started before the connection: its `disconnect` is not reported (nothing known about it).

Simulate: `curl -X POST -d '{"call": "disconnect", "caller": "0301234567", "answered": false}' http://knx-actions:8080/simulate`.
