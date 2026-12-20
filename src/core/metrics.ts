// Minimal Prometheus metrics (text exposition format 0.0.4), no dependencies.
// Counters are incremented where things happen; gauges are read via callbacks at scrape time.

type Labels = Record<string, string>;

const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
const fmt = (l: Labels) => {
  const parts = Object.entries(l).map(([k, v]) => `${k}="${esc(v)}"`);
  return parts.length ? `{${parts.join(",")}}` : "";
};

interface Metric {
  render(): string;
}

export class Counter implements Metric {
  private values = new Map<string, number>();
  constructor(
    readonly name: string,
    private help: string,
  ) {}

  inc(labels: Labels = {}, n = 1) {
    const k = fmt(labels);
    this.values.set(k, (this.values.get(k) ?? 0) + n);
  }

  get(labels: Labels = {}) {
    return this.values.get(fmt(labels)) ?? 0;
  }

  render() {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const [k, v] of this.values) lines.push(`${this.name}${k} ${v}`);
    return lines.join("\n");
  }
}

export class Gauge implements Metric {
  constructor(
    readonly name: string,
    private help: string,
    private collect: () => [Labels, number][],
  ) {}

  render() {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
    for (const [l, v] of this.collect()) lines.push(`${this.name}${fmt(l)} ${v}`);
    return lines.join("\n");
  }
}

const registry: Metric[] = [];
const reg = <T extends Metric>(m: T) => (registry.push(m), m);

