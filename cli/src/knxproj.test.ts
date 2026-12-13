import { describe, expect, test } from "bun:test";
import { parseConfig, substituteEnv, validate } from "../../src/core/config";
import { dptInfo } from "./dpt";
import { etsZipPassword, formatGa, parseDpt, readProject } from "./project";
import { makeZip } from "./testzip";
import { parseXml, scanTags } from "./xml";
import { PasswordError, Zip } from "./zip";
import { toYaml } from "./yaml";

describe("xml", () => {
  test("attributes, entities, self-closing, comments, BOM", () => {
    const doc = parseXml('﻿<?xml version="1.0"?><!-- c --><A x="1 &amp; 2" y=\'&lt;&#228;&#x41;\'><B/><C z="a>b"></C></A>');
    const a = doc.children[0]!;
    expect(a.attrs).toEqual({ x: "1 & 2", y: "<äA" });
    expect(a.children.map((c) => c.tag)).toEqual(["B", "C"]);
    expect(a.children[1]!.attrs.z).toBe("a>b");
    expect(() => parseXml("<A><B></A>")).toThrow(/unexpected <\/A>/);
  });
  test("scanTags reads only the named tag", () => {
    expect([...scanTags('<ComObject Id="o" /><ComObjectRef Id="r" />', "ComObject")]).toEqual([{ Id: "o" }]);
  });
});

describe("zip", () => {
  const files = [
    { name: "plain.txt", data: "hello", deflate: false },
    { name: "deflated.txt", data: "x".repeat(1000) },
    { name: "zc.txt", data: "zipcrypto secret", encrypt: { password: "pw", method: "zipcrypto" as const } },
    { name: "aes.txt", data: "aes secret", encrypt: { password: "pw", method: "aes" as const } },
  ];
  const zip = new Zip(makeZip(files));
  test("stored, deflated, ZipCrypto, AES-256", () => {
    for (const f of files) expect(zip.read(zip.get(f.name)!, ["wrong", "pw"]).toString()).toBe(f.data);
  });
  test("wrong or missing password", () => {
    expect(() => zip.read(zip.get("aes.txt")!, ["nope"])).toThrow(PasswordError);
    expect(() => zip.read(zip.get("zc.txt")!, ["nope"])).toThrow(PasswordError);
    expect(() => zip.read(zip.get("zc.txt")!)).toThrow(/password protected/);
  });
  test("not a zip", () => expect(() => new Zip(Buffer.from("nope, not a zip at all"))).toThrow(/not a ZIP/));
});

describe("addresses and DPTs", () => {
  test("formatGa", () => {
    expect(formatGa(0x0a03, "ThreeLevel")).toBe("1/2/3");
    expect(formatGa(0x0a03, "TwoLevel")).toBe("1/515");
    expect(formatGa(0x0a03, "Free")).toBe("2563");
  });
  test("parseDpt", () => {
    expect(parseDpt("DPST-9-1")).toBe("9.001");
    expect(parseDpt("DPT-5")).toBe("5");
    expect(parseDpt("DPT-9 DPST-9-1 DPST-9-2")).toBe("9.001");
    expect(parseDpt("")).toBeUndefined();
  });
  test("dptInfo describes the values knx-actions sees", () => {
    expect(dptInfo("1.001")).toMatchObject({ name: "Switch", values: "false = Off, true = On", known: true });
    expect(dptInfo("5.001").values).toBe("number, %, 0..100");
    expect(dptInfo("9.001").values).toContain("°C");
    expect(dptInfo("20.102").values).toContain("1 = Comfort");
    expect(dptInfo("3.007").values).toContain("decr_incr");
    expect(dptInfo("232.600").values).toContain("red");
    expect(dptInfo("5")).toMatchObject({ dpt: "5.001", known: true }); // main type only -> default subtype
    expect(dptInfo("300.001").known).toBe(false);
  });
});

