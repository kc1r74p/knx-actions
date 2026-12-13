// FRITZ!Box call monitor: a plain TCP stream on port 1012 (turned on by dialing #96*5* from a phone on the box,
// off with #96*4*). One line per event, fields separated by ";":
//   date;RING;id;caller;callee;line;            incoming call rings
//   date;CALL;id;extension;caller;callee;line;  outgoing call (caller = own number used)
//   date;CONNECT;id;extension;number;           answered (number = the other side)
//   date;DISCONNECT;id;seconds;                 over
// The connection id ties CONNECT/DISCONNECT to the call. Reconnects with backoff; nothing is sent to the box.

import { connect as tcpConnect } from "node:net";
import type { CallEventName, CallMonitorConfig, CallTrigger } from "../core/config";
import type { CallEvent } from "../core/events";
import { metrics } from "../core/metrics";
import { log } from "../core/log";

interface Call {
  direction: "in" | "out";
  caller: string;
  callee: string;
  line?: string;
  extension?: string;
  answered: boolean;
}

/** Turns call monitor lines into events, remembering each open call by its connection id. */
export class CallTracker {
  private calls = new Map<string, Call>();

  feed(raw: string): CallEvent | undefined {
    const f = raw.trim().split(";");
    const [time, type, id] = f;
    if (!time || !type || id === undefined) return undefined;
    const event = type.toLowerCase() as CallEventName;
    let c = this.calls.get(id);
    let duration: number | undefined;
    switch (event) {
      case "ring":
        c = { direction: "in", caller: f[3] ?? "", callee: f[4] ?? "", line: f[5] || undefined, answered: false };
        this.calls.set(id, c);
        break;
      case "call":
        c = { direction: "out", extension: f[3] || undefined, caller: f[4] ?? "", callee: f[5] ?? "", line: f[6] || undefined, answered: false };
        this.calls.set(id, c);
        break;
      case "connect":
        // a call that started before we connected: only the other side's number is known
        c ??= { direction: "in", caller: f[4] ?? "", callee: "", answered: false };
        c.answered = true;
        if (f[3]) c.extension = f[3];
        this.calls.set(id, c);
        break;
      case "disconnect":
        if (!c) return undefined; // started before we connected: nothing to tell
        this.calls.delete(id);
        duration = Number(f[3]) || 0;
        break;
      default:
        return undefined;
    }
    return {
      kind: "call",
      event,
      id,
      time,
      direction: c.direction,
      caller: c.caller,
      callee: c.callee,
      ...(c.line && { line: c.line }),
      ...(c.extension && { extension: c.extension }),
      ...(event === "disconnect" && { duration, answered: c.answered }),
    };
  }

  /** Calls going on now (for /status). */
  open() {
    return [...this.calls].map(([id, c]) => ({ id, ...c, caller: maskNumber(c.caller), callee: maskNumber(c.callee) }));
  }
}

/**
 * For anything shown without a login (/status, /trace): keep the first 3 and last 3 characters, the middle becomes
 * `*`. Numbers of 8 characters or fewer are masked completely (keeping 6 would reveal most of them). Empty
 * (hidden) numbers and "anonymous" stay as they are. Rule placeholders ({{caller}}) are not masked.
 */
export function maskNumber(n: string): string {
  if (!n || n === "anonymous") return n;
  return n.length <= 8 ? "*".repeat(n.length) : `${n.slice(0, 3)}${"*".repeat(n.length - 6)}${n.slice(-3)}`;
}

const digits = (n: string) => n.replace(/[\s()/-]/g, "");

/** Does `number` match one of the trigger's patterns? "anonymous" = hidden (empty), "0171*" = prefix. */
export function numberMatches(number: string, patterns: string | string[]): boolean {
  const n = digits(number);
  return (Array.isArray(patterns) ? patterns : [patterns]).some((p) => {
    if (p === "anonymous") return n === "";
    const q = digits(p);
    return q.endsWith("*") && q.length > 1 ? n.startsWith(q.slice(0, -1)) : n === q;
  });
}

