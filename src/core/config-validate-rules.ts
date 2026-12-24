// The rules: their triggers, rule options, `if` and `then`.
import { checkTimeSpec,MOON_PHASES } from "../operators/sun";
import { obisOf,P1_FIELDS } from "../integrations/p1";
import { splitHostPort } from "../operators/netsend";
import { parseDistance } from "../feeds/aircraft";
import { patternError } from "../operators/match";
import { CALL_EVENTS,OCPP_EVENTS,OCPP_FIELDS,OCPP_STATUSES,ONVIF_DETECTS,isPollTrigger,isRate,isValueTrigger,parseDuration,parseOffset } from "./config-types";
import { GROUP_ADDR,checkMatch,checkModbusSource,checkRate,checkTracking,checkWeatherField,checkSun,checkWarningFilter,checkNumbers,isMapping } from "./config-validate-util";
import type { ValidationContext } from "./config-validate-context";
import { actionChecker } from "./config-validate-actions";
import { conditionChecker } from "./config-validate-conditions";

export function checkRules(v: ValidationContext): void {
  const { cfg, errs, knx, needsKnx, names, people, derivedNames, calendarNames, upsNames, gaugeNames, stockNames, onvifNames, hookNames, feedNames, watchNames, chargerNames, maintenanceNames, applianceNames, monitorNames, mailAccount, ackRules, vars, checkVarValue, checkAnomaly } = v;
  const { checkIf, checkAggregate } = conditionChecker(v);
  const checkAction = actionChecker(v, checkIf);
  for (const r of cfg.rules ?? []) {
    const where = `rule "${r.name}"`;
    if (!r.when || !Array.isArray(r.then)) errs.push(`${where}: needs "when" and "then"`);
    const timeErr = (t: string) => checkTimeSpec(t, !!cfg.location);
    if (r.when?.type === "schedule") {
      const { at, every } = r.when;
      if (at === undefined && every === undefined) errs.push(`${where}: schedule needs at (once a day: at: "07:00", at: sunset-30m) or every (every: 15m)`);
      else if (at !== undefined && every !== undefined) errs.push(`${where}: schedule takes at or every, not both`);
      else if (at !== undefined) {
        const e = timeErr(at);
        if (e) errs.push(`${where}: schedule.at ${e}`);
      } else {
        const ms = parseDuration(every!);
        if (ms === null || ms < 60_000 || ms % 60_000 !== 0 || ms > 86_400_000) errs.push(`${where}: schedule.every must be whole minutes from 1m to 24h, like "15m" or "2h"`);
      }
    }
    if (r.when?.type === "telegram" && !knx) errs.push(`${where}: ${needsKnx("telegram trigger")}`);
    if (r.when && isValueTrigger(r.when) && r.when.since !== undefined && !knx) errs.push(`${where}: ${needsKnx("since")}`);
    if (r.when?.type === "telegram" && r.when.interface && !names.has(r.when.interface))
      errs.push(`${where}: unknown interface "${r.when.interface}"`);
    if (r.when?.type === "telegram" && r.when.gas !== undefined) {
      if (r.when.ga !== undefined) errs.push(`${where}: give ga or gas, not both`);
      if (!Array.isArray(r.when.gas) || r.when.gas.length < 2 || !r.when.gas.every((g) => typeof g === "string" && GROUP_ADDR.test(g))) errs.push(`${where}: gas must be a list of at least two group addresses`);
    }
    if (r.when?.type === "mqtt") {
      if (!cfg.mqtt) errs.push(`${where}: mqtt trigger needs the top-level "mqtt" config`);
      if (!r.when.topic) errs.push(`${where}: mqtt trigger needs a topic`);
      if (r.when.path !== undefined && !(typeof r.when.path === "string" && /^[\w-]+(\.[\w-]+)*$/.test(r.when.path)))
        errs.push(`${where}: mqtt path must be a field name or dotted path like "action" or "state.temperature"`);
    }
    if (r.when?.type === "http") {
      const w = r.when;
      if (!/^https?:\/\//.test(w.url ?? "")) errs.push(`${where}: http trigger url must start with http:// or https://`);
      if (w.timeout !== undefined && !parseDuration(w.timeout)) errs.push(`${where}: http timeout must be a duration like "10s"`);
      if (w.path !== undefined && !(typeof w.path === "string" && /^[\w-]+(\.[\w-]+)*$/.test(w.path)))
        errs.push(`${where}: http path must be a field name or dotted path like "current.temperature_2m"`);
      checkMatch(w, "http", (m) => errs.push(`${where}: ${m}`));
    }
    if (r.when?.type === "modbus") {
      checkModbusSource(r.when, (m) => errs.push(`${where}: ${m}`));
      checkMatch(r.when, "modbus", (m) => errs.push(`${where}: ${m}`));
    }
    if (r.when?.type === "derived") {
      const w = r.when;
      if (!cfg.derived) errs.push(`${where}: derived trigger needs the top-level "derived" config`);
      else if (!derivedNames.has(w.derived)) errs.push(`${where}: unknown derived value "${String(w.derived)}" (derived has: ${[...derivedNames].join(", ")})`);
      checkMatch(w, "derived", (m) => errs.push(`${where}: ${m}`));
    }
    if (r.when?.type === "snmp") {
      const w = r.when;
      if (typeof w.host !== "string" || !w.host.trim() || /\s|\/\//.test(w.host)) errs.push(`${where}: snmp needs "host", an IP or name with an optional :port, like 192.168.1.30`);
      if (typeof w.oid !== "string" || !/^\.?\d+(\.\d+)+$/.test(w.oid)) errs.push(`${where}: snmp needs "oid", numeric like "1.3.6.1.2.1.1.3.0" (translate names with snmptranslate)`);
      if (w.community !== undefined && (typeof w.community !== "string" || !w.community)) errs.push(`${where}: snmp community must be text (default "public")`);
      if (w.version !== undefined && w.version !== "1" && w.version !== "2c") errs.push(`${where}: snmp version must be "1" or "2c" (SNMPv3 isn't supported); quote it`);
      if (w.timeout !== undefined && !parseDuration(w.timeout)) errs.push(`${where}: snmp timeout must be a duration like "5s"`);
      if (w.scale !== undefined && !(typeof w.scale === "number" && Number.isFinite(w.scale) && w.scale !== 0)) errs.push(`${where}: snmp scale must be a number other than 0, like 0.1`);
      checkMatch(w, "snmp", (m) => errs.push(`${where}: ${m}`));
    }
    if (r.when?.type === "p1") {
      const w = r.when;
      if (typeof w.host !== "string" || !w.host.trim() || /\s|\/\//.test(w.host) || !splitHostPort(/:\d+$/.test(w.host) ? w.host : `${w.host}:23`))
        errs.push(`${where}: p1 needs "host", the P1 reader's IP or name with an optional :port (default 23)`);
      if (typeof w.field !== "string" || !obisOf(w.field)) errs.push(`${where}: p1 needs "field": ${Object.keys(P1_FIELDS).join(", ")} or an OBIS code like "1-0:1.7.0"`);
      if (w.timeout !== undefined && !parseDuration(w.timeout)) errs.push(`${where}: p1 timeout must be a duration like "15s"`);
      if (w.scale !== undefined && !(typeof w.scale === "number" && Number.isFinite(w.scale) && w.scale !== 0)) errs.push(`${where}: p1 scale must be a number other than 0, like 1000`);
      checkMatch(w, "p1", (m) => errs.push(`${where}: ${m}`));
    }
    if (r.when && isPollTrigger(r.when) && !((parseDuration(r.when.every) ?? 0) >= 1000))
      errs.push(`${where}: ${r.when.type} trigger needs "every", a duration of at least 1s like "30s" or "10m"`);
    if (r.when && isValueTrigger(r.when)) checkTracking(r.when, names, (m) => errs.push(`${where}: ${m}`));
    if (r.when?.type === "grid") {
      if (!cfg.grid) errs.push(`${where}: grid trigger needs the top-level "grid" config`);
      if (!["down", "up", "unstable"].includes(r.when.event)) errs.push(`${where}: grid trigger needs event: down, up or unstable`);
      if (r.when.from !== undefined) {
        if (r.when.event !== "up") errs.push(`${where}: grid from only works with event: up`);
        if (r.when.from !== "down" && r.when.from !== "unstable") errs.push(`${where}: grid from must be down or unstable`);
      }
      if (r.when.for !== undefined && !parseDuration(r.when.for)) errs.push(`${where}: grid for must be a duration like "15m"`);
    }
    if (r.when?.type === "price") {
      const w = r.when;
      if (!cfg.prices) errs.push(`${where}: price trigger needs the top-level "prices" config`);
      const blocks = (["cheapest", "expensive"] as const).filter((k) => w[k] !== undefined);
      const range = w.below !== undefined || w.above !== undefined;
      if (blocks.length + (range ? 1 : 0) !== 1) errs.push(`${where}: price trigger needs one of: cheapest, expensive (a duration) or below/above (a price)`);
      for (const k of blocks) {
        const d = parseDuration(w[k]!);
        if (!(d !== null && d >= 15 * 60_000 && d <= 24 * 3_600_000)) errs.push(`${where}: price ${k} must be a duration from 15m to 24h, like "3h"`);
      }
      checkMatch(w, "price", (m) => errs.push(`${where}: ${m}`));
      if (w.within !== undefined) {
        if (!blocks.length) errs.push(`${where}: price within only works with cheapest/expensive`);
        if (!(Array.isArray(w.within) && w.within.length === 2)) errs.push(`${where}: price within needs exactly two times, like ["18:00", "07:00"]`);
        else
          for (const t of w.within) {
            const e = timeErr(t);
            if (e) errs.push(`${where}: price within ${e}`);
          }
      }
      if (w.event !== undefined && w.event !== "start" && w.event !== "end") errs.push(`${where}: price event must be start or end`);
    }
    if (r.when?.type === "weather" || r.when?.type === "space") {
      const kind = r.when.type;
      if (!cfg[kind]) errs.push(`${where}: ${kind} trigger needs the top-level "${kind}" config`);
      checkWeatherField(r.when.field, cfg, (m) => errs.push(`${where}: ${m}`), kind);
      checkMatch(r.when, kind, (m) => errs.push(`${where}: ${m}`));
    }
    if (r.when?.type === "sun") {
      if (!cfg.location) errs.push(`${where}: sun trigger needs location: { latitude, longitude }`);
      checkSun(r.when, (m) => errs.push(`${where}: ${m}`));
      if (r.when.event !== undefined && r.when.event !== "enter" && r.when.event !== "leave") errs.push(`${where}: sun event must be enter or leave`);
    }
    if (r.when?.type === "renewable") {
      const w = r.when;
      if (!cfg.renewables) errs.push(`${where}: renewable trigger needs the top-level "renewables" config`);
      const range = w.below !== undefined || w.above !== undefined;
      if ((w.greenest !== undefined ? 1 : 0) + (range ? 1 : 0) !== 1) errs.push(`${where}: renewable trigger needs greenest (a duration) or below/above (% renewable)`);
      if (w.greenest !== undefined) {
        const d = parseDuration(w.greenest);
        if (!(d !== null && d >= 15 * 60_000 && d <= 24 * 3_600_000)) errs.push(`${where}: renewable greenest must be a duration from 15m to 24h, like "3h"`);
      }
      checkMatch(w, "renewable", (m) => errs.push(`${where}: ${m}`));
      if (w.within !== undefined) {
        if (w.greenest === undefined) errs.push(`${where}: renewable within only works with greenest`);
        if (!(Array.isArray(w.within) && w.within.length === 2)) errs.push(`${where}: renewable within needs exactly two times, like ["10:00", "16:00"]`);
        else for (const t of w.within) { const e = timeErr(t); if (e) errs.push(`${where}: renewable within ${e}`); }
      }
      if (w.event !== undefined && w.event !== "start" && w.event !== "end") errs.push(`${where}: renewable event must be start or end`);
    }
    if (r.when?.type === "earthquake") {
      const w = r.when;
      if (!cfg.earthquakes) errs.push(`${where}: earthquake trigger needs the top-level "earthquakes" config`);
      if (w.magnitude !== undefined && !(typeof w.magnitude === "number" && w.magnitude >= 0 && w.magnitude <= 10)) errs.push(`${where}: earthquake magnitude must be a number 0-10`);
      if (w.within !== undefined && !((parseDistance(w.within) ?? 0) > 0)) errs.push(`${where}: earthquake within must be a distance like "300km"`);
    }
    if (r.when?.type === "warning") {
      if (!cfg.warnings) errs.push(`${where}: warning trigger needs the top-level "warnings" config`);
      checkWarningFilter(r.when, cfg, (m) => errs.push(`${where}: ${m}`));
      if (r.when.event !== undefined && r.when.event !== "start" && r.when.event !== "end") errs.push(`${where}: warning event must be start or end`);
    }
    if (r.when?.type === "aircraft") {
      const w = r.when;
      if (!cfg.aircraft) errs.push(`${where}: aircraft trigger needs the top-level "aircraft" config`);
      const within = parseDistance(w.within);
      if (!(within !== null && within > 0 && within <= 500_000)) errs.push(`${where}: aircraft within must be a distance like "100m" or "2km" (up to 500km)`);
      if (w.below !== undefined && parseDistance(w.below) === null) errs.push(`${where}: aircraft below must be an altitude like "500m"`);
      if (w.hex !== undefined && !(typeof w.hex === "string" && /^~?[0-9a-f]{6}$/i.test(w.hex))) errs.push(`${where}: aircraft hex must be 6 hex digits (ICAO address), like "3c6444"`);
      if (w.callsign !== undefined && !(typeof w.callsign === "string" && w.callsign.trim())) errs.push(`${where}: aircraft callsign must be a string, like "DLH4AB"`);
      if (w.event !== undefined && w.event !== "enter" && w.event !== "leave") errs.push(`${where}: aircraft event must be enter or leave`);
    }
    if (r.when?.type === "aggregate") {
      checkAggregate(r.when, `${where}: aggregate trigger`, false);
      if (r.when.for !== undefined) {
        if (!parseDuration(r.when.for)) errs.push(`${where}: for must be a duration like "10m"`);
        if (r.when.value === undefined && r.when.above === undefined && r.when.below === undefined) errs.push(`${where}: for needs value, above or below`);
      }
    }
    if (r.when?.type === "ocpp") {
      const w = r.when;
      const err = (m: string) => errs.push(`${where}: ocpp trigger ${m}`);
      if (!cfg.ocpp) err('needs the top-level "ocpp" config');
      else if (!chargerNames.has(w.charger)) err(`charger "${w.charger}" is not in ocpp.chargers`);
      if (!OCPP_EVENTS.includes(w.event)) err(`needs event: ${OCPP_EVENTS.join(", ")}`);
      if (w.connector !== undefined && !(Number.isInteger(w.connector) && w.connector >= 0)) err("connector must be an integer >= 0");
      for (const k of ["status", "from"] as const) {
        if (w[k] === undefined) continue;
        if (w.event !== "status") err(`${k} only goes with event: status`);
        const list = Array.isArray(w[k]) ? w[k] : [w[k]];
        if (!list.length || !list.every((x) => (OCPP_STATUSES as readonly unknown[]).includes(x))) err(`${k} must be one of ${OCPP_STATUSES.join(", ")} or a list of them`);
      }
      if (w.idTag !== undefined && w.event !== "start" && w.event !== "stop") err("idTag only goes with event: start or stop");
      if (w.field !== undefined) {
        if (w.event !== "meter") err("field only goes with event: meter");
        if (!OCPP_FIELDS.includes(w.field)) err(`field must be one of ${OCPP_FIELDS.join(", ")}`);
      } else if (w.value !== undefined || w.above !== undefined || w.below !== undefined || w.for !== undefined) err("value, above, below and for need a field (event: meter)");
      checkMatch(w, `${where}: ocpp trigger`, (m) => errs.push(m));
      if (w.for !== undefined) {
        if (!parseDuration(w.for)) err('for must be a duration like "10m"');
        if (w.value === undefined && w.above === undefined && w.below === undefined) err("for needs value, above or below");
      }
    }
    if (r.when?.type === "maintenance") {
      if (!cfg.maintenance) errs.push(`${where}: maintenance trigger needs the top-level "maintenance" config`);
      else if (r.when.item !== undefined && !maintenanceNames.has(r.when.item)) errs.push(`${where}: unknown maintenance item "${r.when.item}" (not in maintenance)`);
    }
    if (r.when?.type === "appliance") {
      if (!cfg.appliances) errs.push(`${where}: appliance trigger needs the top-level "appliances" config`);
      else if (!applianceNames.has(r.when.appliance)) errs.push(`${where}: unknown appliance "${r.when.appliance}" (not in appliances)`);
      if (r.when.event !== undefined && !["start", "done", "reset"].includes(r.when.event)) errs.push(`${where}: appliance event must be start, done or reset`);
    }
    if (r.when?.type === "limit") {
      if (!cfg.powerLimit) errs.push(`${where}: limit trigger needs the top-level "powerLimit" config`);
      if (r.when.event !== undefined && !["start", "end", "change"].includes(r.when.event)) errs.push(`${where}: limit event must be start, end or change`);
    }
    if (r.when?.type === "variable") {
      if (!cfg.variables) errs.push(`${where}: variable trigger needs the top-level "variables" config`);
      else if (!(r.when.name in vars)) errs.push(`${where}: unknown variable "${r.when.name}" (not in variables)`);
      else {
        if (r.when.value !== undefined) checkVarValue(r.when.name, r.when.value, where);
        if (r.when.from !== undefined) {
          checkVarValue(r.when.name, r.when.from, where);
          if (r.when.from === r.when.value) errs.push(`${where}: from and value are the same: that is never a change`);
        }
      }
    }
    if (r.when?.type === "stock") {
      const w = r.when;
      if (!cfg.stocks) errs.push(`${where}: stock trigger needs the top-level "stocks" config`);
      else if (!stockNames.has(w.symbol)) errs.push(`${where}: unknown symbol "${w.symbol}" (not in stocks.symbols)`);
      if (w.field !== undefined && w.field !== "price" && w.field !== "change") errs.push(`${where}: stock field must be price or change`);
      checkMatch(w, "stock", (m) => errs.push(`${where}: ${m}`));
      const hasCond = w.value !== undefined || w.above !== undefined || w.below !== undefined;
      if (isRate(w)) {
        if (w.rise !== undefined && w.drop !== undefined) errs.push(`${where}: give rise or drop, not both (two rules for both directions)`);
        checkRate(w, (m) => errs.push(`${where}: ${m}`));
        if (hasCond || w.for !== undefined) errs.push(`${where}: rise/drop can't be combined with value/above/below or for`);
      } else {
        if (w.within !== undefined) errs.push(`${where}: within only works together with rise or drop`);
        if (!hasCond) errs.push(`${where}: stock trigger needs value, above, below, rise or drop`);
      }
      if (w.for !== undefined && !parseDuration(w.for)) errs.push(`${where}: for must be a duration like "1h"`);
    }
    if (r.when?.type === "webhook") {
      const w = r.when;
      if (!cfg.webhooks) errs.push(`${where}: webhook trigger needs the top-level "webhooks" config`);
      else if (!hookNames.has(w.hook)) errs.push(`${where}: unknown hook "${w.hook}" (not in webhooks)`);
      if (w.path !== undefined && !(typeof w.path === "string" && w.path.trim())) errs.push(`${where}: webhook path must be a field name like "state" or "data.temp"`);
      if (w.query !== undefined && !(typeof w.query === "string" && w.query.trim() && w.query !== "token")) errs.push(`${where}: webhook query must be a URL parameter name like "event"`);
      if (w.path !== undefined && w.query !== undefined) errs.push(`${where}: webhook trigger takes path (body field) or query (URL parameter), not both`);
      checkMatch(w, "webhook", (m) => errs.push(`${where}: ${m}`));
    }
    if (r.when?.type === "notify") {
      const w = r.when;
      if (!cfg.notify) errs.push(`${where}: notify trigger needs the top-level "notify" config`);
      if (w.rule !== undefined && !ackRules.has(w.rule)) errs.push(`${where}: notify trigger: rule "${w.rule}" has no notify action with ack`);
      if (w.event !== undefined && !["ack", "escalate", "timeout"].includes(w.event)) errs.push(`${where}: notify event must be ack, escalate or timeout`);
    }
    if (r.when?.type === "zone") {
      const w = r.when;
      if (!cfg.presence?.owntracks) errs.push(`${where}: zone trigger needs presence.owntracks`);
      else if (w.person !== undefined && !people.has(w.person)) errs.push(`${where}: unknown person "${w.person}" (not in presence.people)`);
      if ((w.zone === undefined) === (w.distance === undefined)) errs.push(`${where}: zone trigger needs zone (+ event) or distance, not both`);
      if (w.zone !== undefined && !(typeof w.zone === "string" && w.zone.trim())) errs.push(`${where}: zone must be a zone name, like home`);
      if (w.event !== undefined && w.event !== "enter" && w.event !== "leave") errs.push(`${where}: zone event must be enter or leave`);
      if (w.distance !== undefined) {
        if (w.event !== undefined) errs.push(`${where}: event only works with zone (distance fires on entering its range)`);
        if (!w.distance || typeof w.distance !== "object" || (w.distance.above === undefined && w.distance.below === undefined))
          errs.push(`${where}: distance needs above or below (meters from home), like { below: 10000 }`);
        else checkMatch(w.distance, "distance", (m) => errs.push(`${where}: ${m}`));
      }
    }
    if (r.when?.type === "call") {
      const w = r.when;
      if (!cfg.callMonitor) errs.push(`${where}: call trigger needs the top-level "callMonitor" config`);
      if (w.event !== undefined && !CALL_EVENTS.includes(w.event)) errs.push(`${where}: call event must be one of ${CALL_EVENTS.join(", ")}`);
      for (const k of ["from", "to"] as const)
        if (w[k] !== undefined && !checkNumbers(w[k])) errs.push(`${where}: call ${k} must be a phone number or a list of them, quoted ("0301234567", "0171*" for a prefix, "anonymous")`);
      if (w.answered !== undefined && typeof w.answered !== "boolean") errs.push(`${where}: call answered must be true or false`);
      if (w.answered !== undefined && (w.event ?? "ring") !== "disconnect") errs.push(`${where}: call answered only works with event: disconnect`);
    }
    if (r.when?.type === "network") {
      const w = r.when;
      const routers = cfg.presence?.routers;
      if (!isMapping(routers) || !Object.keys(routers).length) errs.push(`${where}: network trigger needs routers in presence.routers`);
      else if (w.router !== undefined && !(w.router in routers)) errs.push(`${where}: unknown router "${w.router}" (presence.routers has: ${Object.keys(routers).join(", ")})`);
      if (w.event !== undefined && w.event !== "new") errs.push(`${where}: network event must be new`);
      if (w.ignore !== undefined && !(Array.isArray(w.ignore) && w.ignore.every((m) => typeof m === "string" && /^[0-9a-f]{2}([:-]?[0-9a-f]{2}){2,5}$/i.test(m.trim())))) errs.push(`${where}: network ignore must be a list of MAC addresses or their first bytes, like ["a4:cf:12", "b8:27:eb:11:22:33"]`);
    }
    if (r.when?.type === "anomaly") {
      const w = r.when;
      checkAnomaly(w, `${where}: anomaly trigger`);
      if (w.for !== undefined && !((parseDuration(w.for) ?? 0) >= 60_000)) errs.push(`${where}: anomaly for must be a duration of at least 1m, like "15m" (checked each minute)`);
      if (w.event !== undefined && w.event !== "start" && w.event !== "end") errs.push(`${where}: anomaly event must be start or end`);
      if (w.immediate !== undefined && typeof w.immediate !== "boolean") errs.push(`${where}: anomaly immediate must be true or false`);
    }
    if (r.when?.type === "onvif") {
      const w = r.when;
      if (!cfg.onvif) errs.push(`${where}: onvif trigger needs the top-level "onvif" config`);
      else if (!onvifNames.has(w.camera)) errs.push(`${where}: unknown onvif device "${w.camera}" (not in onvif)`);
      if (w.detect !== undefined && !ONVIF_DETECTS.includes(w.detect)) errs.push(`${where}: onvif detect must be one of ${ONVIF_DETECTS.join(", ")}`);
      if (w.topic !== undefined && !(typeof w.topic === "string" && w.topic.trim())) errs.push(`${where}: onvif topic must be text in the topic, like "PeopleDetect"`);
      if (w.source !== undefined && !(typeof w.source === "string" || typeof w.source === "number")) errs.push(`${where}: onvif source must be a source value, like "000"; quote it`);
      if (w.event !== undefined && w.event !== "start" && w.event !== "end") errs.push(`${where}: onvif event must be start or end`);
    }
    if (r.when?.type === "mail") {
      const w = r.when;
      mailAccount(w.account, "imap", "mail trigger", where);
      if (w.mailbox !== undefined && !(typeof w.mailbox === "string" && w.mailbox.trim())) errs.push(`${where}: mail mailbox must be a folder name like INBOX`);
      for (const k of ["from", "subject", "body"] as const) {
        const e = w[k] === undefined ? undefined : patternError(w[k]);
        if (e) errs.push(`${where}: mail ${k} ${e}`);
      }
      if (w.markSeen !== undefined && typeof w.markSeen !== "boolean") errs.push(`${where}: mail markSeen must be true or false`);
      if (w.moveTo !== undefined && !(typeof w.moveTo === "string" && w.moveTo.trim())) errs.push(`${where}: mail moveTo must be a folder name like "Archive"`);
      if (w.moveTo !== undefined && w.moveTo === (w.mailbox ?? "INBOX")) errs.push(`${where}: mail moveTo is the watched mailbox itself`);
    }
    if (r.when?.type === "rss") {
      const w = r.when;
      if (!cfg.rss) errs.push(`${where}: rss trigger needs the top-level "rss" config`);
      else if (!feedNames.has(w.feed)) errs.push(`${where}: unknown feed "${w.feed}" (not in rss)`);
      if (w.match !== undefined && !(typeof w.match === "string" && w.match.trim())) errs.push(`${where}: rss match must be text`);
    }
    if (r.when?.type === "departure") {
      const w = r.when;
      if (!cfg.departures) errs.push(`${where}: departure trigger needs the top-level "departures" config`);
      else if (!watchNames.has(w.stop)) errs.push(`${where}: unknown stop "${w.stop}" (not in departures.stops)`);
      if (w.field !== undefined && !["delay", "cancelled", "in"].includes(w.field)) errs.push(`${where}: departure field must be delay, cancelled, in`);
      checkMatch(w, "departure", (m) => errs.push(`${where}: ${m}`));
      if (w.for !== undefined && !parseDuration(w.for)) errs.push(`${where}: for must be a duration like "10m"`);
      if (w.for !== undefined && w.value === undefined && w.above === undefined && w.below === undefined) errs.push(`${where}: for needs value, above or below`);
    }
    if (r.when?.type === "water") {
      const w = r.when;
      if (!cfg.water) errs.push(`${where}: water trigger needs the top-level "water" config`);
      else if (!gaugeNames.has(w.gauge)) errs.push(`${where}: unknown gauge "${w.gauge}" (not in water.gauges)`);
      if (w.field !== undefined && w.field !== "level" && w.field !== "trend") errs.push(`${where}: water field must be level or trend`);
      checkMatch(w, "water", (m) => errs.push(`${where}: ${m}`));
      if (w.for !== undefined) {
        if (!parseDuration(w.for)) errs.push(`${where}: for must be a duration like "1h"`);
        if (w.value === undefined && w.above === undefined && w.below === undefined) errs.push(`${where}: for needs value, above or below`);
      }
    }
    if (r.when?.type === "ups") {
      const w = r.when;
      if (!cfg.ups) errs.push(`${where}: ups trigger needs the top-level "ups" config`);
      else if (!upsNames.has(w.ups)) errs.push(`${where}: unknown ups "${w.ups}" (not in ups)`);
      if (!(typeof w.field === "string" && w.field)) errs.push(`${where}: ups trigger needs "field", like onBattery or battery.charge`);
      checkMatch(w, "ups", (m) => errs.push(`${where}: ${m}`));
      if (w.for !== undefined) {
        if (!parseDuration(w.for)) errs.push(`${where}: for must be a duration like "30s"`);
        if (w.value === undefined && w.above === undefined && w.below === undefined) errs.push(`${where}: for needs value, above or below`);
      }
    }
    if (r.when?.type === "calendar") {
      const w = r.when;
      if (!cfg.calendars) errs.push(`${where}: calendar trigger needs the top-level "calendars" config`);
      else if (!calendarNames.has(w.calendar)) errs.push(`${where}: unknown calendar "${w.calendar}" (not in calendars)`);
      if (w.match !== undefined && !(typeof w.match === "string" && w.match.trim())) errs.push(`${where}: calendar match must be text, like "vacation"`);
      if (w.event !== undefined && w.event !== "start" && w.event !== "end") errs.push(`${where}: calendar event must be start or end`);
      if (w.offset !== undefined && parseOffset(w.offset) === null) errs.push(`${where}: calendar offset must look like "-12h" (before) or "+15m" (after)`);
    }
    if (r.when?.type === "moon" && !MOON_PHASES.includes(r.when.phase)) errs.push(`${where}: moon phase must be one of: ${MOON_PHASES.join(", ")}`);
    if (r.when?.type === "busload") {
      const w = r.when;
      if (!knx) errs.push(`${where}: ${needsKnx("busload trigger")}`);
      if (!(typeof w.above === "number" && w.above > 0)) errs.push(`${where}: busload needs "above", telegrams per second like 20`);
      if (w.interface && !names.has(w.interface)) errs.push(`${where}: unknown interface "${w.interface}"`);
      const d = parseDuration(w.window ?? "10s");
      if (!(d !== null && d >= 1000 && d <= 60_000)) errs.push(`${where}: busload window must be a duration from 1s to 60s, like "10s"`);
      if (w.event !== undefined && w.event !== "start" && w.event !== "end") errs.push(`${where}: busload event must be start or end`);
    }
    if (r.when?.type === "presses") {
      const w = r.when;
      if (!knx) errs.push(`${where}: ${needsKnx("presses trigger")}`);
      if (typeof w.ga !== "string" || !GROUP_ADDR.test(w.ga)) errs.push(`${where}: presses trigger needs "ga", a group address like 1/2/3`);
      if (w.interface && !names.has(w.interface)) errs.push(`${where}: unknown interface "${w.interface}"`);
      const d = parseDuration(w.gap ?? "1s");
      if (!(d !== null && d >= 200 && d <= 10_000)) errs.push(`${where}: presses gap must be a duration from 200ms to 10s, like "1s"`);
    }
    if (r.when?.type === "sequence") {
      const w = r.when;
      if (!Array.isArray(w.steps) || w.steps.length < 2) errs.push(`${where}: sequence needs "steps", a list of at least two, like [{ ga: 1/1/1, value: true }, { ga: 8/1/1, value: true }]`);
      else
        w.steps.forEach((s, i) => {
          const at = `${where}: sequence step ${i + 1}`;
          if (!s || (s.ga === undefined) === (s.topic === undefined)) return errs.push(`${at}: give ga or topic (one of them)`);
          if (s.ga !== undefined) {
            if (!knx) errs.push(`${at}: ${needsKnx("a ga step")}`);
            if (typeof s.ga !== "string" || !GROUP_ADDR.test(s.ga)) errs.push(`${at}: ga must be a group address like 1/2/3`);
            if (s.interface && !names.has(s.interface)) errs.push(`${at}: unknown interface "${s.interface}"`);
            if (s.path !== undefined) errs.push(`${at}: path is for topic steps`);
          } else {
            if (!cfg.mqtt) errs.push(`${at}: topic steps need the top-level "mqtt" config`);
            if (s.event !== undefined) errs.push(`${at}: event is for ga steps`);
          }
          checkMatch(s, at, (m) => errs.push(m));
        });
      const d = parseDuration(w.within ?? "");
      if (!(d !== null && d >= 100 && d <= 3_600_000)) errs.push(`${where}: sequence needs "within", a duration up to 1h like "10s" or "800ms"`);
    }
    if (r.when?.type === "silent") {
      const w = r.when;
      if ((w.ga === undefined) === (w.topic === undefined)) errs.push(`${where}: silent trigger needs ga or topic (one of them)`);
      if (w.ga !== undefined) {
        if (!knx) errs.push(`${where}: ${needsKnx("a silent ga")}`);
        if (typeof w.ga !== "string" || !GROUP_ADDR.test(w.ga)) errs.push(`${where}: silent ga must be a group address like 1/2/3`);
        if (w.interface && !names.has(w.interface)) errs.push(`${where}: unknown interface "${w.interface}"`);
      }
      if (w.topic !== undefined) {
        if (!cfg.mqtt) errs.push(`${where}: silent topic needs the top-level "mqtt" config`);
        if (typeof w.topic !== "string" || !w.topic) errs.push(`${where}: silent topic must be a topic like sensors/garden/temperature`);
      }
      if (!((parseDuration(w.after ?? "") ?? 0) >= 60_000)) errs.push(`${where}: silent trigger needs "after", a duration of at least 1m like "1h"`);
      if (w.event !== undefined && w.event !== "silent" && w.event !== "back") errs.push(`${where}: silent event must be silent or back`);
    }
    if (r.when?.type === "reachable") {
      if (!cfg.monitors) errs.push(`${where}: reachable trigger needs the top-level "monitors" config`);
      else if (!monitorNames.has(r.when.monitor)) errs.push(`${where}: unknown monitor "${r.when.monitor}" (not in monitors)`);
      if (r.when.event !== "down" && r.when.event !== "up") errs.push(`${where}: reachable trigger needs event: down or up`);
    }
    if (r.mode !== undefined && r.mode !== "restart" && r.mode !== "parallel") errs.push(`${where}: mode must be "restart" or "parallel"`);
    if (r.maxFires !== undefined) {
      const m = r.maxFires;
      if (!isMapping(m)) errs.push(`${where}: maxFires must be a mapping like { count: 20, per: 1h }`);
      else {
        for (const k of Object.keys(m)) if (!["count", "per", "notify"].includes(k)) errs.push(`${where}: maxFires has an unknown field "${k}" (count, per, notify)`);
        if (!(Number.isInteger(m.count) && m.count >= 1 && m.count <= 100000)) errs.push(`${where}: maxFires count must be a whole number of runs, like 20`);
        if (!((parseDuration(m.per) ?? 0) >= 1000)) errs.push(`${where}: maxFires per must be a duration of at least 1s, like "1h"`);
        if (m.notify !== undefined) {
          const to = Array.isArray(m.notify) ? m.notify : [m.notify];
          const targets = isMapping(cfg.notify?.targets) ? Object.keys(cfg.notify!.targets!) : [];
          if (!cfg.notify) errs.push(`${where}: maxFires notify needs the top-level "notify" config`);
          else if (!to.length || !to.every((n) => typeof n === "string" && targets.includes(n))) errs.push(`${where}: maxFires notify must name targets of notify.targets (${targets.join(", ") || "none"})`);
        }
      }
    }
    if (r.cooldown !== undefined && parseDuration(r.cooldown) === null)
      errs.push(`${where}: cooldown must look like "90s", "30m", "2h", "1h30m" or "1d"`);
    checkIf(r.if, where);
    for (const a of r.then ?? []) checkAction(a, where);
  }
}
