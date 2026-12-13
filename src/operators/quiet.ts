// Quiet hours of a notify target: is it quiet now, when does it end, does a message still go through, and what is the digest of
// what was held. Pure: core/alerts.ts holds and sends.

import { resolveTime, type Location } from "./sun";

/** A window like if.between: times, or sun times with an offset, wrapping midnight. */
export interface QuietWindow {
  from: string;
  to: string;
}

export type Priority = "low" | "normal" | "high" | "urgent";
const RANK: Record<Priority, number> = { low: 0, normal: 1, high: 2, urgent: 3 };

/** Is `now` inside the window? A sun time that doesn't happen that day (polar day or night) means: not quiet. */
export function inQuiet(q: QuietWindow, now: Date, loc?: Location): boolean {
  const from = resolveTime(q.from, now, loc);
  const to = resolveTime(q.to, now, loc);
  if (from === null || to === null) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  return from <= to ? cur >= from && cur < to : cur >= from || cur < to;
}

const at = (day: Date, minutes: number) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(minutes / 60), minutes % 60, 0, 0);

/** Milliseconds from `now` until the window ends: the next time the clock reaches `to` (at least a second; an hour when `to` can't be resolved). */
export function msUntilQuietEnds(q: QuietWindow, now: Date, loc?: Location): number {
  const today = resolveTime(q.to, now, loc);
  if (today === null) return 3_600_000;
  let end = at(now, today);
  if (end.getTime() <= now.getTime()) {
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 12);
    end = at(tomorrow, resolveTime(q.to, tomorrow, loc) ?? today);
  }
  return Math.max(1000, end.getTime() - now.getTime());
}

/** Does a message of this priority go through quiet hours? From `allow` up (default high); no priority counts as normal. */
export const passesQuiet = (priority: Priority | undefined, allow: Priority = "high") => RANK[priority ?? "normal"] >= RANK[allow];

export interface Held {
  at: number; // epoch ms when it was held
  title?: string;
  message: string;
}

const hhmm = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** One message for what was held: a single message as it was, several as one list with the time of each (sent quietly). */
export function digest(held: Held[]): { title?: string; message: string; priority?: Priority } {
  if (held.length === 1) return { ...(held[0]!.title && { title: held[0]!.title }), message: held[0]!.message };
  return {
    title: `${held.length} messages during quiet hours`,
    message: held.map((h) => `${hhmm(h.at)} ${h.title ? `${h.title}: ` : ""}${h.message}`).join("\n"),
    priority: "low",
  };
}
