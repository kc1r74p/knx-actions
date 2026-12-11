import { describe, expect, test } from "bun:test";
import { GRAFANA_PATH, PERSES_PATH, grafana, perses, render } from "./generate.ts";
import { rows } from "./panels.ts";

/** Metric names the server exposes: counters in metrics.ts, gauges registered via gauge(). */
async function exposed() {
  const root = `${import.meta.dir}/..`;
  const names = new Set<string>();
  const metricsTs = await Bun.file(`${root}/src/core/metrics.ts`).text();
  for (const [, n] of metricsTs.matchAll(/`\$\{P\}_(\w+)`/g)) names.add(`knx_actions_${n}`);
  for (const f of ["src/core/metrics.ts", "src/index.ts"])
    for (const [, n] of (await Bun.file(`${root}/${f}`).text()).matchAll(/gauge\("(\w+)"/g)) names.add(`knx_actions_${n}`);
  return names;
}

describe("dashboards", () => {
  test("generated files are up to date (run `bun run dashboards`)", async () => {
    expect((await Bun.file(GRAFANA_PATH).text()).replaceAll("\r\n", "\n")).toBe(render(grafana()));
    expect((await Bun.file(PERSES_PATH).text()).replaceAll("\r\n", "\n")).toBe(render(perses()));
  });

  test("every metric a panel queries is exposed by the server", async () => {
    const names = await exposed();
    expect(names.size).toBeGreaterThan(30);
    const used = rows.flatMap((r) => r.panels.flatMap((p) => p.queries.flatMap((q) => [...q.expr.matchAll(/knx_actions_\w+/g)].map((x) => x[0]))));
    expect(used.filter((n) => !names.has(n))).toEqual([]);
  });

  test("the feed-error regex matches the feed counters", async () => {
    const re = /^knx_actions_.+_(fetches|polls|scans)_total$/;
    const feeds = [...(await exposed())].filter((n) => re.test(n) && n !== "knx_actions_polls_total");
    expect(feeds).toContain("knx_actions_weather_fetches_total");
    expect(feeds).toContain("knx_actions_ups_polls_total");
  });

  test("Perses layout refs point at existing panels", () => {
    const d = perses();
    const refs = d.spec.layouts.flatMap((l) => l.spec.items.map((i) => i.content.$ref.replace("#/spec/panels/", "")));
    expect(refs.sort()).toEqual(Object.keys(d.spec.panels).sort());
  });
});
