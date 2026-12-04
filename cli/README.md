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
| `--list` | table of address, name, DPT and values instead of YAML. |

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
- **Example rules** at the end use addresses from your project, commented out: nothing fires until you enable it.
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
