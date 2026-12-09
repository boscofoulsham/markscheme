import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { parseSuite } from "../src/config.ts";
import { exportableFailures, renderRegressionSuite, rubricFor, slugify } from "../src/review/export.ts";
import { cmdExportCases } from "../src/review/index.ts";
import type { LabelRecord } from "../src/types.ts";

function rec(id: string, label: LabelRecord["label"], extra: Partial<LabelRecord> = {}): LabelRecord {
  return { schema: "markscheme.label/v1", id, output: "bad answer", label, ts: "2026-12-08T00:00:00.000Z", ...extra };
}

describe("slugify", () => {
  it("makes safe ids", () => {
    expect(slugify("case:Add Task@2")).toBe("case-add-task-2");
    expect(slugify("!!!")).toBe("item");
    expect(slugify("x".repeat(100))).toHaveLength(60);
  });
});

describe("exportableFailures", () => {
  const records = [
    rec("a", "fail", { input: "q1", failureModes: ["nav"] }),
    rec("b", "fail", { input: "q2" }),
    rec("c", "fail"),
    rec("d", "pass", { input: "q4" }),
    rec("e", "fail", { input: "  " }),
  ];
  it("keeps failures with an input and counts the rest", () => {
    const { usable, skippedNoInput } = exportableFailures(records);
    expect(usable.map((r) => r.id)).toEqual(["a", "b"]);
    expect(skippedNoInput).toBe(2);
  });
  it("filters by failure mode", () => {
    expect(exportableFailures(records, "nav").usable.map((r) => r.id)).toEqual(["a"]);
  });
});

describe("rubricFor", () => {
  it("quotes the critique, then notes, then the output", () => {
    expect(rubricFor(rec("a", "fail", { critique: "Invented a feature", notes: "n" }))).toBe("The answer must not repeat this failure: Invented a feature");
    expect(rubricFor(rec("a", "fail", { notes: "Too long" }))).toBe("The answer must not repeat this failure: Too long");
    expect(rubricFor(rec("a", "fail"))).toContain("bad answer");
  });
});

describe("renderRegressionSuite", () => {
  const records = [
    rec("case:x@1", "fail", { input: "How do I: do it?\nSecond line", critique: 'Said "yes" # not a comment' }),
    rec("case:x@2", "fail", { input: "other", critique: "again" }),
    rec("case-x-1", "fail", { input: "third", critique: "clash" }),
  ];

  it("parses with parseSuite once a run section is added, with unique ids", () => {
    const text = renderRegressionSuite(records);
    expect(text).toContain("# run:");
    expect(text).not.toMatch(/TODO/);
    const suite = parseSuite(`${text}\nrun:\n  command: node agent.mjs\n`, ".");
    expect(suite.threshold).toBe(0.8);
    expect(suite.cases.map((c) => c.id)).toEqual(["regression-case-x-1", "regression-case-x-2", "regression-case-x-1-2"]);
    expect(suite.cases[0]?.input).toBe("How do I: do it?\nSecond line");
    expect(suite.cases[0]?.assert[0]).toMatchObject({ type: "llm-rubric", value: 'The answer must not repeat this failure: Said "yes" # not a comment' });
  });

  it("keeps untrusted text out of comments", () => {
    const text = renderRegressionSuite([rec("a", "fail", { input: "q", critique: "evil\n# injected" })]);
    expect(text.split("\n").filter((l) => l.startsWith("#") && l.includes("injected"))).toEqual([]);
    expect((parseYaml(text) as { version: number }).version).toBe(2);
  });
});

describe("cmdExportCases", () => {
  function setup(records: LabelRecord[]) {
    const dir = mkdtempSync(join(tmpdir(), "ms-exp-"));
    writeFileSync(join(dir, "labels.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const out: string[] = [];
    const err: string[] = [];
    return { dir, out, err, io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env: {}, cwd: dir } };
  }
  const failing = [rec("a", "fail", { input: "q", critique: "bad", failureModes: ["m"] }), rec("b", "fail", { critique: "no input" })];

  it("writes the default file and reports skipped failures", async () => {
    const { io, dir, out, err } = setup(failing);
    expect(await cmdExportCases(["--labels", "labels.jsonl"], io)).toBe(0);
    expect(existsSync(join(dir, "regression-cases.yml"))).toBe(true);
    expect(out.join("")).toContain("Wrote 1 regression case");
    expect(err.join("")).toContain("skipped 1 failure with no recorded input");
  });

  it("refuses to overwrite without --force", async () => {
    const { io, dir } = setup(failing);
    writeFileSync(join(dir, "regression-cases.yml"), "keep me");
    await expect(cmdExportCases(["--labels", "labels.jsonl"], io)).rejects.toThrow("already exists");
    expect(readFileSync(join(dir, "regression-cases.yml"), "utf8")).toBe("keep me");
    await cmdExportCases(["--labels", "labels.jsonl", "--force"], io);
    expect(readFileSync(join(dir, "regression-cases.yml"), "utf8")).toContain("version: 2");
  });

  it("never writes into markscheme.yml, even with --force", async () => {
    const { io, dir } = setup(failing);
    await expect(cmdExportCases(["--labels", "labels.jsonl", "--out", "sub/markscheme.yml", "--force"], io)).rejects.toThrow("never writes into a markscheme.yml");
    expect(existsSync(join(dir, "markscheme.yml"))).toBe(false);
  });

  it("filters by mode and exits 1 when nothing matches", async () => {
    const { io, err } = setup(failing);
    expect(await cmdExportCases(["--labels", "labels.jsonl", "--mode", "other"], io)).toBe(1);
    expect(err.join("")).toContain('failure mode "other"');
  });

  it("needs --labels", async () => {
    await expect(cmdExportCases([], setup([]).io)).rejects.toThrow("--labels");
  });
});
