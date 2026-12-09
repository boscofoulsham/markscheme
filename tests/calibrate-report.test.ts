import { describe, expect, it } from "vitest";
import {
  buildReport,
  classifierMetrics,
  itemsToJudge,
  metricWarnings,
  planCalibration,
  selectFewShot,
  serialiseReport,
  type LabelledItem,
  type ReportMeta,
} from "../src/calibrate/report.ts";
import type { RubricVerdict } from "../src/assertions/rubric.ts";
import type { ClassifierMetrics, LabelRecord } from "../src/types.ts";

function item(id: string, label: "pass" | "fail"): LabelledItem {
  return { schema: "markscheme.label/v1", id, output: `out ${id}`, label, ts: "t" };
}

function items(prefix: string, label: "pass" | "fail", n: number): LabelledItem[] {
  return Array.from({ length: n }, (_, i) => item(`${prefix}${i + 1}`, label));
}

const META: ReportMeta = {
  createdAt: "2026-12-09T12:00:00.000Z",
  harnessVersion: "0.1.0",
  rubric: { id: "r", sha256: "a".repeat(64), file: "r.md" },
  judge: { id: "j", source: "live" },
  labels: { file: "labels.jsonl", sha256: "b".repeat(64) },
  seed: 1,
  fractions: { train: 0.2, dev: 0.4, test: 0.4 },
  iterations: 200,
};

describe("selectFewShot", () => {
  it("takes four of each label, alternating pass and fail, in split order", () => {
    const chosen = selectFewShot([...items("f", "fail", 6), ...items("p", "pass", 6)]);
    expect(chosen.map((e) => e.id)).toEqual(["p1", "f1", "p2", "f2", "p3", "f3", "p4", "f4"]);
  });

  it("tops up from the other label when one is short, and never exceeds 8", () => {
    expect(selectFewShot([...items("p", "pass", 10), ...items("f", "fail", 2)]).map((e) => e.id)).toEqual(["p1", "f1", "p2", "f2", "p3", "p4", "p5", "p6"]);
    expect(selectFewShot([...items("p", "pass", 3), ...items("f", "fail", 9)]).map((e) => e.label)).toEqual(["pass", "fail", "pass", "fail", "pass", "fail", "fail", "fail"]);
    expect(selectFewShot(items("p", "pass", 12))).toHaveLength(8);
    expect(selectFewShot([...items("p", "pass", 2), ...items("f", "fail", 1)])).toHaveLength(3);
    expect(selectFewShot([])).toEqual([]);
  });

  it("keeps only the prompt fields of each item", () => {
    const labelled: LabelledItem = { ...item("x", "fail"), input: "q", critique: "wrong", notes: "private", labeller: "ana" };
    expect(selectFewShot([labelled])).toEqual([{ id: "x", input: "q", output: "out x", label: "fail", critique: "wrong" }]);
  });
});

describe("classifierMetrics", () => {
  it("counts unknown as a judge fail and reports it separately", () => {
    const split = [...items("p", "pass", 3), ...items("f", "fail", 2)];
    const verdicts = new Map<string, RubricVerdict>([["p1", "pass"], ["p2", "unknown"], ["p3", "fail"], ["f1", "pass"], ["f2", "unknown"]]);
    const m = classifierMetrics(split, verdicts);
    // tp 1, fn 2, fp 1, tn 1. po 2/5; human pass 3/5, judge pass 2/5; pe 0.24 + 0.24 = 0.48; kappa (0.4 - 0.48) / 0.52.
    expect(m).toMatchObject({ n: 5, tp: 1, fn: 2, fp: 1, tn: 1, unknown: 2, tnr: 0.5, accuracy: 0.4 });
    expect(m.tpr).toBeCloseTo(1 / 3, 12);
    expect(m.kappa).toBeCloseTo(-0.08 / 0.52, 12);
  });

  it("throws when an item has no verdict (the command checks this first)", () => {
    expect(() => classifierMetrics([item("p1", "pass")], new Map())).toThrow("no verdict for p1");
  });
});

describe("metricWarnings", () => {
  const good: ClassifierMetrics = { n: 200, tp: 90, fn: 10, tn: 85, fp: 15, unknown: 0, tpr: 0.9, tnr: 0.85, accuracy: 0.875, kappa: 0.75 };

  it("is quiet for a large, well-agreeing test split", () => {
    expect(metricWarnings(good, good, 0)).toEqual([]);
  });

  it("warns about small classes, weak or undefined kappa, unknowns and perfect small samples", () => {
    const small: ClassifierMetrics = { n: 2, tp: 1, fn: 0, tn: 1, fp: 0, unknown: 0, tpr: 1, tnr: 1, accuracy: 1, kappa: 1 };
    expect(metricWarnings(small, good, 3)).toEqual([
      "test split has only 1 human pass; TPR is unreliable",
      "test split has only 1 human fail; TNR is unreliable",
      "the judge answered unknown on 3 items (dev 0, test 0, unlabelled 3); unknown counts as a judge fail",
      "TPR and TNR of 1.00 on 2 test items: check the labels and the verdicts were produced independently",
    ]);
    const sameLabels: ClassifierMetrics = { ...good, kappa: null };
    expect(metricWarnings(sameLabels, good, 0)).toEqual(["test kappa is undefined: the human labels and the judge verdicts are all the same single label"]);
    expect(metricWarnings({ ...good, kappa: 0.21 }, good, 0)).toEqual([
      "test kappa is 0.21, below 0.40: agreement with the human labels is weak or no better than chance",
    ]);
  });
});

describe("planCalibration, buildReport and serialiseReport", () => {
  const records: LabelRecord[] = [...items("p", "pass", 10), ...items("f", "fail", 10), { ...item("u1", "pass"), label: null }];

  it("splits labelled items, keeps unlabelled ones apart and never judges train items", () => {
    const plan = planCalibration(records, META.fractions, 1);
    expect([plan.train.length, plan.dev.length, plan.test.length, plan.unlabelled.length]).toEqual([4, 8, 8, 1]);
    const judged = new Set(itemsToJudge(plan).map((r) => r.id));
    expect(plan.train.some((r) => judged.has(r.id))).toBe(false);
    expect(judged.size).toBe(17);
    expect(plan.fewShot.map((e) => e.id).sort()).toEqual(plan.train.map((r) => r.id).sort());
  });

  it("serialises in the documented key order whatever order the object was built in", () => {
    const plan = planCalibration(records, META.fractions, 1);
    const verdicts = new Map<string, RubricVerdict>(itemsToJudge(plan).map((r) => [r.id, r.label === "fail" ? "fail" : "pass"]));
    const report = buildReport(plan, verdicts, META);
    const shuffled = Object.fromEntries(Object.entries(report).reverse()) as unknown as typeof report;
    const text = serialiseReport(shuffled);
    expect(text).toBe(serialiseReport(report));
    expect(Object.keys((JSON.parse(text) as { metrics: { test: object } }).metrics.test)).toEqual([
      "n", "tp", "fp", "tn", "fn", "unknown", "tpr", "tnr", "accuracy", "kappa",
    ]);
    expect(report.warnings.some((w) => w.includes("verdicts came from a file"))).toBe(false);
  });
});
