// History store: values over time in SQLite (bun:sqlite, no dependency). Owned by index.ts like Variables: it
// outlives config reloads (configure() swaps what is recorded). The file sits next to the variables state
// (HISTORY_PATH, default <STATE_PATH dir>/history.db, /data in the container).
//
// Writes are queued and flushed once a second in one transaction; queries flush first, so they see everything.
// Rows older than `raw` are folded into `bucket` averages (with min/max/count kept), rows older than `retention`
// deleted. A model table keeps small JSON documents for learned parameters (getModel/setModel).
// Nothing here may crash the server: an unreadable file is moved aside (or memory is used), failed writes and
// reads are logged once per message and counted (history_errors_total).

import { Database, type Statement } from "bun:sqlite";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { parseDuration, type Config, type HistoryConfig } from "./config";
import { historyKey, numeric, resolveGa, summarize, type HistoryBucket, type HistoryReader, type HistoryRow, type HistoryStats } from "../operators/history";
import { metrics } from "./metrics";
import { log } from "./log";

export type { HistoryBucket, HistoryReader, HistoryRow, HistoryStats } from "../operators/history";

const FLUSH_MS = 1000;
const PRUNE_MS = 3_600_000;
const MAX_QUEUE = 100_000; // a DB that keeps failing must not eat the memory

const SCHEMA = `
CREATE TABLE IF NOT EXISTS series (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS samples (id INTEGER NOT NULL, t INTEGER NOT NULL, v REAL NOT NULL, n INTEGER NOT NULL DEFAULT 1, lo REAL, hi REAL, b INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS samples_id_t ON samples (id, t);
CREATE TABLE IF NOT EXISTS models (name TEXT PRIMARY KEY, json TEXT NOT NULL, updated INTEGER NOT NULL);
`;

interface Settings {
  retention: number;
  raw?: number; // undefined: keep raw rows for the whole retention
  bucket: number;
}

/** "Where values come from" -> series key, built from the config (configure()). */
interface Wanted {
  gas: Map<string, string>; // address -> key
  keys: Set<string>; // every recorded key (feeds and polls are matched by key)
}

export class History implements HistoryReader {
  private db!: Database;
  private ids = new Map<string, number>();
  private queue: [string, number, number][] = [];
  private settings: Settings = { retention: parseDuration("30d")!, bucket: parseDuration("5m")! };
  private wanted: Wanted = { gas: new Map(), keys: new Set() };
  private timers: ReturnType<typeof setInterval>[] = [];
  private errors = new Map<string, string>(); // op -> last message (log once per change)
  private rows = 0;
  /** Where the data is kept (":memory:" when the file couldn't be used). */
  path: string;

  constructor(path = ":memory:", private now: () => number = Date.now) {
    this.path = path;
    this.open();
  }

  private open() {
    try {
      this.db = this.connect(this.path);
    } catch (e) {
      const msg = (e as Error).message;
      this.fail("open", e);
      // a damaged file is kept for inspection and replaced; anything else (no permission, ...) runs in memory
      if (this.path !== ":memory:" && /not a database|malformed|corrupt/i.test(msg) && existsSync(this.path)) {
        const aside = `${this.path}.corrupt-${new Date(this.now()).toISOString().replace(/[:.]/g, "-")}`;
        try {
          renameSync(this.path, aside);
          for (const ext of ["-wal", "-shm"]) if (existsSync(this.path + ext)) renameSync(this.path + ext, aside + ext);
          log.warn(`history: moved the damaged ${this.path} to ${aside}, starting a new one`);
          this.db = this.connect(this.path);
          return;
        } catch (e2) {
          this.fail("open", e2);
        }
      }
      log.warn(`history: keeping values in memory only (lost on restart)`);
      this.path = ":memory:";
      this.db = this.connect(":memory:");
    }
  }

  private connect(path: string): Database {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    const db = new Database(path, { create: true, strict: true });
    try {
      if (path !== ":memory:") db.run("PRAGMA journal_mode = WAL");
      db.run("PRAGMA synchronous = NORMAL");
      db.run(SCHEMA);
      this.statements.clear();
      this.db = db;
      this.rows = (this.q("SELECT count(*) AS n FROM samples").get() as { n: number }).n;
      this.ids.clear();
      for (const r of this.q("SELECT id, key FROM series").all() as { id: number; key: string }[]) this.ids.set(r.key, r.id);
      return db;
    } catch (e) {
      this.finalize();
      db.close();
      throw e;
    }
  }

