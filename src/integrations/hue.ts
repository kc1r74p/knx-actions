// Philips Hue via the bridge's local CLIP v2 API (https://<bridge>/clip/v2/...), no cloud.
// Lights, rooms and zones are addressed by name (or id); names are looked up on the bridge and cached.
// Friendly fields (on, brightness %, color, kelvin, transition) map to the v2 body; `state` passes raw fields.

import { parseDuration, type HueAction } from "../core/config";
import { render } from "../core/template";
import { parseColor } from "./wled";

type Kind = "light" | "grouped_light" | "scene";
export interface HueTarget {
  kind: Kind;
  id: string;
  label: string; // for logs/errors: 'light "Kitchen"'
}

const toNumber = (v: unknown, field: string) => {
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) throw new Error(`hue ${field} must be a number, got ${JSON.stringify(v)}`);
  return n;
};

/** sRGB [r,g,b] -> CIE xy, with the Wide-Gamut RGB D65 matrix from Philips' docs. The bridge fits it to the lamp's gamut. */
export function rgbToXy([r, g, b]: [number, number, number]): { x: number; y: number } {
  const lin = (c: number) => {
    const v = c / 255;
    return v > 0.04045 ? ((v + 0.055) / 1.055) ** 2.4 : v / 12.92;
  };
  const [R, G, B] = [lin(r), lin(g), lin(b)];
  const X = R * 0.664511 + G * 0.154324 + B * 0.162028;
  const Y = R * 0.283881 + G * 0.668433 + B * 0.047685;
  const Z = R * 0.000088 + G * 0.07231 + B * 0.986039;
  const sum = X + Y + Z;
  if (sum === 0) return { x: 0.3127, y: 0.329 }; // black: white point (use on: false to switch off)
  const round = (n: number) => Math.round(n * 10000) / 10000;
  return { x: round(X / sum), y: round(Y / sum) };
}

/** Hue color temperature: 153..500 mirek (~6500..2000 K). */
export const kelvinToMirek = (k: number) => Math.min(500, Math.max(153, Math.round(1_000_000 / k)));

const durationMs = (t: unknown): number => {
  const ms = typeof t === "number" ? t * 1000 : parseDuration(String(t));
  if (ms === null || !Number.isFinite(ms) || ms < 0) throw new Error(`hue transition invalid: ${JSON.stringify(t)}`);
  return Math.round(ms);
};

/**
 * Body for PUT light/grouped_light (or scene recall) from an already rendered action. Pure, for tests.
 * `on: "toggle"` is resolved by the caller (needs the current state) and passed as `currentOn`.
 */
export function hueBody(r: HueAction, currentOn?: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (r.scene !== undefined) {
    const recall: Record<string, unknown> = { action: "active" };
    if (r.transition !== undefined) recall.duration = durationMs(r.transition);
    if (r.brightness !== undefined) recall.dimming = { brightness: Math.min(100, Math.max(0, toNumber(r.brightness, "brightness"))) };
    return { recall, ...(r.state ?? {}) };
  }
  if (r.on !== undefined) {
    const v: unknown = r.on;
    const on = v === "toggle" ? !currentOn : v === true || v === "true" || v === 1 ? true : v === false || v === "false" || v === 0 ? false : null;
    if (on === null) throw new Error(`hue on must be true, false or "toggle", got ${JSON.stringify(v)}`);
    body.on = { on };
  }
  if (r.brightness !== undefined) {
    const pct = Math.min(100, Math.max(0, toNumber(r.brightness, "brightness")));
    if (pct > 0) {
      body.dimming = { brightness: pct }; // v2 takes percent directly: fits KNX DPT 5.001
      body.on ??= { on: true }; // dimming up switches on, like a KNX dimmer
    } else body.on ??= { on: false }; // 0 % = off (Hue's minimum brightness is above 0)
  }
  if (r.color !== undefined) {
    const c = parseColor(r.color);
    if (!c) throw new Error(`hue color must be "#rrggbb" or [r,g,b], got ${JSON.stringify(r.color)}`);
    body.color = { xy: rgbToXy(c) };
  }
  if (r.kelvin !== undefined) body.color_temperature = { mirek: kelvinToMirek(toNumber(r.kelvin, "kelvin")) };
  if (r.transition !== undefined) body.dynamics = { duration: durationMs(r.transition) };
  return { ...body, ...(r.state ?? {}) }; // raw fields win
}

/** "192.168.1.20" | "hue.local" | "https://..." (http:// only for tests/proxies) -> base URL */
export function hueBase(bridge: string): string {
  const b = bridge.trim().replace(/\/+$/, "");
  return /^https?:\/\//.test(b) ? b : `https://${b}`;
}

