// WLED (https://kno.wled.ge) via its JSON API: POST http://<host>/json/state
// Friendly action fields are mapped to WLED's state object; `state` passes anything else through.

import { parseDuration, type WledAction } from "../core/config";
import { render } from "../core/template";

const HEX = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i;

/** "#ff8800" | "ff8800" | [255,136,0] -> [r,g,b], or null if invalid. */
export function parseColor(c: unknown): [number, number, number] | null {
  if (typeof c === "string") {
    const m = HEX.exec(c.trim());
    return m ? [parseInt(m[1]!, 16), parseInt(m[2]!, 16), parseInt(m[3]!, 16)] : null;
  }
  if (Array.isArray(c) && c.length === 3 && c.every((x) => Number.isInteger(x) && x >= 0 && x <= 255)) return c as [number, number, number];
  return null;
}

const toNumber = (v: unknown, field: string) => {
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) throw new Error(`wled ${field} must be a number, got ${JSON.stringify(v)}`);
  return n;
};

/** Build the WLED JSON state from an action (placeholders already resolvable from `ev`). Pure, for tests. */
export function wledState(a: WledAction, ev?: object): Record<string, unknown> {
  const r = render(a, ev) as WledAction; // {{value}} etc. in any field
  const state: Record<string, unknown> = {};

  if (r.on !== undefined) {
    const v: unknown = r.on; // after rendering a placeholder this can be any type (e.g. MQTT payload 1)
    const on = v === "toggle" ? "t" : v === true || v === "true" || v === 1 ? true : v === false || v === "false" || v === 0 ? false : null;
    if (on === null) throw new Error(`wled on must be true, false or "toggle", got ${JSON.stringify(v)}`);
    state.on = on;
  }
  if (r.brightness !== undefined) {
    const pct = Math.min(100, Math.max(0, toNumber(r.brightness, "brightness")));
    state.bri = Math.round((pct * 255) / 100); // not pct*2.55: 50*2.55 = 127.4999.. in floating point
    if (pct > 0 && state.on === undefined) state.on = true; // dimming up should switch on, like a KNX dimmer
    if (pct === 0 && state.on === undefined) state.on = false;
  }
  if (r.preset !== undefined) state.ps = toNumber(r.preset, "preset");
  if (r.transition !== undefined) {
    // WLED counts in 100 ms units; numbers are seconds (0.5 = 500 ms), strings are durations ("2s")
    const ms = typeof r.transition === "number" ? r.transition * 1000 : parseDuration(String(r.transition));
    if (ms === null || !Number.isFinite(ms) || ms < 0) throw new Error(`wled transition invalid: ${JSON.stringify(r.transition)}`);
    state.tt = Math.round(ms / 100);
  }

  const seg: Record<string, unknown> = {};
  if (r.segment !== undefined) seg.id = toNumber(r.segment, "segment");
  if (r.color !== undefined) {
    const c = parseColor(r.color);
    if (!c) throw new Error(`wled color must be "#rrggbb" or [r,g,b], got ${JSON.stringify(r.color)}`);
    seg.col = [c];
  }
  if (r.cct !== undefined) {
    const n = toNumber(r.cct, "cct");
    if (!Number.isInteger(n) || n < 0 || n > 255) throw new Error(`wled cct must be an integer 0-255, got ${JSON.stringify(r.cct)}`);
    seg.cct = n;
  }
  if (r.effect !== undefined) seg.fx = toNumber(r.effect, "effect");
  if (Object.keys(seg).length) state.seg = [seg];

  return { ...state, ...(r.state ?? {}) }; // raw state wins
}

/** "192.168.1.50" | "wled.local:8080" | "https://wled.example" -> .../json/state */
export function wledUrl(host: string): string {
  const base = host.trim().replace(/\/+$/, "");
  return `${/^https?:\/\//.test(base) ? base : `http://${base}`}/json/state`;
}

export async function sendWled(host: string, state: Record<string, unknown>, timeout = "5s") {
  const url = wledUrl(host);
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(state),
    signal: AbortSignal.timeout(parseDuration(timeout) ?? 5000),
  });
  if (!res.ok) throw new Error(`wled ${url} -> HTTP ${res.status}`);
  const body = (await res.json().catch(() => null)) as { success?: boolean } | null;
  if (body && body.success === false) throw new Error(`wled ${url} rejected the state ${JSON.stringify(state)}`);
}
