// Optional (top-level `persist`): what the engine knows about "when did it last run", kept in a small JSON file next to
// the state file, so a restart doesn't forget cooldowns, `if.fired`, and the maxFires counts. Without it a restart
// runs every rule as configured, with nothing remembered (the default, and the simplest to reason about).
// Not saved: runs waiting in a `delay` / `escalate` (they can't resume in the middle of a list of actions) and
// triggers' baselines (the first value after a start is the baseline again, on purpose).

import type { StateIO } from "./variables";
import { log } from "./log";

export interface Snapshot {
  version: 1;
  savedAt: number; // epoch ms
  /** cooldown end per rule */
  locks: Record<string, number>;
  /** when each rule last ran */
  fired: Record<string, number>;
  /** maxFires: recent run times per rule */
  fires: Record<string, number[]>;
  /** maxFires: when the breaker tripped */
  trips: Record<string, number>;
  /** rules paused by a `rule` action or the breaker (only with `persist.paused`) */
  paused?: string[];
}

export class Persist {
  private last = "";

  constructor(
    private path: string,
    private io: StateIO,
  ) {}

  load(): Snapshot | undefined {
    const text = this.io.read(this.path);
    if (!text) return undefined;
    try {
      const s = JSON.parse(text);
      if (s?.version !== 1 || typeof s.savedAt !== "number") throw new Error("not a runtime snapshot");
      this.last = JSON.stringify({ ...s, savedAt: 0 });
      return s as Snapshot;
    } catch (e) {
      log.warn(`persist: cannot read ${this.path} (${(e as Error).message}); starting with nothing remembered`);
      return undefined;
    }
  }

  /** Write the snapshot when it differs from the last one written (the time of saving doesn't count). */
  save(s: Snapshot): boolean {
    const key = JSON.stringify({ ...s, savedAt: 0 });
    if (key === this.last) return false;
    try {
      this.io.write(this.path, JSON.stringify(s));
      this.last = key;
      return true;
    } catch (e) {
      log.warn(`persist: cannot write ${this.path}: ${(e as Error).message}`);
      return false;
    }
  }
}
