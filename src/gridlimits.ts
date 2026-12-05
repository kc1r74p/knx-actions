// Normal supply ranges per region (pure data). Used by grid checks with `measure: voltage | frequency`:
// inside the range = normal, outside = unstable, voltage below `outage` = outage (down).
// Voltages are line-to-neutral (phase) values. Override any field with `grid.limits`.

export interface GridLimits {
  voltage: [number, number]; // V, normal range
  frequency: [number, number]; // Hz, normal range
  outage: number; // V: below this the phase counts as without supply (interruption)
}

export const REGIONS = {
  // EN 50160: 230 V ±10 %, 50 Hz ±1 % (interconnected grids); an interruption is below 5 % of the declared voltage.
  eu: { voltage: [207, 253], frequency: [49.5, 50.5], outage: 11.5 },
  // UK (ESQCR): 230 V +10 % / -6 %, 50 Hz ±1 %.
  uk: { voltage: [216.2, 253], frequency: [49.5, 50.5], outage: 11.5 },
  // Australia (AS 60038): 230 V +10 % / -6 %, 50 Hz; frequency band typical, check your network operator.
  au: { voltage: [216.2, 253], frequency: [49.5, 50.5], outage: 11.5 },
  // North America (ANSI C84.1 Range A): 120 V ±5 % per leg, 60 Hz; frequency band typical (no single standard).
  na: { voltage: [114, 126], frequency: [59.5, 60.5], outage: 6 },
  // New Zealand: 230 V ±6 %, 50 Hz; frequency band typical.
  nz: { voltage: [216.2, 243.8], frequency: [49.8, 50.2], outage: 11.5 },
  // China: GB/T 12325 220 V single-phase +7 % / -10 %; GB/T 15945 50 Hz ±0.2 Hz.
  cn: { voltage: [198, 235.4], frequency: [49.8, 50.2], outage: 11 },
  // India: 230 V ±6 %, 50 Hz; frequency band typical (the grid code's operating band is tighter).
  in: { voltage: [216.2, 243.8], frequency: [49.5, 50.5], outage: 11.5 },
  // South Korea: 220 V ±13 V, 60 Hz ±0.2 Hz.
  kr: { voltage: [207, 233], frequency: [59.8, 60.2], outage: 11 },
  // Japan: 101 V ±6 V; east 50 Hz, west 60 Hz; frequency bands typical.
  "jp-east": { voltage: [95, 107], frequency: [49.5, 50.5], outage: 5 },
  "jp-west": { voltage: [95, 107], frequency: [59.5, 60.5], outage: 5 },
} satisfies Record<string, GridLimits>;

export type Region = keyof typeof REGIONS;
export const regionNames = Object.keys(REGIONS) as Region[];

/** Region defaults (eu when none given) with the config's overrides on top. */
export function gridLimits(region: Region = "eu", over: Partial<GridLimits> = {}): GridLimits {
  return { ...(REGIONS[region] as GridLimits), ...over };
}
