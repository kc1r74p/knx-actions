// Built-in sounds for the `sound` action, generated in code (no audio files in the repository, nothing to license):
// short sine tones with a soft attack and an exponential decay, mono 16-bit WAV at 22.05 kHz.

import { BUILTIN_SOUNDS, type BuiltinSound } from "../core/config-types";

const RATE = 22_050;

/** One note: frequency, length, how fast it dies away (ms, 0 = held with only a fade in and out), loudness 0..1. */
interface Note {
  hz: number;
  ms: number;
  decayMs?: number;
  gain?: number;
}
/** Silence between notes, ms. */
const gap = (ms: number): Note => ({ hz: 0, ms });

const E5 = 659.25;
const C5 = 523.25;
const G5 = 783.99;
const A5 = 880;

const SOUNDS: Record<BuiltinSound, Note[]> = {
  // "ding dong": a soft two-note chime
  chime: [{ hz: E5, ms: 500, decayMs: 220, gain: 0.7 }, { hz: C5, ms: 1000, decayMs: 420, gain: 0.7 }],
  // a louder two-note doorbell, twice
  doorbell: [
    { hz: A5, ms: 380, decayMs: 160, gain: 0.8 },
    { hz: E5, ms: 700, decayMs: 300, gain: 0.8 },
    gap(250),
    { hz: A5, ms: 380, decayMs: 160, gain: 0.8 },
    { hz: E5, ms: 900, decayMs: 380, gain: 0.8 },
  ],
  // one short beep
  beep: [{ hz: 1000, ms: 300, gain: 0.6 }],
  // two alternating tones, a few seconds: loud
  alarm: Array.from({ length: 8 }, (_, i) => ({ hz: i % 2 ? 1000 : 780, ms: 330, gain: 0.8 })),
  // three rising notes: done / success
  success: [{ hz: C5, ms: 170, decayMs: 120, gain: 0.7 }, { hz: E5, ms: 170, decayMs: 120, gain: 0.7 }, { hz: G5, ms: 600, decayMs: 260, gain: 0.7 }],
};

/** The samples of one note (-1..1): a sine and a quiet second harmonic, soft attack, decay or a fade out. */
function note(n: Note): Float32Array {
  const len = Math.round((n.ms / 1000) * RATE);
  const out = new Float32Array(len);
  if (!n.hz) return out;
  const attack = Math.round(0.008 * RATE);
  const fade = Math.round(0.02 * RATE);
  const tau = n.decayMs ? (n.decayMs / 1000) * RATE : 0;
  for (let i = 0; i < len; i++) {
    const t = i / RATE;
    const s = Math.sin(2 * Math.PI * n.hz * t) + 0.25 * Math.sin(4 * Math.PI * n.hz * t);
    let env = Math.min(1, i / attack);
    env *= tau ? Math.exp(-i / tau) : 1;
    env *= Math.min(1, (len - i) / fade); // the last 20 ms fade out: no click
    out[i] = (s / 1.25) * env * (n.gain ?? 0.7);
  }
  return out;
}

/** 16-bit mono PCM -> a WAV file. */
export function wav(samples: Float32Array, rate = RATE): Uint8Array {
  const data = samples.length * 2;
  const buf = new ArrayBuffer(44 + data);
  const v = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF");
  v.setUint32(4, 36 + data, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true); // PCM header size
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); // byte rate
  v.setUint16(32, 2, true); // block align
  v.setUint16(34, 16, true); // bits
  str(36, "data");
  v.setUint32(40, data, true);
  samples.forEach((s, i) => v.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, s)) * 32767), true));
  return new Uint8Array(buf);
}

const cache = new Map<BuiltinSound, Uint8Array>();

/** The WAV bytes of a built-in sound (made once). */
export function renderSound(name: BuiltinSound): Uint8Array {
  let w = cache.get(name);
  if (!w) {
    const parts = SOUNDS[name].map(note);
    const all = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      all.set(p, at);
      at += p.length;
    }
    w = wav(all);
    cache.set(name, w);
  }
  return w;
}

export const isBuiltinSound = (s: unknown): s is BuiltinSound => typeof s === "string" && (BUILTIN_SOUNDS as readonly string[]).includes(s);
