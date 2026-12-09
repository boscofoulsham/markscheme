// Keeps the README honest: every ```text block that starts with "$ node src/cli.ts ..." is run for real,
// and each line it shows must appear in the actual output, in the same order. Lines the README marks as
// left out ("(abridged)", "...") are skipped, and "results written to" lines are compared by prefix only.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const README = readFileSync(resolve(ROOT, "README.md"), "utf8");

interface Example {
  command: string;
  expected: string[];
}

function examples(markdown: string): Example[] {
  const out: Example[] = [];
  for (const m of markdown.matchAll(/```text\n([\s\S]*?)```/g)) {
    const lines = (m[1] as string).replace(/\n$/, "").split("\n");
    const first = lines[0] ?? "";
    if (!first.startsWith("$ node src/cli.ts ")) continue;
    const expected = lines
      .slice(1)
      .map((l) => l.trimEnd())
      .filter((l) => l.trim() !== "" && !/\(abridged|^\s*\.\.\.\s*$/i.test(l));
    out.push({ command: first.slice(2), expected });
  }
  return out;
}

function run(command: string): string {
  const args = command.split(/\s+/).slice(1); // drop "node"; README commands have no quoted arguments
  try {
    return execFileSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
  } catch (err) {
    // Some examples exit 1 on purpose (a regression, a failed gate); their output still counts.
    const e = err as { stdout?: string; stderr?: string };
    return `${e.stdout ?? ""}${e.stderr ?? ""}`;
  }
}

const found = examples(README);

describe("README examples", () => {
  it("has runnable examples to check", () => {
    expect(found.length).toBeGreaterThanOrEqual(4);
  });

  for (const ex of found) {
    it(`matches the real output of: ${ex.command.slice(0, 90)}`, () => {
      const actual = run(ex.command).split("\n").map((l) => l.trimEnd());
      let from = 0;
      for (const line of ex.expected) {
        const prefixOnly = line.trimStart().startsWith("results written to");
        const at = actual.findIndex((a, i) => i >= from && (prefixOnly ? a.trimStart().startsWith("results written to") : a === line));
        expect(at, `README line not found in order: ${line}`).toBeGreaterThanOrEqual(0);
        from = at + 1;
      }
    }, 60_000);
  }
});
