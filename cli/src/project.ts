// .knxproj (ETS4/5/6 export) -> project name + group addresses with DPT and the group range path.

import { pbkdf2Sync } from "node:crypto";
import { find, findAll, parseXml, scanTags, type XmlNode } from "./xml";
import { PasswordError, Zip } from "./zip";

export type GaStyle = "ThreeLevel" | "TwoLevel" | "Free";

/** Where the DPT came from: the GA itself, a linked device object (instance or application program), or its 1-bit size. */
export type DptSource = "ga" | "device" | "size";

export interface GroupAddress {
  address: number; // raw 16-bit
  ga: string; // always three-level "main/middle/sub", the format knx-actions (and knxultimate) uses
  etsAddress: string; // as shown in ETS for the project's style
  name: string;
  dpt?: string; // "1.001", or main type only ("5") if that's all ETS knows; undefined = unknown
  dptSource?: DptSource;
  description?: string;
  ranges: string[]; // group range names, outermost first
}

export interface Project {
  id: string; // "P-04BF"
  name: string;
  style: GaStyle;
  groupAddresses: GroupAddress[];
}

/** ETS 5+ derives the ZIP password from the project password; ETS4 uses it as is. */
export function etsZipPassword(password: string): string {
  return pbkdf2Sync(Buffer.from(password, "utf16le"), "21.project.ets.knx.org", 65536, 32, "sha256").toString("base64");
}

export function readProject(file: Buffer, password?: string): Project {
  const outer = new Zip(file);
  const id = outer.entries.map((e) => /^(P-[0-9A-F]{4})(\.zip$|\/)/i.exec(e.name)?.[1]).find(Boolean);
  if (!id) throw new Error("no project found in the archive (expected P-XXXX/0.xml or P-XXXX.zip from an ETS export)");

  let read: (name: string) => Buffer | undefined;
  const inner = outer.get(`${id}.zip`);
  if (inner) {
    const zip = new Zip(outer.read(inner));
    const passwords = password === undefined ? [] : [etsZipPassword(password), password];
    read = (name) => {
      const e = zip.get(name);
      if (!e) return undefined;
      try {
        return zip.read(e, passwords);
      } catch (err) {
        if (err instanceof PasswordError) {
          throw new PasswordError(password === undefined ? "the project is password protected: pass --password (or KNXPROJ_PASSWORD)" : "wrong project password");
        }
        throw err;
      }
    };
  } else {
    read = (name) => {
      const e = outer.get(`${id}/${name}`);
      return e && outer.read(e);
    };
  }

  const xml0 = read("0.xml");
  if (!xml0) throw new Error(`${id}/0.xml missing in the archive`);
  const info = (() => {
    const p = read("project.xml");
    return p ? find(parseXml(p.toString("utf8")), "ProjectInformation") : undefined;
  })();
  const style = (info?.attrs.GroupAddressStyle as GaStyle) ?? "ThreeLevel";
  const doc = parseXml(xml0.toString("utf8"));

  const gas: GroupAddress[] = [];
  const ids = new Map<string, GroupAddress>(); // short id "GA-6" -> GA
  const walk = (node: XmlNode, ranges: string[]) => {
    for (const c of node.children) {
      if (c.tag === "GroupRange") walk(c, [...ranges, c.attrs.Name ?? ""]);
      else if (c.tag === "GroupAddress") {
        const g = toGa(c, ranges, style);
        gas.push(g);
        if (c.attrs.Id) ids.set(shortId(c.attrs.Id), g);
      } else walk(c, ranges);
    }
  };
  for (const block of findAll(doc, "GroupAddresses")) walk(block, []);
  dptsFromDevices(doc, ids, new AppPrograms(outer));
  gas.sort((a, b) => a.address - b.address);

  return { id, name: info?.attrs.Name || find(doc, "ProjectInformation")?.attrs.Name || id, style, groupAddresses: gas };
}

/** "P-0242-0_GA-6" and "GA-6" (ETS5+ Links) -> "GA-6". */
const shortId = (id: string) => id.slice(id.lastIndexOf("_") + 1);

function toGa(n: XmlNode, ranges: string[], style: GaStyle): GroupAddress {
  const address = Number(n.attrs.Address);
  if (!Number.isInteger(address) || address < 0 || address > 0xffff) throw new Error(`bad group address "${n.attrs.Address}" (${n.attrs.Name})`);
  const dpt = parseDpt(n.attrs.DatapointType);
  return {
    address,
    ga: formatGa(address, "ThreeLevel"),
    etsAddress: formatGa(address, style),
    name: n.attrs.Name?.trim() || formatGa(address, style),
    dpt,
    dptSource: dpt ? "ga" : undefined,
    description: n.attrs.Description?.trim() || undefined,
    ranges: ranges.filter(Boolean),
  };
}