/** Why a call event doesn't match the trigger (for the trace), or undefined when it does. */
export function callMismatch(ev: CallEvent, w: CallTrigger): string | undefined {
  if ((w.event ?? "ring") !== ev.event) return `${ev.event}`;
  if (w.from !== undefined && !numberMatches(ev.caller, w.from)) return `${ev.event} from ${maskNumber(ev.caller) || "anonymous"}`;
  if (w.to !== undefined && !numberMatches(ev.callee, w.to)) return `${ev.event} to ${maskNumber(ev.callee) || "unknown"}`;
  if (w.answered !== undefined && ev.answered !== w.answered) return `${ev.event}, ${ev.answered ? "answered" : "not answered"}`;
  return undefined;
}

export interface CallIO {
  /** Open the stream; `onData` gets text chunks, `onClose` fires once when it ends (error or closed). */
  connect(host: string, port: number, on: { open(): void; data(chunk: string): void; close(err?: Error): void }): { close(): void };
}

const tcpIO: CallIO = {
  connect(host, port, on) {
    const sock = tcpConnect({ host, port });
    let closed = false;
    const done = (err?: Error) => {
      if (closed) return;
      closed = true;
      sock.destroy();
      on.close(err);
    };
    sock.setEncoding("utf8");
    sock.setKeepAlive(true, 60_000); // a box that rebooted silently: the OS notices the dead peer
    sock.setTimeout(10_000, () => sock.connecting && done(new Error("no answer (timeout)")));
    sock.on("connect", () => (sock.setTimeout(0), on.open()));
    sock.on("data", (d) => on.data(String(d)));
    sock.on("error", (e) => done(e));
    sock.on("close", () => done());
    return { close: () => done() };
  },
};

export interface CallMonitorOptions {
  retryMs?: number; // first wait after a failure, doubles up to 60 s; default 5 s
}

/** The connection to the box; hands events to `onEvent` (RuleEngine.onCall). */
export class CallMonitor {
  connected = false;
  error?: string;
  last?: CallEvent;
  private tracker = new CallTracker();
  private conn?: { close(): void };
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = true;
  private wait: number;
  private buf = "";

  constructor(
    private cfg: CallMonitorConfig,
    private onEvent: (ev: CallEvent) => void,
    private io: CallIO = tcpIO,
    private opts: CallMonitorOptions = {},
  ) {
    this.wait = opts.retryMs ?? 5000;
  }

  private open() {
    if (this.stopped) return;
    const port = this.cfg.port ?? 1012;
    this.buf = "";
    this.conn = this.io.connect(this.cfg.host, port, {
      open: () => {
        // the box sends nothing until a call: an open socket is a working monitor
        this.connected = true;
        this.wait = this.opts.retryMs ?? 5000; // it worked: start the backoff over
        if (this.error) log.info("call monitor: connected again");
        this.error = undefined;
      },
      data: (chunk) => {
        this.buf += chunk;
        const lines = this.buf.split("\n");
        this.buf = lines.pop() ?? "";
        for (const l of lines) {
          const ev = this.tracker.feed(l);
          if (!ev) continue;
          metrics.calls.inc({ event: ev.event });
          this.last = ev;
          this.onEvent(ev);
        }
      },
      close: (err) => {
        this.conn = undefined;
        this.connected = false;
        if (this.stopped) return;
        const msg = err ? ((err as NodeJS.ErrnoException).code === "ECONNREFUSED" ? `${this.cfg.host}:${port} refused (dial #96*5* to turn the call monitor on)` : err.message) : "connection closed";
        if (this.error !== msg) log.warn(`call monitor: ${msg}; retrying`);
        this.error = msg;
        this.timer = setTimeout(() => this.open(), this.wait);
        this.wait = Math.min(this.wait * 2, 60_000);
      },
    });
  }

  start() {
    this.stopped = false;
    this.open();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.conn?.close();
    this.connected = false;
  }

  status() {
    return {
      connected: this.connected,
      ...(this.error && { error: this.error }),
      ...(this.last && { last: { ...this.last, caller: maskNumber(this.last.caller), callee: maskNumber(this.last.callee) } }),
      calls: this.tracker.open(),
    };
  }
}
