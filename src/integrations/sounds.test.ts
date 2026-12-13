import { describe, expect, test } from "bun:test";
import { BUILTIN_SOUNDS } from "../core/config-types";
import { isBuiltinSound, renderSound, wav } from "./sounds";

const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.slice(at, at + n));

describe("built-in sounds", () => {
  test("every sound is a valid mono 16-bit WAV of a sensible length", () => {
    for (const name of BUILTIN_SOUNDS) {
      const b = renderSound(name);
      const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
      expect(ascii(b, 0, 4)).toBe("RIFF");
      expect(ascii(b, 8, 4)).toBe("WAVE");
      expect(ascii(b, 12, 4)).toBe("fmt ");
      expect(v.getUint16(20, true)).toBe(1); // PCM
      expect(v.getUint16(22, true)).toBe(1); // mono
      expect(v.getUint16(34, true)).toBe(16);
      expect(ascii(b, 36, 4)).toBe("data");
      const data = v.getUint32(40, true);
      expect(b.length).toBe(44 + data);
      expect(v.getUint32(4, true)).toBe(36 + data);
      const seconds = data / 2 / v.getUint32(24, true);
      expect(seconds).toBeGreaterThan(0.25);
      expect(seconds).toBeLessThan(5);
    }
  });

  test("audible but not clipping, and no click at the start or the end", () => {
    for (const name of BUILTIN_SOUNDS) {
      const b = renderSound(name);
      const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
      const n = (b.length - 44) / 2;
      let peak = 0;
      for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(v.getInt16(44 + i * 2, true)));
      expect(peak).toBeGreaterThan(8000); // clearly there
      expect(peak).toBeLessThan(0.9 * 32767); // headroom
      expect(Math.abs(v.getInt16(44, true))).toBeLessThan(500); // starts from silence
      expect(Math.abs(v.getInt16(44 + (n - 1) * 2, true))).toBeLessThan(500); // ends in silence
    }
  });

  test("a sound is made once; the sounds differ; wav() clamps", () => {
    expect(renderSound("chime")).toBe(renderSound("chime"));
    expect(renderSound("chime").length).not.toBe(renderSound("alarm").length);
    const v = new DataView(wav(new Float32Array([2, -2, 0.5])).buffer);
    expect([v.getInt16(44, true), v.getInt16(46, true), v.getInt16(48, true)]).toEqual([32767, -32767, 16384]);
  });

  test("isBuiltinSound", () => {
    expect(isBuiltinSound("chime")).toBe(true);
    expect(isBuiltinSound("laser")).toBe(false);
    expect(isBuiltinSound(undefined)).toBe(false);
  });
});
