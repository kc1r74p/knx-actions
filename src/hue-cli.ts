// Hue helper: get an application key, list the names to use in hue actions.
//   bun run hue pair <bridge>          press the bridge's link button, prints the key
//   HUE_KEY=... bun run hue list <bridge>   lights, rooms, zones, scenes

import { hostname } from "node:os";
import { hueIndex, huePair } from "./hue";

const [cmd, bridge] = process.argv.slice(2);

async function pair(bridge: string) {
  console.log(`Press the round link button on the Hue bridge (${bridge}) now... (waiting up to 60s)`);
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    const key = await huePair(bridge, `knx-actions#${hostname()}`);
    if (key) {
      console.log(`\nPaired. Put the key in your environment (.env / Helm secret), not in the config:\n\n  HUE_KEY=${key}\n`);
      console.log(`and use it in actions as:  { action: hue, bridge: ${bridge}, key: "\${HUE_KEY}", light: ..., on: true }`);
      return;
    }
    await Bun.sleep(2000);
  }
  throw new Error("link button not pressed within 60s, try again");
}

async function list(bridge: string) {
  const key = process.env.HUE_KEY;
  if (!key) throw new Error("set HUE_KEY (from: bun run hue pair <bridge>)");
  const idx = await hueIndex(bridge, key);
  const areas = new Map([...idx.rooms, ...idx.zones].map((g) => [g.id, g.name]));
  const show = (title: string, names: string[]) => console.log(`${title}:\n${names.sort().map((n) => `  ${n}`).join("\n") || "  (none)"}\n`);
  show("lights (light:)", idx.lights.map((g) => g.name));
  show("rooms (room:)", idx.rooms.map((g) => g.name));
  show("zones (zone:)", idx.zones.map((g) => g.name));
  show("scenes (scene:, with room:/zone: if the name repeats)", idx.scenes.map((s) => `${s.name}  [${areas.get(s.group ?? "") ?? "?"}]`));
}

try {
  if (cmd === "pair" && bridge) await pair(bridge);
  else if (cmd === "list" && bridge) await list(bridge);
  else {
    console.error("usage:\n  bun run hue pair <bridge-ip>\n  HUE_KEY=... bun run hue list <bridge-ip>");
    process.exitCode = 2;
  }
} catch (e) {
  console.error(`error: ${e instanceof Error ? e.message : e}`);
  process.exitCode = 1;
}
