// The `if` block of a rule (and of an escalate `while`).
import { checkTimeSpec } from "../operators/sun";
import { parseMonthDay,parseMonths,SEASONS } from "../operators/dates";
import { AGGREGATE_FNS,type AggregateSpec } from "../operators/aggregate";
import { HISTORY_STATS,historyKey } from "../operators/history";
import { APPLIANCE_STATES,type Conditions,OCPP_STATUSES,parseDuration,CLIMATE_FIELDS } from "./config-types";
import { GROUP_ADDR,checkDerivedDef,checkMatch,checkValueList,checkSun,checkWarningFilter,isMapping,isMap } from "./config-validate-util";
import type { ValidationContext } from "./config-validate-context";

export function conditionChecker(v: ValidationContext) {
  const { cfg, errs, knx, needsKnx, ruleNames, names, people, derivedNames, calendarNames, upsNames, gaugeNames, stockNames, chargerNames, historyKeys, applianceNames, monitorNames, vars, checkVarValue, checkHistorySource, checkAnomaly } = v;
  /** Aggregate spec (trigger or if.aggregate entry). */
  const checkAggregate = (a: AggregateSpec, at: string, condition: boolean) => {
    if (!knx) errs.push(`${at}: ${needsKnx("an aggregate")}`);
    if (!Array.isArray(a.gas) || a.gas.length < 2) errs.push(`${at}: aggregate needs "gas", a list of at least two group addresses`);
    else
      for (const ga of a.gas) {
        if (typeof ga !== "string" || !GROUP_ADDR.test(ga)) errs.push(`${at}: "${ga}" is not a group address`);
        else if (!cfg.groupAddresses?.[ga]) errs.push(`${at}: ${ga} must be listed in groupAddresses (its DPT decodes the value)`);
      }
    if (a.interface && !names.has(a.interface)) errs.push(`${at}: unknown interface "${a.interface}"`);
    if (!AGGREGATE_FNS.includes(a.fn)) errs.push(`${at}: aggregate fn must be one of: ${AGGREGATE_FNS.join(", ")}`);
    if (a.match !== undefined && a.fn !== "count") errs.push(`${at}: match only works with fn: count`);
    checkMatch(a, at, (m) => errs.push(m));
    if (condition && a.value === undefined && a.above === undefined && a.below === undefined) errs.push(`${at}: if.aggregate needs value, above or below`);
  };
  const checkIf = (cond: Conditions | undefined, where: string): void => {
    if (cond === undefined) return;
    if (!cond || typeof cond !== "object" || Array.isArray(cond)) return void errs.push(`${where}: if must be a mapping of conditions`);
    const timeErr = (t: string) => checkTimeSpec(t, !!cfg.location);
    if (cond.any !== undefined) {
      if (!Array.isArray(cond.any) || cond.any.length < 2) errs.push(`${where}: if.any needs a list of at least two condition blocks, like [{ home: [anna] }, { days: [sat, sun] }]`);
      else cond.any.forEach((x, i) => checkIf(x, `${where} if.any[${i}]`));
    }
    if (cond.not !== undefined) checkIf(cond.not, `${where} if.not`);
    if (cond.derived !== undefined) {
      if (!cfg.derived) errs.push(`${where}: if.derived needs the top-level "derived" config`);
      else if (!Array.isArray(cond.derived) || !cond.derived.length) errs.push(`${where}: if.derived must be a list like [{ name: net_power, above: 500 }]`);
      else
        cond.derived.forEach((d, i) => {
          const at = `${where}: if.derived[${i}]`;
          if (!isMapping(d)) return void errs.push(`${at} must be a mapping`);
          if (!derivedNames.has(d.name)) errs.push(`${at}: unknown derived value "${String(d.name)}" (derived has: ${[...derivedNames].join(", ")})`);
          if (d.value === undefined && d.above === undefined && d.below === undefined) errs.push(`${at}: needs value, above or below`);
          checkMatch(d, at, (m) => errs.push(m));
        });
    }
    if (cond.compare !== undefined) {
      if (!Array.isArray(cond.compare) || !cond.compare.length) errs.push(`${where}: if.compare must be a list like [{ expr: "inside - outside", inputs: { inside: 2/1/1, outside: { weather: temperature } }, above: 1 }]`);
      else
        cond.compare.forEach((c, i) => {
          const at = `${where}: if.compare[${i}]`;
          checkDerivedDef(cfg, knx, at, c, [...derivedNames], undefined, (m) => errs.push(m), ["value", "above", "below"]);
          if (isMapping(c)) {
            if (c.value === undefined && c.above === undefined && c.below === undefined) errs.push(`${at}: needs value, above or below`);
            checkMatch(c, at, (m) => errs.push(m));
          }
        });
    }
    if (cond.climate !== undefined) {
      if (!Array.isArray(cond.climate) || !cond.climate.length) errs.push(`${where}: if.climate must be a list like [{ temperature: 2/1/1, humidity: 2/1/2, field: dewPoint, above: 14 }]`);
      else
        cond.climate.forEach((q, i) => {
          const at = `${where}: if.climate[${i}]`;
          if (!isMapping(q)) return void errs.push(`${at} must be a mapping`);
          if (!knx) errs.push(`${at}: ${needsKnx("a climate condition")}`);
          for (const k of ["temperature", "humidity", "surface"] as const) {
            const ga = q[k];
            if (ga === undefined) {
              if (k !== "surface") errs.push(`${at}: needs "${k}", a group address`);
              continue;
            }
            if (typeof ga !== "string" || !GROUP_ADDR.test(ga)) errs.push(`${at}: ${k} "${ga}" is not a group address`);
            else if (!cfg.groupAddresses?.[ga]) errs.push(`${at}: ${ga} must be listed in groupAddresses (its DPT decodes the value)`);
          }
          if (q.interface && !names.has(q.interface)) errs.push(`${at}: unknown interface "${q.interface}"`);
          const f = q.field ?? "dewPoint";
          if (!(CLIMATE_FIELDS as readonly string[]).includes(f)) errs.push(`${at}: field must be one of: ${CLIMATE_FIELDS.join(", ")}`);
          if (f === "moldRisk" && q.surface === undefined) errs.push(`${at}: moldRisk needs "surface", the group address of the coldest wall's temperature`);
          if (f !== "moldRisk" && q.surface !== undefined) errs.push(`${at}: surface only works with field: moldRisk`);
          if (f === "airing" && !cfg.weather) errs.push(`${at}: airing needs the top-level "weather" config (the outdoor air)`);
          if (q.value === undefined && q.above === undefined && q.below === undefined) errs.push(`${at}: needs value, above or below`);
          checkMatch(q, at, (m) => errs.push(m));
        });
    }
    if (cond.aggregate !== undefined) {
      if (!Array.isArray(cond.aggregate) || !cond.aggregate.length) errs.push(`${where}: if.aggregate must be a list like [{ gas: [2/1/1, 2/1/2], fn: min, below: 18 }]`);
      else cond.aggregate.forEach((a, i) => checkAggregate(a ?? ({} as AggregateSpec), `${where}: if.aggregate[${i}]`, true));
    }
    if (cond.fired !== undefined) {
      const f = cond.fired;
      if (!f || typeof f !== "object" || !ruleNames.has(f.rule)) errs.push(`${where}: if.fired needs "rule", the name of a rule, like { rule: Doorbell, within: 10m }`);
      if (!f || !((parseDuration(f.within) ?? 0) > 0)) errs.push(`${where}: if.fired needs "within", a duration like "2h"`);
    }
    if (cond.seen !== undefined) {
      if (!Array.isArray(cond.seen) || !cond.seen.length) errs.push(`${where}: if.seen must be a list like [{ ga: 8/1/1, value: true, within: 10m }]`);
      else
        cond.seen.forEach((s, i) => {
          const at = `${where}: if.seen[${i}]`;
          if (!s || (s.ga === undefined) === (s.topic === undefined)) return errs.push(`${at}: give ga or topic (one of them)`);
          if (s.ga !== undefined) {
            if (!knx) errs.push(`${at}: ${needsKnx("a ga")}`);
            if (typeof s.ga !== "string" || !GROUP_ADDR.test(s.ga)) errs.push(`${at}: ga must be a group address like 8/1/1`);
            else if (s.value !== undefined && !cfg.groupAddresses?.[s.ga]) errs.push(`${at}: ${s.ga} must be listed in groupAddresses to compare its value`);
            if (s.interface && !names.has(s.interface)) errs.push(`${at}: unknown interface "${s.interface}"`);
            if (s.path !== undefined) errs.push(`${at}: path is for topic entries`);
          } else {
            if (!cfg.mqtt) errs.push(`${at}: topic entries need the top-level "mqtt" config`);
            if (s.path !== undefined && !(typeof s.path === "string" && /^[\w-]+(\.[\w-]+)*$/.test(s.path))) errs.push(`${at}: path must be a field or dotted path like "occupancy"`);
          }
          if (!((parseDuration(s.within) ?? 0) > 0)) errs.push(`${at}: needs "within", a duration like "10m"`);
        });
    }
    if (cond.months !== undefined) {
      if (!Array.isArray(cond.months) || !cond.months.length) errs.push(`${where}: if.months must be a list like [dec, jan] or [nov..mar]`);
      else for (const m of cond.months) if (!parseMonths(m)) errs.push(`${where}: if.months: "${m}" is not a month (jan..dec) or a range like nov..mar`);
    }
    if (cond.date !== undefined && !(Array.isArray(cond.date) && cond.date.length === 2 && cond.date.every((d) => parseMonthDay(d) !== null)))
      errs.push(`${where}: if.date must be two month-days, like ["12-01", "01-06"] (quote them)`);
    if (cond.seasons !== undefined && !(Array.isArray(cond.seasons) && cond.seasons.length && cond.seasons.every((s) => SEASONS.includes(s))))
      errs.push(`${where}: if.seasons must be a list of ${SEASONS.join(", ")}`);
    if (cond.ocpp !== undefined) {
      if (!cfg.ocpp) errs.push(`${where}: if.ocpp needs the top-level "ocpp" config`);
      else if (!isMap(cond.ocpp) || !Object.keys(cond.ocpp).length) errs.push(`${where}: if.ocpp must be a mapping like { garage: Charging }`);
      else
        for (const [name, st] of Object.entries(cond.ocpp)) {
          if (!chargerNames.has(name)) errs.push(`${where}: if.ocpp: unknown charger "${name}" (not in ocpp.chargers)`);
          const list = Array.isArray(st) ? st : [st];
          if (!list.length || !list.every((x) => (OCPP_STATUSES as readonly unknown[]).includes(x))) errs.push(`${where}: if.ocpp ${name} must be one of ${OCPP_STATUSES.join(", ")} or a list of them`);
        }
    }
    if (cond.appliance !== undefined) {
      if (!cfg.appliances) errs.push(`${where}: if.appliance needs the top-level "appliances" config`);
      else if (!isMap(cond.appliance) || !Object.keys(cond.appliance).length) errs.push(`${where}: if.appliance must be a mapping like { washer: running }`);
      else
        for (const [name, st] of Object.entries(cond.appliance)) {
          if (!applianceNames.has(name)) errs.push(`${where}: if.appliance: unknown appliance "${name}" (not in appliances)`);
          const list = Array.isArray(st) ? st : [st];
          if (!list.length || !list.every((x) => (APPLIANCE_STATES as readonly unknown[]).includes(x))) errs.push(`${where}: if.appliance ${name} must be ${APPLIANCE_STATES.join(", ")} or a list of them`);
        }
    }
    if (cond.limited !== undefined) {
      if (typeof cond.limited !== "boolean") errs.push(`${where}: if.limited must be true or false`);
      if (!cfg.powerLimit) errs.push(`${where}: if.limited needs the top-level "powerLimit" config`);
    }
    if (cond.variable !== undefined) {
      if (!cfg.variables) errs.push(`${where}: if.variable needs the top-level "variables" config`);
      else if (!cond.variable || typeof cond.variable !== "object" || Array.isArray(cond.variable)) errs.push(`${where}: if.variable must be a mapping like { mode: away }`);
      else
        for (const [name, v] of Object.entries(cond.variable)) {
          if (!(name in vars)) errs.push(`${where}: if.variable: unknown variable "${name}" (not in variables)`);
          else if (v && typeof v === "object") {
            if (v.above === undefined && v.below === undefined) errs.push(`${where}: if.variable ${name} needs a value or { above, below }`);
            else checkMatch(v, `if.variable ${name}`, (m) => errs.push(`${where}: ${m}`));
          } else checkVarValue(name, v, `${where}: if.variable`);
        }
    }
    if (cond.anomaly !== undefined) {
      if (!Array.isArray(cond.anomaly) || !cond.anomaly.length) errs.push(`${where}: if.anomaly must be a list like [{ ga: 4/1/1, sigma: 3 }]`);
      else
        cond.anomaly.forEach((a, i) => {
          if (!a || typeof a !== "object") return errs.push(`${where}: if.anomaly[${i}] must be a mapping like { ga: 4/1/1, sigma: 3 }`);
          checkAnomaly(a, `${where}: if.anomaly[${i}]`);
        });
    }
    if (cond.history !== undefined) {
      if (!cfg.history) errs.push(`${where}: if.history needs the top-level "history" config`);
      if (!Array.isArray(cond.history)) errs.push(`${where}: if.history must be a list like [{ ga: 1/2/3, window: 24h, stat: avg, above: 21 }]`);
      else
        cond.history.forEach((c, i) => {
          const at = `${where}: if.history[${i}]`;
          if (!c || typeof c !== "object") return errs.push(`${at} must be a mapping like { ga: 1/2/3, window: 24h, stat: avg, above: 21 }`);
          const before = errs.length;
          checkHistorySource(c, (m) => errs.push(`${at}: ${m}`));
          const key = historyKey(c, cfg.groupAddresses);
          if (errs.length === before && key && cfg.history && !historyKeys.has(key)) errs.push(`${at}: ${key} is not recorded (add it to history.record)`);
          for (const k of ["window", "ago"] as const)
            if (c[k] !== undefined && !(typeof c[k] === "string" && (parseDuration(c[k]) ?? 0) >= 1000)) errs.push(`${at}: ${k} must be a duration like "24h"`);
          if (c.stat !== undefined && !(HISTORY_STATS as readonly string[]).includes(c.stat)) errs.push(`${at}: stat must be one of: ${HISTORY_STATS.join(", ")}`);
          if (c.stat !== undefined && c.window === undefined) errs.push(`${at}: stat needs a window, like window: 24h`);
          if (c.change !== undefined && typeof c.change !== "boolean") errs.push(`${at}: change must be true or false`);
          if (c.change && c.ago === undefined) errs.push(`${at}: change needs ago (compare with that long ago), like ago: 24h`);
          if (c.above === undefined && c.below === undefined) errs.push(`${at}: needs above or below`);
          checkMatch(c, "if.history", (m) => errs.push(`${at}: ${m}`));
        });
    }
    if (cond.state?.length && !knx) errs.push(`${where}: ${needsKnx("if.state")}`);
    if (cond.sun !== undefined) {
      if (!cfg.location) errs.push(`${where}: if.sun needs location: { latitude, longitude }`);
      checkSun(cond.sun, (m) => errs.push(`${where}: if.${m}`));
    }
    if (cond.renewable !== undefined) {
      const c = cond.renewable;
      if (!cfg.renewables) errs.push(`${where}: if.renewable needs the top-level "renewables" config`);
      if (!c || (c.below === undefined && c.above === undefined)) errs.push(`${where}: if.renewable needs below or above, like { above: 60 }`);
      else checkMatch(c, "if.renewable", (m) => errs.push(`${where}: ${m}`));
    }
    if (cond.warning !== undefined) {
      if (!cfg.warnings) errs.push(`${where}: if.warning needs the top-level "warnings" config`);
      if (!cond.warning || typeof cond.warning !== "object") errs.push(`${where}: if.warning must be a mapping like { severity: severe }`);
      else checkWarningFilter(cond.warning, cfg, (m) => errs.push(`${where}: if.${m}`));
    }
    if (cond.space !== undefined) checkValueList(cond.space, "space", cfg, where, errs);
    if (cond.water !== undefined) {
      if (!cfg.water) errs.push(`${where}: if.water needs the top-level "water" config`);
      if (!Array.isArray(cond.water)) errs.push(`${where}: if.water must be a list like [{ gauge: rhine, above: 700 }]`);
      else
        for (const c of cond.water) {
          if (!c || !gaugeNames.has(c.gauge)) errs.push(`${where}: if.water: unknown gauge "${c?.gauge}"`);
          else if (c.value === undefined && c.above === undefined && c.below === undefined) errs.push(`${where}: if.water ${c.gauge} needs value, above or below`);
          if (c) checkMatch(c, `if.water ${c.gauge}`, (m) => errs.push(`${where}: ${m}`));
        }
    }
    if (cond.stock !== undefined) {
      if (!cfg.stocks) errs.push(`${where}: if.stock needs the top-level "stocks" config`);
      if (!Array.isArray(cond.stock)) errs.push(`${where}: if.stock must be a list like [{ symbol: dax, field: change, below: -2 }]`);
      else
        for (const c of cond.stock) {
          if (!c || !stockNames.has(c.symbol)) errs.push(`${where}: if.stock: unknown symbol "${c?.symbol}"`);
          else if (c.value === undefined && c.above === undefined && c.below === undefined) errs.push(`${where}: if.stock ${c.symbol} needs value, above or below`);
          if (c?.field !== undefined && c.field !== "price" && c.field !== "change") errs.push(`${where}: if.stock field must be price or change`);
          if (c) checkMatch(c, `if.stock ${c.symbol}`, (m) => errs.push(`${where}: ${m}`));
        }
    }
    if (cond.ups !== undefined) {
      if (!cfg.ups) errs.push(`${where}: if.ups needs the top-level "ups" config`);
      if (!Array.isArray(cond.ups)) errs.push(`${where}: if.ups must be a list like [{ ups: main, field: onBattery, value: true }]`);
      else
        for (const c of cond.ups) {
          if (!c || !upsNames.has(c.ups)) errs.push(`${where}: if.ups: unknown ups "${c?.ups}" (not in ups)`);
          if (!c || !(typeof c.field === "string" && c.field)) errs.push(`${where}: if.ups needs "field"`);
          else if (c.value === undefined && c.above === undefined && c.below === undefined) errs.push(`${where}: if.ups ${c.field} needs value, above or below`);
          if (c) checkMatch(c, `if.ups ${c.field}`, (m) => errs.push(`${where}: ${m}`));
        }
    }
    if (cond.calendar !== undefined) {
      const c = cond.calendar;
      if (!cfg.calendars) errs.push(`${where}: if.calendar needs the top-level "calendars" config`);
      else if (!c || !calendarNames.has(c.calendar)) errs.push(`${where}: if.calendar needs a calendar from calendars, like { calendar: family, match: vacation }`);
    }
    for (const k of ["holiday", "schoolHoliday"] as const) {
      if (cond[k] === undefined) continue;
      if (typeof cond[k] !== "boolean") errs.push(`${where}: if.${k} must be true or false`);
      if (!cfg.holidays) errs.push(`${where}: if.${k} needs the top-level "holidays" config`);
      else if (k === "schoolHoliday" && !cfg.holidays.school) errs.push(`${where}: if.schoolHoliday needs holidays.school: true`);
    }
    if (cond.moon !== undefined) {
      const m = cond.moon;
      if (!m || typeof m !== "object" || (m.illumination === undefined && m.waxing === undefined)) errs.push(`${where}: if.moon needs illumination and/or waxing, like { illumination: { above: 90 } }`);
      else {
        if (m.waxing !== undefined && typeof m.waxing !== "boolean") errs.push(`${where}: if.moon waxing must be true or false`);
        const il = m.illumination;
        if (il !== undefined && (!il || typeof il !== "object" || (il.above === undefined && il.below === undefined))) errs.push(`${where}: if.moon illumination needs above and/or below (%)`);
        else if (il) for (const k of ["above", "below"] as const) if (il[k] !== undefined && !(typeof il[k] === "number" && il[k]! >= 0 && il[k]! <= 100)) errs.push(`${where}: if.moon illumination.${k} must be 0-100 (%)`);
      }
    }
    for (const k of ["reachable", "unreachable"] as const) {
      const list = cond[k];
      if (list === undefined) continue;
      if (!cfg.monitors) errs.push(`${where}: if.${k} needs the top-level "monitors" config`);
      else if (!Array.isArray(list) || !list.length) errs.push(`${where}: if.${k} must be a list of monitors, like [internet]`);
      else for (const n of list) if (!monitorNames.has(n)) errs.push(`${where}: if.${k}: unknown monitor "${n}" (not in monitors)`);
    }
    if (cond.price !== undefined) {
      const c = cond.price;
      if (!cfg.prices) errs.push(`${where}: if.price needs the top-level "prices" config`);
      if (!c || (c.below === undefined && c.above === undefined && c.cheapest === undefined && c.expensive === undefined))
        errs.push(`${where}: if.price needs below, above, cheapest or expensive, like { below: 0.15 } or { cheapest: 30 }`);
      else {
        checkMatch(c, "if.price", (m) => errs.push(`${where}: ${m}`));
        for (const k of ["cheapest", "expensive"] as const)
          if (c[k] !== undefined && !(typeof c[k] === "number" && c[k]! > 0 && c[k]! <= 100)) errs.push(`${where}: if.price ${k} must be a share in % (above 0, up to 100), like 30`);
        if (c.cheapest !== undefined && c.expensive !== undefined) errs.push(`${where}: if.price takes cheapest or expensive, not both`);
        if (c.of !== undefined) {
          const d = parseDuration(c.of);
          if (c.cheapest === undefined && c.expensive === undefined) errs.push(`${where}: if.price "of" only works with cheapest/expensive`);
          if (!(d !== null && d >= 3_600_000 && d <= 48 * 3_600_000)) errs.push(`${where}: if.price of must be a duration from 1h to 48h, like "24h"`);
        }
      }
    }
    if (cond.tariff !== undefined) {
      const names = Array.isArray(cond.tariff) ? cond.tariff : [cond.tariff];
      if (!cfg.tariffs) errs.push(`${where}: if.tariff needs the top-level "tariffs" config`);
      else if (!names.length || !names.every((n) => typeof n === "string")) errs.push(`${where}: if.tariff must be a tariff name or a list of them`);
      else for (const n of names) if (!isMapping(cfg.tariffs) || !(n in cfg.tariffs)) errs.push(`${where}: if.tariff: unknown tariff "${n}" (tariffs has: ${Object.keys(cfg.tariffs).join(", ") || "none"})`);
    }
    if (cond.weather !== undefined) checkValueList(cond.weather, "weather", cfg, where, errs);
    if (cond.grid !== undefined) {
      if (!cfg.grid) errs.push(`${where}: if.grid needs the top-level "grid" config`);
      if (!["up", "unstable", "down"].includes(cond.grid)) errs.push(`${where}: if.grid must be up, unstable or down`);
    }
    if (cond.state !== undefined && !Array.isArray(cond.state)) errs.push(`${where}: if.state must be a list like [{ ga: 2/1/1, value: true }]`);
    else
      for (const c of cond.state ?? []) {
        if (!c || typeof c.ga !== "string" || !GROUP_ADDR.test(c.ga)) {
          errs.push(`${where}: if.state needs a group address in "ga"`);
          continue;
        }
        if (!cfg.groupAddresses?.[c.ga]) errs.push(`${where}: if.state ${c.ga} must be listed in groupAddresses (its DPT decodes the value)`);
        if (c.interface && !names.has(c.interface)) errs.push(`${where}: if.state ${c.ga}: unknown interface "${c.interface}"`);
        if (c.value === undefined && c.above === undefined && c.below === undefined)
          errs.push(`${where}: if.state ${c.ga} needs value, above or below`);
        checkMatch(c, `if.state ${c.ga}`, (m) => errs.push(`${where}: ${m}`));
      }
    for (const k of ["home", "away"] as const) {
      const list = cond[k];
      if (list === undefined) continue;
      if (!cfg.presence) errs.push(`${where}: if.${k} needs the top-level "presence" config`);
      else if (!Array.isArray(list) || !list.length) errs.push(`${where}: if.${k} must be a list of people, like [anna, ben]`);
      else for (const n of list) if (!people.has(n)) errs.push(`${where}: if.${k}: unknown person "${n}" (not in presence.people)`);
    }
    for (const k of ["zone", "distance"] as const) {
      const m = cond[k];
      if (m === undefined) continue;
      if (!cfg.presence?.owntracks) errs.push(`${where}: if.${k} needs presence.owntracks`);
      if (!m || typeof m !== "object" || Array.isArray(m) || !Object.keys(m).length) {
        errs.push(`${where}: if.${k} must map people to ${k === "zone" ? "a zone, like { anna: home }" : "a range in meters, like { anna: { below: 2000 } }"}`);
        continue;
      }
      for (const [n, v] of Object.entries(m)) {
        if (cfg.presence?.owntracks && !people.has(n)) errs.push(`${where}: if.${k}: unknown person "${n}" (not in presence.people)`);
        if (k === "zone") {
          const list = Array.isArray(v) ? v : [v];
          if (!list.length || !list.every((z) => typeof z === "string" && z.trim())) errs.push(`${where}: if.zone.${n} must be a zone name or a list of them`);
        } else if (!v || typeof v !== "object" || Array.isArray(v) || ((v as { above?: number }).above === undefined && (v as { below?: number }).below === undefined))
          errs.push(`${where}: if.distance.${n} needs above or below (meters)`);
        else checkMatch(v as { above?: number; below?: number }, `if.distance.${n}`, (msg) => errs.push(`${where}: ${msg}`));
      }
    }
    if (cond.between && !(Array.isArray(cond.between) && cond.between.length === 2))
      errs.push(`${where}: between needs exactly two times`);
    for (const t of cond.between ?? []) {
      const e = timeErr(t);
      if (e) errs.push(`${where}: between ${e}`);
    }
  };

  return { checkIf, checkAggregate };
}
