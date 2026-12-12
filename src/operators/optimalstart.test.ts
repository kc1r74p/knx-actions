import { describe, expect, test } from "bun:test";
import { asModel, bandOf, emptyModel, heatSample, learn, leadMinutes, nextTarget, rateAt, reachedAt } from "./optimalstart";

describe("optimal start math", () => {
  test("bands of 5 K by outdoor temperature", () => {
    expect(bandOf(undefined)).toBe("all");
    expect(bandOf(0)).toBe("0");
    expect(bandOf(4.9)).toBe("0");
    expect(bandOf(-0.1)).toBe("-5");
    expect(bandOf(-7)).toBe("-10");
  });

  test("rate: default until learned, own band, interpolated, nearest, average", () => {
    expect(rateAt(undefined, 3, 30)).toEqual({ rate: 30, learned: false });
    expect(rateAt(emptyModel(), 3, 30)).toEqual({ rate: 30, learned: false });
    const m = { bands: { "-10": { rate: 60, n: 2 }, "0": { rate: 30, n: 1 } }, runs: 3 };
    expect(rateAt(m, 2, 99)).toEqual({ rate: 30, learned: true }); // own band
    // centers -7.5 (60) and 2.5 (30): -2.5 is halfway
    expect(rateAt(m, -2.5, 99).rate).toBe(45);
    expect(rateAt(m, 12, 99).rate).toBe(30); // warmer than anything learned: nearest
    expect(rateAt(m, -20, 99).rate).toBe(60);
    expect(rateAt(m, undefined, 99).rate).toBe(50); // (60*2 + 30) / 3
  });

  test("lead: rate x missing K within min/max; unknown room = max", () => {
    expect(leadMinutes(30, 18, 21, 0, 180)).toBe(90);
    expect(leadMinutes(30, 22, 21, 15, 180)).toBe(15); // already warm: minLead
    expect(leadMinutes(60, 15, 21, 0, 180)).toBe(180); // capped
    expect(leadMinutes(30, undefined, 21, 0, 180)).toBe(180);
  });

  test("samples: too small heat-ups are ignored, rates clamped", () => {
    expect(heatSample(20.7, 21, 30)).toBeUndefined();
    expect(heatSample(18, 21, 0)).toBeUndefined();
    expect(heatSample(18, 21, 75, 2.04)).toEqual({ rate: 25, kelvin: 3, minutes: 75, outdoor: 2 });
    expect(heatSample(18, 21, 100_000)!.rate).toBe(600);
  });

  test("learning: first sample replaces, then averages, later exponential", () => {
    let m = learn(undefined, { rate: 30, kelvin: 3, minutes: 90, outdoor: 1 }, 0);
    expect(m.bands["0"]).toEqual({ rate: 30, n: 1 });
    m = learn(m, { rate: 40, kelvin: 3, minutes: 120, outdoor: 2 }, 0);
    expect(m.bands["0"]).toEqual({ rate: 35, n: 2 }); // weight 1/2
    m = learn(m, { rate: 50, kelvin: 3, minutes: 150, outdoor: 3 }, 0);
    expect(m.bands["0"]!.rate).toBe(40); // weight 1/3
    m = learn(m, { rate: 80, kelvin: 3, minutes: 240, outdoor: 3 }, 0);
    expect(m.bands["0"]!.rate).toBe(52); // weight 0.3 (not 1/4)
    expect(m.runs).toBe(4);
    expect(m.last).toMatchObject({ rate: 80, at: "1970-01-01T00:00:00.000Z" });
  });

  test("reachedAt: first point within the margin after the start", () => {
    const pts = [
      { t: 0, v: 21 },
      { t: 10, v: 19 },
      { t: 20, v: 20.85 },
      { t: 30, v: 21.2 },
    ];
    expect(reachedAt(pts, 5, 21)).toBe(20);
    expect(reachedAt(pts, 5, 22)).toBeUndefined();
  });

  test("asModel drops junk", () => {
    expect(asModel(null)).toBeUndefined();
    expect(asModel({ bands: {} })).toBeUndefined();
    expect(asModel({ bands: { "0": { rate: 30, n: 1 }, x: { rate: "a", n: 1 }, y: { rate: 5000, n: 1 } }, runs: 2 })).toEqual({
      bands: { "0": { rate: 30, n: 1 }, y: { rate: 600, n: 1 } },
      runs: 2,
    });
  });

  test("nextTarget: today if still ahead, else the next allowed day", () => {
    const mon = new Date(2026, 0, 5, 4, 0); // Monday 04:00
    expect(nextTarget("06:30", undefined, mon)).toEqual(new Date(2026, 0, 5, 6, 30));
    expect(nextTarget("06:30", undefined, new Date(2026, 0, 5, 6, 30))).toEqual(new Date(2026, 0, 6, 6, 30));
    const sat = new Date(2026, 0, 10, 4, 0);
    expect(nextTarget("06:30", ["mon", "tue", "wed", "thu", "fri"], sat)).toEqual(new Date(2026, 0, 12, 6, 30));
    expect(nextTarget("sunrise", undefined, mon)).toBeNull(); // no location
  });
});
