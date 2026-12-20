// Fixed tariff windows (top-level `tariffs`): peak / off-peak, a grid fee module with time slots. Pure.

import { resolveTime, type Location } from "./sun";
import { parseMonths } from "./dates";
import type { Day, TariffWindow } from "../core/config";

const DAYS: Day[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/**
 * Is one of the windows on at `now`? `between` wraps midnight; `days` is the day the window starts on (a night window
 * of friday runs until saturday morning). A window without `between` is the whole day.
 */
export function tariffActive(windows: TariffWindow | TariffWindow[], now: Date, loc?: Location): boolean {
  const list = Array.isArray(windows) ? windows : [windows];
  const cur = now.getHours() * 60 + now.getMinutes();
  return list.some((w) => {
    let startDay = now.getDay();
    if (w.between) {
      const from = resolveTime(w.between[0], now, loc);
      const to = resolveTime(w.between[1], now, loc);
      if (from === null || to === null) return false;
      if (from <= to) {
        if (!(cur >= from && cur < to)) return false;
      } else if (cur >= from) {
        // evening part
      } else if (cur < to) startDay = (startDay + 6) % 7; // morning part: it started yesterday
      else return false;
    }
    if (w.days && !w.days.includes(DAYS[startDay]!)) return false;
    if (w.months && !w.months.some((m) => parseMonths(m)?.includes(now.getMonth() + 1))) return false;
    return true;
  });
}
