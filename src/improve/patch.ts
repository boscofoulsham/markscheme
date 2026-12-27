// A unified diff of the target, small enough to write here: longest common subsequence of lines, one hunk per
// cluster of changes. `patch -p1` and `git apply` read it.

const MAX_CELLS = 16_000_000;

interface Op {
  tag: " " | "-" | "+";
  line: string;
}

/** Marks a last line with no newline after it, so that it differs from the same line with one. */
const NO_EOL = "\u0000";
const linesOf = (s: string): string[] => {
  if (s === "") return [];
  return s.endsWith("\n") ? s.slice(0, -1).split("\n") : `${s}${NO_EOL}`.split("\n");
};
const printed = (o: Op): string => (o.line.endsWith(NO_EOL) ? `${o.tag}${o.line.slice(0, -1)}\n\\ No newline at end of file` : `${o.tag}${o.line}`);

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
  // A tab ends a file name that holds a space.
  const end = name.includes(" ") ? "\t" : "";
  const out = [`--- a/${name}${end}`, `+++ b/${name}${end}`];
  for (const [from, to] of hunks) {
    const startA = ops.slice(0, from).filter((o) => o.tag !== "+").length;
    const startB = ops.slice(0, from).filter((o) => o.tag !== "-").length;
    const part = ops.slice(from, to);
    const lenA = part.filter((o) => o.tag !== "+").length;
    const lenB = part.filter((o) => o.tag !== "-").length;
    out.push(`@@ -${lenA ? startA + 1 : startA},${lenA} +${lenB ? startB + 1 : startB},${lenB} @@`, ...part.map(printed));
  }
  return `${out.join("\n")}\n`;
}

/** Lines of the old text that the new one no longer has as they were: removed, or changed. */
export function removedLines(before: string, after: string): string[] {
  if (before === after) return [];
  return operations(linesOf(before), linesOf(after)).flatMap((o) => (o.tag === "-" && o.line.replace(NO_EOL, "").trim() ? [o.line.replace(NO_EOL, "")] : []));
}
