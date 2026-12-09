import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseLabels, readLabels, writeLabels } from "../src/review/labels.ts";
import { renderPage } from "../src/review/page.ts";
import type { LabelRecord } from "../src/types.ts";

const rec = (id: string, output = "o"): LabelRecord => ({ schema: "markscheme.label/v1", id, output, label: null, ts: "t" });

describe("labels file", () => {
  it("keeps one record per id, last wins, and ignores blank lines", () => {
    const text = [JSON.stringify(rec("a", "1")), "", JSON.stringify(rec("b")), JSON.stringify(rec("a", "2"))].join("\n");
    expect(parseLabels(text, "l.jsonl").map((r) => [r.id, r.output])).toEqual([["a", "2"], ["b", "o"]]);
  });

  it("preserves unknown fields", () => {
    expect(parseLabels(JSON.stringify({ ...rec("a"), extra: 1 }), "l")[0]).toHaveProperty("extra", 1);
  });

  it("names the line of a bad record", () => {
    expect(() => parseLabels("{bad", "l.jsonl")).toThrow("l.jsonl:1: not valid JSON");
    expect(() => parseLabels(`${JSON.stringify(rec("a"))}\n{"schema":"other"}`, "l.jsonl")).toThrow("l.jsonl:2: not a markscheme.label/v1 record");
  });

  it("treats a missing file as empty unless it must exist, and writes atomically", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-lab-"));
    const file = join(dir, "labels.jsonl");
    expect(await readLabels(file, false)).toEqual([]);
    await expect(readLabels(file, true)).rejects.toThrow("labels file not found");
    await writeLabels(file, [rec("a"), rec("b")]);
    expect(readFileSync(file, "utf8").split("\n")).toHaveLength(3);
    expect(readdirSync(dir)).toEqual(["labels.jsonl"]);
    writeFileSync(file, "");
    await writeLabels(file, []);
    expect(readFileSync(file, "utf8")).toBe("");
  });
});

describe("page script", () => {
  it("is valid JavaScript and writes item text only with textContent", () => {
    const html = renderPage("tok", "nonce");
    const script = /<script[^>]*>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
    expect(() => new Function(script)).not.toThrow();
    expect(script).not.toMatch(/innerHTML|insertAdjacentHTML|document\.write/);
  });
});
