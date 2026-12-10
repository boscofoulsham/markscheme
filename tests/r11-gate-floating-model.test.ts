// A judge id that names no fixed model (claude-cli with no model, a Claude Code alias, a "-latest" model) answers
// with whatever model it maps to on the day, so a calibration of it cannot cover a later run. The gate refuses it.
import { describe, expect, it } from "vitest";
import { judgeRubric, rubricSha256 } from "../src/assertions/rubric.ts";
import type { AssertionContext } from "../src/assertions.ts";
import { checkCalibration, floatingModel } from "../src/calibrate/gate.ts";
import { createJudge } from "../src/judge/index.ts";
import type { CalibrationReport, Judge, JudgeRequest, JudgeResponse } from "../src/types.ts";

const RUBRIC = "The answer names the refund window.";
const REQ = { path: "calibration.json" };

/** A live calibration that the gate would accept for `judgeId`: 20 human passes and 20 human fails, TPR and TNR 0.9. */
function report(judgeId: string): CalibrationReport {
  const test = { n: 40, tp: 18, fn: 2, tn: 18, fp: 2, unknown: 0, tpr: 0.9, tnr: 0.9, accuracy: 0.9, kappa: 0.8 };
  return {
    schema: "markscheme.calibration/v1",
    createdAt: "2026-12-10T12:00:00.000Z",
    harnessVersion: "2.1.1",
    rubric: { id: "refund", sha256: rubricSha256(RUBRIC), file: "refund.md" },
    judge: { id: judgeId, source: "live" },
    labels: { file: "labels.jsonl", sha256: "c".repeat(64), labelled: 100, unlabelled: 0 },
    split: { seed: 1, fractions: { train: 0.2, dev: 0.4, test: 0.4 }, counts: { train: 20, dev: 40, test: 40 } },
    fewShot: [],
    metrics: { dev: test, test },
    correctedPassRate: null,
    warnings: [],
  };
}

const gate = (judgeId: string) => checkCalibration([report(judgeId)], REQ, { text: RUBRIC }, judgeId);

describe("floatingModel", () => {
  it("names the claude CLI's own default", () => {
    expect(floatingModel("claude-cli:default")).toBe("it gives no model, so the claude CLI uses its own default, which changes as the CLI does");
    expect(createJudge("claude-cli", {}).id).toBe("claude-cli:default");
  });

  it("names Claude Code aliases and -latest models", () => {
    expect(floatingModel("claude-cli:sonnet")).toBe("sonnet is not a versioned Claude model id such as claude-haiku-5-5, and the claude CLI moves its aliases to newer models");
    expect(floatingModel("claude-cli:opus")).toBe("opus is not a versioned Claude model id such as claude-haiku-5-5, and the claude CLI moves its aliases to newer models");
    expect(floatingModel("anthropic:claude-sonnet-latest")).toBe("claude-sonnet-latest is an alias that moves to newer models");
    expect(floatingModel("openai-compatible:mistral-large-LATEST")).toBe("mistral-large-LATEST is an alias that moves to newer models");
    expect(floatingModel("claude-cli:claude-opus-4-latest")).toBe("claude-opus-4-latest is an alias that moves to newer models");
  });

  it("is null for versioned models and for mock judges", () => {
    for (const id of ["claude-cli:claude-haiku-5-5", "anthropic:claude-haiku-5-5", "openai-compatible:gpt-5-mini", "openai-compatible:llama3", "mock", "mock:fixture.json"]) {
      expect(floatingModel(id), id).toBeNull();
    }
  });
});

describe("the calibration gate and a judge with no fixed model", () => {
  it("refuses claude-cli:default even with a calibration made with that judge id", () => {
    expect(gate("claude-cli:default")).toEqual({
      ok: false,
      reason:
        "judge claude-cli:default names no fixed model (it gives no model, so the claude CLI uses its own default, which changes as the CLI does), so no calibration can cover it. " +
        "Give the judge a versioned model name, calibrate with that judge and run with it",
    });
  });

  it("refuses aliases and -latest models, and accepts the same calibration for a versioned model", () => {
    expect(gate("claude-cli:sonnet")).toMatchObject({ ok: false, reason: expect.stringContaining("judge claude-cli:sonnet names no fixed model (sonnet is not a versioned Claude model id") });
    expect(gate("anthropic:claude-sonnet-latest")).toMatchObject({ ok: false, reason: expect.stringContaining("names no fixed model") });
    expect(gate("claude-cli:claude-haiku-5-5")).toMatchObject({ ok: true });
  });

  it("makes the llm-rubric check an error without calling the judge", async () => {
    const calls: JudgeRequest[] = [];
    const judge: Judge = {
      id: "claude-cli:default",
      available: () => true,
      async judge<T>(req: JudgeRequest): Promise<JudgeResponse<T>> {
        calls.push(req);
        return { status: "ok", output: { verdict: "pass", reason: "" } as T, model: "x", cached: false };
      },
    };
    const ctx: AssertionContext = { caseId: "c", index: 0, output: "30 days", exitCode: 0, input: "Refund window?", judge, calibration: { check: (r, id) => checkCalibration([report(id)], REQ, r, id) } };
    const v = await judgeRubric({ type: "llm-rubric", value: RUBRIC }, ctx);
    expect(v).toMatchObject({ status: "error", message: expect.stringContaining("judge claude-cli:default names no fixed model"), details: { judge: "claude-cli:default" } });
    expect(calls).toHaveLength(0);
  });
});