  /** Prepared statements, finalized before close (an unfinalized one keeps the file locked). */
  private statements = new Map<string, Statement>();
  private q(sql: string): Statement {
    let st = this.statements.get(sql);
    if (!st) this.statements.set(sql, (st = this.db.prepare(sql)));
    return st;
  }

  /** One transaction (by hand: Database.transaction() keeps statements that lock the file on Windows). */
  private tx(fn: () => void) {
    this.db.run("BEGIN");
    try {
      fn();
      this.db.run("COMMIT");
    } catch (e) {
      try {
        this.db.run("ROLLBACK");
      } catch {}
      throw e;
    }
  }

  private finalize() {
    for (const st of this.statements.values()) st.finalize();
    this.statements.clear();
  }

  private fail(op: string, e: unknown) {
    const msg = (e as Error).message;
    metrics.historyErrors.inc({ op });
    if (this.errors.get(op) !== msg) log.warn(`history: ${op} failed: ${msg}`);
    this.errors.set(op, msg);
  }

  private ok(op: string) {
    if (this.errors.delete(op)) log.info(`history: ${op} works again`);
  }

  /** What to record and how long to keep it (start, config reload). Undefined: record nothing, keep the data. */
  configure(cfg: HistoryConfig | undefined, groupAddresses?: Config["groupAddresses"]) {
    if (!cfg) {
      this.wanted = { gas: new Map(), keys: new Set() };
      return;
    }
    const gas = new Map<string, string>();
    const keys = new Set<string>();
    for (const s of cfg.record ?? []) {
      const key = historyKey(s, groupAddresses);
      if (!key) continue;
      keys.add(key);
      if (s.ga !== undefined) gas.set(resolveGa(s.ga, groupAddresses)!, key);
    }
    this.wanted = { gas, keys };
    this.settings = {
      retention: parseDuration(cfg.retention ?? "30d")!,
      raw: cfg.raw ? parseDuration(cfg.raw)! : undefined,
      bucket: parseDuration(cfg.bucket ?? "5m")!,
    };
  }

  /** Recorded keys from the config. */
  keys(): string[] {
    return [...this.wanted.keys];
  }

  /** Record a value under any key (numbers, booleans as 1/0; anything else is ignored). */
  record(key: string, value: unknown, at = this.now()) {
    const v = numeric(value);
    if (v === undefined) return;
    if (this.queue.length >= MAX_QUEUE) this.queue.shift();
    this.queue.push([key, at, v]);
  }

  /** A GA's new value (bus write/response or our own write): recorded when history.record lists it. */
  onGa(ga: string, value: unknown, at = this.now()) {
    const key = this.wanted.gas.get(ga);
    if (key) this.record(key, value, at);
  }

  /** Fresh values of a feed: weather/space fields, or a named source's fields (ups, water, stock). */
  onValues(kind: string, values: Record<string, unknown>, at = this.now()) {
    for (const [field, v] of Object.entries(values)) {
      const key = `${kind}:${field}`;
      if (this.wanted.keys.has(key)) this.record(key, v, at);
    }
  }

  /** A poll trigger's value (every poll, not only when it fires). */
  onPoll(rule: string, value: unknown, at = this.now()) {
    const key = `poll:${rule}`;
    if (this.wanted.keys.has(key)) this.record(key, value, at);
  }

  private id(key: string, create: boolean): number | undefined {
    let id = this.ids.get(key);
    if (id === undefined && create) {
      this.db.run("INSERT OR IGNORE INTO series (key) VALUES (?)", [key]);
      id = (this.q("SELECT id FROM series WHERE key = ?").get(key) as { id: number }).id;
      this.ids.set(key, id);
    }
    return id;
  }

  /** Write the queued values (one transaction). Runs every second; queries call it first. */
  flush() {
    if (!this.queue.length) return;
    const batch = this.queue;
    this.queue = [];
    try {
      const insert = this.q("INSERT INTO samples (id, t, v) VALUES (?, ?, ?)");
      this.tx(() => {
        for (const [key, t, v] of batch) insert.run(this.id(key, true)!, Math.round(t), v);
      });
      this.rows += batch.length;
      metrics.historyWrites.inc({ result: "ok" }, batch.length);
      this.ok("write");
    } catch (e) {
      this.ids.clear(); // ids of a rolled-back transaction don't exist
      try {
        for (const r of this.q("SELECT id, key FROM series").all() as { id: number; key: string }[]) this.ids.set(r.key, r.id);
      } catch {}
      metrics.historyWrites.inc({ result: "error" }, batch.length);
      this.fail("write", e);
    }
  }

