// The plumbing the feeds share: a refresh loop, "log a failure once", and a checked GET. A feed keeps what is its own: where the
// data comes from, how it is parsed, and what it tells the engine.

import { log } from "../core/log";

/**
 * Runs `run` now, and again `every(result)` ms after the previous run finished (a slow fetch can't overlap the next one), until
 * stopped. `result` is what `run` returned, so a loop can retry sooner after a failure.
 */
export class RefreshLoop {
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(
    private run: () => Promise<unknown>,
    private every: (result: unknown) => number,
  ) {}

  start() {
    const tick = async () => {
      const result = await this.run();
      if (!this.stopped) this.timer = setTimeout(tick, this.every(result));
    };
    void tick();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}

/** A feed with one refresh loop: say what to refresh and how long to wait; start() and stop() are here. */
export abstract class PeriodicFeed {
  private loop = new RefreshLoop(
    () => this.refresh(),
    (result) => this.delay(result),
  );

  /** Fetch and publish. Errors are handled inside (a failing feed keeps its last values). What it returns goes to delay(). */
  abstract refresh(): Promise<unknown>;

  /** Milliseconds until the next refresh. */
  protected abstract delay(result: unknown): number;

  start() {
    this.loop.start();
  }

  stop() {
    this.loop.stop();
  }
}

/**
 * The last failure per source. fail() logs a message only when it differs from that source's last one, so a feed that keeps failing
 * the same way writes one line, not one every poll.
 */
export class Failures {
  private last = new Map<string, string>();

  /** Records a failure and logs `text(message)` if it is new. Returns the message. */
  fail(key: string, e: unknown, text: (message: string) => string): string {
    const msg = (e as Error).message;
    if (this.last.get(key) !== msg) log.warn(text(msg));
    this.last.set(key, msg);
    return msg;
  }

  ok(key = "") {
    this.last.delete(key);
  }

  /** The current failure of a source, if it has one. */
  get(key = ""): string | undefined {
    return this.last.get(key);
  }

  /** Every source that is failing now, with its message. */
  entries(): [string, string][] {
    return [...this.last];
  }
}

export interface GetOptions {
  timeoutMs: number;
  headers?: Record<string, string>;
  /** Extra fetch options (a POST, an Authorization header): `init.headers` is used when `headers` is not given. */
  init?: RequestInit;
  /** How an HTTP error names the source: "host" (the URL's host), a fixed name, or nothing. */
  name?: "host" | string;
}

async function checked(url: string, o: GetOptions): Promise<Response> {
  const res = await fetch(url, { ...o.init, ...(o.headers && { headers: o.headers }), signal: AbortSignal.timeout(o.timeoutMs) });
  if (!res.ok) {
    const who = o.name === "host" ? `${new URL(url).host} -> ` : o.name ? `${o.name} -> ` : "";
    throw new Error(`${who}HTTP ${res.status}`);
  }
  return res;
}

/** GET (or the init's method) and parse the JSON body; a non-2xx answer is an error. */
export async function getJson(url: string, o: GetOptions): Promise<unknown> {
  return (await checked(url, o)).json();
}

/** The same for a text body (RSS, ICS). */
export async function getText(url: string, o: GetOptions): Promise<string> {
  return (await checked(url, o)).text();
}
