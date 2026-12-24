// The actions of `then`.
import { isIP } from "node:net";
import { isMac } from "../integrations/wol";
import { recipients } from "../integrations/mail";
import { isWritable,parsePoint,writableNames } from "../integrations/sunspec";
import { type Action,type ModbusTarget,NOTIFY_PRIORITIES,type NotifyEscalation,OCPP_COMMANDS,type OcppCommand,parseDuration,conditionBlocks } from "./config-types";
import { hasAck,isPlaceholder,checkSay,checkSocket,checkSound,checkFade,checkWled,checkHue,checkModbus,checkModbusSource,isMapping,isMap,isUrl } from "./config-validate-util";
import type { ValidationContext } from "./config-validate-context";
import type { conditionChecker } from "./config-validate-conditions";

export function actionChecker(v: ValidationContext, checkIf: ReturnType<typeof conditionChecker>["checkIf"]) {
  const { cfg, errs, knx, needsKnx, ruleNames, names, targetKinds, chargerNames, maintenanceNames, mailAccount, ackRules, vars, checkVarValue } = v;
  const checkAction = (a: Action, where: string) => {
    if (!knx && (a.action === "write" || a.action === "read" || a.action === "fade")) errs.push(`${where}: ${needsKnx(`${a.action} action`)}`);
    if ((a.action === "write" || a.action === "read" || a.action === "fade") && a.interface && !names.has(a.interface))
      errs.push(`${where}: unknown interface "${a.interface}"`);
    if (a.action === "fade") checkFade(a, cfg, (m) => errs.push(`${where}: ${m}`));
    if (a.action === "serviced" && !maintenanceNames.has(a.item)) errs.push(`${where}: serviced: unknown maintenance item "${a.item}" (not in maintenance)`);
    if (a.action === "write" && !a.dpt && !cfg.groupAddresses?.[a.ga])
      errs.push(`${where}: write to ${a.ga} needs a dpt (inline or in groupAddresses)`);
    if (a.action === "write" && a.verify) {
      const v = a.verify;
      if (!cfg.groupAddresses?.[v.ga]) errs.push(`${where}: verify status GA ${v.ga} must be listed in groupAddresses`);
      if (v.interface && !names.has(v.interface)) errs.push(`${where}: unknown verify interface "${v.interface}"`);
      if (v.timeout !== undefined && !parseDuration(v.timeout)) errs.push(`${where}: verify.timeout must be a duration like "5s"`);
      if (v.retries !== undefined && !(Number.isInteger(v.retries) && v.retries >= 0))
        errs.push(`${where}: verify.retries must be an integer >= 0`);
    }
    if (a.action === "write" && a.verify?.onFail) {
      if (!Array.isArray(a.verify.onFail)) errs.push(`${where}: verify.onFail must be a list of actions`);
      else for (const f of a.verify.onFail) checkAction(f, `${where} onFail`);
    }
    if (a.action === "webhook") {
      if (!/^https?:\/\//.test(a.url ?? "")) errs.push(`${where}: webhook url must start with http:// or https://`);
      if (a.timeout !== undefined && !parseDuration(a.timeout)) errs.push(`${where}: webhook timeout must be a duration like "10s"`);
    }
    if ((a.action === "notify" || a.action === "email") && a.attach !== undefined) {
      const names = isMapping(cfg.snapshots) ? Object.keys(cfg.snapshots) : [];
      if (!cfg.snapshots) errs.push(`${where}: ${a.action} attach needs the top-level "snapshots" config`);
      else if (typeof a.attach !== "string" || isPlaceholder(a.attach)) errs.push(`${where}: ${a.action} attach must be a name of snapshots (no placeholder), one of: ${names.join(", ")}`);
      else if (!names.includes(a.attach)) errs.push(`${where}: ${a.action} attach: unknown snapshot "${a.attach}" (snapshots has: ${names.join(", ")})`);
    }
    if (a.action === "notify") {
      const err = (m: string) => errs.push(`${where}: notify ${m}`);
      const checkTo = (to: unknown, at: string) => {
        const list = Array.isArray(to) ? to : [to];
        if (!list.length || list.some((x) => typeof x !== "string" || !x)) return err(`${at} must be a target name or a list of them`);
        if (!cfg.notify) return err('needs the top-level "notify" config');
        for (const x of list as string[]) if (!targetKinds.has(x)) err(`${at}: unknown target "${x}" (not in notify.targets)`);
      };
      checkTo(a.to, "to");
      if (!(typeof a.message === "string" && a.message.trim())) err('needs "message"');
      if (a.title !== undefined && typeof a.title !== "string") err("title must be text");
      if (a.priority !== undefined && !NOTIFY_PRIORITIES.includes(a.priority)) err(`priority must be one of: ${NOTIFY_PRIORITIES.join(", ")}`);
      if (a.click !== undefined && !(typeof a.click === "string" && (isPlaceholder(a.click) || isUrl(a.click)))) err("click must be an http(s) URL");
      if (a.tags !== undefined && !(Array.isArray(a.tags) && a.tags.every((x) => typeof x === "string"))) err("tags must be a list of text");
      if (a.ack !== undefined) {
        const k = a.ack;
        if (!isMap(k)) err('ack must be { within: "5m", escalate?: [...] }');
        else {
          if (!((parseDuration(k.within ?? "") ?? 0) >= 10_000)) err('ack.within must be a duration of at least 10s, like "5m"');
          const targets = [a.to].flat();
          if (k.escalate !== undefined) {
            if (!Array.isArray(k.escalate)) err("ack.escalate must be a list of steps: { to: partner } or { then: [actions] }");
            else
              k.escalate.forEach((st: NotifyEscalation, i) => {
                const at = `ack.escalate[${i}]`;
                if (!st || typeof st !== "object" || (st.to === undefined) === (st.then === undefined)) return err(`${at} needs to (targets) or then (actions), one of them`);
                if (st.after !== undefined && !((parseDuration(String(st.after)) ?? 0) >= 10_000)) err(`${at}.after must be a duration of at least 10s, like "5m"`);
                if (st.to !== undefined) {
                  checkTo(st.to, `${at}.to`);
                  targets.push(...[st.to].flat());
                }
                if (st.then !== undefined) {
                  if (!Array.isArray(st.then) || !st.then.length) err(`${at}.then must be a list of actions`);
                  else
                    for (const x of st.then) {
                      if (hasAck(x)) err(`${at}.then: a notify inside an escalation can't wait for an ack itself`);
                      checkAction(x, `${where} escalate`);
                    }
                }
              });
          }
          const linked = targets.filter((t) => typeof t === "string" && ["ntfy", "telegram", "gotify"].includes(targetKinds.get(t) ?? ""));
          if (linked.length && !cfg.notify?.ackUrl)
            err(`ack with ${[...new Set(linked)].join(", ")} needs notify.ackUrl (the public URL of this server for the acknowledge link)`);
        }
      }
    }
    if (a.action === "ack") {
      if (!ruleNames.has(a.rule)) errs.push(`${where}: ack action: unknown rule "${a.rule}"`);
      else if (!ackRules.has(a.rule)) errs.push(`${where}: ack action: rule "${a.rule}" has no notify action with ack`);
    }
    if (a.action === "email") {
      mailAccount(a.account, "smtp", "email action", where);
      const to = Array.isArray(a.to) ? a.to : [a.to];
      if (!to.length || !to.every((t) => typeof t === "string" && t.trim())) errs.push(`${where}: email needs "to", an address or a list of them`);
      else
        for (const t of to)
          if (!isPlaceholder(t))
            try {
              recipients(t);
            } catch {
              errs.push(`${where}: email to "${t}" is not an address like a@example.com or "Name <a@example.com>"`);
            }
      if (typeof a.subject !== "string" || !a.subject.trim()) errs.push(`${where}: email needs "subject"`);
      if (a.body !== undefined && typeof a.body !== "string") errs.push(`${where}: email body must be text (use | for several lines)`);
    }
    if (a.action === "say") checkSay(a, cfg, (m) => errs.push(`${where}: ${m}`));
    if (a.action === "sound") checkSound(a, cfg, (m) => errs.push(`${where}: ${m}`));
    if (a.action === "tcp" || a.action === "udp") checkSocket(a, (m) => errs.push(`${where}: ${m}`));
    if (a.action === "wled") checkWled(a, (m) => errs.push(`${where}: ${m}`));
    if (a.action === "hue") checkHue(a, (m) => errs.push(`${where}: ${m}`));
    if (a.action === "wol") {
      if (!isPlaceholder(a.mac) && !isMac(a.mac)) errs.push(`${where}: wol needs "mac", like "aa:bb:cc:dd:ee:ff"`);
      if (a.address !== undefined && isIP(a.address) !== 4)
        errs.push(`${where}: wol address must be an IPv4 broadcast address, e.g. "192.168.1.255" (hostnames don't broadcast)`);
      if (a.port !== undefined && !(Number.isInteger(a.port) && a.port > 0 && a.port < 65536)) errs.push(`${where}: wol port must be 1-65535`);
    }
    if (a.action === "repeat") {
      if (!(Number.isInteger(a.times) && a.times >= 1 && a.times <= 100)) errs.push(`${where}: repeat times must be an integer 1-100`);
      if (a.every !== undefined && parseDuration(a.every) === null) errs.push(`${where}: repeat every must be a duration like "500ms"`);
      if (!Array.isArray(a.then) || !a.then.length) errs.push(`${where}: repeat needs "then", a list of actions`);
      else for (const x of a.then) checkAction(x, `${where} repeat`);
    }
    if (a.action === "escalate") {
      if (!Array.isArray(a.steps) || !a.steps.length) errs.push(`${where}: escalate needs "steps", a list like [{ after: 30s, then: [...] }, { after: 2m, then: [...] }]`);
      else {
        let prev = -1;
        a.steps.forEach((s, i) => {
          const at = `${where} escalate step ${i + 1}`;
          const d = isMapping(s) ? parseDuration(s.after) : null;
          if (!isMapping(s) || d === null) return void errs.push(`${at}: needs "after", a duration like "30s" or "10m" (0s: at once)`);
          if (d <= prev) errs.push(`${at}: "after" must be later than the step before it (steps run in rising order)`);
          prev = d;
          const known = Object.keys(s).filter((k) => k !== "after" && k !== "then");
          if (known.length) errs.push(`${at}: unknown field "${known[0]}" (after, then)`);
          if (!Array.isArray(s.then) || !s.then.length) errs.push(`${at}: needs "then", a list of actions`);
          else for (const x of s.then) checkAction(x, `${at}`);
        });
      }
      if (a.while !== undefined) {
        if (!isMapping(a.while)) errs.push(`${where}: escalate while must be a mapping of conditions, like { state: [{ ga: 2/3/1, value: true }] }`);
        else {
          for (const c of conditionBlocks(a.while)) if (c.seen !== undefined) errs.push(`${where}: escalate while can't use "seen" (it needs a watch from the rule start): use state or variable instead`);
          checkIf(a.while, `${where} escalate while`);
        }
      }
    }
    if (a.action === "set") {
      if (!cfg.variables) errs.push(`${where}: set action needs the top-level "variables" config`);
      else if (!(a.variable in vars)) errs.push(`${where}: set: unknown variable "${a.variable}" (not in variables)`);
      else checkVarValue(a.variable, a.value, where);
      if (a.value === undefined) errs.push(`${where}: set action needs "value"`);
    }
    if (a.action === "rule") {
      if (!ruleNames.has(a.rule)) errs.push(`${where}: rule action: unknown rule "${a.rule}"`);
      if (!(typeof a.enabled === "boolean" || (typeof a.enabled === "string" && isPlaceholder(a.enabled))))
        errs.push(`${where}: rule action needs enabled: true or false (or a "{{placeholder}}")`);
    }
    if (a.action === "delay" && !parseDuration(a.for) && !/\{\{.+\}\}/.test(String(a.for))) errs.push(`${where}: delay needs "for", a duration like "5m" or "500ms"`);
    if (a.action === "modbus") {
      const err = (m: string) => errs.push(`${where}: ${m}`);
      if (a.sunspec === undefined) checkModbus(a as ModbusTarget, true, err);
      else {
        checkModbusSource(a, err);
        const p = parsePoint(a.sunspec);
        if (p && !isWritable(p.family, p.point)) err(`sunspec point "${a.sunspec}" is read-only; writable: ${writableNames(p.family) || "none in this model"}`);
      }
      if (a.value === undefined) err(`modbus action needs "value"`);
      const v = a.verify;
      if (v !== undefined && typeof v !== "boolean") {
        if (!v || typeof v !== "object" || Array.isArray(v)) err("modbus verify must be true or { after?, tolerance?, onFail? }");
        else {
          if (v.after !== undefined && parseDuration(v.after) === null) err(`modbus verify.after must be a duration like "1s"`);
          if (v.tolerance !== undefined && !(typeof v.tolerance === "number" && v.tolerance >= 0)) err("modbus verify.tolerance must be a number >= 0");
          if (v.onFail !== undefined) {
            if (!Array.isArray(v.onFail)) err("modbus verify.onFail must be a list of actions");
            else for (const fa of v.onFail) checkAction(fa, `${where} onFail`);
          }
        }
      }
    }
    if (a.action === "ocpp") {
      const err = (m: string) => errs.push(`${where}: ocpp action ${m}`);
      const lit = (v: unknown) => v !== undefined && !isPlaceholder(v);
      if (!cfg.ocpp) err('needs the top-level "ocpp" config');
      else if (!chargerNames.has(a.charger)) err(`charger "${a.charger}" is not in ocpp.chargers`);
      if (!OCPP_COMMANDS.includes(a.command)) err(`command must be one of ${OCPP_COMMANDS.join(", ")}`);
      if (a.connector !== undefined && !(Number.isInteger(a.connector) && a.connector >= 0)) err("connector must be an integer >= 0");
      if (a.command === "unlock" && a.connector === 0) err("unlock needs a connector >= 1");
      const only = (f: keyof OcppCommand, cmds: string[]) => {
        if (a[f] !== undefined && !cmds.includes(a.command)) err(`${f} only goes with command ${cmds.join(" / ")}`);
      };
      for (const f of ["limit", "gridPower", "reserve", "min", "max", "unit", "phases", "profile", "stackLevel"] as const) only(f, ["limit"]);
      only("idTag", ["start"]);
      only("hard", ["reset"]);
      if (a.command === "limit") {
        if ((a.limit === undefined) === (a.gridPower === undefined)) err("limit needs limit (A or W) or gridPower (W, + import / - export), one of them");
        if (lit(a.limit) && !(typeof a.limit === "number" && a.limit >= 0)) err("limit must be a number >= 0 (0 = pause) or a {{placeholder}}");
        if (lit(a.gridPower) && typeof a.gridPower !== "number") err("gridPower must be a number of watts or a {{placeholder}}");
        for (const f of ["reserve", "min", "max"] as const) {
          if (a[f] !== undefined && a.gridPower === undefined) err(`${f} only goes with gridPower`);
          if (a[f] !== undefined && !(typeof a[f] === "number" && a[f]! >= 0)) err(`${f} must be a number >= 0`);
        }
        if (a.unit !== undefined && a.unit !== "A" && a.unit !== "W") err("unit must be A or W");
        if (a.phases !== undefined && a.phases !== 1 && a.phases !== 3) err("phases must be 1 or 3");
        if (a.profile !== undefined && a.profile !== "default" && a.profile !== "tx") err("profile must be default (TxDefaultProfile) or tx (TxProfile)");
        if (a.stackLevel !== undefined && !(Number.isInteger(a.stackLevel) && a.stackLevel >= 0)) err("stackLevel must be an integer >= 0");
      }
      if (a.idTag !== undefined && !(typeof a.idTag === "string" && a.idTag.length >= 1 && a.idTag.length <= 20)) err("idTag must be text of up to 20 characters");
      if (a.hard !== undefined && typeof a.hard !== "boolean") err("hard must be true or false");
      if (a.timeout !== undefined && !((parseDuration(a.timeout) ?? 0) >= 1000)) err('timeout must be a duration of at least 1s, like "15s"');
    }
    if (a.action === "mqtt") {
      if (!cfg.mqtt) errs.push(`${where}: mqtt action needs the top-level "mqtt" config`);
      if (!a.topic || /[+#]/.test(a.topic)) errs.push(`${where}: mqtt action needs a topic without wildcards`);
    }
  };

  /** One `if` block; any / not nest more of them. */
  return checkAction;
}
