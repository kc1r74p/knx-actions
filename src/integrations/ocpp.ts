// OCPP 1.6J central system: wallboxes connect to us over WebSocket (ws://<host>:<port>/ocpp/<chargePointId>,
// subprotocol ocpp1.6). Hand-written framing: CALL [2, id, action, payload], CALLRESULT [3, id, payload],
// CALLERROR [4, id, code, description, details]. Own listen port (top-level `ocpp.port`), so chargers and auth can
// change on a config reload while the main http server stays as started. Basic auth per charger = security profile 1;
// plain ws: LAN only, or behind a TLS reverse proxy (wss).

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { Server, ServerWebSocket } from "bun";
import { parseDuration, type OCPP_EVENTS, type OcppCommand, type OcppConfig, type OcppChargerConfig } from "../core/config";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

/** An ocpp trigger fired. Values in W, Wh, A and %. */
export interface OcppEvent {
  kind: "ocpp";
  charger: string; // name in ocpp.chargers
  event: (typeof OCPP_EVENTS)[number];
  connector?: number;
  status?: string;
  previous?: string; // status before (status events)
  errorCode?: string;
  idTag?: string;
  transactionId?: number;
  reason?: string; // stop: Local, Remote, EVDisconnected, ...
  power?: number;
  energy?: number; // meter register, Wh
  sessionEnergy?: number; // Wh since the transaction started
  current?: number; // highest phase current, A
  soc?: number;
  field?: string; // meter triggers with a field: which value
  value?: unknown; // ... and its value
}

/** Live values of one MeterValues message. */
export interface MeterReading {
  power?: number;
  energy?: number;
  current?: number;
  soc?: number;
}

interface SampledValue {
  value?: string;
  measurand?: string;
  phase?: string;
  unit?: string;
}

const MEASURANDS: Record<string, keyof MeterReading> = {
  "Energy.Active.Import.Register": "energy",
  "Power.Active.Import": "power",
  "Current.Import": "current",
  SoC: "soc",
};

/**
 * Power, energy, current and SoC of a MeterValues `meterValue` list (the newest entry counts). Without a phase:
 * that value; per phase only: power and energy are summed, current is the highest phase. kW / kWh become W / Wh.
 */
export function parseMeterValues(meterValue: unknown): MeterReading {
  const list = Array.isArray(meterValue) ? meterValue : [];
  const out: MeterReading = {};
  for (const mv of list) {
    const samples: SampledValue[] = Array.isArray(mv?.sampledValue) ? mv.sampledValue : [];
    const per: Partial<Record<keyof MeterReading, { total?: number; phases: number[] }>> = {};
    for (const s of samples) {
      const key = MEASURANDS[s?.measurand ?? "Energy.Active.Import.Register"];
      let v = Number(s?.value);
      if (!key || s?.value === undefined || !Number.isFinite(v)) continue;
      if (s.phase === "N") continue;
      if (/^k(W|Wh)$/.test(s.unit ?? "")) v *= 1000;
      const p = (per[key] ??= { phases: [] });
      if (s.phase === undefined) p.total ??= v;
      else p.phases.push(v);
    }
    for (const [k, p] of Object.entries(per) as [keyof MeterReading, { total?: number; phases: number[] }][]) {
      const v = p.total ?? (p.phases.length ? (k === "current" ? Math.max(...p.phases) : p.phases.reduce((a, b) => a + b, 0)) : undefined);
      if (v !== undefined) out[k] = Math.round(v * 1000) / 1000;
    }
  }
  return out;
}

interface Transaction {
  id: number;
  idTag: string;
  meterStart: number;
  started: string;
}

interface Connector {
  status?: string;
  errorCode?: string;
  tx?: Transaction;
  power?: number;
  energy?: number;
  current?: number;
  soc?: number;
  sessionEnergy?: number;
  updated?: string;
}

