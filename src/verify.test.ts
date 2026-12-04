import { describe, expect, test } from "bun:test";
import { runAction, type ActionContext } from "./actions";
import { TelegramWaiters } from "./waiters";
import type { Action } from "./config";

/**
 * Fake bus with one actuator: switch GA 1/1/2, status GA 1/1/12.
 * `onWrite` decides how the actuator reacts to the n-th write.
 */
function fakeBus(opts: { onWrite: (n: number) => "status" | "silent" | "throw"; answersRead?: boolean }) {
  const waiters = new TelegramWaiters();
  let state: unknown = false;
  const log = { writes: 0, reads: 0 };
  const status = (event: "write" | "response") =>
    queueMicrotask(() => waiters.notify({ interface: "house", ga: "1/1/12", src: "1.1.20", event, value: state }));
  const ctx: ActionContext = {
    defaultInterface: "house",
    waitFor: (m, ms) => waiters.wait(m, ms),
    async write(_i, _ga, value) {
      const r = opts.onWrite(++log.writes);
      if (r === "throw") throw new Error("RequestTimeoutError");
      if (r === "silent") return; // actuator ignores the command (broken/offline)
      const changed = state !== value;
      state = value;
      if (r === "status" && changed) status("write"); // status sent on change only
    },
    async read() {
      log.reads++;
      if (opts.answersRead !== false) status("response");
    },
  };
  return { ctx, log, setState: (v: unknown) => (state = v) };
}

const off: Action = { action: "write", ga: "1/1/2", value: false, dpt: "1.001", verify: { ga: "1/1/12", timeout: "1s", retries: 2 } };
const on: Action = { ...off, value: true } as Action;

describe("write + verify", () => {
  test("confirmed by status-on-change, no read needed", async () => {
    const b = fakeBus({ onWrite: () => "status" });
    await runAction(on, b.ctx);
    expect(b.log).toEqual({ writes: 1, reads: 0 });
  });

  test("already in target state: no status on change -> confirmed by read", async () => {
    const b = fakeBus({ onWrite: () => "status" });
    await runAction(off, b.ctx); // state was already false
    expect(b.log).toEqual({ writes: 1, reads: 1 });
  });

  test("write error on first attempt -> retried and confirmed", async () => {
    const b = fakeBus({ onWrite: (n) => (n === 1 ? "throw" : "status") });
    await runAction(on, b.ctx);
    expect(b.log.writes).toBe(2);
  });

  test("actuator never confirms -> retries exhausted, throws", async () => {
    const b = fakeBus({ onWrite: () => "silent", answersRead: false });
    const short = { ...on, verify: { ga: "1/1/12", timeout: "1s", retries: 1, read: false } } as Action;
    await expect(runAction(short, b.ctx)).rejects.toThrow(/not confirmed .* after 2 attempt/);
    expect(b.log).toEqual({ writes: 2, reads: 0 });
  });

  test("wrong status value does not count as confirmation", async () => {
    const b = fakeBus({ onWrite: () => "silent" });
    b.setState(true); // actuator stuck on
    const once = { ...off, verify: { ga: "1/1/12", timeout: "1s", retries: 0 } } as Action;
    await expect(runAction(once, b.ctx)).rejects.toThrow(/not confirmed/);
  });
});
