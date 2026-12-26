// A unified diff of the target, small enough to write here: longest common subsequence of lines, one hunk per
// cluster of changes. `patch -p1` and `git apply` read it.

const MAX_CELLS = 16_000_000;

interface Op {
  tag: " " | "-" | "+";
  line: string;
}

const linesOf = (s: string): string[] => (s === "" ? [] : s.replace(/\n$/, "").split("\n"));

function operations(a: string[], b: string[]): Op[] {
  if ((a.length + 1) * (b.length + 1) > MAX_CELLS) return [...a.map((line): Op => ({ tag: "-", line })), ...b.map((line): Op => ({ tag: "+", line }))];
  const width = b.length + 1;
  const table = new Int32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      ops.push({ tag: " ", line: a[i++]! });
      j++;
    } else if (i < a.length && (j >= b.length || table[(i + 1) * width + j]! >= table[i * width + j + 1]!)) ops.push({ tag: "-", line: a[i++]! });
    else ops.push({ tag: "+", line: b[j++]! });
  }
  return ops;
}

export function unifiedDiff(name: string, before: string, after: string, context = 3): string {
  if (before === after) return "";
  const ops = operations(linesOf(before), linesOf(after));
  const changed = ops.flatMap((op, i) => (op.tag === " " ? [] : [i]));
  if (changed.length === 0) return "";
  const hunks: Array<[number, number]> = [];
  for (const i of changed) {
    const last = hunks.at(-1);
    if (last && i - context <= last[1]) last[1] = Math.min(ops.length, i + context + 1);
    else hunks.push([Math.max(0, i - context), Math.min(ops.length, i + context + 1)]);
  }
  const out = [`--- a/${name}`, `+++ b/${name}`];
  for (const [from, to] of hunks) {
    const startA = ops.slice(0, from).filter((o) => o.tag !== "+").length;
    const startB = ops.slice(0, from).filter((o) => o.tag !== "-").length;
    const part = ops.slice(from, to);
    const lenA = part.filter((o) => o.tag !== "+").length;
    const lenB = part.filter((o) => o.tag !== "-").length;
    out.push(`@@ -${lenA ? startA + 1 : startA},${lenA} +${lenB ? startB + 1 : startB},${lenB} @@`, ...part.map((o) => `${o.tag}${o.line}`));
  }
  return `${out.join("\n")}\n`;
}
