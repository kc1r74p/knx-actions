// Watch the telegrams of a running knx-actions (needs `listen: { token }` in its config):
//   bun run listen [url] [--token T] [--first] [--ga 1/2/3]
//   url      default http://localhost:8080;  token: --token or $LISTEN_TOKEN
//   --first  wait for one telegram (press the switch now), print it with a rule to start from, and stop
//   --ga     only this address (or part of it, like 1/1)

import { formatEntry, ruleSnippet, type TelegramEntry } from "./listen";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const url = (args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--token" && args[i - 1] !== "--ga") ?? "http://localhost:8080").replace(/\/$/, "");
const token = opt("--token") ?? process.env.LISTEN_TOKEN;
const first = args.includes("--first");
const only = opt("--ga");
if (!token) {
  console.error("token missing: --token <listen.token> or LISTEN_TOKEN");
  process.exit(1);
}

const res = await fetch(`${url}/telegrams?follow=1&since=${first ? Number.MAX_SAFE_INTEGER : 0}`, { headers: { authorization: `Bearer ${token}` } }).catch((e) => {
  console.error(`${url}: ${e.message}`);
  process.exit(1);
});
if (!res.ok || !res.body) {
  console.error(`${url}/telegrams: HTTP ${res.status} ${await res.text()}`);
  process.exit(1);
}
console.error(first ? "waiting for a telegram (press the switch) ..." : "listening, Ctrl+C to stop");

const decoder = new TextDecoder();
let buf = "";
for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
  buf += decoder.decode(chunk, { stream: true });
  let i: number;
  while ((i = buf.indexOf("\n\n")) >= 0) {
    const block = buf.slice(0, i);
    buf = buf.slice(i + 2);
    const data = block.split("\n").find((l) => l.startsWith("data: "));
    if (!data) continue;
    const e = JSON.parse(data.slice(6)) as TelegramEntry;
    if (only && !e.ga.startsWith(only)) continue;
    console.log(formatEntry(e));
    if (first) {
      console.log(`\n${ruleSnippet(e)}`);
      process.exit(0);
    }
  }
}
