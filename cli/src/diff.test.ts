import { describe, expect, test } from "bun:test";
import { diffProject, formatDiff, isEmpty } from "./diff";
import type { GroupAddress, Project } from "./project";

const ga = (ga: string, name: string, dpt?: string): GroupAddress => {
  const [a, b, c] = ga.split("/").map(Number) as [number, number, number];
  return { address: (a << 11) | (b << 8) | c, ga, etsAddress: ga, name, ...(dpt && { dpt }), ranges: ["Lights"] };
};
const project = (...gas: GroupAddress[]): Project => ({ id: "P-0001", name: "House", style: "ThreeLevel", groupAddresses: gas });

const config = {
  groupAddresses: {
    "1/1/1": { name: "Kitchen light", dpt: "1.001" },
    "1/1/2": { name: "Hall light", dpt: "1.001" },
    "1/1/3": { name: "Old lamp", dpt: "1.001" },
    "2/1/1": { name: "Temp", dpt: "9.001" },
    "2/1/2": { name: "Dimmer", dpt: "5.001" },
  },
  rules: [
    { name: "kitchen on", when: { type: "telegram", ga: "Kitchen light" }, then: [{ action: "write", ga: "1/1/3", value: true }] },
    { name: "temp", when: { type: "telegram", ga: "2/1/1" }, then: [] },
  ],
  entities: { lamp: { type: "light", ga: "1/1/3" } },
};

describe("diffProject", () => {
  test("added, removed (with users), renamed (with users of the old name), DPT changed", () => {
    const p = project(
      ga("1/1/1", "Kitchen ceiling light", "1.001"), // renamed, rule uses the old name
      ga("1/1/2", "Hall light", "1.001"), // same
      ga("1/1/4", "New lamp", "1.001"), // added
      ga("2/1/1", "Temp", "9.002"), // dpt changed
      ga("2/1/2", "Dimmer", "5"), // ETS knows only the main type: same
    );
    const d = diffProject(p, config);
    expect(d.added.map((g) => g.ga)).toEqual(["1/1/4"]);
    expect(d.removed).toEqual([{ ga: "1/1/3", name: "Old lamp", usedBy: ['rule "kitchen on"', "section entities"] }]);
    expect(d.renamed).toEqual([{ ga: "1/1/1", from: "Kitchen light", to: "Kitchen ceiling light", usedByName: ['rule "kitchen on"'] }]);
    expect(d.dptChanged).toEqual([{ ga: "2/1/1", name: "Temp", from: "9.001", to: "9.002" }]);
  });

  test("nothing differs", () => {
    const p = project(...Object.entries(config.groupAddresses).map(([a, c]) => ga(a, c.name, c.dpt)));
    const d = diffProject(p, config);
    expect(isEmpty(d)).toBe(true);
    expect(formatDiff(d, p)).toBe('groupAddresses match ETS project "House": nothing to change\n');
  });

  test("a config without groupAddresses: everything is new; names are matched without regard to case and spaces", () => {
    expect(diffProject(project(ga("1/1/1", "A", "1.001")), {}).added).toHaveLength(1);
    const d = diffProject(project(ga("1/1/1", "kitchen  LIGHT", "1.001")), { groupAddresses: { "1/1/1": { name: "Kitchen light", dpt: "1.001" } } });
    expect(isEmpty(d)).toBe(true);
  });

  test("the report points at the rules to fix and has a block to paste", () => {
    const p = project(ga("1/1/1", "Kitchen ceiling light", "1.001"), ga("1/1/4", "New lamp", "1.001"));
    const text = formatDiff(diffProject(p, config), p, "house.knxproj");
    expect(text).toContain('Differences between the config and ETS project "House" (house.knxproj)');
    expect(text).toContain("New in ETS (1):\n  1/1/4  New lamp  1.001");
    expect(text).toContain('!! rules refer to the old name: rule "kitchen on"');
    expect(text).toContain("!! used by rule \"kitchen on\", section entities");
    expect(text).toContain('# Paste into groupAddresses');
    expect(text).toContain('1/1/4: { name: "New lamp", dpt: "1.001" }');
    expect(text).toContain('1/1/1: { name: "Kitchen ceiling light", dpt: "1.001" }');
  });
});
