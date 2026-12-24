# Monitors

- [Presence (who is home)](#presence-who-is-home)
- [OwnTracks (geofencing)](#owntracks-geofencing)
- [Grid monitor (power outages)](#grid-monitor-power-outages)
- [UPS (NUT)](#ups-nut)
- [Power limit (§14a)](#power-limit-14a)
- [Appliances (washer, dryer, dishwasher)](#appliances-washer-dryer-dishwasher)
- [Maintenance counters](#maintenance-counters)
- [Reachability (internet, servers)](#reachability-internet-servers)

## Presence (who is home)

`if.home` / `if.away` check who is home, e.g. "alert on motion, but only when nobody is home". Two ways to see
the devices, alone or together (plus the phone's own location, [OwnTracks](#owntracks-geofencing)):

- **ARP** (default, below): no router API. A device on the LAN has to answer ARP, so knx-actions sends each device
  a tiny UDP packet and reads the kernel's ARP table (`/proc/net/arp`). Works with any router, but needs Linux and
  the same LAN segment ([LAN requirement](#lan-requirement)).
- **The router** ([Presence from routers](#presence-from-routers)): FRITZ!Box, UniFi, GL.iNet, OpenWrt, pfSense or
  OPNsense report which devices are connected. Works from anywhere that reaches the router: Docker bridge,
  another VLAN, Windows/macOS.

```yaml
presence:
  awayAfter: 10m                                          # no answer for this long = away (default)
  people:
    anna: ["aa:bb:cc:dd:ee:01", "aa:bb:cc:dd:ee:02"]      # phone, watch
    ben:  ["aa:bb:cc:dd:ee:03", "bens-pixel"]             # a MAC, or a hostname as a router reports it
    kids: ["aa:bb:cc:dd:ee:04", "aa:bb:cc:dd:ee:05"]      # a "person" can be a group of devices

rules:
  - name: Motion while nobody is home
    when: { type: telegram, ga: 8/1/1, value: true }      # presence detector: occupied
    if: { away: [anna, ben, kids] }                       # all of them away
    cooldown: 10m
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Motion in the hallway, nobody is home!" }

  - name: Welcome light when someone is home
    when: { type: schedule, at: sunset }
    if: { home: [anna, ben] }                             # at least one of them home
    then:
      - { action: write, ga: 1/1/2, value: true }
```

- A person is **home while any of their devices** answered within `awayAfter`. Sleeping phones miss a probe
  now and then; `awayAfter` bridges that. Keep it at minutes, not seconds.
- **Only list devices that leave with the person** (phone, watch). A laptop or tablet left at home keeps
  its owner "home" and silences the alarm.
- **Hostnames:** an entry that isn't a MAC is a hostname, matched case-insensitively against the name a
  [router](#presence-from-routers) reports for the device (`"Annas-iPhone"` matches `annas-iphone`). Handy when
  the MAC rotates. ARP can't look up a name: hostname entries need a router source. `/status` shows them as
  `hostname`.
- **Fixed MACs:** iOS "Private Wi-Fi Address" must be **Fixed** (not *Rotating*) for your home network;
  Android keeps one random MAC per network, which is fine. Take the MAC from the phone's Wi-Fi details or
  your router's device list.
- Every `every` (`15s`) the last known IP of each device is probed; while a device is not found, the whole
  local subnet (only `/22` and smaller) is swept every 5 minutes to find it, e.g. after its IP changed. A DHCP
  reservation for the phones makes arriving show up within seconds instead of minutes.
- **After a start everyone counts as home** for `awayAfter`: a restart sends no alerts.
- **Fail-safe:** if the ARP table can't be read, nobody is seen, so everyone turns *away* after
  `awayAfter` and alarms still fire. Watch `knx_actions_presence_scans_total{result="error"}`.
- `/status` shows each person and device (`presence`: `home`, `ip`, `lastSeen`, `via` = the source that saw it
  last, `name` = how the router calls it).

### Presence from routers

Routers, access points and firewalls know which devices are connected right now. List them under
`presence.routers`: their device lists then count like ARP sightings. With routers, ARP is off unless you set
`arp: true` (both together: a device seen by any source counts).

```yaml
presence:
  awayAfter: 10m
  routers:
    fritz:   { type: fritzbox, host: 192.168.178.1, user: knx, password: "${FRITZ_PASSWORD}" }
    # unifi: { type: unifi, host: 192.168.1.1, apiKey: "${UNIFI_API_KEY}" }               # site: default
    # glinet: { type: glinet, host: 192.168.8.1, password: "${GLINET_PASSWORD}" }          # user root
    # ap:    { type: openwrt, host: 192.168.1.2, password: "${OPENWRT_PASSWORD}" }         # user root
    # fw:    { type: pfsense, host: 192.168.1.1, apiKey: "${PFSENSE_API_KEY}" }
    # fw:    { type: opnsense, host: 192.168.1.1, apiKey: "${OPNSENSE_KEY}", apiSecret: "${OPNSENSE_SECRET}" }
  people:
    anna: ["aa:bb:cc:dd:ee:01"]
```

| `type` | API | Credentials | What counts as connected |
| --- | --- | --- | --- |
| `fritzbox` | TR-064 (`Hosts` service, `X_AVM-DE_GetHostListPath`; older firmware: `GetGenericHostEntry`), HTTP Digest, `http://host:49000` | `user` + `password` of a FRITZ!Box user. Turn on Home Network → Network → Network Settings → "Allow access for applications" | hosts marked active |
| `unifi` | Integration API (`/proxy/network/integration/v1/sites/{site}/clients`), header `X-API-KEY` | `apiKey` (UniFi Network → Settings → Control Plane → Integrations), `site` (`default`, or its name) | connected clients |
| `unifi` (older) | web UI API (`/api/auth/login`, `stat/sta`; self-hosted controllers: `/api/login`, host `https://host:8443`) | `user` + `password` of a local admin (read-only is enough) | connected stations |
| `glinet` | firmware 4.x JSON-RPC (`/rpc`: `challenge`, `login`, `clients.get_list`) | `password` of the web admin (`user` `root`) | clients marked online |
| `openwrt` | ubus over HTTP (`/ubus`: `session.login`, `iwinfo.assoclist`, `luci-rpc.getDHCPLeases`, names from `luci-rpc.getHostHints`), needs LuCI | `password` (`user` `root`, or a user with rights for `iwinfo` and `luci-rpc`) | Wi-Fi clients associated now, plus, with `leases: true`, devices with a DHCP lease (wired ones) |
| `pfsense` | [pfREST](https://pfrest.org) package (`GET /api/v2/diagnostics/arp_table`), header `X-API-Key` | `apiKey` (enable "API Key" authentication in the package settings) | ARP entries |
| `opnsense` | built-in API (`GET /api/diagnostics/interface/get_arp`), Basic auth | `apiKey` + `apiSecret` (System → Access → Users → API keys; privilege "Diagnostics: ARP Table") | ARP entries not expired |

- `host`: IP or hostname; a URL picks scheme and port (`"https://192.168.178.1:49443"` for TR-064 over TLS,
  `"http://192.168.1.2"` for OpenWrt without HTTPS). Default: `http://host:49000` for `fritzbox`, `https://host`
  for the rest. Self-signed certificates are accepted (LAN devices).
- `every` (`30s`, at least `10s`): poll interval per router. `awayAfter` must be at least twice it.
- **A router that doesn't answer:** its last list still counts for `keepFor` (`5m`): a router reboot doesn't
  make anyone leave. After that `onFail` decides: `away` (default, fail-safe for alarms: the devices age out after
  `awayAfter` like with an unreadable ARP table) or `home` (everyone counts as home while it fails, e.g. so the
  heating doesn't go to "away"). `knx_actions_router_polls_total{result="error"}` counts failures,
  `knx_actions_router_up` is 1 per answering router, `/status` `routers` shows `ok`, `error`, `lastOk` and
  `clients` (how many devices it reported).
- Firewalls (`pfsense`, `opnsense`) see devices through their ARP table, whose entries outlive a device that left
  (pfSense: up to 20 minutes): leaving shows up later than with an access point. Several access points: list
  each one; a device seen by any of them counts.
- OpenWrt DHCP leases outlive a device by up to the lease time (often 12 h), so a wired device looks home that
  long after it left. That is why `leases` is off by default: set `leases: true` to see wired devices, and shorten the lease
  time for devices you track. Without rights for `luci-rpc getDHCPLeases` only Wi-Fi clients are seen.
- Use a separate user or key with as few rights as possible. Credentials go in `${VAR}`.
- Tested against fake devices built from the vendors' documentation, not yet on every brand's hardware: please
  report what your router answers when something doesn't match.

### New devices on the network

A router that lists connected devices can also tell you about ones nobody expects: a guest, a new gadget, a stranger on
your Wi-Fi. A `network` trigger fires when a device shows up on a router that is **not** in `presence.people`.

```yaml
rules:
  - name: Unknown device on the network
    when: { type: network, ignore: ["b8:27:eb", "a4:cf:12"] }      # first bytes of gadgets you accept
    then:
      - { action: notify, to: phone, title: "New device", message: "{{mac}} {{name}} ({{ip}}) joined {{router}}" }
```

- `router` (a name from `presence.routers`, default any) and `ignore` (MACs or their first bytes, `a4:cf:12`).
- What a router lists at start (its first poll) is the baseline and never fires, so after a restart the strangers that
  are already there are not new. The list is in memory: restarting forgets who was seen, and a device that left and
  comes back fires only once per start.
- Placeholders: `{{router}}`, `{{mac}}` (lower case, colons), `{{ip}}` and `{{name}}` when the router tells them.
- Devices of `people` never fire (that is presence). A device only counts when the router reports its MAC; a
  phone with a random per-network MAC looks like a new device each time it joins a new network.
- `/trace` shows the MAC with its last three bytes hidden (it is an open endpoint). Simulate with
  `{ "network": "fritzbox", "mac": "aa:bb:cc:dd:ee:ff", "name": "unknown-phone" }`.

### LAN requirement

**knx-actions must sit on the same LAN segment (subnet / VLAN) as the phones.** ARP never crosses a router,
so presence does **not** work:

- from a Docker bridge network or a normal Kubernetes pod network (use host networking or macvlan, below),
- over a VPN (WireGuard, IPsec, Tailscale: all routed) or from a cloud host,
- across VLANs, e.g. phones in a guest/IoT Wi-Fi with its own subnet while the server sits in another,
- on Docker Desktop (Windows/macOS: the "host" is a VM) or with `bun run dev` on Windows/macOS (no `/proc/net/arp`).

Linux with **host networking** (`network_mode: host` / `hostNetwork: true`, the default) on a machine in that
LAN works. If you can't use host networking, give the container its own address on the LAN with
**macvlan**. The container then gets its own IP and MAC next to the host, and ARP works like on a real device:

```yaml
# compose.yaml (instead of network_mode: host)
services:
  knx-actions:
    networks:
      lan: { ipv4_address: 192.168.1.240 }     # /status is then at http://192.168.1.240:8080/status
networks:
  lan:
    driver: macvlan
    driver_opts: { parent: eth0 }              # the host's wired LAN interface (ip -br link)
    ipam:
      config:
        - { subnet: 192.168.1.0/24, gateway: 192.168.1.1, ip_range: 192.168.1.240/29 }
```

- Pick `ip_range` **outside your router's DHCP pool**, or reserve those addresses there.
- `parent` must be a **wired** interface: most Wi-Fi access points drop frames from extra MACs.
- The **host can't reach its own macvlan containers** (and the other way round) by default: everything else on
  the LAN can. So `mqtt://localhost` or a broker on the same host won't work. Point to the host's LAN IP via an
  extra macvlan "shim" interface on the host, or run the broker elsewhere.
- No `ports:` needed: the container's IP is reachable directly.
- The parent interface must allow extra MACs. On a VM that means promiscuous mode / "allow MAC changes"
  on its virtual switch (Proxmox, ESXi, Hyper-V).
- Kubernetes: the same with [Multus](https://github.com/k8snetworkplumbingwg/multus-cni) and a macvlan
  `NetworkAttachmentDefinition` instead of `hostNetwork`.
- Wake-on-LAN broadcasts also work over macvlan; KNX Multicast should too (not tested).

## OwnTracks (geofencing)

[OwnTracks](https://owntracks.org) (iOS, Android, open source) reports the phone's location to your own server:
over MQTT or HTTP, no cloud. knx-actions turns that into zones ("home", "work", or regions you draw in the app),
the distance from home, and presence: inside the home zone counts as home, leaving it means away **at once**
instead of after `awayAfter`. Works from anywhere (no LAN requirement), alone or next to ARP and routers.

```yaml
location: { latitude: 52.52, longitude: 13.405 }       # the home zone's center (or zones.home)

presence:
  people:
    anna: ["aa:bb:cc:dd:ee:01"]                         # Wi-Fi and OwnTracks together
    ben: []                                             # OwnTracks only
  owntracks:
    users:                                              # OwnTracks user (or user/device) -> person
      anna: anna
      ben/phone: ben                                    # only this device of user ben
    # topic: owntracks                                  # MQTT base topic (app default), needs top-level mqtt
    # http: { anna: "${OWNTRACKS_ANNA}", ben: "${OWNTRACKS_BEN}" }   # HTTP mode: POST /owntracks, Basic auth
    zones:
      home: { radius: 150 }                             # center: location; radius in m (default 100)
      work: { latitude: 52.50, longitude: 13.30, radius: 300 }
    # maxAccuracy: 200                                  # m: less accurate fixes are ignored
    # keepFor: 1d                                       # a fix inside home counts this long without news
    # distance: false                                   # true: /status shows distance, age, battery, accuracy
    # coordinates: false                                # true: /status shows the last latitude/longitude

rules:
  # start heating when 10 km away and approaching: fires when the distance drops below 10 km
  - name: Heat up before Anna is home
    when: { type: zone, person: anna, distance: { below: 10000 } }
    if: { variable: { mode: away } }
    cooldown: 1h
    then:
      - { action: set, variable: mode, value: home }

  # lights on arrival after sunset
  - name: Welcome light
    when: { type: zone, zone: home, event: enter }      # anyone
    if: { between: [sunset, sunrise] }
    then:
      - { action: write, ga: 1/1/2, value: true }
      - { action: log, message: "{{person}} arrived ({{battery}} % battery)" }

  - name: Last one out
    when: { type: zone, zone: home, event: leave }
    if: { away: [anna, ben] }                           # every source agrees: nobody home
    then:
      - { action: set, variable: mode, value: away }

  - name: Anna still at work at 18:00
    when: { type: schedule, at: "18:00" }
    if: { zone: { anna: work }, distance: { ben: { below: 1000 } } }
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Anna is still at work" }
```

- **Zone trigger** `type: zone`: `zone` + `event` (`enter`, default, or `leave`), or `distance` (`below` /
  `above` in meters from home: fires when the distance enters that range, like other value triggers; "below
  10 km" coming from farther away is "approaching"). `person` (optional): only that person, default anyone.
  The first fix after a start (or a reload that changed `presence` or `location`) is the baseline: no event.
- **Conditions:** `if.zone: { anna: home }` (or a list: `{ anna: [home, work] }`, any of them),
  `if.distance: { anna: { above: 2000 } }`. Unknown (no fix yet) never matches, also not inside `not`.
- **Placeholders:** `{{person}}`, `{{zone}}` (distance triggers: the zones the person is in, comma-separated),
  `{{event}}` (`enter`, `leave`, `move` for distance), `{{distance}}` (m from home, to 10 m), `{{speed}}` (km/h,
  the app's `vel`), `{{battery}}` (%), `{{accuracy}}` (m), `{{device}}`, `{{via}}` (`location` or `transition`).
  No coordinates: events show up in `/trace`.
- **Zones** come from the config (a circle; `home` always exists, centered on `location`) or from the app's
  **regions** (Regions in the app: their enter/leave `transition` events are zone events by the region's name,
  case-insensitive; a region named like a config zone sets that zone until the next fix). Use one or the other per
  place, with the same radius: two different circles for one name make it flap.
- Inside a config zone: the fix is within the radius. Leaving needs the **whole accuracy circle** outside (a fix
  130 m away with 50 m accuracy is still inside a 100 m zone): GPS jitter doesn't flap.
- Fixes with an accuracy (`acc`) worse than `maxAccuracy` (`200` m) are ignored, and so are fixes older than the
  last one (`tst`: queued messages arrive late, QoS 1 resends): an old fix can't move anyone back.
- **Presence:** a fix inside the home zone counts as a sighting for `keepFor` (`1d`: OwnTracks may not send
  anything while the phone lies still). A fix outside home after being inside (or the first fix after a start)
  calls *forget*: only OwnTracks' own report stops counting. Other sources (Wi-Fi, routers, ARP, the grace
  after a start) age out normally, so the person is away once none of them has seen them for `awayAfter`
  (up to `awayAfter` later; at once if OwnTracks was the only source). A phone still in the Wi-Fi keeps them home. People without MACs (`ben: []`) work
  with OwnTracks only; ARP is then off unless another person has MACs or `arp: true`.
- Map only the phone the person carries: a tablet at home with OwnTracks would keep them home.
- **Privacy:** coordinates are never logged (the MQTT log line for OwnTracks topics is skipped), never put into
  events, `/trace` or actions, and `/status` (`owntracks`: per person `zones`; with `distance: true` also `distance`, `lastFix`, `age`,
  `battery`, `accuracy`, `device`) leaves coordinates out unless `coordinates: true`. `/status` has no login: keep the
  port in your LAN. Distances are on `/status` only with `distance: true`.
- `knx_actions_owntracks_messages_total{result}`: `accepted`, `inaccurate`, `stale`, `unknown` (user/device not
  in `users`), `invalid`, `unauthorized` (HTTP).

**App setup, MQTT mode** (recommended with a broker, needs top-level `mqtt`): Settings → Connection → Mode MQTT,
host and port of your broker (TLS if it's reachable from outside), user name and password of a broker user,
**UserID** = the OwnTracks user (`anna`) and **DeviceID** (`phone`): the app publishes to
`owntracks/anna/phone` (locations, retained) and `owntracks/anna/phone/event` (region events). knx-actions
subscribes `owntracks/#` (`topic` changes the base). Let the broker allow each user to write only their own
topic (ACL `pattern write owntracks/%u/#` in Mosquitto).

**App setup, HTTP mode** (no broker): Mode HTTP, URL `https://your-host/owntracks`, Authentication on with
**UserID** `anna` and the password from `presence.owntracks.http.anna`, DeviceID `phone` (sent as `X-Limit-D`).
The phone must reach knx-actions: put a reverse proxy with TLS in front (never plain HTTP over the internet:
Basic auth sends the password with every request) and forward only `/owntracks`. The reply is always `[]`, also
for ignored fixes, so the app doesn't send them again.

- iOS: location permission "Always", Monitoring mode **Significant** (battery friendly) or Move; Android:
  Monitoring **Significant** or Move. More often = faster arrivals, more battery.
- Regions (Map → +, or Regions): define `Home` there too if you want the phone's own geofencing (it fires even
  when the app sleeps) with the same radius as `zones.home`.

Simulate: `curl -s localhost:8080/simulate -d '{"zone": "home", "person": "anna", "event": "enter"}'`, or
`'{"person": "anna", "distance": 8000}'` for distance rules.

## Grid monitor (power outages)

knx-actions, the network and the KNX power supply can run on a UPS. Then rules can react when **mains power
fails**, when it's **out of spec** (voltage dips/swells, frequency off), and when it's **back and stable**:
send an alert, switch to emergency lighting, shut down a NAS, keep heavy loads off, and bring loads back one
step at a time instead of all at once.

The `grid` block watches one or more **checks**: a meter's phase voltage or frequency via
[Modbus / SunSpec](energy-devices.md#modbus-tcp), or a KNX group address such as the RMS voltage of a switch actuator with energy
measurement or a relay on a binary input. With `measure: voltage | frequency` a check is judged by the normal
ranges of your **region**; other checks say themselves what "grid OK" looks like (`value` / `above` / `below`):

```yaml
grid:
  region: eu                   # normal ranges, see the table below (default eu)
  # limits: { frequency: [49.8, 50.2] }   # override single ranges
  every: 2s                    # how often the checks are read (default)
  downAfter: 5s                # a check failing this long = down (default)
  unstableAfter: 10s           # a measure out of its normal range this long = unstable (default)
  upAfter: 1m                  # all checks normal this long, without a break = up again (default)
  checks:
    - { name: L1, modbus: { host: 192.168.1.70, unit: 240, sunspec: meter.PhVphA, timeout: 1s }, measure: voltage }
    - { name: L2, modbus: { host: 192.168.1.70, unit: 240, sunspec: meter.PhVphB, timeout: 1s }, measure: voltage }
    - { name: L3, modbus: { host: 192.168.1.70, unit: 240, sunspec: meter.PhVphC, timeout: 1s }, measure: voltage }
    - { name: frequency, modbus: { host: 192.168.1.70, unit: 240, sunspec: meter.Hz, timeout: 1s }, measure: frequency }
    - { name: L1 actuator, ga: 0/7/2, measure: voltage, maxAge: 3m }   # RMS voltage of an energy actuator, DPT 14.027
    - { name: grid relay, ga: 0/7/1, value: true }   # binary input on a relay powered from the grid (not the UPS)

rules:
  - name: Power outage -> alert and emergency light
    when: { type: grid, event: down }
    then:
      - { action: write, ga: 1/9/1, value: true }                       # emergency lighting (on the UPS)
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Power outage: {{reason}}" }

  - name: Grid out of spec -> alert
    when: { type: grid, event: unstable }
    cooldown: 30m
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Grid unstable: {{reason}}" }

  - name: NAS shutdown after 10 minutes without power
    when: { type: grid, event: down, for: 10m }
    then:
      - { action: webhook, url: "http://192.168.1.20:8080/shutdown", method: POST }

  - name: Power back after an outage (stable for 1 min) -> alert, lights back to normal
    when: { type: grid, event: up, from: down }
    then:
      - { action: write, ga: 1/9/1, value: false }
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Power is back after {{downFor}}" }

  - name: Grid stable for 15 min -> heat pump back to normal
    when: { type: grid, event: up, for: 15m }                           # staged: heavy loads last
    then:
      - { action: write, ga: 7/6/2, value: false, verify: { ga: 7/6/12 } }
```

**States and events:**

| State / event | When |
| --- | --- |
| `down` | any check **fails** for `downAfter` without a break: a voltage below the region's outage level, a plain check that doesn't match, a meter that doesn't answer, a stale GA |
| `unstable` | no check fails, but a `measure` check is **outside its normal range** for `unstableAfter`: voltage dip or swell, frequency off. Also when power comes back out of range after an outage. |
| `up` | **all** checks normal for `upAfter` without a break (from `down` or `unstable`). A check failing or leaving its range while waiting restarts the wait (logged, `knx_actions_grid_recovery_restarts_total`). |

**Normal ranges per region** (`measure` checks; phase voltage, line to neutral):

| `region` | Voltage normal | Frequency normal | Outage below | Basis |
| --- | --- | --- | --- | --- |
| `eu` (default) | 207–253 V (230 V ±10 %) | 49.5–50.5 Hz (±1 %) | 11.5 V (5 %) | EN 50160 |
| `uk` | 216.2–253 V (230 V +10/−6 %) | 49.5–50.5 Hz | 11.5 V | ESQCR |
| `au` | 216.2–253 V (230 V +10/−6 %) | 49.5–50.5 Hz | 11.5 V | AS 60038; frequency typical |
| `na` | 114–126 V (120 V ±5 %, per leg) | 59.5–60.5 Hz | 6 V | ANSI C84.1 Range A; frequency typical |
| `nz` | 216.2–243.8 V (230 V ±6 %) | 49.8–50.2 Hz | 11.5 V | frequency typical |
| `cn` | 198–235.4 V (220 V +7/−10 %) | 49.8–50.2 Hz (±0.2 Hz) | 11 V | GB/T 12325, GB/T 15945 |
| `in` | 216.2–243.8 V (230 V ±6 %) | 49.5–50.5 Hz | 11.5 V | frequency typical (the grid code's operating band is tighter) |
| `kr` | 207–233 V (220 V ±13 V) | 59.8–60.2 Hz (±0.2 Hz) | 11 V | |
| `jp-east` | 95–107 V (101 V ±6 V) | 49.5–50.5 Hz | 5 V | frequency typical |
| `jp-west` | 95–107 V (101 V ±6 V) | 59.5–60.5 Hz | 5 V | frequency typical |

Other countries: pick the region with the same nominal voltage and frequency and set `limits`. These are the
supply-quality limits as published for the region; frequency bands marked *typical* have no single
standard. Your grid operator's rules win. Check them, and override with `limits`, e.g. a tighter frequency band
(`frequency: [49.8, 50.2]`), 240 V legs in North America (`voltage: [228, 252]`) or a 400 V line-to-line meter
value (`voltage: [360, 440]`). Measuring at the meter, voltage drop inside the house doesn't count.

- **`for` on the trigger** fires only after the state lasted that much longer: `up` + `for: 15m` = 15 minutes
  after the grid counted as up, so 16 minutes stable with the default `upAfter`. Use it to **stage the return**:
  lights first, then blinds, heavy loads last, so not everything starts at once (inrush current, a weak grid
  right after an outage). Grid codes for PV inverters wait in a similar way (about a minute in range) before they
  reconnect; for heavy loads, wait longer.
- **`from` on `up`** picks where the grid came back from: `from: down` only after an outage, `from: unstable` only
  after bad quality. Without it, both.
- **A state change cancels the others:** when the grid goes down or becomes unstable, pending `for` timers of `up`
  rules are dropped and their running actions (e.g. waiting in a `delay`) are canceled, and so on for each
  event. A staged return can't keep switching loads on into the next outage or a bad spell. Still prefer `for`
  over `delay` for steps.
- **`if: { grid: up }`** keeps rules quiet on battery **and** while the grid is unstable: add it to every rule that
  switches a heavy load. `if.grid` also takes `unstable` or `down`. Without a monitor, `if.grid` never matches.
- **Voltage from KNX:** switch actuators with energy measurement (e.g. MDT) can send the channel's **RMS
  voltage** on the bus (DPT 14.027, V). List the GA in `groupAddresses` with `dpt: "14.027"` and use
  `measure: voltage`. Such actuators run on bus power, so with a UPS-backed KNX supply they keep talking during
  an outage: they send 0 V, or they stop sending. **`maxAge`** covers the second case: a value older than that
  counts as failing, like a meter that doesn't answer (`unreachable`). At half of `maxAge` knx-actions sends a
  read to the GA. Set the actuator in ETS to send the voltage on change and **cyclically** (e.g. every minute),
  and `maxAge` to at least twice that period. A GA not seen yet gets `maxAge` from the start before it counts
  as stale (KNX may still be connecting). How fast a dip shows up depends on the actuator's send settings.
- **Unreachable meter:** a meter is usually powered by the grid, so by default a modbus check that doesn't
  answer counts as failing (`unreachable: down`). Set a short `timeout` (`1s`) on the checks. If the meter or the
  network in between is not reliable, use `unreachable: ignore` and add a second kind of check (the grid relay).
- **Unknown values prove nothing:** a GA without a known value, or a SunSpec point the meter doesn't
  implement, neither fails a check nor lets the grid come back on its own; at least one check must be normal.
- **Short events are missed:** checks are sampled every `every` (2 s), and meters often average over a period.
  Dips of a few milliseconds that trip devices won't show up; this is for outages and lasting quality problems,
  not a power quality analyzer.
- **At start the grid counts as up:** a start during an outage reports `down` after `downAfter`; a start with
  power doesn't fire `up`.
- **What must be on the UPS:** the machine running knx-actions, the network switch (and the router, for
  alerts over the internet), the KNX power supply and IP interface, the actuators you want to switch, and the
  Modbus gateway if the meter's voltage should still be read during the outage.
- **Placeholders:** `{{event}}` (`down` / `unstable` / `up`), `{{from}}` (the state before), `{{reason}}`
  (down/unstable: e.g. `L1 = 0 V`, `frequency = 49.3 Hz`, `L1 unreachable (...)`), `{{downFor}}` (outage duration,
  e.g. `12m 5s`, on the first event after an outage), `{{since}}`.
- `/status` shows `grid`: state, since when, the reason, the limits in use, each check's last value and status
  (`ok` / `off` / `fail` / `unknown`), and while waiting to come back, `upInSeconds`.

### Grid frequency from the internet

Without a meter of your own, public sites publish the Continental European grid frequency (50 Hz) live. The
[`http` trigger](devices.md#polling-http-apis) reads them, no extra feature needed. Example: netzfrequenz.info (plain number,
no key):

```yaml
- name: Grid frequency below 49.8 Hz for 30 s -> push
  when: { type: http, url: "https://www.netzfrequenz.info/json/act.json", every: 10s, below: 49.8, for: 30s }
  cooldown: 1h
  then:
    - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Grid frequency {{value}} Hz" }

- name: Grid frequency to KNX (DPT 14.033, Hz)
  when: { type: http, url: "https://www.netzfrequenz.info/json/act.json", every: 1m }
  then:
    - { action: write, ga: 7/1/9, value: "{{value}}", dpt: "14.033" }
```

- Below 49.8 Hz the grid operators start their emergency plan (load shedding from 49.0 Hz), above 50.2 Hz PV
  inverters reduce power. Single readings can spike (e.g. exactly 49 Hz now and then), so wait with `for`.
- Other sources: Energy-Charts (Fraunhofer ISE, `api.energy-charts.info`), Gridradar (with a free token). A
  third-party website is no safety device; for decisions in your house use your own meter (`grid.checks`).
- Poll gently (every 10 s or slower): these are free services.

## UPS (NUT)

A UPS that a NAS, a Raspberry Pi or Home Assistant already watches with [NUT](https://networkupstools.org)
(Network UPS Tools) can drive rules too: knx-actions asks the NUT server (`upsd`, TCP 3493) for its values.

```yaml
ups:
  rack: { host: 192.168.1.5, ups: ups, every: 5s }       # Synology: enable "network UPS server"; ups name: "ups"

rules:
  - name: On battery for 1 minute -> shed loads
    when: { type: ups, ups: rack, field: onBattery, value: true, for: 1m }
    then:
      - { action: write, ga: 7/3/1, value: false }            # heating rod off
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "On battery, {{value}}" }

  - name: Battery below 30 % while on battery -> NAS shutdown, push
    when: { type: ups, ups: rack, field: battery.charge, below: 30 }
    if: { ups: [{ ups: rack, field: onBattery, value: true }] }
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "UPS at {{value}} %" }
```

- Fields: every NUT variable of the UPS (`battery.charge` %, `battery.runtime` s, `ups.load` %, `input.voltage`,
  `ups.status`, ...; `upsc <ups>@<host>` lists them), plus `onBattery`, `online` and `lowBattery` (true/false
  from `ups.status`). Numbers come as numbers.
- The trigger works like a poll trigger: the first value is the baseline, it fires when the value enters the range
  (or changes, without `value`/`above`/`below`); `for` waits until it held that long. `{{name}}`,
  `{{field}}`, `{{value}}`.
- `if.ups: [{ ups, field, value? | above? | below? }]`. A NUT server that doesn't answer makes the values unknown:
  conditions on them don't hold, and the next answer is compared with the last known value.
- Synology / QNAP: enable the network UPS server and allow knx-actions' IP. Most NUT setups allow reading
  without a login; knx-actions only reads.
- Next to the [grid monitor](#grid-monitor-power-outages): the UPS knows about an outage the moment it switches
  over, and its battery state tells how long you have.

## Power limit (§14a)

In Germany, heat pumps, wallboxes and home batteries installed since 2024 are "controllable consumers" (§14a
EnWG): in exchange for lower grid fees, the grid operator may limit their power for a while through a control box
(FNN Steuerbox). A minimum stays guaranteed (4.2 kW per device, more for large heat pumps). knx-actions can
follow that signal and decide *what* to turn down: wallbox first, heating rod off, heat pump to its lowest stage.

```yaml
groupAddresses:
  0/7/5: { name: Control box relay, dpt: "1.001" }         # its contact on a KNX binary input

powerLimit:
  ga: 0/7/5                                                # or mqtt: { topic, path, limitPath } from an EEBus bridge
  limit: 4200                                              # W while limited (when the source doesn't send a number)
  timeout: 10m                                             # optional: no telegram for 10 min = failsafe (send cyclically)

rules:
  - name: Power limit -> wallbox to minimum, heating rod off
    when: { type: limit }
    then:
      - { action: mqtt, topic: evcc/loadpoints/1/mode/set, payload: minpv }
      - { action: write, ga: 7/3/1, value: false }
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Grid operator limit: {{limit}} W" }

  - name: Limit over -> back to normal
    when: { type: limit, event: end }
    then:
      - { action: mqtt, topic: evcc/loadpoints/1/mode/set, payload: pv }

  - name: Cheap hour -> heating rod, but not while limited
    when: { type: price, cheapest: 1h }
    if: { limited: false }
    then:
      - { action: write, ga: 7/3/1, value: true }
```

| Part | Meaning |
| --- | --- |
| `powerLimit.ga` | the control box's relay contact on a binary input (true = limited; `invert: true` for the other way round); read after each connect |
| `powerLimit.mqtt` | `topic`, `path` (the on/off field of a JSON payload), `limitPath` (the limit in W, if the bridge sends one) |
| `limit` / `failsafe` | W while limited (default 4200) / in failsafe (default: `limit`) |
| `timeout` | no signal for this long = failsafe, limited until the next signal (EEBus works the same way with its heartbeat) |
| `when` limit | `event`: `start` (default) | `end` | `change` (a new limit while limited). `{{limit}}` (W), `{{failsafe}}`. `start` and `end` cancel each other's running actions. |
| `if.limited` | `true` / `false`; unknown (no signal yet, no failsafe) doesn't hold either way |

- Signal values: true/false, 1/0 and on/off/active/inactive text.
- **EEBus:** newer control boxes and energy managers talk EEBus (SHIP + SPINE, use case "limitation of power
  consumption"). SHIP needs TLS client certificates that knx-actions can't create without extra libraries, so it
  doesn't speak EEBus itself. Use the relay contact (every box has one), or a bridge that speaks EEBus and
  publishes the limit over MQTT, and point `powerLimit.mqtt` at it.
- Wire and register the control box as your installer and grid operator require. knx-actions decides what turns down
  first; it doesn't replace the wiring the grid operator expects, and the safety notes for
  [heavy loads](recipes.md#safety-with-heavy-loads) apply.

## Appliances (washer, dryer, dishwasher)

A washing machine, dryer or dishwasher without a smart connection still tells when it's done: by its power draw.
The same works for any "dumb" device you can measure somehow (coffee machine, 3D printer, pump, charger): measuring
it is what makes it smart, without opening or replacing it.
Measure it with an actuator that has current detection (KNX), a smart plug (Shelly, Tasmota, Zigbee via MQTT or
HTTP) or a meter (Modbus), and knx-actions follows each appliance through **idle → running → done → idle**.

```yaml
groupAddresses:
  4/1/10: { name: Washer power, dpt: "14.056" }            # W; a kW value (DPT 9.024) is converted
  4/1/11: { name: Washer door, dpt: "1.019" }              # door contact, true = open

appliances:
  washer:
    ga: 4/1/10
    start: 10                                              # W: running once above 10 W ...
    startAfter: 1m                                         # ... for a minute (default 1m)
    finish: 5                                              # W: done once below 5 W ...
    finishAfter: 5m                                        # ... for 5 minutes (default 5m): longer than any pause
    reset: { ga: 4/1/11, after: 4h }                       # emptied: door opened (value true), or after 4 h
  dryer:
    mqtt: { topic: tele/dryer/SENSOR, path: ENERGY.Power } # Tasmota plug
    start: 50
    finish: 5
    finishAfter: 3m
    standby: 0.5                                           # switched off (0 W) after it was done = emptied
  dishwasher:
    http: { url: "http://192.168.1.60/rpc/Switch.GetStatus?id=0", path: apower }   # Shelly Plus plug
    every: 15s                                             # modbus/http are polled (default 10s)
    start: 15
    finishAfter: 45m                                       # the drying phase draws nothing for half an hour

rules:
  - name: Washer done -> push, and again after 30 min until emptied
    when: { type: appliance, appliance: washer }           # event: done (default)
    then:
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "Washer done after {{duration}} ({{energy}} Wh)" }
      - { action: delay, for: 30m }                        # opening the door (reset) cancels the rest
      - { action: webhook, url: "https://ntfy.sh/my-knx-alerts", body: "The washer is still full" }

  - name: Dryer done -> hallway LED green while it waits
    when: { type: appliance, appliance: dryer }
    then:
      - { action: write, ga: 1/5/20, value: true }

  - name: Dryer emptied -> LED off
    when: { type: appliance, appliance: dryer, event: reset }
    then:
      - { action: write, ga: 1/5/20, value: false }

  - name: Leaving -> remind me the washer is running
    when: { type: telegram, ga: 1/0/9, value: true }       # "leaving" button
    if: { appliance: { washer: running } }
    then:
      - { action: write, ga: 1/0/10, value: "Washer still running", dpt: "16.001" }
```

| Part | Meaning |
| --- | --- |
| source | exactly one: `ga` (+ `interface`; in groupAddresses, read after each connect), `mqtt` (`topic`, `path` to the number in a JSON payload), `modbus` (like a [modbus trigger](energy-devices.md#modbus-tcp): `register` … or `sunspec`) or `http` (GET `url`, `path`, `headers`, `timeout`); modbus/http are polled every `every` (`10s`) |
| `start`, `startAfter` | running once the power stays above `start` W for `startAfter` (`1m`); short spikes (a display, the pump) don't count |
| `finish`, `finishAfter` | done once it stays below `finish` W (default: `start`) for `finishAfter` (`5m`). Pick `finishAfter` longer than the longest pause: soaking, the dryer's anti-crease turns, a dishwasher's drying phase |
| `reset` | done → idle when `ga` sends `value` (default `true`: a door contact or button) and/or `after` that long |
| `standby` | done → idle once the power drops to `standby` W or below **after** the run was done (switched off). Below `finish`; an appliance that switches itself off during `finishAfter` stays done until reset |
| `when` appliance | `event`: `done` (default), `start` or `reset`. The events of one appliance cancel each other's running actions: a reminder waiting in a `delay` after `done` stops at `reset` or the next `start` |
| `if.appliance` | `{ washer: running }` or a list of states, `{ dryer: [running, done] }` |

- Placeholders: `{{appliance}}`, `{{event}}`, `{{power}}` (W now), `{{since}}`; `done` and `reset` also carry the
  (last) run: `{{duration}}` (`"1h 32m"`), `{{minutes}}`, `{{energy}}` (Wh, the power readings integrated),
  `{{peak}}` (W); `reset` adds `{{reason}}` (`ga`, `after`, `standby`) and `{{waited}}` (how long it was done).
- A new run from `done` starts without a `reset` event. No reset configured: it stays `done` until the next run.
- Readings are held until the next one, so an actuator that only sends on change works; energy is computed from them,
  so a plug that reports every 10 s gives a better figure than one that reports on 10 % changes.
- After a restart every appliance starts `idle`; one that is already drawing power resumes its run without a `start`
  event, its `done` still comes (with the duration since the restart). A config reload keeps the state of appliances
  whose config didn't change.
- `/status` shows `appliances` (state, since when, the last reading, the current or last run). Metrics
  `knx_actions_appliance_runs_total`, `knx_actions_appliance_power_watts`, `knx_actions_appliance_running`.
  Simulate: `curl -s localhost:8080/simulate -d '{"appliance": "washer", "event": "done"}'`.

## Maintenance counters

"Change the ventilation filter after 500 hours", "descale the coffee machine after 200 cycles", "service the pump after 1000 hours": a counter
for any on/off or power address that tells you when something is due.

```yaml
maintenance:
  ventilation-filter:
    name: Ventilation filter
    ga: Ventilation fan            # on/off (true = running), or a power value
    runtime: 500h                  # due after 500 hours of running ...
    remind: 7d                     # ... and again every week while it is still due (optional)
  washer-descale:
    name: Washing machine
    ga: Washing machine power      # a power value in W: running while above `above`
    above: 10
    cycles: 200                    # due after 200 starts

rules:
  - name: Maintenance due
    when: { type: maintenance }                       # any item; item: ventilation-filter for one
    then:
      - action: notify
        to: phone
        title: "{{name}}"
        message: "Service due: {{reason}} ({{runtime}}, {{cycles}} cycles)"
        ack: { within: 24h }

  - name: Maintenance done
    when: { type: notify, rule: Maintenance due, event: ack }          # the Acknowledge button of the push
    then:
      - { action: serviced, item: ventilation-filter }       # or from a button, a webhook, a rule ...
```

| Field | |
| --- | --- |
| `ga` | the address: `true` or a number above `above` (default 0) means running. A **start** is off to on |
| `runtime` | due after this much running time, e.g. `500h` (at least `1m`), the run going on now included |
| `cycles` | due after this many starts. Give `runtime`, `cycles` or both: the first one reached counts |
| `remind` | while it is still due, fire again this often (at least `1h`). Without it the trigger fires once |
| `name`, `interface` | shown in messages (default the id), and the interface of the address |

- **The `maintenance` trigger** fires when an item becomes due. Placeholders: `{{item}}`, `{{name}}`, `{{runtime}}` (`512 h`), `{{runtimeHours}}`, `{{cycles}}`, `{{reason}}` (`runtime 500h reached`),
  `{{overdue}}` (reminders: how long it has been due). With `item:` only that item's rules fire.
- **The `serviced` action** starts an item over (`{ action: serviced, item: ventilation-filter }`): from the acknowledge of the push as above, a button on the bus, a webhook from your phone.
- **Where it is kept:** `maintenance.json` next to the state file (`STATE_PATH`, in Docker `/data`), saved when something changes and every 10 minutes while a run goes on, so a restart keeps it.
  **Time while knx-actions is not running is not counted**: after a start the first value only says whether the address is on now. Removing an item from the config forgets its counter.
- `/status` shows `maintenance` (hours, cycles, running, due, when it was last serviced); the gauges `knx_actions_maintenance_runtime_hours`, `_cycles` and `_due` per item, and the counter `knx_actions_maintenance_due_total`.
- The addresses are read from the bus on connect, so an item that is on at the start counts from then on.
- Only a counter of what the bus sees: a fan that is also switched by hand or by a sensor counts the same, as long as its status reaches the bus. Use the **status** address of the actuator, not the command address.

## Reachability (internet, servers)

Watch whether the **internet** or a **server** (NAS, router, home server, a website) can be reached, and react
when it goes down or comes back. For example, a WLED strip blinks red while the internet is down.

```yaml
monitors:
  internet:
    targets: ["1.1.1.1:443", "8.8.8.8:53", "9.9.9.9:443"]   # down only when none of them answers
  nas:
    targets: ["http://192.168.1.20:5000"]
    every: 1m
    downAfter: 3m

rules:
  - name: Internet down -> LED strip blinks red
    when: { type: reachable, monitor: internet, event: down }
    then:
      - { action: wled, host: 192.168.1.50, on: true, color: "#ff0000", effect: 1, brightness: 60 }   # effect 1 = Blink
      - { action: log, message: "internet down: {{reason}}" }

  - name: Internet back -> short green, then the normal preset
    when: { type: reachable, monitor: internet, event: up }
    then:
      - { action: wled, host: 192.168.1.50, color: "#00ff00", effect: 0 }
      - { action: delay, for: 10s }
      - { action: wled, host: 192.168.1.50, preset: 1 }

  - name: NAS gone -> push (it goes through when the internet is up)
    when: { type: reachable, monitor: nas, event: down }
    if: { reachable: [internet] }
    then:
      - { action: webhook, url: "https://ntfy.sh/my-house", body: "NAS unreachable: {{reason}}" }
```

- **Targets:** `host:port` (a TCP connection is opened and closed) or an `http(s)://` URL (any 2xx/3xx answer
  counts; redirects aren't followed). A monitor round is OK when **any** target answers, so list a few
  independent ones for the internet. Hostnames are resolved on every check, so a DNS failure counts as down.
- **No ICMP ping:** it needs raw sockets (root) in a container. Pick a TCP port the device always has open:
  `443`/`80` (web UI), `22` (SSH), `445` (SMB), `53` (DNS).
- **Timing:** checked every `every` (`30s`, at least `5s`, each probe with `timeout`, `5s` or half of `every` if that is shorter). **Down** when no
  target answered for `downAfter` (`1m`); **up** again once one answers for `upAfter` (`30s`) without a break.
  Short drops don't fire.
- **Assumed up at start**, like the [grid monitor](#grid-monitor-power-outages): if a target is down when
  knx-actions starts, `down` fires after `downAfter`, so a status light shows the right state. `up` never
  fires at start.
- When `up` fires, the actions of the same monitor's `down` rules that are still running get canceled (and
  the other way around). A blink sequence with delays stops when the connection is back.
- **`if.reachable: [names]`** (all up) and **`if.unreachable: [names]`** (all down), in any rule.
- Placeholders: `{{monitor}}`, `{{event}}`, `{{reason}}` (down: why each target failed, e.g.
  `1.1.1.1:443: timeout; 8.8.8.8:53: ECONNREFUSED`), `{{downFor}}` (up: e.g. `4m 30s`), `{{since}}`.
- `/status` shows each monitor's state, since when and its last error (`monitors`). Metrics:
  `knx_actions_monitor_up`, `knx_actions_monitor_checks_total`, `knx_actions_monitor_events_total`.
- Test the reaction without pulling the cable, in [dry run](operations.md#dry-run-and-trace):
  `curl -s localhost:8080/simulate -d '{"monitor": "internet", "event": "down"}'`.
