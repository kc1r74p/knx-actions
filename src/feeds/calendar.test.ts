import { describe, expect, test } from "bun:test";
import { CalendarFeed, expand, parseIcs, wallToMs } from "./calendar";
import { HolidayFeed, localDay, parseNager, parseOpenHolidays } from "./holidays";
import { RuleEngine } from "../core/engine";
import { conditionFailure } from "../operators/conditions";
import { validate, type Config } from "../core/config";
import type { ActionContext } from "../core/actions";

const ics = (...events: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...events.flatMap((e) => ["BEGIN:VEVENT", ...e.trim().split("\n").map((l) => l.trim()).map((l) => (l.startsWith("|") ? ` ${l.slice(1)}` : l)), "END:VEVENT"]), "END:VCALENDAR"].join("\r\n");
const iso = (ms: number) => new Date(ms).toISOString();
const Y = Date.UTC(2026, 0, 1);
const Y2 = Date.UTC(2027, 0, 1);

describe("ics parser", () => {
  test("TZID, UTC, folded lines, escapes, DURATION", () => {
    const ev = parseIcs(ics(
      `UID:a
       SUMMARY:Dentist\\, Dr. Who
       DTSTART;TZID=Europe/Berlin:20260715T100000
       DTEND;TZID=Europe/Berlin:20260715T110000`,
      `UID:b
       SUMMARY:Long sum
       |mary
       DTSTART:20260105T080000Z
       DURATION:PT30M`,
    ));
    const occ = expand(ev, Y, Y2);
    expect(occ.map((o) => [o.summary, iso(o.start), iso(o.end)])).toEqual([
      ["Long summary", "2026-01-05T08:00:00.000Z", "2026-01-05T08:30:00.000Z"],
      ["Dentist, Dr. Who", "2026-07-15T08:00:00.000Z", "2026-07-15T09:00:00.000Z"], // CEST = UTC+2
    ]);
  });

  test("wallToMs across the DST change", () => {
    expect(iso(wallToMs({ y: 2026, mo: 3, d: 29, h: 3, mi: 30, s: 0 }, "Europe/Berlin"))).toBe("2026-03-29T01:30:00.000Z");
    expect(iso(wallToMs({ y: 2026, mo: 1, d: 1, h: 0, mi: 0, s: 0 }, "America/New_York"))).toBe("2026-01-01T05:00:00.000Z");
  });

  test("weekly BYDAY with INTERVAL and COUNT, EXDATE, moved occurrence", () => {
    const ev = parseIcs(ics(
      `UID:bins
       SUMMARY:Paper bin
       DTSTART;TZID=Europe/Berlin:20260106T070000
       DTEND;TZID=Europe/Berlin:20260106T080000
       RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU;COUNT=4
       EXDATE;TZID=Europe/Berlin:20260120T070000`,
      `UID:bins
       RECURRENCE-ID;TZID=Europe/Berlin:20260203T070000
       SUMMARY:Paper bin (moved)
       DTSTART;TZID=Europe/Berlin:20260204T070000
       DTEND;TZID=Europe/Berlin:20260204T080000`,
    ));
    expect(expand(ev, Y, Y2).map((o) => `${o.summary} ${iso(o.start).slice(0, 10)}`)).toEqual([
      "Paper bin 2026-01-06",
      "Paper bin 2026-02-17", // 01-20 excluded, 02-03 moved to 02-04; COUNT 4 includes both
      "Paper bin (moved) 2026-02-04",
    ].sort((a, b) => a.slice(-10).localeCompare(b.slice(-10))));
  });

  test("monthly last Friday, yearly, UNTIL, daily", () => {
    const ev = parseIcs(ics(
      `UID:m
       SUMMARY:Meetup
       DTSTART:20260130T180000Z
       RRULE:FREQ=MONTHLY;BYDAY=-1FR;UNTIL=20260430T000000Z`,
      `UID:y
       SUMMARY:Birthday
       DTSTART;VALUE=DATE:20200229
       RRULE:FREQ=YEARLY`,
      `UID:d
       SUMMARY:Pill
       DTSTART:20261230T090000Z
       RRULE:FREQ=DAILY;COUNT=5`,
    ));
    const days = expand(ev, Y, Y2).map((o) => `${o.summary} ${o.allDay ? localDay(new Date(o.start)) : iso(o.start).slice(0, 10)}`);
    expect(days.filter((d) => d.startsWith("Meetup"))).toEqual(["Meetup 2026-01-30", "Meetup 2026-02-27", "Meetup 2026-03-27", "Meetup 2026-04-24"]);
    expect(days.filter((d) => d.startsWith("Birthday"))).toEqual([]); // no 29 Feb in 2026
    expect(days.filter((d) => d.startsWith("Pill"))).toEqual(["Pill 2026-12-30", "Pill 2026-12-31"]); // 2027-01-01 09:00 is past the window
  });

  test("all-day events span whole local days; cancelled ones are left out", () => {
    const ev = parseIcs(ics(
      `UID:v
       SUMMARY:Vacation
       DTSTART;VALUE=DATE:20260803
       DTEND;VALUE=DATE:20260815`,
      `UID:c
       SUMMARY:Call
       STATUS:CANCELLED
       DTSTART:20260803T100000Z`,
    ));
    const [v, ...rest] = expand(ev, Y, Y2);
    expect(rest).toEqual([]);
    expect([localDay(new Date(v!.start)), new Date(v!.start).getHours(), localDay(new Date(v!.end))]).toEqual(["2026-08-03", 0, "2026-08-15"]);
  });
});

