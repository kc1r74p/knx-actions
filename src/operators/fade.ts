// Fade: the steps of a ramp from one value to another over some time (wake-up light, goodnight dim-out). Pure: the action
// (core/actions.ts) writes them one after another.

export interface FadeStep {
  /** The value to write. */
  value: number;
  /** When, in ms after the fade began. */
  atMs: number;
}

/** Never more than this many writes in one fade, however long it is. */
export const MAX_FADE_STEPS = 1000;

/**
 * The writes of a ramp: whole numbers, at most one per `everyMs`, at most one per unit of change, evenly spread over `overMs`,
 * the first at once and the last exactly `to` at `overMs`. from == to is one write.
 */
export function fadeSteps(from: number, to: number, overMs: number, everyMs: number): FadeStep[] {
  const range = Math.abs(to - from);
  if (range === 0 || overMs <= 0) return [{ value: Math.round(to), atMs: 0 }];
  const n = Math.max(1, Math.min(Math.round(range), Math.floor(overMs / Math.max(1, everyMs)), MAX_FADE_STEPS)); // steps after the first
  return Array.from({ length: n + 1 }, (_, i) => ({ value: Math.round(from + ((to - from) * i) / n), atMs: Math.round((overMs * i) / n) }));
}
