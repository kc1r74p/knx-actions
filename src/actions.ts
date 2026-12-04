// Action registry. Add a new action type: extend `Action` in config.ts and add a case here.

import type { Action } from "./config";
import type { KnxTelegram } from "./rules";
import { log } from "./log";

/** What actions may do to the outside world. Injected so tests can stub it. */
export interface ActionContext {
  write(iface: string | undefined, ga: string, value: unknown, dpt?: string): Promise<void>;
  read(iface: string | undefined, ga: string): Promise<void>;
}

/** "{{ga}} = {{value}}" -> filled from the triggering telegram. */
export function template(s: string, t?: KnxTelegram): string {
  return s.replace(/\{\{(\w+)\}\}/g, (_, k) => {
    const v = (t as Record<string, unknown> | undefined)?.[k];
    return v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v);
  });
}

export async function runAction(a: Action, ctx: ActionContext, trigger?: KnxTelegram) {
  switch (a.action) {
    case "write":
      // default to the interface the telegram came from
      return ctx.write(a.interface ?? trigger?.interface, a.ga, a.value, a.dpt);
    case "read":
      return ctx.read(a.interface ?? trigger?.interface, a.ga);
    case "log":
      return log.info(template(a.message, trigger));
    case "webhook": {
      const res = await fetch(a.url, {
        method: a.method ?? "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(a.body ?? { trigger }),
      });
      if (!res.ok) throw new Error(`webhook ${a.url} -> HTTP ${res.status}`);
      return;
    }
    default:
      throw new Error(`unknown action ${(a as { action: string }).action}`);
  }
}