interface Pending {
  action: string;
  resolve(payload: Record<string, unknown>): void;
  reject(e: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface Charger {
  name: string;
  cfg: OcppChargerConfig;
  ws?: ServerWebSocket<SocketData>;
  since?: string;
  lastSeen?: string;
  boot?: { vendor?: string; model?: string; firmware?: string; serial?: string };
  connectors: Map<number, Connector>;
  pending: Map<string, Pending>;
  /** last limit accepted per connector+purpose: an unchanged limit isn't sent again (until a reconnect) */
  limits: Map<string, string>;
}

interface SocketData {
  charger: string;
}

class CallError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The charger answered a command with a CALLERROR. */
class RemoteError extends Error {}

const sha = (s: string) => createHash("sha256").update(s).digest();
/** Constant-time compare (hashes have the same length). */
const same = (a: string, b: string) => timingSafeEqual(sha(a), sha(b));
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const iso = () => new Date().toISOString();

export interface OcppOptions {
  port?: number; // overrides cfg.port (tests: 0 = any free port)
  hostname?: string;
}

export class OcppServer {
  private server?: Server<SocketData>;
  private chargers = new Map<string, Charger>();
  private lastTx = 0;

  constructor(
    private cfg: OcppConfig,
    private onEvent: (ev: OcppEvent) => void,
    private opts: OcppOptions = {},
  ) {
    this.reconfigure(cfg);
  }

  get port() {
    return this.server?.port;
  }

  /** Apply a reloaded config: chargers and authorization (the port stays; that needs a restart). */
  reconfigure(cfg: OcppConfig) {
    this.cfg = cfg;
    const next = new Map<string, Charger>();
    for (const [name, given] of Object.entries(cfg.chargers)) {
      const c = given ?? {}; // "garage:" with nothing after it
      const old = this.chargers.get(name);
      if (old && (old.cfg.id ?? name) === (c.id ?? name) && old.cfg.password === c.password) {
        old.cfg = c;
        next.set(name, old);
      } else {
        old?.ws?.close(1000, "config changed");
        next.set(name, { name, cfg: c, connectors: new Map(old?.connectors ?? []), pending: new Map(), limits: new Map() });
      }
    }
    for (const [name, old] of this.chargers) if (!next.has(name)) old.ws?.close(1000, "removed from config");
    this.chargers = next;
  }

  start() {
    this.server = Bun.serve<SocketData>({
      port: this.opts.port ?? this.cfg.port ?? 9000,
      ...(this.opts.hostname && { hostname: this.opts.hostname }),
      fetch: (req, server) => this.upgrade(req, server),
      websocket: {
        idleTimeout: 960, // chargers send a Heartbeat at least every `heartbeat`; pings keep the socket alive in between
        sendPings: true,
        open: (ws) => this.opened(ws),
        message: (ws, msg) => void this.received(ws, typeof msg === "string" ? msg : msg.toString()),
        close: (ws) => this.closed(ws),
      },
    });
    log.info(`ocpp: central system listening on :${this.server.port} (ws://<this host>:${this.server.port}/ocpp/<charge point id>)`);
  }

  stop() {
    for (const c of this.chargers.values()) c.ws?.close(1001, "shutting down");
    this.server?.stop(true);
    this.server = undefined;
  }

  /** The charger configured for a charge point id. */
  private byId(id: string): Charger | undefined {
    for (const c of this.chargers.values()) if ((c.cfg.id ?? c.name) === id) return c;
    return undefined;
  }

  private upgrade(req: Request, server: Server<SocketData>): Response | undefined {
    const url = new URL(req.url);
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("OCPP 1.6J central system: connect a charger via WebSocket to /ocpp/<charge point id>", { status: 426 });
    // the id is the last path segment: /ocpp/<id>, also /<id> (some boxes append the id to whatever URL is set)
    let id: string;
    try {
      id = decodeURIComponent(url.pathname.split("/").filter(Boolean).at(-1) ?? "");
    } catch {
      return new Response("bad charge point id", { status: 400 });
    }
    const c = id ? this.byId(id) : undefined;
    if (!c) {
      log.warn(`ocpp: unknown charge point id ${JSON.stringify(id.slice(0, 64))} tried to connect; add it to ocpp.chargers (id: ...)`);
      return new Response("unknown charge point", { status: 404 });
    }
    const offered = (req.headers.get("sec-websocket-protocol") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (offered.length && !offered.includes("ocpp1.6")) {
      log.warn(`ocpp: ${c.name} offers ${offered.join(", ")}; only ocpp1.6 is supported (set the box to OCPP 1.6J)`);
      return new Response("only ocpp1.6 is supported", { status: 400 });
    }
    if (c.cfg.password !== undefined) {
      const m = /^Basic\s+(.+)$/i.exec(req.headers.get("authorization") ?? "");
      const [user, ...rest] = m ? Buffer.from(m[1]!, "base64").toString().split(":") : [];
      const ok = m && same(user ?? "", c.cfg.id ?? c.name) && same(rest.join(":"), c.cfg.password);
      if (!ok) {
        log.warn(`ocpp: ${c.name}: authorization failed`);
        return new Response("unauthorized", { status: 401, headers: { "www-authenticate": 'Basic realm="ocpp"' } });
      }
    }
    const done = server.upgrade(req, { data: { charger: c.name }, ...(offered.length && { headers: { "Sec-WebSocket-Protocol": "ocpp1.6" } }) });
    return done ? undefined : new Response("upgrade failed", { status: 400 });
  }

  private opened(ws: ServerWebSocket<SocketData>) {
    const c = this.chargers.get(ws.data.charger);
    if (!c) return ws.close(1000, "removed from config");
    // a reconnect while the old socket still looks open (network blip): the new one wins
    const old = c.ws;
    if (old && old !== ws) this.fail(c, "reconnected");
    c.ws = ws;
    if (old && old !== ws) old.close(1000, "replaced by a new connection");
    c.since = c.lastSeen = iso();
    c.limits.clear();
    log.info(`ocpp: ${c.name} connected`);
    this.onEvent({ kind: "ocpp", charger: c.name, event: "connected" });
  }

  private closed(ws: ServerWebSocket<SocketData>) {
    const c = this.chargers.get(ws.data.charger);
    if (!c || c.ws !== ws) return; // replaced or removed already
    c.ws = undefined;
    this.fail(c, "disconnected");
    log.warn(`ocpp: ${c.name} disconnected`);
    this.onEvent({ kind: "ocpp", charger: c.name, event: "disconnected" });
  }

  /** The connection is gone: commands waiting for an answer fail, live values are unknown. */
  private fail(c: Charger, why: string) {
    for (const [id, p] of c.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`${c.name} ${why}`));
      c.pending.delete(id);
    }
    for (const k of c.connectors.values()) {
      k.power = undefined;
      k.current = undefined;
    }
  }

  private send(c: Charger, msg: unknown[]) {
    c.ws?.send(JSON.stringify(msg));
  }

  private async received(ws: ServerWebSocket<SocketData>, text: string) {
    const c = this.chargers.get(ws.data.charger);
    if (!c || c.ws !== ws) return;
    c.lastSeen = iso();
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      log.warn(`ocpp: ${c.name} sent invalid JSON`);
      return;
    }
    if (!Array.isArray(msg) || typeof msg[1] !== "string") return void log.warn(`ocpp: ${c.name} sent a message that is not an OCPP frame`);
    const [type, id] = msg as [number, string];
    if (type === 2) {
      const action = String(msg[2]);
      const payload = (msg[3] && typeof msg[3] === "object" ? msg[3] : {}) as Record<string, unknown>;
      try {
        const res = this.handle(c, action, payload);
        this.send(c, [3, id, res]);
        metrics.ocppMessages.inc({ direction: "in", action, result: "ok" });
      } catch (e) {
        const err = e instanceof CallError ? e : new CallError("InternalError", (e as Error).message);
        this.send(c, [4, id, err.code, err.message, {}]);
        metrics.ocppMessages.inc({ direction: "in", action, result: "error" });
        log.warn(`ocpp: ${c.name} ${action}: ${err.code} ${err.message}`);
      }
      return;
    }
    const p = c.pending.get(id);
    if (!p || (type !== 3 && type !== 4)) return;
    c.pending.delete(id);
    clearTimeout(p.timer);
    if (type === 3) p.resolve((msg[2] && typeof msg[2] === "object" ? msg[2] : {}) as Record<string, unknown>);
    else p.reject(new RemoteError(`${c.name} ${p.action}: ${msg[2]}${msg[3] ? ` (${msg[3]})` : ""}`));
  }

