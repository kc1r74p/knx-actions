# knx-actions

Small KNX automation server. Connects to one or more KNX/IP interfaces, listens to the bus, and runs
**rules** that work a bit like Outlook mail rules: *when* something happens, *if* conditions hold, *then* run actions.

Built with [Bun](https://bun.sh) and [knxultimate](https://github.com/Supergiovane/KNXUltimate) (KNX/IP tunnelling UDP/TCP, routing, KNX Secure).

## Quick start

```sh
bun install
cp config/config.example.json config/config.json   # edit: your gateway IP, group addresses, rules
bun run dev                                          # or: docker compose up --build
curl localhost:8080/status
```

## Config

`CONFIG_PATH` (default `./config/config.json`). See [config/config.example.json](config/config.example.json).

```jsonc
{
  "timezone": "Europe/Berlin",
  "interfaces": [{ "name": "house", "host": "192.168.1.10", "port": 3671, "protocol": "TunnelUDP" }],
  "groupAddresses": { "1/1/1": { "name": "Hallway button", "dpt": "1.001" } },
  "rules": [{
    "name": "Hallway button -> garden light at night",
    "when": { "type": "telegram", "ga": "1/1/1", "value": true },
    "if":   { "between": ["18:00", "06:00"], "days": ["mon", "tue"] },
    "then": [{ "action": "write", "ga": "1/1/2", "value": true }]
  }]
}
```

| Part | Options |
| --- | --- |
| `timezone` | IANA zone (e.g. `Europe/Berlin`) for schedules and `between`. Optional; falls back to `TZ` env, then system zone. |
| `interfaces[]` | `name`, `host`, `port` (3671), `protocol`: `TunnelUDP` \| `TunnelTCP` \| `Multicast` (+ `physAddr` for Multicast) |
| `groupAddresses` | GA → `dpt` (+ `name`). Needed to decode values and for writes. The DPT can't be read from the bus; take it from your ETS export. Without a DPT, rules see the raw hex. |
| `when` telegram | `interface`, `ga`, `event` (`write` default, `response`, `read`, or an array), `value` (exact), `above` / `below` (numeric) |
| `when` schedule | `at: "HH:MM"`, daily, in `timezone` |
| `if` | `between: ["HH:MM","HH:MM"]` (wraps midnight), `days: ["mon",...]` |
| `cooldown` | Lock time after the rule fired: `"90s"`, `"30m"`, `"2h"`, `"1h30m"`, `"1d"`. Triggers during the lock are skipped (logged). |
| `then[]` | `write {ga, value, dpt?, interface?, verify?}`, `read {ga, interface?}`, `log {message}`, `webhook {url, method?, body?}` |

Actions default to the interface the telegram came from (schedules: the first interface).
`log` messages support `{{ga}} {{value}} {{src}} {{interface}} {{event}}`.

### Verified writes

Add `verify` to a `write` to make sure the actuator actually switched, using its status group address:

```jsonc
{ "action": "write", "ga": "1/1/2", "value": false,
  "verify": { "ga": "1/1/12", "timeout": "5s", "retries": 2 } }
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

Matching rules run in parallel, so a rule waiting on a verify doesn't delay other rules. Actions inside one rule
still run in order: a later action starts only after the verified write is confirmed or has given up.

**Adding an action type:** extend `Action` in [src/config.ts](src/config.ts) and add a `case` in [src/actions.ts](src/actions.ts).

## HTTP

- `GET /healthz` – liveness
- `GET /status` – interface connection state + loaded rules (incl. remaining cooldown `lockedForSeconds`)

## Env

| Var | Default | |
| --- | --- | --- |
| `CONFIG_PATH` | `./config/config.json` | |
| `PORT` | `8080` (or `http.port`) | |
| `TZ` | container default | fallback when config has no `timezone` |
| `KNX_LOGLEVEL` | `error` | knxultimate internal logs |

## Deploy

**Docker Compose:** `docker compose up -d --build` (mounts `./config/config.json`).

**Helm:** config lives in `values.yaml` under `config:` and is rendered into a ConfigMap.

```sh
docker build -t knx-actions:0.1.0 .
helm install knx helm/knx-actions -f my-values.yaml
```

### Networking note

KNXnet/IP UDP tunnelling tells the gateway which IP to reply to, and routing uses multicast. Both break behind
Docker bridge NAT / pod networking, so compose uses `network_mode: host` and the chart sets `hostNetwork: true`.
Keep a single replica: KNX interfaces have few tunnel slots, and two instances would double every action.

## Caveats (PoC)

- Telegrams we send ourselves are ignored (no self-triggering), but if two configured interfaces sit on the
  same bus, a write via one is seen as a real telegram on the other. Avoid rules that can ping-pong.
- No KNX Secure config wiring yet (knxultimate supports it: `TunnelTCP` + keyring).
- Cooldowns are kept in memory: a restart clears them.
- Config is read once at startup; restart to reload (Helm does this automatically on config change).

## Dev

```sh
bun test         # rule engine tests (no KNX needed)
bun run typecheck
```
