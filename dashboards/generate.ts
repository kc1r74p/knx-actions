// Builds the Grafana and Perses dashboards from panels.ts: `bun run dashboards`.
// The generated JSON is committed; generate.test.ts fails when it is out of date.

import { rows, type Panel } from "./panels.ts";

const DIR = import.meta.dir;
export const GRAFANA_PATH = `${DIR}/grafana/knx-actions.json`;
export const PERSES_PATH = `${DIR}/perses/knx-actions.json`;

const WIDTH = 24; // both use a 24 column grid
const height = (p: Panel) => (p.kind === "stat" ? 4 : 8);

/** Panels of a row side by side, equal width. */
function place(panels: Panel[]) {
  const w = Math.floor(WIDTH / panels.length);
  return panels.map((p, i) => ({ p, x: i * w, w: i === panels.length - 1 ? WIDTH - i * w : w, h: height(p) }));
}

// --- Grafana -------------------------------------------------------------------------------------

const ds = { type: "prometheus", uid: "${datasource}" };
const grafanaUnit = { none: "short", seconds: "s", percent: "percent" } as const;
const onOff = [{ type: "value", options: { "0": { text: "no", color: "red", index: 0 }, "1": { text: "yes", color: "green", index: 1 } } }];

function grafanaPanel(p: Panel, id: number, gridPos: object) {
  const targets = p.queries.map((q, i) => ({ refId: String.fromCharCode(65 + i), datasource: ds, expr: q.expr, legendFormat: q.legend ?? "__auto" }));
  const base = { id, type: "", title: p.title, description: p.description ?? "", datasource: ds, gridPos, targets };
  const unit = grafanaUnit[p.unit ?? "none"];
  if (p.kind === "stat")
    return {
      ...base,
      type: "stat",
      fieldConfig: { defaults: { unit, color: { mode: "thresholds" }, thresholds: { mode: "absolute", steps: [{ color: "text", value: null }] } }, overrides: [] },
      options: { reduceOptions: { calcs: ["lastNotNull"], fields: "", values: false }, colorMode: "value", graphMode: "area", textMode: "auto" },
    };
  if (p.kind === "state")
    return {
      ...base,
      type: "state-timeline",
      fieldConfig: { defaults: { mappings: onOff, color: { mode: "thresholds" }, thresholds: { mode: "absolute", steps: [{ color: "red", value: null }, { color: "green", value: 1 }] } }, overrides: [] },
      options: { showValue: "never", mergeValues: true, rowHeight: 0.8, legend: { showLegend: false }, tooltip: { mode: "single" } },
    };
  return {
    ...base,
    type: "timeseries",
    fieldConfig: { defaults: { unit, min: 0, custom: { drawStyle: "line", lineWidth: 1, fillOpacity: 10, showPoints: "never" } }, overrides: [] },
    options: { legend: { displayMode: "list", placement: "bottom", showLegend: true }, tooltip: { mode: "multi", sort: "desc" } },
  };
}

const variableQuery = (query: string) => ({ query, refId: "PrometheusVariableQueryEditor-VariableQuery" });

export function grafana() {
  const panels: object[] = [];
  let id = 1;
  let y = 0;
  for (const row of rows) {
    panels.push({ id: id++, type: "row", title: row.title, collapsed: false, gridPos: { x: 0, y, w: WIDTH, h: 1 }, panels: [] });
    y += 1;
    const placed = place(row.panels);
    for (const { p, x, w, h } of placed) panels.push(grafanaPanel(p, id++, { x, y, w, h }));
    y += Math.max(...placed.map((c) => c.h));
  }
  const labelVar = (name: string, label: string, query: string) => ({
    name,
    label,
    type: "query",
    datasource: ds,
    definition: query,
    query: variableQuery(query),
    refresh: 2,
    includeAll: true,
    multi: true,
    allValue: ".*",
    current: { selected: true, text: ["All"], value: ["$__all"] },
    sort: 1,
  });
  return {
    uid: "knx-actions",
    title: "knx-actions",
    description: "Rules, actions, connections, polls and feeds of knx-actions (/metrics). Generated from dashboards/panels.ts.",
    tags: ["knx-actions", "knx", "home-automation"],
    timezone: "browser",
    editable: true,
    graphTooltip: 1,
    schemaVersion: 39,
    time: { from: "now-24h", to: "now" },
    refresh: "1m",
    annotations: { list: [] },
    templating: {
      list: [
        { name: "datasource", label: "Data source", type: "datasource", query: "prometheus", current: {}, hide: 0, refresh: 1 },
        labelVar("job", "Job", "label_values(knx_actions_start_time_seconds, job)"),
        labelVar("instance", "Instance", 'label_values(knx_actions_start_time_seconds{job=~"$job"}, instance)'),
      ],
    },
    panels,
  };
}