  private connector(c: Charger, n: number): Connector {
    let k = c.connectors.get(n);
    if (!k) c.connectors.set(n, (k = {}));
    return k;
  }

  private idTagStatus(c: Charger, idTag: unknown): "Accepted" | "Invalid" {
    const list = this.cfg.idTags;
    if (!list) return "Accepted";
    return typeof idTag === "string" && (list.includes(idTag) || idTag === (c.cfg.idTag ?? "knx-actions")) ? "Accepted" : "Invalid";
  }

  private nextTx(): number {
    // seconds since 1970 as a floor: ids keep growing across restarts (int32 until 2038)
    this.lastTx = Math.max(this.lastTx + 1, Math.floor(Date.now() / 1000));
    return this.lastTx;
  }

  /** Values for the events of a connector. */
  private values(k: Connector) {
    return {
      ...(k.power !== undefined && { power: k.power }),
      ...(k.energy !== undefined && { energy: k.energy }),
      ...(k.sessionEnergy !== undefined && { sessionEnergy: k.sessionEnergy }),
      ...(k.current !== undefined && { current: k.current }),
      ...(k.soc !== undefined && { soc: k.soc }),
    };
  }

  /** A charger-initiated CALL: the CALLRESULT payload, or throws a CallError. */
  private handle(c: Charger, action: string, p: Record<string, unknown>): Record<string, unknown> {
    const emit = (ev: Omit<OcppEvent, "kind" | "charger">) => this.onEvent({ kind: "ocpp", charger: c.name, ...ev });
    switch (action) {
      case "BootNotification": {
        c.boot = {
          vendor: p.chargePointVendor as string,
          model: p.chargePointModel as string,
          ...(typeof p.firmwareVersion === "string" && { firmware: p.firmwareVersion }),
          ...(typeof p.chargePointSerialNumber === "string" && { serial: p.chargePointSerialNumber }),
        };
        c.limits.clear(); // a reboot may have dropped the profiles
        log.info(`ocpp: ${c.name} boot: ${c.boot.vendor ?? "?"} ${c.boot.model ?? "?"}${c.boot.firmware ? ` ${c.boot.firmware}` : ""}`);
        return { status: "Accepted", currentTime: iso(), interval: Math.round(parseDuration(this.cfg.heartbeat ?? "5m")! / 1000) };
      }
      case "Heartbeat":
        return { currentTime: iso() };
      case "StatusNotification": {
        const n = num(p.connectorId);
        if (n === undefined || typeof p.status !== "string") throw new CallError("FormationViolation", "connectorId and status required");
        const k = this.connector(c, n);
        const previous = k.status;
        k.status = p.status;
        k.errorCode = typeof p.errorCode === "string" && p.errorCode !== "NoError" ? p.errorCode : undefined;
        if (p.status !== "Charging") {
          if (k.power !== undefined) k.power = 0;
          if (k.current !== undefined) k.current = 0;
        }
        // the first status of a connector since our start is the baseline (a restart doesn't repeat "Finishing")
        if (previous !== undefined && previous !== p.status)
          emit({ event: "status", connector: n, status: p.status, previous, ...(k.errorCode && { errorCode: k.errorCode }), ...this.values(k), ...(k.tx && { idTag: k.tx.idTag, transactionId: k.tx.id }) });
        return {};
      }
      case "Authorize":
        return { idTagInfo: { status: this.idTagStatus(c, p.idTag) } };
      case "StartTransaction": {
        const n = num(p.connectorId) ?? 1;
        const idTag = String(p.idTag ?? "");
        const status = this.idTagStatus(c, idTag);
        const id = this.nextTx();
        if (status === "Accepted") {
          const k = this.connector(c, n);
          const meterStart = num(p.meterStart) ?? 0;
          k.tx = { id, idTag, meterStart, started: typeof p.timestamp === "string" ? p.timestamp : iso() };
          k.energy = meterStart;
          k.sessionEnergy = 0;
          log.info(`ocpp: ${c.name} connector ${n}: transaction ${id} started (${idTag})`);
          emit({ event: "start", connector: n, idTag, transactionId: id, ...this.values(k), ...(k.status && { status: k.status }) });
        } else log.warn(`ocpp: ${c.name}: idTag ${JSON.stringify(idTag)} not accepted (ocpp.idTags)`);
        return { transactionId: id, idTagInfo: { status } };
      }
      case "StopTransaction": {
        const txId = num(p.transactionId);
        const meterStop = num(p.meterStop);
        let n: number | undefined;
        for (const [cn, k] of c.connectors) if (k.tx?.id === txId) n = cn;
        const k = n !== undefined ? this.connector(c, n) : undefined;
        const tx = k?.tx;
        const session = tx && meterStop !== undefined ? Math.max(0, meterStop - tx.meterStart) : undefined;
        if (k) {
          if (meterStop !== undefined) k.energy = meterStop;
          k.sessionEnergy = session;
          k.power = 0;
          k.current = 0;
          k.tx = undefined;
        }
        if (session !== undefined) metrics.ocppEnergy.inc({ charger: c.name }, session);
        log.info(`ocpp: ${c.name}: transaction ${txId} stopped${session !== undefined ? ` (${session} Wh)` : ""}${p.reason ? `, ${p.reason}` : ""}`);
        emit({
          event: "stop",
          ...(n !== undefined && { connector: n }),
          ...(txId !== undefined && { transactionId: txId }),
          idTag: typeof p.idTag === "string" ? p.idTag : (tx?.idTag ?? ""),
          reason: typeof p.reason === "string" ? p.reason : "Local",
          ...(k ? this.values(k) : meterStop !== undefined ? { energy: meterStop } : {}),
          ...(k?.status && { status: k.status }),
        });
        return p.idTag !== undefined ? { idTagInfo: { status: "Accepted" } } : {};
      }
      case "MeterValues": {
        const n = num(p.connectorId) ?? 0;
        const r = parseMeterValues(p.meterValue);
        const k = this.connector(c, n);
        Object.assign(k, r, { updated: iso() });
        const tx = k.tx;
        if (tx && r.energy !== undefined) k.sessionEnergy = Math.max(0, Math.round((r.energy - tx.meterStart) * 1000) / 1000);
        emit({ event: "meter", connector: n, ...this.values(k), ...(k.status && { status: k.status }), ...(tx && { idTag: tx.idTag, transactionId: tx.id }) });
        return {};
      }
      case "DataTransfer":
        return { status: "UnknownVendorId" };
      case "DiagnosticsStatusNotification":
      case "FirmwareStatusNotification":
        return {};
      default:
        throw new CallError("NotImplemented", `${action} is not supported`);
    }
  }