const P = "knx_actions";
export const metrics = {
  telegrams: reg(new Counter(`${P}_telegrams_total`, "KNX telegrams received (own echoes excluded).")),
  mqttMessages: reg(new Counter(`${P}_mqtt_messages_total`, "MQTT messages received on subscribed topics.")),
  ruleFired: reg(new Counter(`${P}_rule_fired_total`, "Rules whose trigger and conditions matched and that ran.")),
  ruleTripped: reg(new Counter(`${P}_rule_tripped_total`, "Rules paused by their maxFires circuit breaker.")),
  ruleSkipped: reg(new Counter(`${P}_rule_skipped_total`, "Rules that matched but were skipped (reason=cooldown).")),
  ruleCancelled: reg(new Counter(`${P}_rule_cancelled_total`, "Rule runs canceled because the rule fired again (mode restart).")),
  polls: reg(new Counter(`${P}_polls_total`, "http/modbus trigger polls by rule and result (ok|error).")),
  actions: reg(new Counter(`${P}_actions_total`, "Actions run, by type and result (ok|error).")),
  verify: reg(new Counter(`${P}_verify_total`, "Verified writes by outcome (confirmed|confirmed_by_read|failed).")),
  presenceScans: reg(new Counter(`${P}_presence_scans_total`, "Reads of the ARP table for presence, by result (ok|error).")),
  routerPolls: reg(new Counter(`${P}_router_polls_total`, "Polls of presence routers by router and result (ok|error).")),
  owntracksMessages: reg(new Counter(`${P}_owntracks_messages_total`, "OwnTracks location/transition messages by result (accepted|inaccurate|stale|unknown|invalid|unauthorized).")),
  calls: reg(new Counter(`${P}_calls_total`, "FRITZ!Box call monitor events by event (ring|call|connect|disconnect).")),
  gridEvents: reg(new Counter(`${P}_grid_events_total`, "Grid state changes by event (down|unstable|up).")),
  gridRecoveryRestarts: reg(new Counter(`${P}_grid_recovery_restarts_total`, "Grid was recovering but a check failed or left its range before upAfter (wait restarted).")),
  modbusVerify: reg(new Counter(`${P}_modbus_verify_total`, "Modbus writes read back (verify) by result (confirmed|failed).")),
  verifyRetries: reg(new Counter(`${P}_verify_retries_total`, "Write attempts repeated because no status confirmation arrived.")),
  dryRunActions: reg(new Counter(`${P}_dry_run_actions_total`, "Actions only logged because dryRun is on, by type.")),
  speechSynth: reg(new Counter(`${P}_speech_synth_total`, "Text-to-speech engine requests by result (ok|cached|error).")),
  speeches: reg(new Counter(`${P}_speeches_total`, "say announcements by speaker and result (ok|error).")),
  maintenanceDue: reg(new Counter(`${P}_maintenance_due_total`, "Maintenance counters that became due (or were reminded), by item.")),
  priceFetches: reg(new Counter(`${P}_price_fetches_total`, "Electricity price fetches by result (ok|error).")),
  weatherFetches: reg(new Counter(`${P}_weather_fetches_total`, "Open-Meteo weather fetches by result (ok|error).")),
  monitorChecks: reg(new Counter(`${P}_monitor_checks_total`, "Reachability monitor rounds by monitor and result (ok|fail).")),
  monitorEvents: reg(new Counter(`${P}_monitor_events_total`, "Reachability monitor state changes by monitor and event (down|up).")),
  aircraftFetches: reg(new Counter(`${P}_aircraft_fetches_total`, "ADS-B aircraft list fetches by result (ok|error).")),
  renewableFetches: reg(new Counter(`${P}_renewable_fetches_total`, "Renewable share (energy-charts signal) fetches by result (ok|error).")),
  spaceFetches: reg(new Counter(`${P}_space_fetches_total`, "Kp index / ISS fetches by result (ok|error).")),
  quakeFetches: reg(new Counter(`${P}_earthquake_fetches_total`, "USGS earthquake feed fetches by result (ok|error).")),
  warningFetches: reg(new Counter(`${P}_warning_fetches_total`, "Official warning fetches by source and result (ok|error).")),
  calendarFetches: reg(new Counter(`${P}_calendar_fetches_total`, "Calendar (ICS) fetches by calendar and result (ok|error).")),
  holidayFetches: reg(new Counter(`${P}_holiday_fetches_total`, "Public/school holiday fetches by result (ok|error).")),
  upsPolls: reg(new Counter(`${P}_ups_polls_total`, "NUT UPS polls by ups and result (ok|error).")),
  waterFetches: reg(new Counter(`${P}_water_fetches_total`, "Water gauge fetches by gauge and result (ok|error).")),
  stockFetches: reg(new Counter(`${P}_stock_fetches_total`, "Stock quote fetches by symbol and result (ok|error).")),
  rssFetches: reg(new Counter(`${P}_rss_fetches_total`, "RSS/Atom feed fetches by feed and result (ok|error).")),
  departureFetches: reg(new Counter(`${P}_departure_fetches_total`, "Public transport departure fetches by result (ok|error).")),
  onvifPulls: reg(new Counter(`${P}_onvif_pulls_total`, "ONVIF event pulls by camera and result (ok|error).")),
  ocppMessages: reg(new Counter(`${P}_ocpp_messages_total`, "OCPP messages by direction (in: from the wallbox, out: commands), action and result (ok|error|rejected|timeout).")),
  ocppEnergy: reg(new Counter(`${P}_ocpp_energy_wh_total`, "Energy charged per wallbox (OCPP), Wh, added when a transaction stops.")),
  applianceRuns: reg(new Counter(`${P}_appliance_runs_total`, "Completed appliance runs (event done) by appliance.")),
  appliancePolls: reg(new Counter(`${P}_appliance_polls_total`, "Power reads of modbus/http appliances by appliance and result (ok|error).")),
  mailSent: reg(new Counter(`${P}_mail_sent_total`, "Emails sent (email action) by account and result (ok|error).")),
  mailReceived: reg(new Counter(`${P}_mail_received_total`, "New messages seen in watched IMAP mailboxes, by account.")),
  mailMatched: reg(new Counter(`${P}_mail_matched_total`, "New IMAP messages that fired at least one mail rule, by account.")),
  mailErrors: reg(new Counter(`${P}_mail_connection_errors_total`, "Mail connection errors (connect, TLS, login, timeout) by account and protocol (smtp|imap).")),
  webhookCalls: reg(new Counter(`${P}_webhook_calls_total`, "Incoming webhook calls by hook and result (ok|unauthorized|not_found|bad_request).")),
  notifications: reg(new Counter(`${P}_notifications_total`, "Push messages (notify action) by target, provider and result (ok|error).")),
  alertAcks: reg(new Counter(`${P}_alert_acks_total`, "Notify alerts acknowledged, by rule and via (link|pushover|rule).")),
  alertEscalations: reg(new Counter(`${P}_alert_escalations_total`, "Escalation steps run because a notify alert wasn't acknowledged, by rule.")),
  alertTimeouts: reg(new Counter(`${P}_alert_timeouts_total`, "Notify alerts closed without acknowledgment after the last step, by rule.")),
  stateWrites: reg(new Counter(`${P}_state_writes_total`, "Saves of the variables file (STATE_PATH) by result (ok|error).")),
  historyWrites: reg(new Counter(`${P}_history_writes_total`, "Values written to the history store (top-level history) by result (ok|error).")),
  anomalies: reg(new Counter(`${P}_anomalies_total`, "Anomalies detected by anomaly trigger rules (after their for), by rule.")),
  historyErrors: reg(new Counter(`${P}_history_errors_total`, "History store failures by operation (open|write|read|prune).")),
  mcpCalls: reg(new Counter(`${P}_mcp_calls_total`, "MCP tool calls by tool and result (ok|error|unauthorized).")),
  configReloads: reg(new Counter(`${P}_config_reloads_total`, "Config reloads by result (ok|error).")),
};

/** Register a gauge whose values are collected at scrape time. */
export function gauge(name: string, help: string, collect: () => [Labels, number][]) {
  reg(new Gauge(`${P}_${name}`, help, collect));
}

const started = Date.now() / 1000;
gauge("start_time_seconds", "Process start time, unix seconds.", () => [[{}, started]]);

export function renderMetrics(): string {
  return registry.map((m) => m.render()).join("\n") + "\n";
}
