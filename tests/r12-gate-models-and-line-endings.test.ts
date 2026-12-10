// Review R11 4.3 and 4.4: the gate's fixed-model check missed Claude Code aliases with a context window suffix
// ("sonnet[1m]"), and a rubric checked out with CRLF line endings hashed differently, so its calibration read as stale.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkCalibration, floatingModel, normaliseRubric, rubricSha256 } from "../src/calibrate/gate.ts";
import type { CalibrationReport } from "../src/types.ts";

const ALIAS = "is not a versioned Claude model id such as claude-haiku-5-5, and the claude CLI moves its aliases to newer models";

describe("floatingModel and claude CLI model ids", () => {
  it("refuses Claude Code aliases with a context window suffix", () => {
    expect(floatingModel("claude-cli:sonnet[1m]")).toBe(`sonnet[1m] ${ALIAS}`);
    expect(floatingModel("claude-cli:opus[1m]")).toBe(`opus[1m] ${ALIAS}`);
  });

  it("refuses other claude CLI names that are not a versioned Claude model id", () => {
    for (const model of ["haiku", "opusplan", "claude-sonnet", "claude-sonnet[1m]", "sonnet-4", "x[claude-4]"]) {
      expect(floatingModel(`claude-cli:${model}`), model).toBe(`${model} ${ALIAS}`);
    }
  });

  it("accepts versioned Claude model ids, with a context window suffix and in Bedrock and Vertex form", () => {
    for (const model of ["claude-haiku-5-5", "claude-sonnet-4-5-20250929", "claude-sonnet-4-5[1m]", "us.anthropic.claude-sonnet-4-5-20250929-v1:0", "claude-sonnet-4-5@20250929"]) {
      expect(floatingModel(`claude-cli:${model}`), model).toBeNull();
    }
  });

  it("refuses a :latest tag for every provider", () => {
    expect(floatingModel("openai-compatible:llama3:latest")).toBe("llama3:latest is an alias that moves to newer models");
    expect(floatingModel("openai-compatible:qwen2.5:LATEST")).toBe("qwen2.5:LATEST is an alias that moves to newer models");
    expect(floatingModel("claude-cli:claude-haiku-5-5:latest")).toBe("claude-haiku-5-5:latest is an alias that moves to newer models");
  });

  it("does not refuse openai-compatible names with no date: the server decides what a name means (a documented limit)", () => {
    for (const id of ["openai-compatible:gpt-4o", "openai-compatible:gpt-5-mini", "openai-compatible:llama3:8b", "openai-compatible:latest-model"]) {
      expect(floatingModel(id), id).toBeNull();
    }
  });
});

describe("rubric line endings", () => {
  const LF = "The answer names the refund window.\nIt gives the number of days.\n";

  it("normalises CRLF and CR line endings before trimming", () => {
    expect(normaliseRubric(LF.replace(/\n/g, "\r\n"))).toBe(LF.trim());
    expect(normaliseRubric(LF.replace(/\n/g, "\r"))).toBe(LF.trim());
    expect(normaliseRubric("  a\r\n\r\nb  \r\n")).toBe("a\n\nb");
  });

  it("hashes a CRLF rubric as its LF copy, and LF text exactly as before (SHA-256 of the trimmed text)", () => {
    expect(rubricSha256(LF.replace(/\n/g, "\r\n"))).toBe(rubricSha256(LF));
    // From sha256sum: printf 'a\nb' | sha256sum
    const ab = "7e18f737311b2dc3b2f269dd78396b0351f14fb66efa879f768cb23181883c78";
    expect(rubricSha256("  a\nb\n")).toBe(ab);
    expect(rubricSha256("a\r\nb\r\n")).toBe(ab);
  });

  it("keeps every bundled calibration valid for its LF rubric file, and for a CRLF copy of it", () => {
    for (const name of ["", "-partial", "-ungrounded"]) {
      const report = JSON.parse(readFileSync(`examples/calibration/calibration${name}.json`, "utf8")) as CalibrationReport;
      const text = readFileSync(`examples/calibration/rubric${name}.md`, "utf8");
      expect(text.includes("\r"), name).toBe(false);
      expect(rubricSha256(text), name).toBe(report.rubric.sha256);
      expect(rubricSha256(text.replace(/\n/g, "\r\n")), name).toBe(report.rubric.sha256);
    }
  });

  it("lets the gate match a calibration made from LF text when the run's rubric has CRLF line endings", () => {
    const report = JSON.parse(readFileSync("examples/calibration/calibration.json", "utf8")) as CalibrationReport;
    const crlf = readFileSync("examples/calibration/rubric.md", "utf8").replace(/\n/g, "\r\n");
    const answer = checkCalibration([report], { path: "calibration.json", allowRecorded: true }, { text: crlf, name: "rubric" }, report.judge.id);
    expect(answer).toMatchObject({ ok: true, report: { rubric: { id: "rubric" } } });
  });
});
