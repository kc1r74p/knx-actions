// Variables (house mode, guests, ...): set by the `set` action, read by if.variable, fire `variable` triggers.
// Kept in a small JSON file (STATE_PATH) so they survive a restart; they also survive config reloads.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { VariableConfig } from "./config";
import { metrics } from "./metrics";
import { log } from "./log";

export type Scalar = string | number | boolean;

export const isScalar = (v: unknown): v is Scalar => typeof v === "string" || typeof v === "number" || typeof v === "boolean";

export interface StateIO {
  read(path: string): string | undefined;
  write(path: string, text: string): void;
}

/** Reads and writes a small JSON state file (the write is atomic). */
export const fileIO: StateIO = {
  read(path) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined; // first start
    }
  },
  write(path, text) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.tmp`, text);
    renameSync(`${path}.tmp`, path); // never a half-written file
  },
};

export class Variables {
  private values = new Map<string, Scalar>();
  private defs: Record<string, VariableConfig> = {};
  private writeError?: string;

  constructor(
    private path: string | undefined, // undefined: memory only
    private onChange: (name: string, value: Scalar, previous: Scalar | undefined) => void = () => {},
    private io: StateIO = fileIO,
  ) {
    const text = path ? io.read(path) : undefined;
    if (!text) return;
    try {
      const saved = JSON.parse(text)?.variables ?? {};
      for (const [k, v] of Object.entries(saved)) if (isScalar(v)) this.values.set(k, v);
    } catch (e) {
      log.warn(`variables: cannot read ${path} (${(e as Error).message}); starting from the defaults`);
    }
  }

  /** New definitions (start, config reload): values that are no longer allowed fall back to the default. */
  configure(defs: Record<string, VariableConfig>) {
    this.defs = defs;
    for (const [name, d] of Object.entries(defs)) {
      const v = this.values.get(name);
      if (v !== undefined && (!d.values || d.values.includes(v))) continue;
      if (d.default !== undefined) this.values.set(name, d.default);
      else this.values.delete(name);
    }
  }

  get(name: string): Scalar | undefined {
    return this.defs[name] ? this.values.get(name) : undefined;
  }

  /** Set a value; throws if it isn't allowed. Returns whether it changed. */
  set(name: string, value: unknown): boolean {
    const d = this.defs[name];
    if (!d) throw new Error(`unknown variable "${name}"`);
    if (!isScalar(value)) throw new Error(`variable ${name}: value must be text, a number or true/false, got ${JSON.stringify(value)}`);
    if (d.values && !d.values.includes(value)) throw new Error(`variable ${name}: ${JSON.stringify(value)} is not one of ${d.values.map((v) => JSON.stringify(v)).join(", ")}`);
    const previous = this.values.get(name);
    if (previous === value) return false;
    this.values.set(name, value);
    log.info(`variable ${name} = ${JSON.stringify(value)}${previous !== undefined ? ` (was ${JSON.stringify(previous)})` : ""}`);
    this.save();
    this.onChange(name, value, previous);
    return true;
  }

  private save() {
    if (!this.path) return;
    try {
      this.io.write(this.path, JSON.stringify({ variables: Object.fromEntries(this.values) }, null, 2));
      if (this.writeError) log.info(`variables: saved to ${this.path} again`);
      this.writeError = undefined;
      metrics.stateWrites.inc({ result: "ok" });
    } catch (e) {
      const msg = (e as Error).message;
      if (msg !== this.writeError) log.warn(`variables: cannot save to ${this.path} (${msg}); values are kept in memory only`);
      this.writeError = msg;
      metrics.stateWrites.inc({ result: "error" });
    }
  }

  status() {
    return Object.fromEntries(Object.keys(this.defs).map((k) => [k, this.values.get(k) ?? null]));
  }
}
