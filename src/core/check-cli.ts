// Check a config file without starting knx-actions (no bus, no network): exit code 0 = valid, 1 = not.
//   bun run check [file] [--allow-missing-env]       file: default $CONFIG_PATH or config/config.yaml
//   docker run --rm -v ./config:/config ghcr.io/kc1r74p/knx-actions bun src/core/check-cli.ts

import { checkConfig } from "./check";

const args = process.argv.slice(2);
const allowMissingEnv = args.includes("--allow-missing-env");
const path = args.find((a) => !a.startsWith("--")) ?? process.env.CONFIG_PATH ?? "config/config.yaml";

const file = Bun.file(path);
if (!(await file.exists())) {
  console.error(`${path}: file not found`);
  process.exit(1);
}
const res = checkConfig(await file.text(), path, process.env, { allowMissingEnv });
for (const line of res.summary ?? []) console.log(`  ${line}`);
if (res.missingEnv.length && allowMissingEnv) console.log(`  not set (ignored): ${res.missingEnv.join(", ")}`);
for (const w of res.warnings ?? []) console.log(`  ${w}`);
if (res.ok) console.log(`${path}: OK`);
else {
  console.error(`${path}: ${res.errors.length} problem(s)`);
  for (const e of res.errors) console.error(`  - ${e}`);
}
process.exit(res.ok ? 0 : 1);
