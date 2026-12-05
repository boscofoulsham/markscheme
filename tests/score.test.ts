import { describe, expect, it } from "vitest";
import { badgeFor, summarise } from "../src/score.ts";
import type { CheckResult, RunResult } from "../src/types.ts";

const c = (status: CheckResult["status"], judged = false, weight = 1): CheckResult => ({
  id: `x-${Math.random()}`, kind: "k", status, score: status === "pass" ? 1 : 0, weight, judged, message: "",
});

describe("summarise", () => {
  it("excludes skipped, counts errors as zero, separates judged", () => {
    const s = summarise([c("pass"), c("fail"), c("error"), c("skipped", true), c("pass", true, 2)]);
    expect(s.deterministic).toBeCloseTo(1 / 3);
    expect(s.judged).toBe(1);
    expect(s.overall).toBeCloseTo(3 / 5);
    expect(s.judgeSkipped).toBe(1);
    expect(s.counts).toEqual({ pass: 2, fail: 1, skipped: 1, error: 1 });
  });
  it("returns null when nothing ran", () => {
    expect(summarise([c("skipped")]).overall).toBeNull();
  });
});

describe("badgeFor", () => {
  const run = (overall: number | null, passed: boolean, judgeSkipped = 0) =>
    ({ passed, summary: { overall, judgeSkipped } }) as unknown as RunResult;
  it("never shows green when the judge was skipped", () => {
    expect(badgeFor(run(1, true, 2))).toMatchObject({ message: "100% (no judge)", color: "9cf" });
  });
  it("shows red for a failed run even when the judge was skipped (regression)", () => {
    expect(badgeFor(run(0.5, false, 1))).toMatchObject({ message: "50% (no judge)", color: "red" });
    expect(badgeFor(run(1, false, 1))).toMatchObject({ message: "100% (no judge)", color: "red" });
  });
  it("colours by score and pass state", () => {
    expect(badgeFor(run(0.95, true)).color).toBe("brightgreen");
    expect(badgeFor(run(0.85, true)).color).toBe("green");
    expect(badgeFor(run(0.5, false)).color).toBe("red");
    expect(badgeFor(run(null, false)).isError).toBe(true);
  });
});
