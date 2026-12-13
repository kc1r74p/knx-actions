// Checks every relative markdown link and #anchor in README.md and docs/**/*.md (GitHub anchor slug rules).
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { Glob } from "bun";

const root = join(import.meta.dir, "..");
const files = ["README.md", ...[...new Glob("docs/**/*.md").scanSync({ cwd: root })].map((f) => f.replaceAll("\\", "/")).sort()];

const slugOf = (title: string): string =>
  title
    .replace(/`/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M} _-]/gu, "")
    .replaceAll(" ", "-");

/** Code lines are skipped: returns the prose lines with their numbers. */
function prose(text: string): { n: number; line: string }[] {
  const out: { n: number; line: string }[] = [];
  let fence = false;
  text.split("\n").forEach((line, i) => {
    if (/^\s*```/.test(line)) { fence = !fence; return; }
    if (!fence) out.push({ n: i + 1, line });
  });
  return out;
}

const anchors = new Map<string, Set<string>>();
function anchorsOf(file: string): Set<string> {
  let set = anchors.get(file);
  if (set) return set;
  set = new Set();
  const seen = new Map<string, number>();
  for (const { line } of prose(readFileSync(join(root, file), "utf8"))) {
    const m = /^#{1,6} (.*)$/.exec(line);
    if (!m) continue;
    const s = slugOf(m[1]!);
    const k = seen.get(s) ?? 0;
    seen.set(s, k + 1);
    set.add(k ? `${s}-${k}` : s);
  }
  anchors.set(file, set);
  return set;
}

let bad = 0, count = 0;
for (const file of files) {
  for (const { n, line } of prose(readFileSync(join(root, file), "utf8"))) {
    const noCode = line.replace(/`[^`]*`/g, "");
    for (const m of noCode.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = m[1]!;
      if (/^(https?:|mailto:)/.test(target)) continue;
      count++;
      const [path, anchor] = target.split("#") as [string, string | undefined];
      const dest = path ? normalize(join(dirname(file), path)) : file;
      const abs = join(root, dest);
      const rel = relative(root, abs).replaceAll("\\", "/");
      if (!existsSync(abs)) { console.error(`${file}:${n}: missing file ${target}`); bad++; continue; }
      if (anchor !== undefined && anchor !== "") {
        if (!statSync(abs).isFile() || !rel.endsWith(".md")) continue;
        if (!anchorsOf(rel).has(anchor)) { console.error(`${file}:${n}: missing anchor ${target}`); bad++; }
      }
    }
  }
}
if (bad) { console.error(`${bad} broken link(s)`); process.exit(1); }
console.log(`docs links ok: ${count} links in ${files.length} files`);
