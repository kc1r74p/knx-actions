// What the validation passes share: the config, the error list, the names each section declares and the
// checks that more than one pass needs.
import { historyKey,resolveGa,type HistorySource } from "../operators/history";
import { ANOMALY_DEFAULTS,ANOMALY_DIRECTIONS,anomalySamples,type AnomalySpec } from "../operators/anomaly";
import { type Config,type VariableConfig,isPollTrigger,parseDuration } from "./config-types";
import { hasAck,isPlaceholder,checkWeatherField,isMapping,isMap,scalar } from "./config-validate-util";

export function validationContext(cfg: Config, errs: string[]) {
  // without interfaces knx-actions runs as a plain rule engine (MQTT, HTTP, Modbus, schedules, ...)
  const knx = Array.isArray(cfg.knxInterfaces) && cfg.knxInterfaces.length > 0;
  const needsKnx = (what: string) => `${what} needs a KNX interface (top-level "knxInterfaces")`;
  const ruleNames = new Set((cfg.rules ?? []).map((r) => r.name));
  // filled by checkSections(), read by the rule checks that run after it
  const names = new Set<string>();
  const people = new Set<string>();
  const derivedNames = new Set(isMapping(cfg.derived) ? Object.keys(cfg.derived) : []);
  const calendarNames = new Set<string>();
  const upsNames = new Set<string>();
  const gaugeNames = new Set<string>();
  const stockNames = new Set<string>();
  const onvifNames = new Set<string>();
  const hookNames = new Set<string>();
  const targetKinds = new Map<string, string>(); // notify target -> provider
  const feedNames = new Set<string>();
  const watchNames = new Set<string>();
  const chargerNames = new Set<string>();
  const historyKeys = new Set<string>();
  const maintenanceNames = new Set<string>();
  const applianceNames = new Set<string>();
  const monitorNames = new Set<string>();
  const mailWith = (kind: "smtp" | "imap") => Object.entries(isMap(cfg.mail) ? cfg.mail : {}).filter(([, a]) => isMap(a) && isMap(a[kind])).map(([n]) => n);
  const mailAccount = (account: unknown, kind: "smtp" | "imap", what: string, where: string) => {
    if (!cfg.mail) return void errs.push(`${where}: ${what} needs the top-level "mail" config`);
    const ok = mailWith(kind);
    if (account !== undefined) {
      if (typeof account !== "string" || !(account in (cfg.mail as object))) errs.push(`${where}: unknown mail account "${account}" (not in mail)`);
      else if (!ok.includes(account)) errs.push(`${where}: mail account "${account}" has no ${kind} section`);
    } else if (ok.length !== 1) errs.push(`${where}: ${what} needs "account": ${ok.length ? `one of ${ok.join(", ")}` : `no mail account has ${kind}`}`);
  };
  // rules whose notify actions wait for an ack (ack action and notify trigger refer to them)
  const ackRules = new Set((cfg.rules ?? []).filter((r) => Array.isArray(r.then) && r.then.some(hasAck)).map((r) => r.name));
  const vars = (cfg.variables && typeof cfg.variables === "object" && !Array.isArray(cfg.variables) ? cfg.variables : {}) as Record<string, VariableConfig>;
  /** A literal value for a variable (placeholders are checked when the action runs). */
  const checkVarValue = (name: string, v: unknown, where: string) => {
    if (isPlaceholder(v)) return;
    if (!scalar(v)) return errs.push(`${where}: variable ${name} value must be text, a number or true/false`);
    const allowed = vars[name]?.values;
    if (allowed && !allowed.includes(v as string)) errs.push(`${where}: ${JSON.stringify(v)} is not one of variables.${name}.values (${allowed.join(", ")})`);
  };
  /** A history source (history.record entry, if.history): exactly one of ga ... poll, and it must exist. */
  const SOURCE_KINDS = ["ga", "weather", "space", "ups", "water", "stock", "poll"] as const;
  const checkHistorySource = (s: HistorySource, err: (m: string) => void) => {
    const kinds = SOURCE_KINDS.filter((k) => s[k] !== undefined);
    if (kinds.length !== 1) return err(`needs exactly one of ${SOURCE_KINDS.join(", ")} (got ${kinds.join(", ") || "none"})`);
    const kind = kinds[0]!;
    const name = s[kind];
    if (typeof name !== "string" || !name.trim()) return err(`${kind} must be text`);
    if (s.field !== undefined && !["ups", "water", "stock"].includes(kind)) err(`field only goes with ups, water or stock`);
    if (kind === "ga") {
      if (!knx) err(needsKnx("a ga"));
      const ga = resolveGa(name, cfg.groupAddresses);
      if (!ga) err(`ga "${name}" is neither a group address nor a name in groupAddresses`);
      else if (!cfg.groupAddresses?.[ga]) err(`${ga} must be listed in groupAddresses (its DPT decodes the value)`);
    } else if (kind === "weather" || kind === "space") {
      if (!cfg[kind]) err(`${kind} needs the top-level "${kind}" config`);
      else checkWeatherField(name, cfg, err, kind);
    } else if (kind === "ups") {
      if (!upsNames.has(name)) err(`unknown ups "${name}" (not in ups)`);
      if (!(typeof s.field === "string" && s.field)) err('ups needs "field", like battery.charge');
    } else if (kind === "water") {
      if (!gaugeNames.has(name)) err(`unknown gauge "${name}" (not in water.gauges)`);
      if (s.field !== undefined && s.field !== "level" && s.field !== "trend") err("water field must be level or trend");
    } else if (kind === "stock") {
      if (!stockNames.has(name)) err(`unknown symbol "${name}" (not in stocks.symbols)`);
      if (s.field !== undefined && s.field !== "price" && s.field !== "change") err("stock field must be price or change");
    } else {
      const r = (cfg.rules ?? []).find((x) => x?.name === name);
      if (!r || !isPollTrigger(r.when)) err(`poll: "${name}" must be the name of a rule with an http, modbus, snmp or p1 trigger`);
    }
  };
  const historyRetention = (typeof cfg.history?.retention === "string" && parseDuration(cfg.history.retention)) || parseDuration("30d")!;
  /** An anomaly spec (trigger or if.anomaly entry): a recorded source and how unusual is unusual. */
  const checkAnomaly = (a: AnomalySpec, at: string) => {
    if (!cfg.history) errs.push(`${at} needs the top-level "history" config (it learns from the recorded values)`);
    const before = errs.length;
    checkHistorySource(a, (m) => errs.push(`${at}: ${m}`));
    const key = historyKey(a, cfg.groupAddresses);
    if (errs.length === before && key && cfg.history && !historyKeys.has(key)) errs.push(`${at}: ${key} is not recorded (add it to history.record)`);
    if (a.direction !== undefined && !ANOMALY_DIRECTIONS.includes(a.direction)) errs.push(`${at}: direction must be one of: ${ANOMALY_DIRECTIONS.join(", ")}`);
    if (a.sigma !== undefined && !(typeof a.sigma === "number" && a.sigma > 0)) errs.push(`${at}: sigma must be a number above 0, like 3`);
    if (a.factor !== undefined && !(typeof a.factor === "number" && a.factor > 1)) errs.push(`${at}: factor must be a number above 1, like 2`);
    if (a.min !== undefined && !(typeof a.min === "number" && a.min >= 0)) errs.push(`${at}: min must be a number of at least 0 (in the value's unit)`);
    if (a.weekend !== undefined && typeof a.weekend !== "boolean") errs.push(`${at}: weekend must be true or false`);
    const window = typeof (a.window ?? ANOMALY_DEFAULTS.window) === "string" ? parseDuration(a.window ?? ANOMALY_DEFAULTS.window) : null;
    if (!(window !== null && window >= 60_000 && window <= 86_400_000)) errs.push(`${at}: window must be a duration from 1m to 24h, like "15m"`);
    const learn = typeof (a.learn ?? ANOMALY_DEFAULTS.learn) === "string" ? parseDuration(a.learn ?? ANOMALY_DEFAULTS.learn) : null;
    if (!(learn !== null && learn >= 86_400_000)) return errs.push(`${at}: learn must be a duration of at least 1d, like "14d"`);
    if (cfg.history && learn > historyRetention) errs.push(`${at}: learn (${a.learn ?? ANOMALY_DEFAULTS.learn}) is longer than history.retention: older values are deleted`);
    const days = Math.round(learn / 86_400_000);
    const most = a.weekend ? Math.floor((days * 2) / 7) : days; // weekend: true learns each day type from its own days only
    const samples = anomalySamples(a);
    if (!(Number.isInteger(samples) && samples >= 1)) errs.push(`${at}: samples must be a whole number of at least 1, like 7`);
    else if (samples > most)
      errs.push(`${at}: samples ${samples} can't be reached: learn ${a.learn ?? ANOMALY_DEFAULTS.learn} has ${most}${a.weekend ? " weekend" : ""} days (learn longer or lower samples)`);
  };
  return { cfg, errs, knx, needsKnx, ruleNames, names, people, derivedNames, calendarNames, upsNames, gaugeNames, stockNames, onvifNames, hookNames, targetKinds, feedNames, watchNames, chargerNames, historyKeys, maintenanceNames, applianceNames, monitorNames, mailWith, mailAccount, ackRules, vars, checkVarValue, SOURCE_KINDS, checkHistorySource, historyRetention, checkAnomaly };
}

export type ValidationContext = ReturnType<typeof validationContext>;