describe("calendar trigger and conditions", () => {
  test("fires at start + offset; if.calendar while an event is on", async () => {
    const feed = new CalendarFeed({ bins: { url: "https://x/b.ics" } }, {
      fetch: async () => ics(`UID:p
        SUMMARY:Paper bin
        DTSTART:20260106T060000Z
        DTEND:20260106T070000Z`),
    });
    await feed.refresh("bins", Date.UTC(2026, 0, 1));
    const out: unknown[] = [];
    const ctx: ActionContext = {
      defaultInterface: "h", write: async (_i, _g, v) => void out.push(v), read: async () => {}, waitFor: async () => null, publish: async () => {},
      calendar: (n) => feed.occurrences.get(n),
    };
    const e = new RuleEngine([{ name: "eve", when: { type: "calendar", calendar: "bins", match: "paper", offset: "-12h" }, then: [{ action: "write", ga: "0/0/1", value: "{{summary}} {{start}}", dpt: "16.001" }] }], ctx);
    await e.onTick(new Date(Date.UTC(2026, 0, 5, 17, 59)));
    await e.onTick(new Date(Date.UTC(2026, 0, 5, 18, 0)));
    await e.onTick(new Date(Date.UTC(2026, 0, 5, 18, 1)));
    expect(out).toEqual(["Paper bin 2026-01-06T06:00:00.000Z"]);
    const feeds = { calendar: (n: string) => feed.occurrences.get(n) };
    expect(conditionFailure({ calendar: { calendar: "bins" } }, new Date(Date.UTC(2026, 0, 6, 6, 30)), undefined, undefined, undefined, undefined, feeds)).toBeNull();
    expect(conditionFailure({ calendar: { calendar: "bins", match: "glass" } }, new Date(Date.UTC(2026, 0, 6, 6, 30)), undefined, undefined, undefined, undefined, feeds)).toBe('no "glass" event in bins now');
    expect(conditionFailure({ calendar: { calendar: "x" } }, new Date(), undefined, undefined, undefined, undefined, feeds)).toBe("calendar x unknown");
  });
});

