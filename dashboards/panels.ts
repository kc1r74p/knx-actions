// One panel list for both dashboards (Grafana and Perses). Edit here, then `bun run dashboards`.
// `$sel` in a query becomes the job/instance selector of the dashboard variables.

export type Kind = "stat" | "timeseries" | "state";
export type Unit = "none" | "seconds" | "percent";

export interface Panel {
  title: string;
  kind: Kind;
  queries: { expr: string; legend?: string }[];
  unit?: Unit;
  description?: string;
}

export interface Row {
  title: string;
  panels: Panel[];
}

const P = "knx_actions";
const SEL = `{job=~"$job", instance=~"$instance"}`;
/** `name{sel}` with extra matchers merged in, e.g. m("actions_total", 'result="error"'). */
export const m = (name: string, extra = "") => `${P}_${name}{job=~"$job", instance=~"$instance"${extra ? `, ${extra}` : ""}}`;
const inc = (name: string, by: string, extra = "") => `${by ? `sum by (${by})` : "sum"} (increase(${m(name, extra)}[$__rate_interval]))`;
const total1h = (name: string, extra = "") => `round(sum(increase(${m(name, extra)}[1h]))) or vector(0)`;

export const rows: Row[] = [
  {
    title: "Overview",
    panels: [
      { title: "Uptime", kind: "stat", unit: "seconds", queries: [{ expr: `time() - max(${P}_start_time_seconds${SEL})` }] },
      { title: "Rules fired (1h)", kind: "stat", queries: [{ expr: total1h("rule_fired_total") }] },
      { title: "Action errors (1h)", kind: "stat", queries: [{ expr: total1h("actions_total", 'result="error"') }] },
      { title: "Poll errors (1h)", kind: "stat", queries: [{ expr: total1h("polls_total", 'result="error"') }] },
      { title: "Failed verifies (1h)", kind: "stat", queries: [{ expr: total1h("verify_total", 'result="failed"') }] },
      { title: "Dry run", kind: "stat", description: "1 = actions are only logged", queries: [{ expr: `max(${m("dry_run")})` }] },
      { title: "Update available", kind: "stat", description: "1 = a newer release exists (see the latest label)", queries: [{ expr: `max by (latest) (${m("update_available")})`, legend: "{{latest}}" }] },
    ],
  },
  {
    title: "Rules",
    panels: [
      { title: "Rules fired", kind: "timeseries", queries: [{ expr: inc("rule_fired_total", "rule"), legend: "{{rule}}" }] },
      {
        title: "Rules skipped / canceled",
        kind: "timeseries",
        queries: [
          { expr: inc("rule_skipped_total", "rule, reason"), legend: "{{rule}} ({{reason}})" },
          { expr: inc("rule_cancelled_total", "rule"), legend: "{{rule}} (canceled)" },
        ],
      },
      { title: "Cooldown remaining", kind: "timeseries", unit: "seconds", queries: [{ expr: `max by (rule) (${m("rule_locked_seconds")})`, legend: "{{rule}}" }] },
      { title: "Anomalies", kind: "timeseries", description: "Anomalies detected by anomaly triggers (after their for)", queries: [{ expr: inc("anomalies_total", "rule"), legend: "{{rule}}" }] },
    ],
  },
  {
    title: "Actions",
    panels: [
      { title: "Actions by type and result", kind: "timeseries", queries: [{ expr: inc("actions_total", "action, result"), legend: "{{action}} {{result}}" }] },
      {
        title: "Verified writes",
        kind: "timeseries",
        queries: [
          { expr: inc("verify_total", "result"), legend: "{{result}}" },
          { expr: inc("verify_retries_total", ""), legend: "retries" },
        ],
      },
      { title: "Dry-run actions", kind: "timeseries", queries: [{ expr: inc("dry_run_actions_total", "action"), legend: "{{action}}" }] },
    ],
  },
  {
    title: "Connections and input",
    panels: [
      {
        title: "Connected",
        kind: "state",
        queries: [
          { expr: `max by (interface) (${m("interface_connected")})`, legend: "KNX {{interface}}" },
          { expr: `max(${m("mqtt_connected")})`, legend: "MQTT" },
        ],
      },
      { title: "KNX telegrams", kind: "timeseries", queries: [{ expr: inc("telegrams_total", "interface, event"), legend: "{{interface}} {{event}}" }] },
      { title: "MQTT messages", kind: "timeseries", queries: [{ expr: inc("mqtt_messages_total", ""), legend: "messages" }] },
    ],
  },
  {
    title: "Polls and feeds",
    panels: [
      { title: "http/modbus polls", kind: "timeseries", queries: [{ expr: inc("polls_total", "rule, result"), legend: "{{rule}} {{result}}" }] },
      {
        title: "Mail",
        kind: "timeseries",
        description: "Emails sent, new messages in watched mailboxes and those that fired a rule, connection errors",
        queries: [
          { expr: inc("mail_sent_total", "account, result"), legend: "{{account}} sent {{result}}" },
          { expr: inc("mail_received_total", "account"), legend: "{{account}} received" },
          { expr: inc("mail_matched_total", "account"), legend: "{{account}} matched" },
          { expr: inc("mail_connection_errors_total", "account, protocol"), legend: "{{account}} {{protocol}} errors" },
        ],
      },
      {
        title: "Feed errors",
        kind: "timeseries",
        description: "Failed fetches of every internet feed (prices, weather, warnings, ...), UPS polls and ONVIF pulls",
        queries: [
          {
            expr: `sum by (__name__) (increase({__name__=~"${P}_.+_(fetches|polls|pulls|scans)_total", __name__!="${P}_polls_total", result="error", job=~"$job", instance=~"$instance"}[$__rate_interval]))`,
            legend: "{{__name__}}",
          },
        ],
      },
    ],
  },
  {
    title: "House and grid",
    panels: [
      {
        title: "States",
        kind: "state",
        queries: [
          { expr: `max(${m("grid_up")})`, legend: "grid up" },
          { expr: `max(${m("power_limited")})`, legend: "power limited" },
          { expr: `max by (ups) (${m("ups_on_battery")})`, legend: "UPS {{ups}} on battery" },
          { expr: `max by (person) (${m("presence_home")})`, legend: "{{person}} home" },
          { expr: `max by (monitor) (${m("monitor_up")})`, legend: "{{monitor}} reachable" },
          { expr: `max by (camera) (${m("onvif_connected")})`, legend: "{{camera}} events (ONVIF)" },
          { expr: `max by (router) (${m("router_up")})`, legend: "router {{router}} answers" },
          { expr: `max(${m("callmonitor_connected")})`, legend: "call monitor connected" },
          { expr: `max by (appliance) (${m("appliance_running")})`, legend: "{{appliance}} running" },
          { expr: `max by (charger) (${m("ocpp_connected")})`, legend: "wallbox {{charger}} connected" },
          { expr: `max by (account, mailbox) (${m("mail_connected")})`, legend: "{{account}} {{mailbox}} (IMAP)" },
        ],
      },
      { title: "Phone calls", kind: "timeseries", queries: [{ expr: inc("calls_total", "event"), legend: "{{event}}" }] },
      { title: "OwnTracks messages", kind: "timeseries", queries: [{ expr: inc("owntracks_messages_total", "result"), legend: "{{result}}" }] },
      {
        title: "Grid events",
        kind: "timeseries",
        queries: [
          { expr: inc("grid_events_total", "event"), legend: "{{event}}" },
          { expr: inc("grid_recovery_restarts_total", ""), legend: "recovery restarted" },
        ],
      },
      { title: "Electricity price", kind: "timeseries", description: "Per kWh, in the currency of the source", queries: [{ expr: `max by (source) (${m("price_current")})`, legend: "{{source}}" }] },
      { title: "Renewable share", kind: "timeseries", unit: "percent", queries: [{ expr: `max by (country) (${m("renewable_share")})`, legend: "{{country}}" }] },
      { title: "Appliance power", kind: "timeseries", description: "W, last reading per appliance", queries: [{ expr: `max by (appliance) (${m("appliance_power_watts")})`, legend: "{{appliance}}" }] },
      { title: "Wallbox power", kind: "timeseries", description: "W per wallbox connector (OCPP MeterValues)", queries: [{ expr: `max by (charger, connector) (${m("ocpp_power_watts")})`, legend: "{{charger}} {{connector}}" }] },
      { title: "Wallbox energy charged", kind: "timeseries", description: "Wh per wallbox, counted when a charging session ends", queries: [{ expr: inc("ocpp_energy_wh_total", "charger"), legend: "{{charger}}" }] },
      { title: "OCPP messages", kind: "timeseries", description: "in: from the wallboxes, out: commands (rejected/timeout = the command failed)", queries: [{ expr: inc("ocpp_messages_total", "direction, action, result"), legend: "{{direction}} {{action}} {{result}}" }] },
      { title: "Appliance runs", kind: "timeseries", description: "Completed runs (done)", queries: [{ expr: inc("appliance_runs_total", "appliance"), legend: "{{appliance}}" }] },
    ],
  },
  {
    title: "Outside",
    panels: [
      { title: "Active warnings", kind: "timeseries", queries: [{ expr: `max by (severity) (${m("warnings_active")})`, legend: "{{severity}}" }] },
      { title: "Kp index", kind: "timeseries", queries: [{ expr: `max(${m("kp_index")})`, legend: "Kp" }] },
      { title: "Aircraft seen", kind: "timeseries", queries: [{ expr: `max(${m("aircraft_seen")})`, legend: "aircraft" }] },
    ],
  },
  {
    title: "Push messages",
    panels: [
      { title: "Notifications", kind: "timeseries", queries: [{ expr: inc("notifications_total", "target, result"), legend: "{{target}} {{result}}" }] },
      {
        title: "Alerts",
        kind: "timeseries",
        description: "Notify alerts waiting for an ack; acks, escalation steps and timeouts",
        queries: [
          { expr: `max(${m("alerts_pending")})`, legend: "pending" },
          { expr: inc("alert_acks_total", "via"), legend: "ack via {{via}}" },
          { expr: inc("alert_escalations_total", ""), legend: "escalated" },
          { expr: inc("alert_timeouts_total", ""), legend: "timed out" },
        ],
      },
    ],
  },
  {
    title: "System",
    panels: [
      { title: "Config reloads", kind: "timeseries", queries: [{ expr: inc("config_reloads_total", "result"), legend: "{{result}}" }] },
      { title: "MCP calls", kind: "timeseries", queries: [{ expr: inc("mcp_calls_total", "tool, result"), legend: "{{tool}} {{result}}" }] },
      { title: "Variable file saves", kind: "timeseries", queries: [{ expr: inc("state_writes_total", "result"), legend: "{{result}}" }] },
      {
        title: "History store",
        kind: "timeseries",
        description: "Values written (by result) and failures (by operation) of the history store",
        queries: [
          { expr: inc("history_writes_total", "result"), legend: "write {{result}}" },
          { expr: inc("history_errors_total", "op"), legend: "error {{op}}" },
        ],
      },
      { title: "History rows", kind: "timeseries", queries: [{ expr: `max(${m("history_rows")})`, legend: "rows" }] },
    ],
  },
];
