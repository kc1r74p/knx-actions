import { expect, test } from "bun:test";

const dir = `${import.meta.dir}/home-assistant`;
const load = async (f: string) => Bun.YAML.parse(await Bun.file(`${dir}/${f}`).text()) as any;
/** Home Assistant's entity id from a name: lower case, non-alphanumerics to "_". */
const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

test("every entity the Home Assistant dashboard uses comes from the package", async () => {
  const rest = (await load("knx-actions.yaml")).rest[0];
  const defined = new Set<string>(
    (["sensor", "binary_sensor"] as const).flatMap((kind) => rest[kind].map((s: { name: string }) => `${kind}.${slug(s.name)}`)),
  );
  const dashboard = await Bun.file(`${dir}/dashboard.yaml`).text();
  const used = new Set([...dashboard.matchAll(/\b(?:binary_sensor|sensor)\.knx_actions_\w+/g)].map((x) => x[0]));
  expect(used.size).toBeGreaterThan(5);
  expect([...used].filter((e) => !defined.has(e))).toEqual([]);
  expect((await load("dashboard.yaml")).views[0].cards.length).toBeGreaterThan(0);
});
