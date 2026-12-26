import { describe, expect, it } from "vitest";
import { loadCases, replayRounds, score } from "../evals/loop-governor/run.ts";

describe("loop governor evals", () => {
  it("has at least 24 histories in two groups and two splits, with unique ids", () => {
    const all = [...loadCases("dev"), ...loadCases("held-out")];
    expect(all.length).toBeGreaterThanOrEqual(24);
    expect(new Set(all.map((c) => c.id)).size).toBe(all.length);
    for (const split of ["dev", "held-out"] as const) expect(new Set(loadCases(split).map((c) => c.group))).toEqual(new Set(["stuck", "healthy"]));
  });
  // A floor on dev only: the held-out figures are reported, never asserted, so that nobody tunes to them.
  it("never stops a healthy dev loop", () => {
    const report = score(loadCases("dev"));
    expect(report.rows.filter((r) => r.group === "healthy" && r.action === "stop")).toEqual([]);
    expect(report.missed.n + report.falseAlarms.n).toBe(loadCases("dev").length);
  });
});

describe("secrets replay", () => {
  it("builds one round for each commit subject, split into its items", () => {
    const rounds = replayRounds(["Secrets round 5: OTLP headers, registry logins; redacted keys"]);
    expect(rounds).toHaveLength(1);
    expect(rounds[0]?.failures.map((f) => f.text)).toEqual(["OTLP headers", "registry logins", "redacted keys"]);
  });
});
