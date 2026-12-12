// SunSpec point tables (pure, no IO): where a named value like "W" sits inside a SunSpec model and which
// scale factor belongs to it. The read itself (discovery + request) lives in modbus.ts.
//
// The integer models (101-103 inverter, 201-204 meter, 124 storage) store each value with a separate scale factor
// register (value = raw * 10^SF). The float models (111-113, 211-214) hold the same points in the same
// order as float32, without the SF registers, so their layout is derived from the integer one.

type Kind = "u16" | "i16" | "acc32" | "enum16" | "bf32" | "sf";
type Def = [name: string, kind: Kind, sf?: string];

/** Inverter models 101/102/103, length 50. */
const INVERTER: Def[] = [
  ["A", "u16", "A_SF"], ["AphA", "u16", "A_SF"], ["AphB", "u16", "A_SF"], ["AphC", "u16", "A_SF"], ["A_SF", "sf"],
  ["PPVphAB", "u16", "V_SF"], ["PPVphBC", "u16", "V_SF"], ["PPVphCA", "u16", "V_SF"],
  ["PhVphA", "u16", "V_SF"], ["PhVphB", "u16", "V_SF"], ["PhVphC", "u16", "V_SF"], ["V_SF", "sf"],
  ["W", "i16", "W_SF"], ["W_SF", "sf"],
  ["Hz", "u16", "Hz_SF"], ["Hz_SF", "sf"],
  ["VA", "i16", "VA_SF"], ["VA_SF", "sf"],
  ["VAr", "i16", "VAr_SF"], ["VAr_SF", "sf"],
  ["PF", "i16", "PF_SF"], ["PF_SF", "sf"],
  ["WH", "acc32", "WH_SF"], ["WH_SF", "sf"],
  ["DCA", "u16", "DCA_SF"], ["DCA_SF", "sf"],
  ["DCV", "u16", "DCV_SF"], ["DCV_SF", "sf"],
  ["DCW", "i16", "DCW_SF"], ["DCW_SF", "sf"],
  ["TmpCab", "i16", "Tmp_SF"], ["TmpSnk", "i16", "Tmp_SF"], ["TmpTrns", "i16", "Tmp_SF"], ["TmpOt", "i16", "Tmp_SF"], ["Tmp_SF", "sf"],
  ["St", "enum16"], ["StVnd", "enum16"],
  ["Evt1", "bf32"], ["Evt2", "bf32"], ["EvtVnd1", "bf32"], ["EvtVnd2", "bf32"], ["EvtVnd3", "bf32"], ["EvtVnd4", "bf32"],
];

/** Meter models 201-204, the first 53 registers (currents, voltages, power, energy). */
const METER: Def[] = [
  ["A", "i16", "A_SF"], ["AphA", "i16", "A_SF"], ["AphB", "i16", "A_SF"], ["AphC", "i16", "A_SF"], ["A_SF", "sf"],
  ["PhV", "i16", "V_SF"], ["PhVphA", "i16", "V_SF"], ["PhVphB", "i16", "V_SF"], ["PhVphC", "i16", "V_SF"],
  ["PPV", "i16", "V_SF"], ["PPVphAB", "i16", "V_SF"], ["PPVphBC", "i16", "V_SF"], ["PPVphCA", "i16", "V_SF"], ["V_SF", "sf"],
  ["Hz", "i16", "Hz_SF"], ["Hz_SF", "sf"],
  ["W", "i16", "W_SF"], ["WphA", "i16", "W_SF"], ["WphB", "i16", "W_SF"], ["WphC", "i16", "W_SF"], ["W_SF", "sf"],
  ["VA", "i16", "VA_SF"], ["VAphA", "i16", "VA_SF"], ["VAphB", "i16", "VA_SF"], ["VAphC", "i16", "VA_SF"], ["VA_SF", "sf"],
  ["VAR", "i16", "VAR_SF"], ["VARphA", "i16", "VAR_SF"], ["VARphB", "i16", "VAR_SF"], ["VARphC", "i16", "VAR_SF"], ["VAR_SF", "sf"],
  ["PF", "i16", "PF_SF"], ["PFphA", "i16", "PF_SF"], ["PFphB", "i16", "PF_SF"], ["PFphC", "i16", "PF_SF"], ["PF_SF", "sf"],
  ["TotWhExp", "acc32", "TotWh_SF"], ["TotWhExpPhA", "acc32", "TotWh_SF"], ["TotWhExpPhB", "acc32", "TotWh_SF"], ["TotWhExpPhC", "acc32", "TotWh_SF"],
  ["TotWhImp", "acc32", "TotWh_SF"], ["TotWhImpPhA", "acc32", "TotWh_SF"], ["TotWhImpPhB", "acc32", "TotWh_SF"], ["TotWhImpPhC", "acc32", "TotWh_SF"],
  ["TotWh_SF", "sf"],
];

