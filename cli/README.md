# knxproj2yaml

Turns an ETS project export (`.knxproj`) into a knx-actions config, so you don't type group addresses and
DPTs by hand. Standalone: its own `package.json`, not part of the server image.

```sh
cd cli
bun install

# starter config: interface + all group addresses + commented example rules
bun src/main.ts house.knxproj -o ../config/config.yaml --host 192.168.1.10

# only the groupAddresses block, e.g. to paste into an existing config
bun src/main.ts house.knxproj --snippet --only Lighting

# the devices too: lights, blinds, thermostats and sensors guessed from the names, for Home Assistant, Alexa, Google and Apple
bun src/main.ts house.knxproj --entities

# quick look: which address carries what
bun src/main.ts house.knxproj --list --only 3/
```

Password-protected projects: `KNXPROJ_PASSWORD=... bun src/main.ts house.knxproj` (or `--password`, which ends
up in your shell history). The project password is the one you set in ETS, not a keyring password.

`bun run build` compiles a single executable to `dist/` (bundles the Bun runtime, ~110 MB) for machines without Bun.

## Options

| Option | |
| --- | --- |
| `-o, --out <file>` | write to a file instead of stdout. Refuses to overwrite an existing file (`-f, --force`). |
| `-p, --password <pw>` | project password. Prefer env `KNXPROJ_PASSWORD`. |
| `--snippet` | only `groupAddresses:`. |
| `--host <ip>` | KNX/IP interface address for the starter config (else a placeholder with a TODO). |
| `--only <filter>` | keep addresses starting with it (`1/`, `1/2/`) or inside a group range with that name (case-insensitive). Repeatable. |
| `--entities` | only the proposed `entities:` block (see below), uncommented, to paste into your config. |
| `--list` | table of address, name, DPT and values instead of YAML. |
| `--diff <config>` | compare the project with the `groupAddresses` of an existing config (repeat for included files): new addresses, addresses gone from ETS (and which rules or sections still use them), renamed ones (and the rules that refer to the old name), changed DPTs, plus a block to paste. Exit code 1 when anything differs, so it fits a CI check. The config isn't changed. |

## What you get

```yaml
groupAddresses:

  # --- Lighting / Living room ---
  # Ceiling: main light over the table             <- the ETS description
  1/1/1: { name: "Ceiling", dpt: "1.001" }          # Switch: false = Off, true = On
  1/1/2: { name: "Dimmer", dpt: "5.001" }           # Percentage (0..100%): number, %, 0..100
  1/1/3: { name: "Blinds", dpt: "1.008" }           # Up/Down: false = Up, true = Down (DPT from the linked device)
  1/1/4: { name: "Spare", dpt: "1.001" }            # 1-bit: false / true (guessed from a 1-bit device object)
  # 1/1/5: { name: "Unused", dpt: "?" }             # no DPT in ETS
```

- **Possible values** in each comment come from knxultimate's DPT table, the same library the server decodes
  with: what `value`, `above` and `below` in a rule compare against, and what to `write`.
- **Missing DPTs:** many projects only set the DPT on the device objects, not on the group address. The importer
  then takes it from the linked communication object (the instance, or the manufacturer's application program
  inside the export). A 1-bit object without any DPT becomes `1.001`: every DPT 1.x is `true`/`false` anyway.
  Bigger objects without a DPT stay commented out: set the DPT in ETS and export again, or fill it in.
- **Addresses** are always written three-level (`1/2/3`), which is what knx-actions uses. Two-level and free
  projects get the ETS form in the comment.
- **Example rules** at the end use addresses from your project, commented out: nothing fires until you enable it. A light with a status object
  gets a switch-off at 23:30 that is confirmed by that status object, and a blind gets a close at sunset.
- **Devices (`entities`):** the starter config also has a commented `entities:` block, guessed from the group address names, the group range
  names and the DPTs (see below). `--entities` prints just that block.

## Proposed entities

```yaml
# --- Devices for Home Assistant, Alexa, Google Home and Apple Home: guessed from names and DPTs, read every line ---
# entities:
#   wohnzimmer_decke: { type: light, name: "Wohnzimmer Decke", command: 1/0/1, state: 1/1/1, brightness: { command: 1/2/1 } }
#   wohnzimmer_rollo: { type: cover, name: "Wohnzimmer Rollo", move: 2/0/1, position: { command: 2/1/1 } }
#   wohnzimmer: { type: climate, name: "Wohnzimmer heating", setpoint: { command: 3/0/1 }, temperature: 3/1/1, preset: { command: 3/2/1 } }
#   fenster_bad: { type: binary_sensor, name: "Fenster Bad", state: 4/0/1, class: window }
```

The importer groups addresses with the same device name (the address name without words like *Status*, *Schalten*, *Dimmwert*,
*Auf/Ab*, *Sollwert*, *Raumtemperatur*, in German or English) and decides from the DPTs and a few words what they form: a **light**
(1.001 and a lighting word, or a dim value 5.001), a **cover** (1.008, with stop 1.007 and position 5.001), a **thermostat** (a
setpoint 9.001 with *Sollwert* or *setpoint*, plus the room temperature and the HVAC mode 20.102), a **socket** or pump (1.001 and a
socket word), **sensors** (temperature, humidity, brightness, power) and **contacts** (windows, doors, presence).
It is a guess from names: your naming scheme may differ, so read every line, fix the names (they are what you say to Alexa) and
leave out what you don't want. What it uses: the names, the group range names and the DPTs. ETS 6 functions and rooms are not read.

- **Never switchable:** doors, locks, garage doors, alarms, sirens, heaters, stoves, saunas, doorbells and smoke detectors are not proposed as
  a light, switch, cover or thermostat, whatever their DPT. Their read-only contacts and sensors still are.
- Only addresses with a known DPT are used, and the entities need `mqtt: { url: ..., discovery: {} }` in your config:
  [Entities](../docs/integrations.md#entities-home-assistant-discovery).
- Names are quoted and `${` is escaped, so a name never triggers env substitution.

## Supported

ETS4, ETS5 and ETS6 exports, with or without project password (ZipCrypto and AES archives). Not resolved: DPTs
of objects defined in ETS6 application modules (`MD-...`); those addresses need their DPT on the group address.

Tested against the public sample projects of the [xknxproject](https://github.com/XKNX/xknxproject) test suite
(not included here). The unit tests build their own small projects in code (`src/testzip.ts`).

## Layout

- `src/main.ts`: arguments, output.
- `src/zip.ts`: ZIP reader with ZipCrypto and WinZip AES (node:crypto/zlib only).
- `src/xml.ts`: small XML reader (attributes are all ETS needs).
- `src/project.ts`: `.knxproj` → project name and group addresses with DPT (`readProject()`); reusable, e.g. by a GUI.
- `src/dpt.ts`: DPT → name and possible values (from knxultimate).
- `src/yaml.ts`: project → YAML (`toYaml()`).
