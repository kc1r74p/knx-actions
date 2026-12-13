// if.any / if.not
import { describe, expect, test } from "bun:test";
import { conditionFailure, conditionsMet } from "./conditions";
import { validate, type Conditions, type Config } from "../core/config";
import { readOnConnectFor } from "../core/runtime";

const sat = new Date(2026, 0, 3, 12); // a Saturday, local time
const mon = new Date(2026, 0, 5, 12);
const home = (who: string[]) => (p: string) => who.includes(p);
const check = (c: Conditions, now: Date, people: string[] = []) => conditionFailure(c, now, undefined, undefined, home(people));

describe("any / not", () => {
  test("any: one block is enough; each block needs all of its conditions", () => {
    const c: Conditions = { any: [{ days: ["sat", "sun"] }, { home: ["anna"], between: ["10:00", "14:00"] }] };
    expect(check(c, sat)).toBeNull();
    expect(check(c, mon, ["anna"])).toBeNull();
    expect(check(c, mon)).toMatch(/^none of any: today is mon .* \| nobody home of anna$/);
  });

  test("not: the block as a whole must fail; nests with any", () => {
    expect(check({ not: { days: ["sat", "sun"] } }, mon)).toBeNull();
    expect(check({ not: { days: ["sat", "sun"] } }, sat)).toBe('not: days ["sat","sun"] holds');
    const c: Conditions = { days: ["mon"], not: { any: [{ home: ["anna"] }, { home: ["ben"] }] } }; // monday and nobody of them home
    expect(conditionsMet(c, mon, undefined, undefined, home([]))).toBe(true);
    expect(conditionsMet(c, mon, undefined, undefined, home(["ben"]))).toBe(false);
  });

  test("not with an unknown value doesn't hold", () => {
    const state = (s: { ga: string }) => (s.ga === "2/3/1" ? true : undefined);
    expect(conditionFailure({ not: { state: [{ ga: "2/3/9", value: true }] } }, mon, undefined, state)).toBe("not: state 2/3/9 unknown");
    expect(conditionFailure({ not: { state: [{ ga: "2/3/1", value: false }] } }, mon, undefined, state)).toBeNull();
  });

  test("validation reaches into nested blocks; if.state inside them is read on connect", () => {
    const cfg = (cond: unknown) =>
      ({
        knxInterfaces: [{ name: "house", host: "1.2.3.4" }],
        groupAddresses: { "2/3/1": { dpt: "1.019" } },
        presence: { people: { anna: ["aa:bb:cc:dd:ee:01"] } },
        rules: [{ name: "r", when: { type: "schedule", at: "07:00" }, if: cond, then: [] }],
      }) as unknown as Config;
    const ok = cfg({ any: [{ home: ["anna"] }, { not: { state: [{ ga: "2/3/1", value: true }] } }] });
    expect(() => validate(ok)).not.toThrow();
    expect(readOnConnectFor(ok)).toEqual({ house: ["2/3/1"] });
    expect(() => validate(cfg({ any: [{ home: ["bob"] }, { days: ["sat"] }] }))).toThrow(/rule "r" if.any\[0\]: if.home: unknown person "bob"/);
    expect(() => validate(cfg({ any: [{ home: ["anna"] }] }))).toThrow(/if.any needs a list of at least two/);
    expect(() => validate(cfg({ not: { state: [{ ga: "9/9/9", value: 1 }] } }))).toThrow(/if.not: if.state 9\/9\/9 must be listed in groupAddresses/);
  });
});