/**
 * Storage model 124 (basic storage controls), length 24, integer only (no float variant). Fronius GEN24 and
 * other hybrid inverters serve it on the inverter unit. ChaState = state of charge in %, ChaSt = 1 off, 2 empty,
 * 3 discharging, 4 charging, 5 full, 6 holding, 7 testing; OutWRte/InWRte = discharge/charge rate in % of WChaMax.
 */
const STORAGE: Def[] = [
  ["WChaMax", "u16", "WChaMax_SF"], ["WChaGra", "u16", "WChaDisChaGra_SF"], ["WDisChaGra", "u16", "WChaDisChaGra_SF"],
  ["StorCtl_Mod", "enum16"], ["VAChaMax", "u16", "VAChaMax_SF"], ["MinRsvPct", "u16", "MinRsvPct_SF"],
  ["ChaState", "u16", "ChaState_SF"], ["StorAval", "u16", "StorAval_SF"], ["InBatV", "u16", "InBatV_SF"], ["ChaSt", "enum16"],
  ["OutWRte", "i16", "InOutWRte_SF"], ["InWRte", "i16", "InOutWRte_SF"],
  ["InOutWRte_WinTms", "u16"], ["InOutWRte_RvrtTms", "u16"], ["InOutWRte_RmpTms", "u16"], ["ChaGriSet", "enum16"],
  ["WChaMax_SF", "sf"], ["WChaDisChaGra_SF", "sf"], ["VAChaMax_SF", "sf"], ["MinRsvPct_SF", "sf"], ["ChaState_SF", "sf"],
  ["StorAval_SF", "sf"], ["InBatV_SF", "sf"], ["InOutWRte_SF", "sf"],
];

export interface Point {
  name: string;
  offset: number; // registers after the model's ID and length header
  kind: Kind | "f32";
  sf?: number; // offset of the scale factor register (integer models)
}

const width = (k: Kind | "f32") => (k === "acc32" || k === "bf32" || k === "f32" ? 2 : 1);

/** Offsets of the named points (scale factors excluded) in the integer and the float variant. */
function layouts(defs: Def[]) {
  const int = new Map<string, Point>();
  const float = new Map<string, Point>();
  const sfAt = new Map<string, number>();
  let io = 0;
  let fo = 0;
  for (const [name, kind] of defs) {
    if (kind === "sf") sfAt.set(name, io);
    io += width(kind);
  }
  io = 0;
  for (const [name, kind, sf] of defs) {
    if (kind !== "sf") {
      int.set(name, { name, offset: io, kind, sf: sf ? sfAt.get(sf) : undefined });
      const fk = kind === "enum16" || kind === "bf32" ? kind : "f32";
      float.set(name, { name, offset: fo, kind: fk });
      fo += width(fk);
    }
    io += width(kind);
  }
  return { int, float };
}

export interface Family {
  name: "inverter" | "meter" | "storage";
  int: number[]; // model ids with scale factors
  float: number[]; // float32 model ids
  points: { int: Map<string, Point>; float: Map<string, Point> };
}

export const FAMILIES: Record<Family["name"], Family> = {
  inverter: { name: "inverter", int: [101, 102, 103], float: [111, 112, 113], points: layouts(INVERTER) },
  meter: { name: "meter", int: [201, 202, 203, 204], float: [211, 212, 213, 214], points: layouts(METER) },
  storage: { name: "storage", int: [124], float: [], points: layouts(STORAGE) },
};