/** The bridge uses a self-signed certificate (Signify CA): accept it, it's a LAN device addressed by IP. */
export async function hueFetch(bridge: string, key: string | undefined, path: string, init: { method?: string; body?: unknown; timeout?: string } = {}) {
  const url = `${hueBase(bridge)}${path}`;
  const res = await fetch(url, {
    method: init.method ?? "GET",
    headers: { "content-type": "application/json", ...(key ? { "hue-application-key": key } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(parseDuration(init.timeout ?? "5s") ?? 5000),
    tls: { rejectUnauthorized: false },
  });
  const json = (await res.json().catch(() => null)) as { errors?: { description: string }[]; data?: any[] } | any[] | null;
  const errs = json && !Array.isArray(json) ? json.errors ?? [] : [];
  if (res.status === 403 || res.status === 401) throw new Error(`hue ${url} -> HTTP ${res.status}: wrong or missing key (pair with: bun run hue pair <bridge>)`);
  if (!res.ok || errs.length) throw new Error(`hue ${url} -> HTTP ${res.status}${errs.length ? `: ${errs.map((e) => e.description).join("; ")}` : ""}`);
  return json;
}

// --- name -> id, cached per bridge+key ---

interface Group {
  id: string;
  name: string;
  grouped?: string; // grouped_light id
}
interface Index {
  at: number;
  lights: Group[];
  rooms: Group[];
  zones: Group[];
  scenes: (Group & { group?: string })[];
}

const cache = new Map<string, Index>();
const TTL = 5 * 60_000;

export async function hueIndex(bridge: string, key: string, timeout?: string, fresh = false): Promise<Index> {
  const ck = `${hueBase(bridge)}|${key}`;
  const hit = cache.get(ck);
  if (hit && !fresh && Date.now() - hit.at < TTL) return hit;
  const get = async (r: string) => ((await hueFetch(bridge, key, `/clip/v2/resource/${r}`, { timeout })) as { data?: any[] }).data ?? [];
  const [lights, rooms, zones, scenes] = await Promise.all(["light", "room", "zone", "scene"].map(get));
  const group = (x: any): Group => ({
    id: x.id,
    name: x.metadata?.name ?? x.id,
    grouped: x.services?.find((s: any) => s.rtype === "grouped_light")?.rid,
  });
  const idx: Index = {
    at: Date.now(),
    lights: lights!.map(group),
    rooms: rooms!.map(group),
    zones: zones!.map(group),
    scenes: scenes!.map((s: any) => ({ ...group(s), group: s.group?.rid })),
  };
  cache.set(ck, idx);
  return idx;
}

export const clearHueCache = () => cache.clear();

const same = (g: Group, ref: string) => g.id === ref || g.name.toLowerCase() === ref.trim().toLowerCase();
const known = (gs: Group[]) => gs.map((g) => `"${g.name}"`).slice(0, 15).join(", ") || "none";

/** Find the resource to PUT. Throws with the names the bridge knows, so typos are easy to fix. */
export function resolveTarget(idx: Index, r: HueAction): HueTarget {
  const pick = (gs: Group[], ref: string, what: string) => {
    const g = gs.find((x) => same(x, ref));
    if (!g) throw new Error(`hue: no ${what} "${ref}" on the bridge (known: ${known(gs)})`);
    return g;
  };
  const area = r.room !== undefined ? pick(idx.rooms, String(r.room), "room") : r.zone !== undefined ? pick(idx.zones, String(r.zone), "zone") : undefined;
  if (r.scene !== undefined) {
    const ref = String(r.scene);
    const hits = idx.scenes.filter((s) => same(s, ref) && (!area || s.group === area.id));
    if (!hits.length) throw new Error(`hue: no scene "${ref}"${area ? ` in "${area.name}"` : ""} (known: ${known(area ? idx.scenes.filter((s) => s.group === area.id) : idx.scenes)})`);
    if (hits.length > 1) throw new Error(`hue: scene "${ref}" exists in several rooms/zones: add room: or zone:`);
    return { kind: "scene", id: hits[0]!.id, label: `scene "${hits[0]!.name}"` };
  }
  if (r.light !== undefined) {
    const l = pick(idx.lights, String(r.light), "light");
    return { kind: "light", id: l.id, label: `light "${l.name}"` };
  }
  if (!area?.grouped) throw new Error(`hue: ${area ? `"${area.name}" has no grouped light` : "action needs light, room, zone or scene"}`);
  return { kind: "grouped_light", id: area.grouped, label: `${r.room !== undefined ? "room" : "zone"} "${area.name}"` };
}

/** Run a hue action (placeholders resolvable from `ev`). */
export async function sendHue(a: HueAction, ev?: object): Promise<void> {
  const r = render(a, ev) as HueAction;
  const bridge = String(r.bridge);
  const key = String(r.key);
  let target: HueTarget;
  try {
    target = resolveTarget(await hueIndex(bridge, key, r.timeout), r);
  } catch (e) {
    // renamed or new on the bridge since the last lookup: refresh once
    if (!(e instanceof Error && e.message.startsWith("hue: no "))) throw e;
    target = resolveTarget(await hueIndex(bridge, key, r.timeout, true), r);
  }
  let currentOn: boolean | undefined;
  if (r.on === "toggle") {
    const cur = (await hueFetch(bridge, key, `/clip/v2/resource/${target.kind}/${target.id}`, { timeout: r.timeout })) as { data?: any[] };
    currentOn = cur.data?.[0]?.on?.on === true;
  }
  await hueFetch(bridge, key, `/clip/v2/resource/${target.kind}/${target.id}`, { method: "PUT", body: hueBody(r, currentOn), timeout: r.timeout });
}

/**
 * Pairing: POST /api with the link button pressed returns an application key ("username").
 * Returns undefined while the button isn't pressed (error type 101).
 */
export async function huePair(bridge: string, deviceType = "knx-actions"): Promise<string | undefined> {
  const res = (await hueFetch(bridge, undefined, "/api", { method: "POST", body: { devicetype: deviceType.slice(0, 40) } })) as any[];
  const first = res?.[0];
  if (first?.success?.username) return first.success.username;
  if (first?.error?.type === 101) return undefined;
  throw new Error(`hue pairing failed: ${JSON.stringify(first?.error ?? res)}`);
}