  /** Send a CALL to the charger and wait for its CALLRESULT payload. */
  call(name: string, action: string, payload: Record<string, unknown>, timeoutMs = parseDuration(this.cfg.timeout ?? "15s")!): Promise<Record<string, unknown>> {
    const c = this.chargers.get(name);
    if (!c) return Promise.reject(new Error(`unknown charger "${name}"`));
    if (!c.ws) return Promise.reject(new Error(`${name} is not connected`));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        c.pending.delete(id);
        reject(new Error(`${name} ${action}: no answer within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      c.pending.set(id, { action, resolve, reject, timer });
      this.send(c, [2, id, action, payload]);
    });
  }

  /** Run an ocpp action command; resolves with a short description, throws when the charger refuses or doesn't answer. */
  async command(cmd: OcppCommand): Promise<string> {
    const c = this.chargers.get(cmd.charger);
    if (!c) throw new Error(`unknown charger "${cmd.charger}"`);
    const timeout = cmd.timeout !== undefined ? parseDuration(cmd.timeout)! : undefined;
    const withTx = () => {
      const hits = [...c.connectors].filter(([n, k]) => k.tx && (cmd.connector === undefined || n === cmd.connector));
      if (!hits.length) throw new Error(`${c.name}: no transaction running${cmd.connector !== undefined ? ` on connector ${cmd.connector}` : ""}`);
      return hits[0]!;
    };
    let action: string;
    let payload: Record<string, unknown>;
    let ok: (res: Record<string, unknown>) => boolean = (r) => r.status === "Accepted";
    let key: string | undefined;
    switch (cmd.command) {
      case "start":
        action = "RemoteStartTransaction";
        payload = { idTag: cmd.idTag ?? c.cfg.idTag ?? "knx-actions", ...(cmd.connector !== undefined && { connectorId: cmd.connector }) };
        break;
      case "stop":
        action = "RemoteStopTransaction";
        payload = { transactionId: withTx()[1].tx!.id };
        break;
      case "limit": {
        action = "SetChargingProfile";
        const unit = cmd.unit ?? "A";
        const limit = this.limitFor(c, cmd, unit);
        const tx = cmd.profile === "tx" ? withTx() : undefined;
        const connector = tx ? tx[0] : (cmd.connector ?? 0);
        const purpose = tx ? "TxProfile" : "TxDefaultProfile";
        payload = {
          connectorId: connector,
          csChargingProfiles: {
            chargingProfileId: (tx ? 2000 : 1000) + connector, // same id: the box replaces the earlier profile
            ...(tx && { transactionId: tx[1].tx!.id }),
            stackLevel: cmd.stackLevel ?? 0,
            chargingProfilePurpose: purpose,
            chargingProfileKind: "Absolute",
            chargingSchedule: {
              chargingRateUnit: unit,
              startSchedule: new Date(Date.now() - 60_000).toISOString(), // a minute back: clocks differ a little
              chargingSchedulePeriod: [{ startPeriod: 0, limit, ...(cmd.phases !== undefined && { numberPhases: cmd.phases }) }],
            },
          },
        };
        key = `${purpose}/${connector}/${tx?.[1].tx!.id ?? ""}/${cmd.stackLevel ?? 0}`;
        if (c.limits.get(key) === `${limit}${unit}`) return `${c.name} limit ${limit} ${unit} unchanged`;
        break;
      }
      case "clear":
        return this.clear(c, cmd.connector, timeout);
      case "unlock":
        action = "UnlockConnector";
        payload = { connectorId: cmd.connector ?? 1 };
        ok = (r) => r.status === "Unlocked";
        break;
      case "reset":
        action = "Reset";
        payload = { type: cmd.hard ? "Hard" : "Soft" };
        break;
      case "available":
      case "unavailable":
        action = "ChangeAvailability";
        payload = { connectorId: cmd.connector ?? 0, type: cmd.command === "available" ? "Operative" : "Inoperative" };
        ok = (r) => r.status === "Accepted" || r.status === "Scheduled";
        break;
      default:
        throw new Error(`unknown ocpp command ${(cmd as { command: string }).command}`);
    }
    const res = await this.exchange(c, action, payload, ok, timeout);
    if (key) c.limits.set(key, `${(payload.csChargingProfiles as any).chargingSchedule.chargingSchedulePeriod[0].limit}${cmd.unit ?? "A"}`);
    return `${c.name} ${action} ${String(res.status)}`;
  }

  /** One command and its answer, counted by result; throws on CALLERROR, timeout or an answer `ok` refuses. */
  private async exchange(c: Charger, action: string, payload: Record<string, unknown>, ok: (r: Record<string, unknown>) => boolean, timeout?: number) {
    let res: Record<string, unknown>;
    try {
      res = await this.call(c.name, action, payload, timeout);
    } catch (e) {
      metrics.ocppMessages.inc({ direction: "out", action, result: /no answer/.test((e as Error).message) ? "timeout" : "error" });
      throw e;
    }
    if (!ok(res)) {
      metrics.ocppMessages.inc({ direction: "out", action, result: "rejected" });
      throw new Error(`${c.name} ${action}: ${String(res.status ?? "no status")}`);
    }
    metrics.ocppMessages.inc({ direction: "out", action, result: "ok" });
    return res;
  }

  /**
   * ClearChargingProfile for the profiles this app sets (TxDefaultProfile 1000+connector, TxProfile 2000+connector;
   * all known connectors and 0 without `connector`). A box that refuses the id filter (CALLERROR) gets an empty
   * filter instead, which clears every profile (of that connector). "Unknown" (no such profile) is fine. After it
   * the box charges with its own default current, and the next limit is sent again.
   */
  private async clear(c: Charger, connector: number | undefined, timeout?: number): Promise<string> {
    const connectors = connector !== undefined ? [connector] : [0, ...[...c.connectors.keys()].filter((n) => n > 0)];
    const ids = connectors.flatMap((n) => (n === 0 ? [1000] : [1000 + n, 2000 + n]));
    const ok = (r: Record<string, unknown>) => r.status === "Accepted" || r.status === "Unknown";
    let cleared = 0;
    try {
      for (const id of ids) if ((await this.exchange(c, "ClearChargingProfile", { id }, ok, timeout)).status === "Accepted") cleared++;
    } catch (e) {
      if (!(e instanceof RemoteError)) throw e;
      log.warn(`ocpp: ${e.message}; clearing without an id filter`);
      await this.exchange(c, "ClearChargingProfile", connector !== undefined ? { connectorId: connector } : {}, ok, timeout);
      cleared = -1;
    }
    c.limits.clear();
    return `${c.name} ClearChargingProfile ${cleared < 0 ? "all" : `${cleared} of ${ids.length} profile(s)`}`;
  }

  /**
   * The limit to send: `limit` as given, or from `gridPower` (W at the grid connection, + import / - export): the
   * charger's own power plus the export, minus `reserve`. In A at 230 V per phase (`phases`, default 3), rounded
   * down; below `min` (default 6 A) it pauses (0), above `max` it is capped.
   */
  private limitFor(c: Charger, cmd: OcppCommand, unit: "A" | "W"): number {
    if (cmd.gridPower === undefined) {
      const v = Number(cmd.limit);
      if (!Number.isFinite(v) || v < 0) throw new Error(`${c.name}: limit must be a number >= 0, got ${JSON.stringify(cmd.limit)}`);
      return unit === "A" ? Math.round(v * 10) / 10 : Math.round(v);
    }
    const grid = Number(cmd.gridPower);
    if (!Number.isFinite(grid)) throw new Error(`${c.name}: gridPower must be a number (W), got ${JSON.stringify(cmd.gridPower)}`);
    const ks = [...c.connectors].filter(([n]) => n > 0 && (cmd.connector === undefined || n === cmd.connector));
    const own = ks.length ? ks.reduce((s, [, k]) => s + (k.power ?? 0), 0) : (c.connectors.get(0)?.power ?? 0);
    const watts = own - grid - (cmd.reserve ?? 0);
    const phases = cmd.phases ?? 3;
    const raw = unit === "A" ? Math.floor(watts / (230 * phases)) : Math.floor(watts);
    const min = cmd.min ?? (unit === "A" ? 6 : 6 * 230 * phases);
    if (raw < min) return 0;
    return cmd.max !== undefined ? Math.min(raw, cmd.max) : raw;
  }

  /** Statuses of a charger's connectors (1..n; connector 0 when it is the only one known); undefined while not connected. */
  statuses(name: string): string[] | undefined {
    const c = this.chargers.get(name);
    if (!c?.ws) return undefined;
    const ks = [...c.connectors].filter(([n, k]) => n > 0 && k.status);
    const list = (ks.length ? ks : [...c.connectors].filter(([, k]) => k.status)).map(([, k]) => k.status!);
    return list.length ? list : undefined;
  }

  connected(): [string, boolean][] {
    return [...this.chargers.values()].map((c) => [c.name, !!c.ws]);
  }

  powers(): [string, number, number][] {
    return [...this.chargers.values()].flatMap((c) => [...c.connectors].flatMap(([n, k]) => (k.power !== undefined && n > 0 ? [[c.name, n, k.power] as [string, number, number]] : [])));
  }

  status() {
    return Object.fromEntries(
      [...this.chargers.values()].map((c) => [
        c.name,
        {
          path: `/ocpp/${c.cfg.id ?? c.name}`,
          connected: !!c.ws,
          ...(c.since && { since: c.since }),
          ...(c.lastSeen && { lastSeen: c.lastSeen }),
          ...(c.boot && { boot: c.boot }),
          connectors: Object.fromEntries(
            [...c.connectors].map(([n, k]) => [
              n,
              {
                ...(k.status && { status: k.status }),
                ...(k.errorCode && { errorCode: k.errorCode }),
                ...this.values(k),
                ...(k.tx && { transaction: { id: k.tx.id, idTag: k.tx.idTag, started: k.tx.started } }),
              },
            ]),
          ),
        },
      ]),
    );
  }
}