  /** Fold raw rows older than `raw` into bucket averages and delete rows older than `retention`. Runs hourly. */
  prune(now = this.now()) {
    this.flush();
    const { retention, raw, bucket } = this.settings;
    try {
      this.tx(() => {
        if (raw !== undefined) {
          const b = Math.max(1000, Math.round(bucket));
          const cut = Math.floor((now - raw) / b) * b; // whole buckets only
          this.db.run(
            `INSERT INTO samples (id, t, v, n, lo, hi, b)
             SELECT id, (t / ${b}) * ${b}, sum(v) / count(*), count(*), min(v), max(v), ${b} FROM samples WHERE b = 0 AND t < ? GROUP BY id, t / ${b}`,
            [cut],
          );
          this.db.run("DELETE FROM samples WHERE b = 0 AND t < ?", [cut]);
        }
        this.db.run("DELETE FROM samples WHERE t < ?", [now - retention]);
      });
      this.rows = (this.q("SELECT count(*) AS n FROM samples").get() as { n: number }).n;
      this.ok("prune");
    } catch (e) {
      this.fail("prune", e);
    }
  }

  /** Read helper: flush, run, and turn errors into `fallback` (logged + counted). */
  private read<T>(key: string, fallback: T, run: (id: number) => T): T {
    this.flush();
    try {
      const id = this.id(key, false);
      const out = id === undefined ? fallback : run(id);
      this.ok("read");
      return out;
    } catch (e) {
      this.fail("read", e);
      return fallback;
    }
  }

  points(key: string, from: number, to: number): HistoryRow[] {
    return this.read(key, [], (id) =>
      this.q("SELECT t, v, n, coalesce(lo, v) AS lo, coalesce(hi, v) AS hi FROM samples WHERE id = ? AND t >= ? AND t <= ? ORDER BY t, rowid").all(id, from, to) as HistoryRow[],
    );
  }

  valueAt(key: string, at: number): number | undefined {
    return this.read(key, undefined, (id) => (this.q("SELECT v FROM samples WHERE id = ? AND t <= ? ORDER BY t DESC, rowid DESC LIMIT 1").get(id, at) as { v: number } | null)?.v);
  }

  stats(key: string, from: number, to: number): HistoryStats | undefined {
    return this.read(key, undefined, (id) => {
      const before = this.q("SELECT t, v, n, coalesce(lo, v) AS lo, coalesce(hi, v) AS hi FROM samples WHERE id = ? AND t < ? ORDER BY t DESC, rowid DESC LIMIT 1").get(id, from) as HistoryRow | null;
      return summarize(this.points(key, from, to), from, to, before ?? undefined);
    });
  }

  series(key: string, from: number, to: number, bucketMs: number): HistoryBucket[] {
    const b = Math.max(1000, Math.round(bucketMs));
    return this.read(key, [], (id) =>
      (
        this.db
          .query(
            `SELECT (t / ${b}) * ${b} AS t, sum(v * n) / sum(n) AS avg, min(coalesce(lo, v)) AS min, max(coalesce(hi, v)) AS max, sum(n) AS count
             FROM samples WHERE id = ? AND t >= ? AND t <= ? GROUP BY t / ${b} ORDER BY 1`,
          )
          .all(id, from, to) as HistoryBucket[]
      ).map((r) => ({ ...r, avg: Math.round(r.avg * 1e6) / 1e6 })),
    );
  }

  /** A learned model's parameters (JSON), or undefined. */
  getModel<T = unknown>(name: string): T | undefined {
    try {
      const r = this.q("SELECT json FROM models WHERE name = ?").get(name) as { json: string } | null;
      this.ok("read");
      return r ? (JSON.parse(r.json) as T) : undefined;
    } catch (e) {
      this.fail("read", e);
      return undefined;
    }
  }

  /** Save a model's parameters (any JSON value); returns false when it couldn't be written. */
  setModel(name: string, value: unknown): boolean {
    try {
      this.db.run("INSERT INTO models (name, json, updated) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET json = excluded.json, updated = excluded.updated", [name, JSON.stringify(value), this.now()]);
      this.ok("write");
      return true;
    } catch (e) {
      this.fail("write", e);
      return false;
    }
  }

  /** Stored rows (counted at start and after each prune, plus writes since). */
  rowCount() {
    return this.rows;
  }

  status() {
    return {
      path: this.path,
      keys: this.keys(),
      rows: this.rows,
      ...(this.errors.size && { errors: Object.fromEntries(this.errors) }),
    };
  }

  start() {
    this.prune();
    this.timers.push(setInterval(() => this.flush(), FLUSH_MS), setInterval(() => this.prune(), PRUNE_MS));
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.flush();
    try {
      this.finalize();
      this.db.close();
    } catch {}
  }
}