/** "W", "inverter.W", "meter.TotWhImp" or "storage.ChaState" -> family + point name; null when unknown. Names are case-insensitive. */
export function parsePoint(spec: unknown): { family: Family; point: string } | null {
  if (typeof spec !== "string") return null;
  const [fam, name] = spec.includes(".") ? spec.split(".", 2) : ["inverter", spec];
  const family = FAMILIES[fam!.toLowerCase() as Family["name"]];
  if (!family) return null;
  const point = [...family.points.int.keys()].find((k) => k.toLowerCase() === name!.trim().toLowerCase());
  return point ? { family, point } : null;
}

/** Points SunSpec marks read-write (RW). Inverter and meter models are read-only; storage (124) holds the controls. */
const WRITABLE: Record<Family["name"], Set<string>> = {
  inverter: new Set(),
  meter: new Set(),
  storage: new Set(["WChaMax", "WChaGra", "WDisChaGra", "StorCtl_Mod", "VAChaMax", "MinRsvPct", "OutWRte", "InWRte", "InOutWRte_WinTms", "InOutWRte_RvrtTms", "InOutWRte_RmpTms", "ChaGriSet"]),
};
export const isWritable = (f: Family, point: string) => WRITABLE[f.name].has(point);
export const writableNames = (f: Family) => [...WRITABLE[f.name]].join(", ");

/** Encode a value for a point: raw registers (scale factor applied, rounded) and the value they really stand for. */
export function encodePoint(p: Point, value: number, sf?: number): { data: Buffer; written: number } {
  if (p.kind === "f32") {
    const data = Buffer.alloc(4);
    data.writeFloatBE(value);
    return { data, written: Math.round(data.readFloatBE(0) * 1e6) / 1e6 };
  }
  const raw = Math.round(sf === undefined ? value : value / 10 ** sf);
  const data = Buffer.alloc(2);
  if (p.kind === "i16") {
    if (raw < -0x7fff || raw > 0x7fff) throw new Error(`${p.name} ${value} is out of range`);
    data.writeInt16BE(raw);
  } else if (p.kind === "u16" || p.kind === "enum16") {
    if (raw < 0 || raw > 0xfffe) throw new Error(`${p.name} ${value} is out of range`);
    data.writeUInt16BE(raw);
  } else throw new Error(`${p.name} (${p.kind}) can't be written`);
  return { data, written: Math.round((sf === undefined ? raw : raw * 10 ** sf) * 1e6) / 1e6 };
}

/** Point names per family, for error messages. */
export const pointNames = (f: Family) => [...f.points.int.keys()].join(", ");

/**
 * Decode a point from the registers read for it: `data` starts at register `from` (model offset).
 * Returns undefined for SunSpec's "not implemented" values (0x8000, 0xFFFF, acc32 0, NaN).
 */
export function decodePoint(p: Point, data: Buffer, from: number): number | undefined {
  const at = (off: number) => (off - from) * 2;
  let v: number;
  switch (p.kind) {
    case "u16":
    case "enum16":
      v = data.readUInt16BE(at(p.offset));
      if (v === 0xffff) return undefined;
      break;
    case "i16":
      v = data.readInt16BE(at(p.offset));
      if (v === -0x8000) return undefined;
      break;
    case "acc32":
      v = data.readUInt32BE(at(p.offset));
      if (v === 0) return undefined;
      break;
    case "bf32":
      v = data.readUInt32BE(at(p.offset));
      if (v === 0xffffffff) return undefined;
      break;
    case "f32":
      v = data.readFloatBE(at(p.offset));
      return Number.isNaN(v) ? undefined : Math.round(v * 1e6) / 1e6;
    default:
      return undefined;
  }
  if (p.sf === undefined) return v;
  const sf = data.readInt16BE(at(p.sf));
  if (sf === -0x8000) return undefined;
  return Math.round(v * 10 ** sf * 1e6) / 1e6;
}

/** Register range [from, to) that covers a point and its scale factor. */
export function span(p: Point): [number, number] {
  const end = p.offset + width(p.kind);
  return p.sf === undefined ? [p.offset, end] : [Math.min(p.offset, p.sf), Math.max(end, p.sf + 1)];
}