describe("holidays", () => {
  const nager = [
    { date: "2026-01-01", localName: "Neujahr", global: true, counties: null },
    { date: "2026-01-06", localName: "Heilige Drei Könige", global: false, counties: ["DE-BW", "DE-BY", "DE-ST"] },
    { date: "2026-10-31", localName: "Reformationstag", global: false, counties: ["DE-BB", "DE-SN"] },
  ];
  test("parseNager: regional holidays only for the region", () => {
    expect([...parseNager(nager, "DE-BY").keys()]).toEqual(["2026-01-01", "2026-01-06"]);
    expect([...parseNager(nager).keys()]).toEqual(["2026-01-01"]);
  });
  test("parseOpenHolidays and the feed; if.holiday / if.schoolHoliday", async () => {
    const school = [
      { startDate: "2026-08-03", endDate: "2026-09-14", name: [{ language: "DE", text: "Sommerferien" }, { language: "EN", text: "Summer holidays" }], nationwide: false, subdivisions: [{ code: "DE-BY" }] },
      { startDate: "2026-07-01", endDate: "2026-07-31", name: [{ language: "EN", text: "Other state" }], nationwide: false, subdivisions: [{ code: "DE-NW" }] },
    ];
    expect(parseOpenHolidays(school, "DE-BY").map((s) => s.name)).toEqual(["Summer holidays"]);
    const urls: string[] = [];
    const feed = new HolidayFeed({ country: "de", region: "DE-BY", school: true }, { fetch: async (u) => (urls.push(u), u.includes("nager") ? nager : school) });
    await feed.refresh(new Date(2026, 5, 1));
    expect(urls.map((u) => new URL(u).host)).toEqual(["date.nager.at", "date.nager.at", "openholidaysapi.org"]);
    const feeds = { publicHoliday: (d: string) => feed.publicHoliday(d), schoolHoliday: (d: string) => feed.schoolHoliday(d) };
    const at = (d: string) => new Date(`${d}T12:00:00`);
    expect(conditionFailure({ holiday: true }, at("2026-01-06"), undefined, undefined, undefined, undefined, feeds)).toBeNull();
    expect(conditionFailure({ holiday: false }, at("2026-01-06"), undefined, undefined, undefined, undefined, feeds)).toBe("today is a holiday (Heilige Drei Könige)");
    expect(conditionFailure({ schoolHoliday: true }, at("2026-08-10"), undefined, undefined, undefined, undefined, feeds)).toBeNull();
    expect(conditionFailure({ schoolHoliday: true }, at("2026-07-10"), undefined, undefined, undefined, undefined, feeds)).toBe("today is no school holiday");
    expect(conditionFailure({ holiday: true }, at("2026-07-10"))).toBe("holidays unknown");
  });
});

describe("validation", () => {
  const cfg = (extra: object, rule: object = {}) => ({ knxInterfaces: [], rules: [{ name: "r", when: { type: "schedule", at: "07:00" }, then: [], ...rule }], ...extra }) as unknown as Config;
  test("calendars, holidays, trigger and conditions", () => {
    const cals = { calendars: { bins: { url: "webcal://example.com/bins.ics" } } };
    expect(() => validate(cfg(cals, { when: { type: "calendar", calendar: "bins", offset: "-12h" } }))).not.toThrow();
    expect(() => validate(cfg(cals, { when: { type: "calendar", calendar: "nope" } }))).toThrow(/unknown calendar "nope"/);
    expect(() => validate(cfg(cals, { when: { type: "calendar", calendar: "bins", offset: "12h" } }))).toThrow(/offset must look like/);
    expect(() => validate(cfg({ calendars: { bins: { url: "ftp://x" } } }))).toThrow(/https:\/\/ or webcal/);
    expect(() => validate(cfg({ holidays: { country: "DE", region: "DE-BY", school: true } }, { if: { holiday: false, schoolHoliday: false } }))).not.toThrow();
    expect(() => validate(cfg({ holidays: { country: "DE" } }, { if: { schoolHoliday: true } }))).toThrow(/needs holidays.school: true/);
    expect(() => validate(cfg({}, { if: { holiday: true } }))).toThrow(/needs the top-level "holidays"/);
    expect(() => validate(cfg({ holidays: { country: "Germany" } }))).toThrow(/two-letter/);
  });
});
