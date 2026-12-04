// Action registry. Add a new action type: extend `Action` in config.ts and add a case here.

import { parseDuration, type Action, type Verify } from "./config";
import type { KnxTelegram } from "./rules";
import { log } from "./log";

/** What actions may do to the outside world. Injected so tests can stub it. */
export interface ActionContext {
  write(iface: string | undefined, ga: string, value: unknown, dpt?: string): Promise<void>;
  read(iface: string | undefined, ga: string): Promise<void>;
  /** Resolve with the next telegram matching `match`, or null after timeoutMs. Registers synchronously. */
  waitFor(match: (t: KnxTelegram) => boolean, timeoutMs: number): Promise<KnxTelegram | null>;
  /** Name of the interface used when none is given (first configured). */
  defaultInterface: string;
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
    case "write": {
      // default to the interface the telegram came from
      const iface = a.interface ?? trigger?.interface ?? ctx.defaultInterface;
      if (!a.verify) return ctx.write(iface, a.ga, a.value, a.dpt);
      return writeVerified(ctx, iface, a.ga, a.value, a.dpt, a.verify);
    }
    case "read":
      return ctx.read(a.interface ?? trigger?.interface ?? ctx.defaultInterface, a.ga);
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

/** Write, then confirm through the status GA; retry the write on failure. Throws when all attempts fail. */
async function writeVerified(ctx: ActionContext, iface: string, ga: string, value: unknown, dpt: string | undefined, v: Verify) {
  const statusIface = v.interface ?? iface;
  const expected = v.value === undefined ? value : v.value;
  const timeoutMs = parseDuration(v.timeout ?? "5s")!;
  const attempts = (v.retries ?? 2) + 1;
  const isStatus = (t: KnxTelegram) =>
    t.interface === statusIface && t.ga === v.ga && (t.event === "write" || t.event === "response") && Bun.deepEquals(t.value, expected);

  for (let i = 1; i <= attempts; i++) {
    const tag = `verify ${ga}=${JSON.stringify(value)} via ${v.ga} (attempt ${i}/${attempts})`;
    try {
      const onChange = ctx.waitFor(isStatus, timeoutMs); // register before writing: status may come fast
      await ctx.write(iface, ga, value, dpt);
      if (await onChange) return log.info(`${tag}: confirmed`);

      if (v.read !== false) {
        // no status on change (e.g. relay already was in that state): ask for it
        const onResponse = ctx.waitFor(isStatus, timeoutMs);
        await ctx.read(statusIface, v.ga);
        if (await onResponse) return log.info(`${tag}: confirmed by read`);
      }
      log.warn(`${tag}: no matching status within ${v.timeout ?? "5s"}`);
    } catch (e) {
      log.warn(`${tag}: ${(e as Error).message}`);
    }
  }
  throw new Error(`write ${ga}=${JSON.stringify(value)} not confirmed by ${v.ga} after ${attempts} attempt(s)`);
}