/** A tiny ETS6-style project: two-level ranges, a GA without DPT linked to a device object. */
function knxproj(opts: { password?: string; style?: string } = {}) {
  const P = "P-0ABC";
  const project = `<KNX><Project Id="${P}"><ProjectInformation Name="Test &amp; House" GroupAddressStyle="${opts.style ?? "ThreeLevel"}"/></Project></KNX>`;
  const xml0 = `<?xml version="1.0" encoding="utf-8"?>
<KNX xmlns="http://knx.org/xml/project/23"><Project Id="${P}"><Installations><Installation Name="">
 <Topology><Area><Line><DeviceInstance Id="${P}-0_DI-1" Hardware2ProgramRefId="M-0001_H-x-1_HP-0001-01-ABCD">
  <ComObjectInstanceRefs>
   <ComObjectInstanceRef RefId="O-1_R-1" Links="GA-3" />
   <ComObjectInstanceRef RefId="O-2_R-2" Links="GA-4" />
  </ComObjectInstanceRefs></DeviceInstance></Line></Area></Topology>
 <GroupAddresses><GroupRanges>
  <GroupRange Id="${P}-0_GR-1" RangeStart="2048" RangeEnd="4095" Name="Lighting">
   <GroupRange Id="${P}-0_GR-2" RangeStart="2304" RangeEnd="2559" Name="Living room">
    <GroupAddress Id="${P}-0_GA-1" Address="2305" Name="Ceiling" DatapointType="DPST-1-1" Description="main light" />
    <GroupAddress Id="${P}-0_GA-2" Address="2306" Name="Dimmer \${HOME}" DatapointType="DPST-5-1" />
    <GroupAddress Id="${P}-0_GA-3" Address="2307" Name="Linked" />
    <GroupAddress Id="${P}-0_GA-4" Address="2308" Name="Blinds" />
    <GroupAddress Id="${P}-0_GA-5" Address="2309" Name="Unknown" />
   </GroupRange>
  </GroupRange>
  <GroupRange Id="${P}-0_GR-3" RangeStart="4096" RangeEnd="6143" Name="Climate">
   <GroupAddress Id="${P}-0_GA-6" Address="4096" Name="Temp &quot;living&quot;" DatapointType="DPST-9-1" />
  </GroupRange>
 </GroupRanges></GroupAddresses>
</Installation></Installations></Project></KNX>`;
  const app = `<KNX><ApplicationProgram Id="M-0001_A-0001-01-ABCD">
  <ComObject Id="M-0001_A-0001-01-ABCD_O-1" ObjectSize="2 Bytes" DatapointType="DPST-9-7" />
  <ComObjectRef Id="M-0001_A-0001-01-ABCD_O-1_R-1" RefId="M-0001_A-0001-01-ABCD_O-1" />
  <ComObject Id="M-0001_A-0001-01-ABCD_O-2" ObjectSize="1 Bit" />
  <ComObjectRef Id="M-0001_A-0001-01-ABCD_O-2_R-2" RefId="M-0001_A-0001-01-ABCD_O-2" />
</ApplicationProgram></KNX>`;
  const appFile = { name: "M-0001/M-0001_A-0001-01-ABCD.xml", data: app };
  if (opts.password === undefined) {
    return makeZip([{ name: `${P}/project.xml`, data: project }, { name: `${P}/0.xml`, data: xml0 }, appFile]);
  }
  const encrypt = { password: etsZipPassword(opts.password), method: "aes" as const };
  const inner = makeZip([{ name: "project.xml", data: project, encrypt }, { name: "0.xml", data: xml0, encrypt }]);
  return makeZip([{ name: `${P}.zip`, data: inner, deflate: false }, appFile]);
}

describe("readProject", () => {
  test("group addresses, ranges, DPTs from GA, device and object size", () => {
    const p = readProject(knxproj());
    expect(p).toMatchObject({ id: "P-0ABC", name: "Test & House", style: "ThreeLevel" });
    expect(p.groupAddresses.map((g) => [g.ga, g.name, g.dpt, g.dptSource])).toEqual([
      ["1/1/1", "Ceiling", "1.001", "ga"],
      ["1/1/2", "Dimmer ${HOME}", "5.001", "ga"],
      ["1/1/3", "Linked", "9.007", "device"],
      ["1/1/4", "Blinds", "1.001", "size"],
      ["1/1/5", "Unknown", undefined, undefined],
      ["2/0/0", 'Temp "living"', "9.001", "ga"],
    ]);
    expect(p.groupAddresses[0]).toMatchObject({ ranges: ["Lighting", "Living room"], description: "main light" });
  });

  test("password protected (ETS5+ password derivation)", () => {
    const file = knxproj({ password: "s3cret" });
    expect(readProject(file, "s3cret").groupAddresses).toHaveLength(6);
    expect(() => readProject(file)).toThrow(/password protected/);
    expect(() => readProject(file, "nope")).toThrow(/wrong project password/);
  });

  test("two-level projects keep the ETS form in comments", () => {
    const p = readProject(knxproj({ style: "TwoLevel" }));
    expect(p.groupAddresses[0]).toMatchObject({ ga: "1/1/1", etsAddress: "1/257" });
    expect(toYaml(p)).toContain("[ETS 1/257]");
  });
});

describe("toYaml", () => {
  const p = readProject(knxproj());
  test("starter config loads and validates in knx-actions", () => {
    const yaml = toYaml(p, { source: "house.knxproj", date: "2026-01-01" });
    const cfg = substituteEnv(parseConfig(yaml), {}); // names are written with "$${": they survive env substitution
    expect(() => validate(cfg)).not.toThrow();
    expect(cfg.groupAddresses).toEqual({
      "1/1/1": { name: "Ceiling", dpt: "1.001" },
      "1/1/2": { name: "Dimmer ${HOME}", dpt: "5.001" },
      "1/1/3": { name: "Linked", dpt: "9.007" },
      "1/1/4": { name: "Blinds", dpt: "1.001" },
      "2/0/0": { name: 'Temp "living"', dpt: "9.001" },
    } as never);
    expect(yaml).toContain('# 1/1/5: { name: "Unknown", dpt: "?" }');
    expect(yaml).toContain("# --- Lighting / Living room ---");
    expect(yaml).toContain("# Ceiling: main light");
    expect(yaml).toMatch(/1\/1\/1: .*# Switch: false = Off, true = On/);
    expect(yaml).toMatch(/1\/1\/4: .*# 1-bit: false \/ true \(guessed/);
    // commented example rules use real addresses and are valid once uncommented
    const rules = yaml.slice(yaml.indexOf("# rules:")).split("\n").map((l) => l.replace(/^# ?/, "")).join("\n");
    const withRules = substituteEnv(parseConfig(yaml.replace("rules: []", "").replace(/# rules:[\s\S]*$/, "") + rules), {});
    expect(withRules.rules.map((r) => r.name)).toEqual(["Ceiling off at night", "Log Ceiling", 'Temp "living" too high', "Dimmer ${HOME} to 30% in the evening"]);
    expect(() => validate(withRules)).not.toThrow();
  });

  test("snippet is just the groupAddresses block", () => {
    const yaml = toYaml(p, { snippet: true });
    expect(yaml).not.toContain("knxInterfaces:");
    expect(Object.keys(parseConfig(yaml).groupAddresses!)).toHaveLength(5);
  });
});
