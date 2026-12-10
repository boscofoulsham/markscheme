// Messages from the round 6 dry run: calibrate with no verdicts at all, and taxonomy groups with more items than shown.
import { describe, expect, it } from "vitest";
import { judgeItems } from "../src/calibrate/live.ts";
import { renderTaxonomy, type Taxonomy } from "../src/review/taxonomy.ts";
import type { Judge, JudgeResponse, LabelRecord } from "../src/types.ts";

const failing = (answer: (n: number) => JudgeResponse<unknown>): Judge => {
  let n = 0;
  return { id: "fake", available: () => true, judge: async <T>() => answer(n++) as JudgeResponse<T> };
};
const items = [1, 2].map((i) => ({ schema: "markscheme.label/v1", id: `i${i}`, output: "x", label: "pass", ts: "2026-12-09T00:00:00Z" })) as unknown as LabelRecord[];
const rubric = { id: "r", text: "Is it fine?", fewShot: [] };

describe("calibrate when the judge answers nothing", () => {
  it("does not claim earlier answers were cached, and says how to fix it", async () => {
    const r = await judgeItems(failing(() => ({ status: "error", reason: "claude CLI is not signed in" }) as never), rubric, items);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).not.toContain("Answers that succeeded are cached");
      expect(r.message).toContain("No item got a verdict");
    }
  });
});

describe("renderTaxonomy", () => {
  it("says how many examples it shows when a group has more", () => {
    const ex = (id: string) => ({ id, excerpt: "slow" });
    const t = { failures: 4, modes: [{ name: "slow", count: 4, share: 1, examples: [ex("a"), ex("b"), ex("c")], source: "keywords" }], unclustered: { count: 0, share: 0, examples: [] } } as unknown as Taxonomy;
    expect(renderTaxonomy(t)).toContain("slow: 4 (100%, 3 shown)");
  });
});

describe("calibrate when every item fails for the same reason", () => {
  it("says the reason once", async () => {
    const r = await judgeItems(failing(() => ({ status: "skipped", reason: "claude CLI is not signed in" }) as never), rubric, items);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toContain("  all 2: ");
      expect(r.message.match(/not signed in/g)?.length).toBe(1);
    }
  });
});
