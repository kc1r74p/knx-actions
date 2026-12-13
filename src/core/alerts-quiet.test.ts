import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { Alerts } from "./alerts";
import { validate, type Config, type NotifyConfig } from "./config";
import { metrics } from "./metrics";

// A fake ntfy server; never the real service.
const got: { topic: string; title?: string; message: string; priority?: number }[] = [];
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    got.push((await req.json()) as (typeof got)[number]);
    return Response.json({ ok: true });
  },
});
afterAll(() => server.stop(true));
const base = `http://localhost:${server.port}`;

const cfg = (quiet: object | undefined = { from: "22:30", to: "07:00" }): NotifyConfig => ({
  ackUrl: "https://knx.example.org",
  targets: {
    phone: { ntfy: { url: base, topic: "me" }, ...(quiet && { quiet }) },
    partner: { ntfy: { url: base, topic: "partner" } }, // no quiet hours
  } as NotifyConfig["targets"],
});

const NIGHT = () => new Date(2026, 10, 1, 23, 0);
const DAY = () => new Date(2026, 10, 1, 12, 0);
const JUST_BEFORE_MORNING = () => new Date(2026, 10, 1, 6, 59, 59, 100); // the window ends within a second

let live: Alerts | undefined;
afterEach(() => live?.stop());
const alerts = (now: () => Date) => (live = new Alerts({ ctx: () => ({}) as never, event: () => {}, now, pollMs: 1000 }));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("quiet hours", () => {
  test("a message in quiet hours waits; one outside them goes out at once", async () => {
    got.length = 0;
    const a = alerts(NIGHT);
    await a.send(cfg(), { to: ["phone"], message: "washer done" });
    expect(got).toEqual([]);
    expect(a.waiting()).toEqual({ phone: 1 });
    const day = alerts(DAY);
    await day.send(cfg(), { to: ["phone"], message: "washer done" });
    expect(got.map((g) => g.message)).toEqual(["washer done"]);
  });

  test("a target without quiet hours is not held, also in the same message", async () => {
    got.length = 0;
    const a = alerts(NIGHT);
    await a.send(cfg(), { to: ["phone", "partner"], message: "front door" });
    expect(got.map((g) => g.topic)).toEqual(["partner"]);
    expect(a.waiting()).toEqual({ phone: 1 });
  });

  test("high and urgent go through, `allow` moves the line, an alert with an ack always does", async () => {
    got.length = 0;
    const a = alerts(NIGHT);
    await a.send(cfg(), { to: ["phone"], message: "low", priority: "low" });
    await a.send(cfg(), { to: ["phone"], message: "normal", priority: "normal" });
    await a.send(cfg(), { to: ["phone"], message: "high", priority: "high" });
    await a.send(cfg(), { to: ["phone"], message: "urgent", priority: "urgent" });
    expect(got.map((g) => g.message)).toEqual(["high", "urgent"]);
    expect(a.waiting()).toEqual({ phone: 2 });
    got.length = 0;
    await a.send(cfg({ from: "22:30", to: "07:00", allow: "urgent" }), { to: ["phone"], message: "high 2", priority: "high" });
    expect(got).toEqual([]); // held: only urgent passes now
    await a.alert(cfg(), { to: ["phone"], message: "water leak" }, { within: "5m" }, "Leak");
    expect(got.map((g) => g.message)).toEqual(["water leak"]); // an alert is never held
  });

  test("drop: the message is thrown away", async () => {
    got.length = 0;
    const before = metrics.notifications.get({ target: "phone", provider: "ntfy", result: "dropped" });
    const a = alerts(NIGHT);
    await a.send(cfg({ from: "22:30", to: "07:00", drop: true }), { to: ["phone"], message: "washer done" });
    expect(got).toEqual([]);
    expect(a.waiting()).toEqual({});
    expect(metrics.notifications.get({ target: "phone", provider: "ntfy", result: "dropped" })).toBe(before + 1);
  });

  test("when the window ends the held messages arrive as one digest (one message as it was)", async () => {
    got.length = 0;
    const a = alerts(JUST_BEFORE_MORNING);
    await a.send(cfg(), { to: ["phone"], title: "Washer", message: "done" });
    await a.send(cfg(), { to: ["phone"], message: "rain at the roof window" });
    expect(got).toEqual([]);
    await wait(1300);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ topic: "me", title: "2 messages during quiet hours", priority: 2 }); // low
    expect(got[0]!.message).toBe("06:59 Washer: done\n06:59 rain at the roof window");
    expect(a.waiting()).toEqual({});

    got.length = 0;
    await a.send(cfg(), { to: ["phone"], title: "Washer", message: "done again" });
    await wait(1300);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ topic: "me", title: "Washer", message: "done again" });
  });

  test("stopping drops what waits", async () => {
    got.length = 0;
    const a = alerts(JUST_BEFORE_MORNING);
    await a.send(cfg(), { to: ["phone"], message: "x" });
    a.stop();
    await wait(1300);
    expect(got).toEqual([]);
  });

  test("at most 50 wait per target", async () => {
    const a = alerts(NIGHT);
    for (let i = 0; i < 60; i++) await a.send(cfg(), { to: ["phone"], message: `m${i}` });
    expect(a.waiting()).toEqual({ phone: 50 });
  });
});

describe("quiet config", () => {
  const c = (quiet: unknown, location?: object) =>
    ({ knxInterfaces: [], ...(location && { location }), notify: { targets: { phone: { ntfy: { topic: "x_1" }, quiet } } }, rules: [] }) as unknown as Config;
  const errs = (x: Config) => {
    try {
      validate(x);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  test("good ones, with times and with sun times", () => {
    expect(errs(c({ from: "22:30", to: "07:00" }))).toBe("");
    expect(errs(c({ from: "22:30", to: "07:00", allow: "urgent", drop: true }))).toBe("");
    expect(errs(c({ from: "sunset", to: "sunrise+30m" }, { latitude: 52, longitude: 13 }))).toBe("");
  });
  test("mistakes", () => {
    expect(errs(c("night"))).toMatch(/quiet: must be a mapping/);
    expect(errs(c({ from: "22:30" }))).toMatch(/needs "to"/);
    expect(errs(c({ from: "late", to: "07:00" }))).toMatch(/from: "late" is not a time/);
    expect(errs(c({ from: "22:30", to: "22:30" }))).toMatch(/from and to must differ/);
    expect(errs(c({ from: "sunset", to: "07:00" }))).toMatch(/needs "location"/);
    expect(errs(c({ from: "22:30", to: "07:00", allow: "loud" }))).toMatch(/allow must be one of: low, normal, high, urgent/);
    expect(errs(c({ from: "22:30", to: "07:00", drop: "yes" }))).toMatch(/drop must be true or false/);
    expect(errs(c({ from: "22:30", to: "07:00", extra: 1 }))).toMatch(/unknown field/);
  });
});
