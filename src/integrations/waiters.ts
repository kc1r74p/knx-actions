// Lets code await "the next telegram matching X" with a timeout.

import type { KnxTelegram } from "../core/events";

interface Waiter {
  match: (t: KnxTelegram) => boolean;
  resolve: (t: KnxTelegram | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class TelegramWaiters {
  private waiters = new Set<Waiter>();

  /**
   * Registers synchronously, so call it BEFORE sending the telegram that causes the reply.
   * Resolves with the telegram, or null on timeout.
   */
  wait(match: (t: KnxTelegram) => boolean, timeoutMs: number): Promise<KnxTelegram | null> {
    return new Promise((resolve) => {
      const w: Waiter = {
        match,
        resolve,
        timer: setTimeout(() => {
          this.waiters.delete(w);
          resolve(null);
        }, timeoutMs),
      };
      this.waiters.add(w);
    });
  }

  /** Feed every incoming (non-echoed) telegram here. */
  notify(t: KnxTelegram) {
    for (const w of this.waiters) {
      if (w.match(t)) {
        clearTimeout(w.timer);
        this.waiters.delete(w);
        w.resolve(t);
      }
    }
  }
}