// --- Perses --------------------------------------------------------------------------------------

const persesUnit = { none: "decimal", seconds: "seconds", percent: "percent" } as const;

function persesPanel(p: Panel) {
  const format = { unit: persesUnit[p.unit ?? "none"] };
  const plugin =
    p.kind === "stat"
      ? { kind: "StatChart", spec: { calculation: "last-number", format, sparkline: {} } }
      : {
          kind: "TimeSeriesChart",
          spec: {
            legend: { position: "bottom", mode: "list" },
            // state panels (1/0) as a 0..1 chart: works without the optional status-history plugin
            yAxis: p.kind === "state" ? { format, min: 0, max: 1 } : { format, min: 0 },
            visual: { display: "line", lineWidth: 1.25, areaOpacity: p.kind === "state" ? 0.3 : 0.1 },
          },
        };
  return {
    kind: "Panel",
    spec: {
      display: { name: p.title, ...(p.description ? { description: p.description } : {}) },
      plugin,
      queries: p.queries.map((q) => ({
        kind: "TimeSeriesQuery",
        spec: { plugin: { kind: "PrometheusTimeSeriesQuery", spec: { query: q.expr, ...(q.legend ? { seriesNameFormat: q.legend } : {}) } } },
      })),
    },
  };
}

export function perses() {
  const panels: Record<string, object> = {};
  const layouts = rows.map((row, r) => ({
    kind: "Grid",
    spec: {
      display: { title: row.title, collapse: { open: true } },
      items: place(row.panels).map(({ p, x, w, h }, i) => {
        const key = `r${r}p${i}`;
        panels[key] = persesPanel(p);
        return { x, y: 0, width: w, height: h, content: { $ref: `#/spec/panels/${key}` } };
      }),
    },
  }));
  const listVar = (name: string, label: string, matchers: string[]) => ({
    kind: "ListVariable",
    spec: {
      name,
      display: { name: label, hidden: false },
      allowAllValue: true,
      allowMultiple: true,
      customAllValue: ".*",
      defaultValue: "$__all",
      plugin: { kind: "PrometheusLabelValuesVariable", spec: { labelName: name, matchers } },
    },
  });
  return {
    kind: "Dashboard",
    metadata: { name: "knx-actions", project: "knx-actions" },
    spec: {
      display: { name: "knx-actions", description: "Rules, actions, connections, polls and feeds of knx-actions (/metrics). Generated from dashboards/panels.ts." },
      duration: "24h",
      refreshInterval: "1m",
      variables: [
        listVar("job", "Job", ["knx_actions_start_time_seconds"]),
        listVar("instance", "Instance", ['knx_actions_start_time_seconds{job=~"$job"}']),
      ],
      panels,
      layouts,
    },
  };
}

export const render = (o: object) => JSON.stringify(o, null, 2) + "\n";

if (import.meta.main) {
  await Bun.write(GRAFANA_PATH, render(grafana()));
  await Bun.write(PERSES_PATH, render(perses()));
  console.log(`wrote ${GRAFANA_PATH}\nwrote ${PERSES_PATH}`);
}
