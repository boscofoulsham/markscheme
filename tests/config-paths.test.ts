// v2 path keys stay inside the suite's folder.
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, outsideSuite, parseSuite } from "../src/config.ts";

const dir = mkdtempSync(join(tmpdir(), "ms-paths-"));
mkdirSync(join(dir, "rubrics"));
writeFileSync(join(dir, "rubrics", "ok.md"), "Is polite.");
symlinkSync("/etc/hostname", join(dir, "rubrics", "link.md"));

const suite = (assert: string, judge = "") =>
  `${judge}cases:\n  - id: c\n    output: hi\n    assert:\n${assert}\n`;
const issues = (text: string): string => {
  try {
    parseSuite(text, dir);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as ConfigError).issues.join("\n");
  }
  return "";
};

describe("rubric_file and judge.calibration stay inside the suite folder", () => {
  it("accepts a rubric file inside the folder", () => {
    expect(parseSuite(suite("      - { type: llm-rubric, rubric_file: rubrics/ok.md }"), dir).cases[0]!.assert[0]!.value).toBe("Is polite.");
  });

  it("refuses absolute paths, paths that climb out, and links that point outside", () => {
    expect(issues(suite("      - { type: llm-rubric, rubric_file: /proc/self/environ }"))).toMatch(/not an absolute path/);
    expect(issues(suite("      - { type: llm-rubric, rubric_file: ../../etc/passwd }"))).toMatch(/must stay inside the suite's folder/);
    expect(issues(suite("      - { type: llm-rubric, rubric_file: rubrics/link.md }"))).toMatch(/must stay inside the suite's folder/);
  });

  it("refuses a calibration path outside the folder", () => {
    const judge = "judge: { spec: mock, calibration: /tmp, require_calibration: true }\n";
    expect(issues(suite("      - { type: contains, value: hi }", judge))).toMatch(/judge.calibration: must be a path inside/);
  });

  it("outsideSuite returns null for nested paths", () => {
    expect(outsideSuite(dir, "rubrics/ok.md")).toBeNull();
    expect(outsideSuite(dir, "./rubrics/../rubrics/ok.md")).toBeNull();
  });
});