/**
 * GAs without a DPT: take it from the device objects linked to them (what ETS shows as the GA's
 * "effective" type). Instance DPT first, then the application program's ComObjectRef/ComObject.
 * A 1-bit object with no DPT anywhere becomes 1.001: all DPT 1.x decode to true/false alike.
 */
function dptsFromDevices(doc: XmlNode, ids: Map<string, GroupAddress>, apps: AppPrograms) {
  // still open: no DPT, only a main type, or only a size guess (a later linked object may know better)
  const open = (g: GroupAddress) => !g.dpt || !g.dpt.includes(".") || g.dptSource === "size";
  if (![...ids.values()].some(open)) return;
  for (const dev of findAll(doc, "DeviceInstance")) {
    const app = appId(dev.attrs.Hardware2ProgramRefId);
    for (const co of findAll(dev, "ComObjectInstanceRef")) {
      const links = [
        ...(co.attrs.Links?.split(/\s+/) ?? []),
        ...[...findAll(co, "Send"), ...findAll(co, "Receive")].map((c) => c.attrs.GroupAddressRefId ?? ""),
      ].filter(Boolean);
      const targets = links.map((l) => ids.get(shortId(l))).filter((g): g is GroupAddress => !!g && open(g));
      if (!targets.length) continue;
      const def = apps.object(app, co.attrs.RefId);
      const dpt = better(parseDpt(co.attrs.DatapointType), def?.dpt);
      for (const g of targets) {
        const cur = g.dptSource === "size" ? undefined : g.dpt;
        const found = better(cur, dpt);
        if (found && found !== cur) Object.assign(g, { dpt: found, dptSource: "device" });
        else if (!g.dpt && def?.size === "1 Bit") Object.assign(g, { dpt: "1.001", dptSource: "size" });
      }
    }
  }
}

/** Prefer a full subtype ("9.001") over a main type ("9") over nothing. */
const better = (a: string | undefined, b: string | undefined) => (a?.includes(".") ? a : b?.includes(".") ? b : a ?? b);

/** "M-0002_H-..._HP-A066-14-550B" -> "M-0002_A-A066-14-550B" (the application program's id and file name). */
function appId(h2p: string | undefined): string | undefined {
  const m = h2p && /^(M-[0-9A-F]{4})_.*_HP-(.+)$/i.exec(h2p);
  return m ? `${m[1]}_A-${m[2]}` : undefined;
}

/** Manufacturer application programs (M-XXXX/<app>.xml in the outer archive), indexed lazily. */
class AppPrograms {
  private cache = new Map<string, Map<string, { dpt?: string; size?: string }> | undefined>();
  constructor(private zip: Zip) {}

  object(app: string | undefined, ref: string | undefined): { dpt?: string; size?: string } | undefined {
    if (!ref) return undefined;
    // ETS4 refs are absolute ("M-0083_A-..._O-0_R-10000"); ETS5+ are relative to the device's app ("O-40_R-1433")
    const full = ref.startsWith("M-") ? ref : app && `${app}_${ref}`;
    const owner = ref.startsWith("M-") ? ref.slice(0, ref.indexOf("_O-")) : app;
    if (!full || !owner) return undefined; // module objects (MD-...) are not resolved
    return this.load(owner)?.get(full);
  }

  private load(app: string) {
    if (this.cache.has(app)) return this.cache.get(app);
    const e = this.zip.get(`${app.slice(0, 6)}/${app}.xml`);
    let index: Map<string, { dpt?: string; size?: string }> | undefined;
    if (e) {
      const text = this.zip.read(e).toString("utf8");
      const objs = new Map<string, { dpt?: string; size?: string }>();
      for (const a of scanTags(text, "ComObject")) if (a.Id) objs.set(a.Id, { dpt: parseDpt(a.DatapointType), size: a.ObjectSize });
      index = new Map(objs);
      for (const a of scanTags(text, "ComObjectRef")) {
        if (!a.Id) continue;
        const base = (a.RefId && objs.get(a.RefId)) || {};
        index.set(a.Id, { dpt: better(parseDpt(a.DatapointType), base.dpt), size: a.ObjectSize ?? base.size });
      }
    }
    this.cache.set(app, index);
    return index;
  }
}

export function formatGa(a: number, style: GaStyle): string {
  if (style === "Free") return String(a);
  if (style === "TwoLevel") return `${a >> 11}/${a & 0x7ff}`;
  return `${a >> 11}/${(a >> 8) & 7}/${a & 0xff}`;
}

/** "DPST-9-1" -> "9.001"; "DPT-5" -> "5" (main type only); a list ("DPT-9 DPST-9-1 ...") -> the first subtype. */
export function parseDpt(attr: string | undefined): string | undefined {
  let main: string | undefined;
  for (const x of attr?.trim().split(/\s+/) ?? []) {
    const st = /^DPST-(\d+)-(\d+)$/.exec(x);
    if (st) return `${st[1]}.${st[2]!.padStart(3, "0")}`;
    main ??= /^DPT-(\d+)$/.exec(x)?.[1];
  }
  return main;
}
