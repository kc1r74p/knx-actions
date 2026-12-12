// Update check: once a day, compare the running version with the newest release tag of the repository (its tags
// Atom feed: newest first, no API rate limit). Shown in /status and the metric knx_actions_update_available.
// Sends nothing but a plain GET (no IDs, no config); turn it off with `updates: { check: false }`.

import { parseDuration, type UpdatesConfig } from "./config";
import { parseFeed } from "../feeds/rss";
import { log } from "./log";

export const TAGS_FEED = "https://github.com/kc1r74p/knx-actions/tags.atom";

/** "0.2.27" / "v0.2.27" -> [0, 2, 27]; null for anything else (dev builds, pr-12). */
export function parseVersion(v: string | undefined): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v?.trim() ?? "");
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export const newer = (a: [number, number, number], b: [number, number, number]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** Newest version in the tags feed (titles like "v0.2.26: feat(...)"). */
export function latestTag(xml: string): string | undefined {
  let best: [number, number, number] | undefined;
  for (const item of parseFeed(xml)) {
    const v = parseVersion(/^v?\d+\.\d+\.\d+/.exec(item.title)?.[0]);
    if (v && (!best || newer(v, best) > 0)) best = v;
  }
  return best?.join(".");
}

export interface UpdateStatus {
  current: string;
  latest?: string;
  available?: boolean;
  /** a newer minor/major: read the release notes first (config changes are possible) */
  major?: boolean;
  checkedAt?: string;
  error?: string;
}

export interface UpdateIO {
  fetch(url: string): Promise<string>;
}

const defaultIO = (version: string): UpdateIO => ({
  async fetch(url) {
    const res = await fetch(url, { headers: { accept: "application/atom+xml", "user-agent": `knx-actions/${version}` }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  },
});

export class UpdateCheck {
  readonly status: UpdateStatus;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(
    readonly cfg: UpdatesConfig,
    readonly version: string,
    private io: UpdateIO = defaultIO(version),
  ) {
    this.status = { current: version };
  }

  async refresh() {
    const current = parseVersion(this.version);
    try {
      const latest = latestTag(await this.io.fetch(TAGS_FEED));
      const l = parseVersion(latest);
      const available = !!(current && l && newer(l, current) > 0);
      const major = available && (l![0] !== current![0] || l![1] !== current![1]);
      if (available && this.status.latest !== latest)
        log.info(`update available: ${this.version} -> ${latest}${major ? " (new minor/major version: read the release notes, run bun run check)" : ""}`);
      Object.assign(this.status, { latest, available, major, checkedAt: new Date().toISOString(), error: undefined });
    } catch (e) {
      this.status.error = (e as Error).message;
      this.status.checkedAt = new Date().toISOString();
    }
  }

  start() {
    // dev / PR builds have no release version: nothing to compare
    if (!parseVersion(this.version)) return;
    const every = parseDuration(this.cfg.every ?? "24h")!;
    const tick = async () => {
      await this.refresh();
      if (!this.stopped) this.timer = setTimeout(tick, every);
    };
    this.timer = setTimeout(tick, 60_000); // a minute after start: not in the busy startup
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}
