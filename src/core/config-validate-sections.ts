// The top-level sections (everything but the rules).
import { isIP } from "node:net";
import { checkTimeSpec,type Location } from "../operators/sun";
import { parseMonths } from "../operators/dates";
import { historyKey } from "../operators/history";
import { isMac } from "../integrations/wol";
import { parseAddress } from "../integrations/mail";
import { regionNames } from "../monitors/gridlimits";
import { parseTarget } from "../monitors/reachability";
import { type ImapServerConfig,type ModbusSource,caFileError,parseDuration,type TariffWindow } from "./config-types";
import { GROUP_ADDR,checkSecure,NOTIFY_PROVIDERS,checkQuiet,checkNotifyTarget,checkEntities,checkDerived,checkSpeech,checkMatch,checkModbusSource,WARNING_SOURCES,PRICE_SOURCES,checkRouter,checkOwnTracks,isMapping,isMap,isUrl,scalar } from "./config-validate-util";
import type { ValidationContext } from "./config-validate-context";

export function checkSections(v: ValidationContext): void {
  const { cfg, errs, knx, needsKnx, names, people, calendarNames, upsNames, gaugeNames, stockNames, onvifNames, hookNames, targetKinds, feedNames, watchNames, chargerNames, historyKeys, maintenanceNames, applianceNames, monitorNames, vars, checkHistorySource } = v;
  for (const i of Array.isArray(cfg.knxInterfaces) ? cfg.knxInterfaces : []) {
    if (!i.name || !i.host) errs.push(`interface ${JSON.stringify(i)}: name and host required`);
    if (names.has(i.name)) errs.push(`interface "${i.name}": duplicate name`);
    names.add(i.name);
    if (i.port !== undefined && !(Number.isInteger(i.port) && i.port > 0 && i.port < 65536))
      errs.push(`interface "${i.name}": port must be 1-65535`);
    if (i.localAddress !== undefined && isIP(i.localAddress) !== 4)
      errs.push(`interface "${i.name}": localAddress must be an IPv4 address`);
    if (i.protocol === "Multicast" && !i.physAddr) errs.push(`interface "${i.name}": physAddr required for Multicast`);
    if (i.secure) checkSecure(i, (m) => errs.push(`interface "${i.name}": ${m}`));
  }
  if (cfg.http?.token !== undefined && !(typeof cfg.http.token === "string" && cfg.http.token.length >= 16))
    errs.push('http.token must be a string of at least 16 characters (e.g. token: "${HTTP_TOKEN}", generate one with: openssl rand -hex 32)');
  if (cfg.mqtt && !/^(mqtts?|wss?):\/\/./.test(cfg.mqtt.url ?? ""))
    errs.push("mqtt.url must start with mqtt://, mqtts://, ws:// or wss://");

  if (cfg.presence !== undefined) {
    const p = cfg.presence;
    const every = parseDuration(p?.every ?? "15s");
    const awayAfter = parseDuration(p?.awayAfter ?? "10m");
    if (!(every !== null && every >= 5000)) errs.push('presence.every must be a duration of at least 5s, like "15s"');
    if (awayAfter === null) errs.push('presence.awayAfter must be a duration like "10m"');
    else if (every !== null && awayAfter < 2 * every) errs.push("presence.awayAfter must be at least twice presence.every (one missed probe must not mean away)");
    if (!p?.people || typeof p.people !== "object" || Array.isArray(p.people) || !Object.keys(p.people).length)
      errs.push('presence.people needs at least one person, like { anna: ["aa:bb:cc:dd:ee:01"] }');
    else
      for (const [name, macs] of Object.entries(p.people)) {
        people.add(name);
        if (!Array.isArray(macs) || (!macs.length && !p.owntracks))
          errs.push(`presence.people.${name} must be a list of MAC addresses or hostnames, like ["aa:bb:cc:dd:ee:01", "annas-iphone"]${p.owntracks ? " ([] for OwnTracks only)" : ""}`);
        else
          for (const m of macs) {
            if (typeof m !== "string" || !(isMac(m) || /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(m)))
              errs.push(`presence.people.${name}: "${m}" is neither a MAC address like aa:bb:cc:dd:ee:ff nor a hostname like annas-iphone`);
          }
      }
    if (p?.arp !== undefined && typeof p.arp !== "boolean") errs.push("presence.arp must be true or false");
    if (p?.routers !== undefined) {
      if (!p.routers || typeof p.routers !== "object" || Array.isArray(p.routers) || !Object.keys(p.routers).length)
        errs.push('presence.routers needs at least one router, like { fritz: { type: fritzbox, host: 192.168.178.1, user: knx, password: "${FRITZ_PASSWORD}" } }');
      else for (const [name, r] of Object.entries(p.routers)) checkRouter(`presence.routers.${name}`, r, awayAfter, (m) => errs.push(m));
    } else if (p?.arp === false && !p.owntracks) errs.push("presence.arp: false needs presence.routers or presence.owntracks (otherwise nothing sees the devices)");
    if (p?.owntracks !== undefined) checkOwnTracks(cfg, people, (m) => errs.push(m));
  }

  if (cfg.grid !== undefined) {
    const g = cfg.grid;
    const dur = (v: string | undefined, def: string) => parseDuration(v ?? def);
    if (!((dur(g?.every, "2s") ?? 0) >= 1000)) errs.push('grid.every must be a duration of at least 1s, like "2s"');
    if (dur(g?.downAfter, "5s") === null) errs.push('grid.downAfter must be a duration like "5s" (or "0s")');
    if (dur(g?.upAfter, "1m") === null) errs.push('grid.upAfter must be a duration like "1m"');
    if (g?.unreachable !== undefined && g.unreachable !== "down" && g.unreachable !== "ignore") errs.push("grid.unreachable must be down or ignore");
    if (dur(g?.unstableAfter, "10s") === null) errs.push('grid.unstableAfter must be a duration like "10s"');
    if (g?.region !== undefined && !regionNames.includes(g.region)) errs.push(`grid.region must be one of: ${regionNames.join(", ")}`);
    if (g?.limits !== undefined) {
      const l = g.limits;
      if (!l || typeof l !== "object" || Array.isArray(l)) errs.push("grid.limits must be a mapping, like { frequency: [49.8, 50.2] }");
      else {
        for (const k of Object.keys(l)) if (!["voltage", "frequency", "outage"].includes(k)) errs.push(`grid.limits: unknown field "${k}" (voltage, frequency, outage)`);
        for (const k of ["voltage", "frequency"] as const) {
          const r = l[k];
          if (r !== undefined && !(Array.isArray(r) && r.length === 2 && r.every((x) => typeof x === "number") && r[0] < r[1]))
            errs.push(`grid.limits.${k} must be [low, high] with low < high, like [207, 253]`);
        }
        if (l.outage !== undefined && !(typeof l.outage === "number" && l.outage >= 0)) errs.push("grid.limits.outage must be a number >= 0 (V)");
      }
    }
    if (!Array.isArray(g?.checks) || !g.checks.length) errs.push("grid.checks needs at least one check, like { modbus: { host: 192.168.1.70, unit: 240, sunspec: meter.PhVphA }, above: 195 }");
    else
      g.checks.forEach((c, i) => {
        const where = `grid.checks[${i}]${c?.name ? ` (${c.name})` : ""}`;
        if (!c || (c.modbus === undefined) === (c.ga === undefined)) return errs.push(`${where}: give exactly one source: modbus or ga`);
        if (c.modbus) checkModbusSource(c.modbus, (m) => errs.push(`${where}: ${m}`));
        if (c.ga !== undefined) {
          if (!knx) errs.push(`${where}: ${needsKnx("a ga check")}`);
          if (typeof c.ga !== "string" || !GROUP_ADDR.test(c.ga)) errs.push(`${where}: ga must be a group address like 0/7/1`);
          else if (!cfg.groupAddresses?.[c.ga]) errs.push(`${where}: ${c.ga} must be listed in groupAddresses (its DPT decodes the value)`);
          if (c.interface && !names.has(c.interface)) errs.push(`${where}: unknown interface "${c.interface}"`);
        }
        if (c.maxAge !== undefined) {
          if (c.ga === undefined) errs.push(`${where}: maxAge only works with ga (modbus checks are read every time)`);
          if (!((parseDuration(c.maxAge) ?? 0) >= 2000)) errs.push(`${where}: maxAge must be a duration of at least 2s, like "3m"`);
        }
        const own = c.value !== undefined || c.above !== undefined || c.below !== undefined;
        if (c.measure !== undefined) {
          if (c.measure !== "voltage" && c.measure !== "frequency") errs.push(`${where}: measure must be voltage or frequency`);
          if (own) errs.push(`${where}: measure takes its ranges from grid.region / grid.limits; drop value/above/below`);
        } else if (!own) errs.push(`${where}: needs value, above or below (what "grid OK" looks like), or measure: voltage | frequency`);
        checkMatch(c, where, (m) => errs.push(m));
      });
  }

  if (cfg.derived !== undefined) checkDerived(cfg, knx, (m) => errs.push(m));
  if (cfg.snapshots !== undefined) {
    const sn = cfg.snapshots as unknown;
    if (!isMapping(sn) || !Object.keys(sn).length) errs.push('snapshots must be a mapping of names to { url }, like { door: { url: "http://frigate:5000/api/door/latest.jpg" } }');
    else
      for (const [name, s] of Object.entries(sn)) {
        const at = `snapshots.${name}`;
        if (!isMapping(s)) {
          errs.push(`${at} must be a mapping like { url: "http://camera/snapshot.jpg" }`);
          continue;
        }
        for (const k of Object.keys(s)) if (!["url", "headers", "timeout"].includes(k)) errs.push(`${at}: unknown field "${k}" (url, headers, timeout)`);
        if (typeof s.url !== "string" || !/^https?:\/\/[^\s/]+/i.test(s.url)) errs.push(`${at}: url must start with http:// or https:// (a URL that answers with a jpeg/png picture; {{placeholders}} of the trigger work)`);
        if (s.headers !== undefined && !isMapping(s.headers)) errs.push(`${at}: headers must be a mapping`);
        if (s.timeout !== undefined && !parseDuration(s.timeout as string)) errs.push(`${at}: timeout must be a duration like "10s"`);
      }
  }
  if (cfg.tariffs !== undefined) {
    if (!isMapping(cfg.tariffs) || !Object.keys(cfg.tariffs).length) errs.push('tariffs must be a mapping of names to windows, like { peak: { between: ["07:00", "20:00"], days: [mon, tue, wed, thu, fri] } }');
    else
      for (const [name, v] of Object.entries(cfg.tariffs)) {
        const list: unknown[] = Array.isArray(v) ? v : [v];
        if (!list.length) errs.push(`tariffs.${name}: needs at least one window`);
        list.forEach((w, i) => {
          const at = `tariffs.${name}${Array.isArray(v) ? `[${i}]` : ""}`;
          if (!isMapping(w)) return void errs.push(`${at} must be a mapping like { between: ["07:00", "20:00"], days: [mon, fri] }`);
          for (const k of Object.keys(w)) if (!["between", "days", "months"].includes(k)) errs.push(`${at}: unknown field "${k}" (between, days, months)`);
          const tw = w as TariffWindow;
          if (tw.between !== undefined) {
            if (!(Array.isArray(tw.between) && tw.between.length === 2)) errs.push(`${at}: between needs exactly two times`);
            else
              for (const t of tw.between) {
                const e = checkTimeSpec(t, !!cfg.location);
                if (e) errs.push(`${at}: between ${e}`);
              }
          }
          if (tw.days !== undefined && !(Array.isArray(tw.days) && tw.days.length && tw.days.every((d) => (["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as string[]).includes(d)))) errs.push(`${at}: days must be a list of sun..sat`);
          if (tw.months !== undefined) {
            if (!Array.isArray(tw.months) || !tw.months.length) errs.push(`${at}: months must be a list like [dec, jan] or [nov..mar]`);
            else for (const m of tw.months) if (!parseMonths(m)) errs.push(`${at}: months: "${m}" is not a month (jan..dec) or a range like nov..mar`);
          }
        });
      }
  }

  if (cfg.prices !== undefined) {
    const p = cfg.prices;
    if (!p || !PRICE_SOURCES.includes(p.source)) errs.push(`prices.source must be one of: ${PRICE_SOURCES.join(", ")}`);
    else {
      if (p.source === "energy-charts" && !(typeof p.zone === "string" && /^[A-Z0-9-]+$/i.test(p.zone)))
        errs.push('prices.zone is required for energy-charts: a bidding zone like "DE-LU", "AT", "FR", "NL", "BE", "CH", "DK1"');
      if (p.source === "awattar" && p.zone !== undefined && !["de", "at"].includes(String(p.zone).toLowerCase())) errs.push("prices.zone for awattar must be de or at");
      if (p.source === "tibber" && !(typeof p.token === "string" && p.token.trim())) errs.push('prices.token is required for tibber: token: "${TIBBER_TOKEN}"');
      if (p.source === "nordpool" && !(typeof p.zone === "string" && /^[A-Z0-9-]+$/i.test(p.zone)))
        errs.push('prices.zone is required for nordpool: a delivery area like "SE3", "NO1", "DK1", "FI", "EE", "DE-LU"');
      if (p.currency !== undefined && !(p.source === "nordpool" && typeof p.currency === "string" && /^[A-Z]{3}$/.test(p.currency)))
        errs.push('prices.currency only works with nordpool and is a code like "EUR", "SEK", "NOK", "DKK"');
      if (p.source === "octopus" && !(typeof p.zone === "string" && /^[A-HJ-NP-P]$/i.test(p.zone)))
        errs.push('prices.zone is required for octopus: your region letter, A-P without I and O (C = London; see the Octopus Agile page)');
      if (p.product !== undefined && !(p.source === "octopus" && typeof p.product === "string" && /^[A-Z0-9-]+$/i.test(p.product)))
        errs.push('prices.product only works with octopus and is a product code like "AGILE-24-10-01"');
    }
    if (!((parseDuration(p?.every ?? "1h") ?? 0) >= 5 * 60_000)) errs.push('prices.every must be a duration of at least 5m, like "1h"');
  }
  if (cfg.weather !== undefined) {
    const w = cfg.weather;
    if (!cfg.location) errs.push("weather needs location: { latitude, longitude }");
    if (!w || typeof w !== "object") errs.push("weather must be a mapping, like { every: 15m }");
    else {
      if (!((parseDuration(w.every ?? "15m") ?? 0) >= 5 * 60_000)) errs.push('weather.every must be a duration of at least 5m, like "15m"');
      if (w.url !== undefined && !/^https?:\/\//.test(w.url)) errs.push("weather.url must start with http:// or https://");
      if (w.pv !== undefined) {
        if (!(typeof w.pv?.kwp === "number" && w.pv.kwp > 0)) errs.push("weather.pv.kwp must be a number > 0 (peak power in kW)");
        if (w.pv?.factor !== undefined && !(typeof w.pv.factor === "number" && w.pv.factor > 0 && w.pv.factor <= 1.5))
          errs.push("weather.pv.factor must be a number between 0 and 1.5 (default 0.8)");
      }
      if (w.air !== undefined && typeof w.air !== "boolean") errs.push("weather.air must be true or false");
    }
  }
  if (cfg.renewables !== undefined) {
    const r = cfg.renewables;
    if (!(typeof r?.country === "string" && /^[a-z]{2}$/i.test(r.country))) errs.push('renewables.country must be a two-letter country code, like "de"');
    if (!((parseDuration(r?.every ?? "15m") ?? 0) >= 5 * 60_000)) errs.push('renewables.every must be a duration of at least 5m, like "15m"');
  }
  if (cfg.space !== undefined) {
    if (!cfg.location) errs.push("space needs location: { latitude, longitude }");
    if (!((parseDuration(cfg.space?.every ?? "1m") ?? 0) >= 10_000)) errs.push('space.every must be a duration of at least 10s, like "1m"');
  }
  if (cfg.earthquakes !== undefined) {
    if (!cfg.location) errs.push("earthquakes needs location: { latitude, longitude }");
    if (!((parseDuration(cfg.earthquakes?.every ?? "1m") ?? 0) >= 30_000)) errs.push('earthquakes.every must be a duration of at least 30s, like "1m"');
  }
  if (cfg.warnings !== undefined) {
    const w = cfg.warnings;
    if (!Array.isArray(w?.sources) || !w.sources.length) errs.push("warnings.sources needs at least one source, like [{ source: dwd }]");
    else
      w.sources.forEach((s, i) => {
        const where = `warnings.sources[${i}]`;
        if (!s || !WARNING_SOURCES.includes(s.source)) return errs.push(`${where}: source must be one of: ${WARNING_SOURCES.join(", ")}`);
        if ((s.source === "nws" || s.source === "dwd") && !cfg.location) errs.push(`${where}: ${s.source} needs location: { latitude, longitude }`);
        if (s.source === "nina" && !(typeof s.region === "string" && /^\d{12}$/.test(s.region)))
          errs.push(`${where}: nina needs region, the 12-digit ARS of your district (last 7 digits 0), like "091620000000"`);
        if (s.source === "meteoalarm") {
          if (!(typeof s.country === "string" && /^[a-z-]+$/.test(s.country))) errs.push(`${where}: meteoalarm needs country, the feed name like "germany", "austria", "united-kingdom"`);
          if (!(typeof s.area === "string" && s.area.trim())) errs.push(`${where}: meteoalarm needs area, part of the area name as in the feed, like "Stadt Jena"`);
        }
      });
    if (!((parseDuration(w?.every ?? "5m") ?? 0) >= 60_000)) errs.push('warnings.every must be a duration of at least 1m, like "5m"');
  }

  if (cfg.calendars !== undefined) {
    if (!cfg.calendars || typeof cfg.calendars !== "object" || Array.isArray(cfg.calendars) || !Object.keys(cfg.calendars).length)
      errs.push('calendars needs at least one calendar, like { family: { url: "https://cloud.example.com/remote.php/dav/calendars/me/family?export" } }');
    else
      for (const [name, c] of Object.entries(cfg.calendars)) {
        calendarNames.add(name);
        const where = `calendars.${name}`;
        if (!c || typeof c.url !== "string" || !/^(https?|webcal):\/\//i.test(c.url)) errs.push(`${where}.url must be an https:// or webcal:// link to an .ics feed`);
        if (c?.headers !== undefined && (typeof c.headers !== "object" || Array.isArray(c.headers))) errs.push(`${where}.headers must be a mapping`);
        if (!((parseDuration(c?.every ?? "15m") ?? 0) >= 5 * 60_000)) errs.push(`${where}.every must be a duration of at least 5m, like "15m"`);
      }
  }
  if (cfg.holidays !== undefined) {
    const h = cfg.holidays;
    if (!(typeof h?.country === "string" && /^[a-z]{2}$/i.test(h.country))) errs.push('holidays.country must be a two-letter country code, like "DE"');
    if (h?.region !== undefined && !(typeof h.region === "string" && /^[a-z]{2}-[a-z0-9]{1,3}$/i.test(h.region))) errs.push('holidays.region must be a subdivision code like "DE-BY"');
    if (h?.school !== undefined && typeof h.school !== "boolean") errs.push("holidays.school must be true or false");
    if (!((parseDuration(h?.every ?? "1d") ?? 0) >= 3_600_000)) errs.push('holidays.every must be a duration of at least 1h, like "1d"');
  }

  if (cfg.ups !== undefined) {
    if (!cfg.ups || typeof cfg.ups !== "object" || Array.isArray(cfg.ups) || !Object.keys(cfg.ups).length)
      errs.push('ups needs at least one UPS, like { main: { host: "192.168.1.5", ups: "ups" } }');
    else
      for (const [name, u] of Object.entries(cfg.ups)) {
        upsNames.add(name);
        const where = `ups.${name}`;
        if (!u || typeof u.host !== "string" || !/^[^\s:]+(:\d{1,5})?$/.test(u.host)) errs.push(`${where}.host must be the NUT server, host or host:port (default port 3493)`);
        if (u?.ups !== undefined && !(typeof u.ups === "string" && /^[\w.-]+$/.test(u.ups))) errs.push(`${where}.ups must be the UPS name in NUT, like "ups" (upsc -l lists them)`);
        if (!((parseDuration(u?.every ?? "5s") ?? 0) >= 1000)) errs.push(`${where}.every must be a duration of at least 1s, like "5s"`);
      }
  }

  if (cfg.water !== undefined) {
    const w = cfg.water;
    if (!w?.gauges || typeof w.gauges !== "object" || Array.isArray(w.gauges) || !Object.keys(w.gauges).length)
      errs.push('water.gauges needs at least one gauge, like { rhine: { source: pegelonline, station: "KÖLN" } }');
    else
      for (const [name, g] of Object.entries(w.gauges)) {
        gaugeNames.add(name);
        if (!g || !["pegelonline", "ea", "usgs"].includes(g.source)) errs.push(`water.gauges.${name}.source must be pegelonline, ea or usgs`);
        if (!g || !(typeof g.station === "string" && g.station.trim())) errs.push(`water.gauges.${name}.station must be the station (PEGELONLINE name or UUID, EA station id, USGS site number)`);
      }
    if (!((parseDuration(w?.every ?? "15m") ?? 0) >= 5 * 60_000)) errs.push('water.every must be a duration of at least 5m, like "15m"');
  }

  if (cfg.stocks !== undefined) {
    const st = cfg.stocks;
    if (!st?.symbols || typeof st.symbols !== "object" || Array.isArray(st.symbols) || !Object.keys(st.symbols).length)
      errs.push('stocks.symbols needs at least one symbol, like { dax: "^GDAXI", apple: AAPL }');
    else
      for (const [name, sym] of Object.entries(st.symbols)) {
        stockNames.add(name);
        if (!(typeof sym === "string" && sym.trim())) errs.push(`stocks.symbols.${name} must be a Yahoo Finance symbol like AAPL, SAP.DE, "^GDAXI" or BTC-EUR`);
      }
    if (!((parseDuration(st?.every ?? "5m") ?? 0) >= 60_000)) errs.push('stocks.every must be a duration of at least 1m, like "5m"');
  }

  if (cfg.persist !== undefined) {
    const p = cfg.persist as unknown;
    if (!isMap(p)) errs.push("persist must be a mapping like { paused: false, maxAge: 7d } ({} for the defaults)");
    else {
      for (const k of Object.keys(p)) if (k !== "paused" && k !== "maxAge") errs.push(`persist has an unknown field "${k}" (paused, maxAge)`);
      if (p.paused !== undefined && typeof p.paused !== "boolean") errs.push("persist.paused must be true or false");
      if (p.maxAge !== undefined && !((parseDuration(p.maxAge as string) ?? 0) >= 60_000)) errs.push('persist.maxAge must be a duration of at least 1m, like "7d"');
    }
  }
  if (cfg.updates !== undefined) {
    const u = cfg.updates;
    if (!isMap(cfg.updates)) errs.push("updates must be a mapping like { check: false }");
    else {
      if (u.check !== undefined && typeof u.check !== "boolean") errs.push("updates.check must be true or false");
      if (u.every !== undefined && !((parseDuration(u.every) ?? 0) >= 3_600_000)) errs.push('updates.every must be a duration of at least 1h, like "24h"');
    }
  }

  if (cfg.onvif !== undefined) {
    if (!isMap(cfg.onvif) || !Object.keys(cfg.onvif).length) errs.push('onvif needs at least one device, like { frontdoor: { host: 192.168.1.50, user: admin, password: "${CAM_PASSWORD}" } }');
    else
      for (const [name, d] of Object.entries(cfg.onvif)) {
        onvifNames.add(name);
        const where = `onvif.${name}`;
        if (!(typeof d?.host === "string" && /^(\[[0-9a-f:.]+\]|[^\s:/\[\]]+|[0-9a-f:]+)$/i.test(d.host))) errs.push(`${where}.host must be an IP address or hostname (port separately: port: 8000)`);
        if (d?.port !== undefined && !(Number.isInteger(d.port) && d.port >= 1 && d.port <= 65535)) errs.push(`${where}.port must be a port number like 80 or 8000`);
        if (d?.user !== undefined && typeof d.user !== "string") errs.push(`${where}.user must be text`);
        if (d?.password !== undefined && typeof d.password !== "string") errs.push(`${where}.password must be text; use "\${VAR}"`);
        if (d?.password !== undefined && d.user === undefined) errs.push(`${where}: password without user`);
        if (d?.path !== undefined && !(typeof d.path === "string" && d.path.startsWith("/"))) errs.push(`${where}.path must start with /, like "/onvif/device_service"`);
      }
  }

  if (cfg.mail !== undefined) {
    if (!isMap(cfg.mail) || !Object.keys(cfg.mail).length)
      errs.push('mail needs at least one account, like { home: { user: alerts@example.com, password: "${MAIL_PASSWORD}", smtp: { host: smtp.example.com } } }');
    else
      for (const [name, a] of Object.entries(cfg.mail)) {
        const where = `mail.${name}`;
        if (!isMap(a)) {
          errs.push(`${where} must be a mapping with smtp and/or imap`);
          continue;
        }
        if (a.ca !== undefined) {
          const e = caFileError(a.ca);
          if (e) errs.push(`${where}.ca ${e}`);
        }
        if (!isMap(a.smtp) && !isMap(a.imap)) errs.push(`${where} needs smtp (for the email action) and/or imap (for mail triggers), like smtp: { host: smtp.example.com }`);
        if (a.user !== undefined && typeof a.user !== "string") errs.push(`${where}.user must be text`);
        if (a.password !== undefined && typeof a.password !== "string") errs.push(`${where}.password must be text; use "\${VAR}"`);
        if (a.from !== undefined && !(typeof a.from === "string" && parseAddress(a.from))) errs.push(`${where}.from must be an address like "KNX <alerts@example.com>"`);
        if (isMap(a.smtp) && a.from === undefined && !(typeof a.user === "string" && parseAddress(a.user)))
          errs.push(`${where}: smtp needs a sender: from, or a user that is an email address`);
        for (const kind of ["smtp", "imap"] as const) {
          if (a[kind] === undefined) continue;
          const at = `${where}.${kind}`;
          if (!isMap(a[kind])) {
            errs.push(`${at} must be a mapping like { host: ${kind}.example.com }`);
            continue;
          }
          const sv = a[kind] as unknown as ImapServerConfig;
          if (!(typeof sv.host === "string" && /^(\[[0-9a-f:.]+\]|[^\s:/\[\]]+|[0-9a-f:]+)$/i.test(sv.host))) errs.push(`${at}.host must be an IP address or hostname (port separately)`);
          if (sv.port !== undefined && !(Number.isInteger(sv.port) && sv.port >= 1 && sv.port <= 65535)) errs.push(`${at}.port must be a port number like ${kind === "smtp" ? "465 or 587" : "993"}`);
          if (sv.tls !== undefined && !["implicit", "starttls", "none"].includes(sv.tls)) errs.push(`${at}.tls must be implicit, starttls or none`);
          if (sv.user !== undefined && typeof sv.user !== "string") errs.push(`${at}.user must be text`);
          if (sv.password !== undefined && typeof sv.password !== "string") errs.push(`${at}.password must be text; use "\${VAR}"`);
          if (sv.timeout !== undefined && !((parseDuration(sv.timeout) ?? 0) >= 1000)) errs.push(`${at}.timeout must be a duration like "30s"`);
          if (sv.ca !== undefined) {
            const e = caFileError(sv.ca);
            if (e) errs.push(`${at}.ca ${e}`);
          }
          const password = sv.password ?? a.password;
          const user = sv.user ?? a.user;
          if (password !== undefined && user === undefined) errs.push(`${at}: password without user`);
          if (kind === "imap" && user === undefined) errs.push(`${at} needs a login: user and password`);
          if (sv.tls === "none" && password !== undefined) errs.push(`${at}: tls none would send the password unencrypted; use implicit or starttls`);
          if (kind === "imap") {
            const im = sv;
            if (im.idle !== undefined && typeof im.idle !== "boolean") errs.push(`${at}.idle must be true or false`);
            if (im.every !== undefined && !((parseDuration(im.every) ?? 0) >= 10_000)) errs.push(`${at}.every must be a duration of at least 10s, like "1m"`);
          }
        }
      }
  }
  /** The account a mail trigger / email action uses: its own, else the only one with that server. */
  if (cfg.speech !== undefined) checkSpeech(cfg, (m) => errs.push(m));
  if (cfg.entities !== undefined || cfg.mqtt?.discovery !== undefined) checkEntities(cfg, (m) => errs.push(m));
  if (cfg.callMonitor !== undefined) {
    const c = cfg.callMonitor;
    if (!isMap(c)) errs.push("callMonitor must be a mapping like { host: 192.168.178.1 }");
    else {
      if (!(typeof c.host === "string" && /^(\[[0-9a-f:.]+\]|[^\s:/\[\]]+|[0-9a-f:]+)$/i.test(c.host))) errs.push("callMonitor.host must be an IP address or hostname (port separately: port: 1012)");
      if (c.port !== undefined && !(Number.isInteger(c.port) && c.port >= 1 && c.port <= 65535)) errs.push("callMonitor.port must be a port number like 1012");
    }
  }

  if (cfg.webhooks !== undefined) {
    if (!isMap(cfg.webhooks)) errs.push('webhooks must be a mapping like { doorbell: { token: "${DOORBELL_TOKEN}" } }');
    else
      for (const [name, h] of Object.entries(cfg.webhooks)) {
        hookNames.add(name);
        if (!/^[A-Za-z0-9_-]+$/.test(name)) errs.push(`webhooks.${name}: the name is part of the URL (/hooks/${name}): letters, digits, - and _ only`);
        if (!(typeof h?.token === "string" && h.token.length >= 16)) errs.push(`webhooks.${name}.token must be at least 16 characters (openssl rand -hex 32); use "\${VAR}"`);
        if (h?.get !== undefined && typeof h.get !== "boolean") errs.push(`webhooks.${name}.get must be true or false`);
      }
  }

  if (cfg.notify !== undefined) {
    const n = cfg.notify;
    if (!isMap(n)) errs.push('notify must be a mapping like { targets: { phone: { ntfy: { topic: "${NTFY_TOPIC}" } } } }');
    else {
      if (n.ackUrl !== undefined && !isUrl(n.ackUrl)) errs.push("notify.ackUrl must be the public http(s) base URL of this server, like https://knx.example.org");
      if (n.timeout !== undefined && !parseDuration(n.timeout)) errs.push('notify.timeout must be a duration like "10s"');
      if (!isMap(n.targets) || !Object.keys(n.targets).length) errs.push("notify.targets needs at least one target, like { phone: { ntfy: { topic: ... } } }");
      else
        for (const [name, t] of Object.entries(n.targets)) {
          const where = `notify.targets.${name}`;
          const kinds = isMap(t) ? NOTIFY_PROVIDERS.filter((k) => t[k] !== undefined) : [];
          if (kinds.length !== 1) {
            errs.push(`${where} needs exactly one provider: ${NOTIFY_PROVIDERS.join(", ")}`);
            continue;
          }
          targetKinds.set(name, kinds[0]!);
          checkNotifyTarget(t, (m) => errs.push(`${where}.${kinds[0]}: ${m}`));
          if (t.quiet !== undefined) checkQuiet(t.quiet, !!cfg.location, (m) => errs.push(`${where}.quiet: ${m}`));
        }
    }
  }

  if (cfg.rss !== undefined) {
    if (!isMap(cfg.rss)) errs.push("rss must be a mapping like { news: { url: https://example.org/feed.xml } }");
    else
      for (const [name, f] of Object.entries(cfg.rss)) {
        feedNames.add(name);
        if (!isUrl(f?.url)) errs.push(`rss.${name}.url must be an http(s) URL of an RSS or Atom feed`);
        if (!((parseDuration(f?.every ?? "15m") ?? 0) >= 5 * 60_000)) errs.push(`rss.${name}.every must be a duration of at least 5m, like "15m"`);
      }
  }

  if (cfg.departures !== undefined) {
    const d = cfg.departures;
    if (d?.provider !== undefined && d.provider !== "motis" && d.provider !== "hafas") errs.push("departures.provider must be motis or hafas");
    if (d?.provider === "hafas" && d.url === undefined) errs.push("departures.url is required for provider hafas, e.g. https://v6.vbb.transport.rest");
    if (d?.url !== undefined && !isUrl(d.url)) errs.push("departures.url must be an http(s) URL");
    if (!((parseDuration(d?.every ?? "2m") ?? 0) >= 60_000)) errs.push('departures.every must be a duration of at least 1m, like "2m"');
    if (!isMap(d?.stops) || !Object.keys(d.stops).length) errs.push("departures.stops needs at least one stop: { name: { stop: <stop id> } }");
    else
      for (const [name, s] of Object.entries(d.stops)) {
        watchNames.add(name);
        if (!(typeof s?.stop === "string" && s.stop.trim())) errs.push(`departures.stops.${name}.stop must be the provider's stop id`);
        for (const k of ["line", "direction"] as const) if (s?.[k] !== undefined && !(typeof s[k] === "string" && s[k].trim())) errs.push(`departures.stops.${name}.${k} must be text`);
        if (s?.walk !== undefined && parseDuration(s.walk) === null) errs.push(`departures.stops.${name}.walk must be a duration like "5m"`);
      }
  }

  if (cfg.variables !== undefined) {
    if (!Object.keys(vars).length) errs.push("variables needs at least one variable, like { mode: { values: [home, away, vacation], default: home } }");
    for (const [name, d] of Object.entries(vars)) {
      const where = `variables.${name}`;
      if (!/^[\w-]+$/.test(name)) errs.push(`${where}: name may only use letters, digits, _ and -`);
      if (d === null || d === undefined) continue; // { guests: } = any value, no default
      if (typeof d !== "object" || Array.isArray(d)) {
        errs.push(`${where} must be a mapping like { values: [home, away], default: home } (or empty)`);
        continue;
      }
      if (d.values !== undefined && !(Array.isArray(d.values) && d.values.length && d.values.every(scalar))) errs.push(`${where}.values must be a list of text, numbers or true/false`);
      if (d.default !== undefined && !scalar(d.default)) errs.push(`${where}.default must be text, a number or true/false`);
      else if (d.default !== undefined && Array.isArray(d.values) && !d.values.includes(d.default)) errs.push(`${where}.default must be one of values`);
    }
  }

  if (cfg.powerLimit !== undefined) {
    const p = cfg.powerLimit;
    if (!p || (p.ga === undefined) === (p.mqtt === undefined)) errs.push("powerLimit needs ga (the control box's relay contact on a binary input) or mqtt (a bridge's topic), one of them");
    else if (p.ga !== undefined) {
      if (!knx) errs.push(`powerLimit: ${needsKnx("a ga")}`);
      if (typeof p.ga !== "string" || !GROUP_ADDR.test(p.ga)) errs.push("powerLimit.ga must be a group address like 0/7/5");
      else if (!cfg.groupAddresses?.[p.ga]) errs.push(`powerLimit.ga ${p.ga} must be listed in groupAddresses (its DPT decodes the value)`);
      if (p.interface && !names.has(p.interface)) errs.push(`powerLimit: unknown interface "${p.interface}"`);
    } else {
      if (!cfg.mqtt) errs.push('powerLimit.mqtt needs the top-level "mqtt" config');
      if (!p.mqtt || typeof p.mqtt.topic !== "string" || !p.mqtt.topic || /[+#]/.test(p.mqtt.topic)) errs.push("powerLimit.mqtt.topic must be a topic without wildcards");
      for (const k of ["path", "limitPath"] as const)
        if (p.mqtt?.[k] !== undefined && !(typeof p.mqtt[k] === "string" && /^[\w-]+(\.[\w-]+)*$/.test(p.mqtt[k]!))) errs.push(`powerLimit.mqtt.${k} must be a field or dotted path like "active"`);
    }
    if (p?.invert !== undefined && typeof p.invert !== "boolean") errs.push("powerLimit.invert must be true or false");
    for (const k of ["limit", "failsafe"] as const) if (p?.[k] !== undefined && !(typeof p[k] === "number" && p[k]! >= 0)) errs.push(`powerLimit.${k} must be a number of watts, like 4200`);
    if (p?.timeout !== undefined && !((parseDuration(p.timeout) ?? 0) >= 10_000)) errs.push('powerLimit.timeout must be a duration of at least 10s, like "2m"');
  }

  if (cfg.ocpp !== undefined) {
    const o = cfg.ocpp;
    if (!isMap(o)) errs.push('ocpp must be a mapping like { port: 9000, chargers: { garage: { password: "${OCPP_PASSWORD}" } } }');
    else {
      if (o.port !== undefined && !(Number.isInteger(o.port) && o.port >= 1 && o.port <= 65535)) errs.push("ocpp.port must be a port number like 9000");
      if (o.port !== undefined && o.port === (cfg.http?.port ?? 8080)) errs.push("ocpp.port must differ from the http port");
      if (o.heartbeat !== undefined && !((parseDuration(o.heartbeat) ?? 0) >= 10_000)) errs.push('ocpp.heartbeat must be a duration of at least 10s, like "5m"');
      if (o.timeout !== undefined && !((parseDuration(o.timeout) ?? 0) >= 1000)) errs.push('ocpp.timeout must be a duration of at least 1s, like "15s"');
      if (o.idTags !== undefined && !(Array.isArray(o.idTags) && o.idTags.every((t) => typeof t === "string" && t.length >= 1 && t.length <= 20)))
        errs.push("ocpp.idTags must be a list of idTags (RFID card ids, up to 20 characters; quote them)");
      if (!isMap(o.chargers) || !Object.keys(o.chargers).length) errs.push('ocpp.chargers needs at least one charger, like { garage: { password: "${OCPP_PASSWORD}" } }');
      else {
        const ids = new Set<string>();
        for (const [name, c] of Object.entries(o.chargers)) {
          chargerNames.add(name);
          const where = `ocpp.chargers.${name}`;
          if (!isMap(c) && c !== null) {
            errs.push(`${where} must be a mapping like { id: CP001, password: "\${OCPP_PASSWORD}" }`);
            continue;
          }
          const id = c?.id ?? name;
          if (!(typeof id === "string" && /^[^\s/?#]{1,48}$/.test(id))) errs.push(`${where}.id must be the charge point id (up to 48 characters, no spaces or /)`);
          else if (ids.has(id)) errs.push(`${where}: charge point id "${id}" is used twice`);
          else ids.add(id);
          if (c?.password !== undefined && !(typeof c.password === "string" && c.password.length >= 8)) errs.push(`${where}.password must be at least 8 characters; use "\${VAR}"`);
          if (c?.idTag !== undefined && !(typeof c.idTag === "string" && c.idTag.length >= 1 && c.idTag.length <= 20)) errs.push(`${where}.idTag must be text of up to 20 characters`);
        }
      }
    }
  }
  if (cfg.history !== undefined) {
    const h = cfg.history;
    if (!h || typeof h !== "object" || Array.isArray(h)) errs.push("history must be a mapping like { record: [{ ga: 1/2/3 }], retention: 30d }");
    else {
      if (!Array.isArray(h.record) || !h.record.length) errs.push("history.record must be a list of values to record, like [{ ga: 1/2/3 }, { weather: temperature }]");
      else
        h.record.forEach((s, i) => {
          if (!s || typeof s !== "object") return errs.push(`history.record[${i}] must be a mapping like { ga: 1/2/3 }`);
          const before = errs.length;
          checkHistorySource(s, (m) => errs.push(`history.record[${i}]: ${m}`));
          const key = historyKey(s, cfg.groupAddresses);
          if (errs.length > before || !key) return;
          if (historyKeys.has(key)) errs.push(`history.record[${i}]: ${key} is recorded twice`);
          historyKeys.add(key);
        });
      const dur = (k: "retention" | "raw" | "bucket", min: number, minText: string) => {
        const v = h[k];
        if (v === undefined) return undefined;
        const ms = typeof v === "string" ? parseDuration(v) : null;
        if (ms === null || ms < min) errs.push(`history.${k} must be a duration of at least ${minText}, like "${k === "bucket" ? "5m" : k === "raw" ? "7d" : "30d"}"`);
        return ms ?? undefined;
      };
      if (h.token !== undefined && !(typeof h.token === "string" && h.token.length >= 16)) errs.push('history.token must be a string of at least 16 characters (e.g. token: "${HISTORY_TOKEN}", generate one with: openssl rand -hex 32)');
      const retention = dur("retention", 3_600_000, "1h") ?? parseDuration("30d")!;
      const raw = dur("raw", 60_000, "1m");
      const bucket = dur("bucket", 10_000, "10s") ?? parseDuration("5m")!;
      if (raw !== undefined && raw >= retention) errs.push("history.raw must be shorter than history.retention (older values are downsampled, then deleted)");
      if (h.bucket !== undefined && h.raw === undefined) errs.push("history.bucket needs history.raw (how long to keep every value before downsampling)");
      if (raw !== undefined && bucket > raw) errs.push("history.bucket must not be longer than history.raw");
    }
  }


  if (cfg.maintenance !== undefined) {
    if (!isMap(cfg.maintenance) || !Object.keys(cfg.maintenance).length)
      errs.push("maintenance needs at least one item, like { filter: { ga: Ventilation fan, runtime: 500h } }");
    else {
      if (!knx) errs.push(`maintenance: ${needsKnx("a maintenance counter")}`);
      for (const [id, m] of Object.entries(cfg.maintenance)) {
        maintenanceNames.add(id);
        const where = `maintenance.${id}`;
        if (!/^[\w-]+$/.test(id)) errs.push(`${where}: the id may only use letters, digits, _ and -`);
        if (!isMap(m)) {
          errs.push(`${where} must be a mapping like { ga: Ventilation fan, runtime: 500h }`);
          continue;
        }
        if (typeof m.ga !== "string" || !GROUP_ADDR.test(m.ga)) errs.push(`${where}.ga must be a group address (or its name)`);
        else if (!cfg.groupAddresses?.[m.ga]) errs.push(`${where}: ${m.ga} must be listed in groupAddresses (its DPT decodes the value)`);
        if (m.interface !== undefined && !names.has(m.interface)) errs.push(`${where}: unknown interface "${m.interface}"`);
        if (m.name !== undefined && !(typeof m.name === "string" && m.name.trim())) errs.push(`${where}.name must be text`);
        if (m.above !== undefined && !(typeof m.above === "number" && Number.isFinite(m.above))) errs.push(`${where}.above must be a number`);
        if (m.runtime === undefined && m.cycles === undefined) errs.push(`${where}: give runtime (like "500h"), cycles (like 200) or both`);
        if (m.runtime !== undefined && !(((typeof m.runtime === "string" ? parseDuration(m.runtime) : null) ?? 0) >= 60_000)) errs.push(`${where}.runtime must be a duration of at least 1m, like "500h"`);
        if (m.cycles !== undefined && !(Number.isInteger(m.cycles) && m.cycles >= 1)) errs.push(`${where}.cycles must be a whole number from 1`);
        if (m.remind !== undefined && !(((typeof m.remind === "string" ? parseDuration(m.remind) : null) ?? 0) >= 3_600_000)) errs.push(`${where}.remind must be a duration of at least 1h, like "7d"`);
      }
    }
  }
  if (cfg.appliances !== undefined) {
    if (!isMap(cfg.appliances) || !Object.keys(cfg.appliances).length)
      errs.push("appliances needs at least one appliance, like { washer: { ga: 4/1/10, start: 10, finish: 5 } }");
    else
      for (const [name, a] of Object.entries(cfg.appliances)) {
        applianceNames.add(name);
        const where = `appliances.${name}`;
        if (!/^[\w-]+$/.test(name)) errs.push(`${where}: name may only use letters, digits, _ and -`);
        if (!isMap(a)) {
          errs.push(`${where} must be a mapping like { ga: 4/1/10, start: 10, finish: 5 }`);
          continue;
        }
        const sources = (["ga", "mqtt", "modbus", "http"] as const).filter((k) => a[k] !== undefined);
        if (sources.length !== 1) errs.push(`${where}: give exactly one power source: ga, mqtt, modbus or http`);
        const checkGa = (ga: unknown, iface: unknown, what: string) => {
          if (!knx) errs.push(`${where}: ${needsKnx(what)}`);
          if (typeof ga !== "string" || !GROUP_ADDR.test(ga)) errs.push(`${where}: ${what} must be a group address like 4/1/10`);
          else if (!cfg.groupAddresses?.[ga]) errs.push(`${where}: ${ga} must be listed in groupAddresses (its DPT decodes the value)`);
          if (iface !== undefined && !names.has(iface as string)) errs.push(`${where}: unknown interface "${iface}"`);
        };
        const dotted = (v: unknown) => typeof v === "string" && /^[\w-]+(\.[\w-]+)*$/.test(v);
        if (a.ga !== undefined) checkGa(a.ga, a.interface, "ga");
        else if (a.interface !== undefined) errs.push(`${where}: interface only goes with ga`);
        if (a.mqtt !== undefined) {
          if (!cfg.mqtt) errs.push(`${where}.mqtt needs the top-level "mqtt" config`);
          if (!isMap(a.mqtt) || typeof a.mqtt.topic !== "string" || !a.mqtt.topic || /[+#]/.test(a.mqtt.topic)) errs.push(`${where}.mqtt.topic must be a topic without wildcards`);
          if (isMap(a.mqtt) && a.mqtt.path !== undefined && !dotted(a.mqtt.path)) errs.push(`${where}.mqtt.path must be a field or dotted path like "ENERGY.Power"`);
        }
        if (a.modbus !== undefined) {
          if (!isMap(a.modbus)) errs.push(`${where}.modbus must be a mapping like { host: 192.168.1.70, register: 30775, kind: input, format: int32 }`);
          else checkModbusSource(a.modbus as ModbusSource, (m) => errs.push(`${where}: ${m}`));
        }
        if (a.http !== undefined) {
          const h = a.http;
          if (!isMap(h) || !isUrl(h.url)) errs.push(`${where}.http.url must be an http(s) URL`);
          if (isMap(h) && h.path !== undefined && !dotted(h.path)) errs.push(`${where}.http.path must be a field or dotted path like "apower"`);
          if (isMap(h) && h.headers !== undefined && !(isMap(h.headers) && Object.values(h.headers).every((v) => typeof v === "string"))) errs.push(`${where}.http.headers must be a mapping of text values`);
          if (isMap(h) && h.timeout !== undefined && !((parseDuration(h.timeout) ?? 0) >= 100)) errs.push(`${where}.http.timeout must be a duration like "5s"`);
        }
        if (a.every !== undefined) {
          if (a.modbus === undefined && a.http === undefined) errs.push(`${where}: every is for modbus/http sources (ga and mqtt deliver on their own)`);
          if (!((parseDuration(a.every) ?? 0) >= 1000)) errs.push(`${where}.every must be a duration of at least 1s, like "10s"`);
        }
        const watt = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
        if (!(watt(a.start) && a.start > 0)) errs.push(`${where}.start must be a number of watts > 0, like 10 (running above it)`);
        if (a.finish !== undefined && !(watt(a.finish) && a.finish > 0)) errs.push(`${where}.finish must be a number of watts > 0, like 5 (done below it)`);
        else if (a.finish !== undefined && watt(a.start) && a.finish > a.start) errs.push(`${where}.finish must not be above start`);
        if (a.standby !== undefined && !watt(a.standby)) errs.push(`${where}.standby must be a number of watts, like 0.5`);
        else if (a.standby !== undefined && watt(a.start) && a.standby >= (a.finish ?? a.start)) errs.push(`${where}.standby must be below finish (the draw of a finished but switched-on appliance is between them)`);
        for (const k of ["startAfter", "finishAfter"] as const) if (a[k] !== undefined && parseDuration(a[k]) === null) errs.push(`${where}.${k} must be a duration like "${k === "startAfter" ? "1m" : "5m"}" (or "0s")`);
        if (a.reset !== undefined) {
          const r = a.reset;
          if (!isMap(r) || (r.ga === undefined && r.after === undefined)) errs.push(`${where}.reset needs ga (door contact, button) and/or after, like { after: "2h" }`);
          else {
            if (r.ga !== undefined) checkGa(r.ga, r.interface, "reset.ga");
            else if (r.interface !== undefined || r.value !== undefined) errs.push(`${where}.reset: interface and value only go with ga`);
            if (r.after !== undefined && !((parseDuration(r.after) ?? 0) >= 1000)) errs.push(`${where}.reset.after must be a duration like "2h"`);
          }
        }
      }
  }

  if (cfg.monitors !== undefined) {
    if (!cfg.monitors || typeof cfg.monitors !== "object" || Array.isArray(cfg.monitors) || !Object.keys(cfg.monitors).length)
      errs.push('monitors needs at least one monitor, like { internet: { targets: ["1.1.1.1:443", "8.8.8.8:53"] } }');
    else
      for (const [name, m] of Object.entries(cfg.monitors)) {
        monitorNames.add(name);
        const where = `monitors.${name}`;
        if (!/^[\w-]+$/.test(name)) errs.push(`${where}: name may only use letters, digits, _ and -`);
        if (!m || !Array.isArray(m.targets) || !m.targets.length) {
          errs.push(`${where}.targets needs at least one target, like ["1.1.1.1:443"] or ["https://nas.local:5001"]`);
          continue;
        }
        for (const t of m.targets)
          if (!parseTarget(t)) errs.push(`${where}.targets: "${t}" must be host:port (TCP, e.g. 1.1.1.1:443) or an http(s):// URL (ICMP ping isn't supported)`);
        const every = parseDuration(m.every ?? "30s");
        if (!(every !== null && every >= 5000)) errs.push(`${where}.every must be a duration of at least 5s, like "30s"`);
        if (m.timeout !== undefined) {
          const timeout = parseDuration(m.timeout);
          if (!(timeout !== null && timeout >= 100)) errs.push(`${where}.timeout must be a duration like "5s"`);
          else if (every !== null && timeout >= every) errs.push(`${where}.timeout must be shorter than every`);
        }
        if (parseDuration(m.downAfter ?? "1m") === null) errs.push(`${where}.downAfter must be a duration like "1m" (or "0s")`);
        if (parseDuration(m.upAfter ?? "30s") === null) errs.push(`${where}.upAfter must be a duration like "30s" (or "0s")`);
      }
  }

  if (cfg.aircraft !== undefined) {
    const a = cfg.aircraft;
    if (!a || typeof a.url !== "string" || !/^https?:\/\//.test(a.url)) errs.push("aircraft.url must be an http(s):// URL (e.g. your receiver's tar1090/data/aircraft.json)");
    if (!((parseDuration(a?.every ?? "2s") ?? 0) >= 1000)) errs.push('aircraft.every must be a duration of at least 1s, like "2s"');
    if (!((parseDuration(a?.lostAfter ?? "30s") ?? 0) >= 1000)) errs.push('aircraft.lostAfter must be a duration of at least 1s, like "30s"');
    if (a?.center !== undefined) {
      const { latitude: lat, longitude: lng } = a.center ?? ({} as Location);
      if (!(typeof lat === "number" && lat >= -90 && lat <= 90 && typeof lng === "number" && lng >= -180 && lng <= 180))
        errs.push("aircraft.center needs latitude (-90..90) and longitude (-180..180)");
    } else if (!cfg.location) errs.push("aircraft needs a center: aircraft.center or location { latitude, longitude }");
  }

}
