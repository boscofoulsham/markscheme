import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { axialCode, axialGroups } from "../src/review/axial.ts";
import { cmdTaxonomy } from "../src/review/index.ts";
import {
  groupingAgreement,
  humanCoding,
  keywordGroupsIgnoringHandModes,
  measureAgreement,
  MIN_AGREEMENT_ITEMS,
  renderAgreement,
  type Agreement,
} from "../src/review/taxonomy.ts";
import type { CliIo, Judge, LabelRecord } from "../src/types.ts";

function rec(id: string, critique: string, failureModes?: string[], label: LabelRecord["label"] = "fail"): LabelRecord {
  return { schema: "markscheme.label/v1", id, output: "out", label, critique, ...(failureModes ? { failureModes } : {}), ts: "2026-12-09T00:00:00.000Z" };
}

const map = (entries: [string, string][]): Map<string, string> => new Map(entries);

describe("humanCoding", () => {
  it("takes the first non-empty, trimmed mode of each failed item and counts items with several", () => {
    const { modes, multipleModes } = humanCoding([
      rec("a", "x", [" Menu ", "Other"]),
      rec("b", "x", ["", "  ", "Feature"]),
      rec("c", "x", []),
      rec("d", "x"),
      rec("e", "x", ["Menu"], "pass"),
      rec("f", "x", ["Menu", "  "]),
    ]);
    expect([...modes]).toEqual([
      ["a", "Menu"],
      ["b", "Feature"],
      ["f", "Menu"],
    ]);
    expect(multipleModes).toBe(1);
  });
});

describe("keywordGroupsIgnoringHandModes", () => {
  it("groups by keyword as if no failure mode had been set by hand", () => {
    const records = [rec("a", "wrong menu path", ["X"]), rec("b", "wrong menu path again", ["Y"]), rec("c", "invented a feature", ["X"])];
    expect([...keywordGroupsIgnoringHandModes(records)]).toEqual([
      ["a", "menu path"],
      ["b", "menu path"],
    ]);
  });
});

describe("groupingAgreement", () => {
  const human = map([
    ["a", "H1"],
    ["b", "H1"],
    ["c", "H2"],
    ["d", "H2"],
  ]);

  it("is perfect for the same grouping under other names", () => {
    const g = groupingAgreement(human, map([["a", "x"], ["b", "x"], ["c", "y"], ["d", "y"]]));
    expect(g).toEqual({ ungrouped: 0, ari: 1, pairs: { grouping: 2, human: 2, both: 2 }, pairPrecision: 1, pairRecall: 1 });
  });

  it("counts ungrouped items as groups of one (hand-computed ARI 4/7)", () => {
    // Grouping {a,b} {c} {d}: 1 pair together, which the human also has; the human has 2. ARI = 4/7.
    const g = groupingAgreement(human, map([["a", "x"], ["b", "x"]]));
    expect(g).toEqual({ ungrouped: 2, ari: 0.571, pairs: { grouping: 1, human: 2, both: 1 }, pairPrecision: 1, pairRecall: 0.5 });
  });

  it("does not let two ungrouped items count as one group, even next to a group with a number-like name", () => {
    const g = groupingAgreement(human, map([["a", "0"], ["b", "1"]]));
    expect(g.pairs.grouping).toBe(0);
  });

  it("gives a negative ARI for a grouping that crosses the human one, and ignores ids the human did not code", () => {
    const g = groupingAgreement(human, map([["a", "x"], ["c", "x"], ["b", "y"], ["d", "y"], ["zz", "x"]]));
    expect(g).toEqual({ ungrouped: 0, ari: -0.5, pairs: { grouping: 2, human: 2, both: 0 }, pairPrecision: 0, pairRecall: 0 });
  });

  it("gives null precision and ARI when the grouping puts no two items together and the human did not either", () => {
    const singles = map([["a", "1"], ["b", "2"], ["c", "3"], ["d", "4"]]);
    const g = groupingAgreement(singles, new Map());
    expect(g).toEqual({ ungrouped: 4, ari: null, pairs: { grouping: 0, human: 0, both: 0 }, pairPrecision: null, pairRecall: null });
  });
});

const CODED = [
  rec("a", "wrong menu path", ["Menu"]),
  rec("b", "wrong menu path again", ["Menu", "Other"]),
  rec("c", "invented feature", ["Feature"]),
  rec("d", "made up a feature that is invented", ["Feature"]),
  rec("e", "padded and slow"),
  rec("p", "fine", undefined, "pass"),
];

describe("measureAgreement", () => {
  it("is undefined when no failed item has a failure mode set by hand", () => {
    expect(measureAgreement([rec("a", "x"), rec("b", "y", ["M"], "pass")], 2)).toBeUndefined();
  });

  it("is too-few below the minimum number of coded items", () => {
    const a = measureAgreement(CODED.slice(0, MIN_AGREEMENT_ITEMS - 1), 2);
    expect(a).toEqual({ status: "too-few", items: 3, needed: 4 });
  });

  it("compares the keyword groups and the model's groups over the coded items only", () => {
    const a = measureAgreement(CODED, 2, map([["a", "M"], ["b", "M"], ["c", "F"], ["e", "F"]]));
    if (a?.status !== "ok") throw new Error("expected ok");
    expect(a).toMatchObject({ items: 4, humanModes: 2, multipleModes: 1 });
    expect(a.keywords).toMatchObject({ ari: 1, ungrouped: 0 });
    expect(a.axial).toMatchObject({ ungrouped: 1, pairs: { grouping: 1, human: 2, both: 1 }, pairRecall: 0.5 });
    expect(a.compared).toEqual([
      { id: "a", human: "Menu", keywords: "menu path", axial: "M" },
      { id: "b", human: "Menu", keywords: "menu path", axial: "M" },
      { id: "c", human: "Feature", keywords: "feature", axial: "F" },
      { id: "d", human: "Feature", keywords: "feature", axial: null },
    ]);
  });

  it("leaves out the model part when there is no model grouping", () => {
    const a = measureAgreement(CODED, 2);
    if (a?.status !== "ok") throw new Error("expected ok");
    expect(a.axial).toBeUndefined();
    expect(a.compared[0]).not.toHaveProperty("axial");
  });
});

describe("renderAgreement", () => {
  it("prints one line when there are too few coded items", () => {
    expect(renderAgreement({ status: "too-few", items: 1, needed: 4 })).toBe("Agreement with your failure modes is not shown: 1 failed item has one, and it needs at least 4.\n");
    expect(renderAgreement({ status: "too-few", items: 3, needed: 4 })).toContain("3 failed items have one");
  });

  it("prints a row per grouping, explains the numbers and says when the first of several modes was used", () => {
    const a = measureAgreement(CODED, 2, map([["a", "M"], ["b", "M"]])) as Agreement;
    const text = renderAgreement(a);
    expect(text).toContain("Agreement with your failure modes (4 failed items, 2 modes).");
    expect(text).toMatch(/keyword groups +1\.00 +1\.00 \(2 of 2\) +1\.00 \(2 of 2\) +0/);
    expect(text).toMatch(/model modes +0\.57 +1\.00 \(1 of 1\) +0\.50 \(1 of 2\) +2/);
    expect(text).toContain("counts as a group of its own");
    expect(text).toContain("1 item has more than one failure mode: the first was used.");
    expect(text).not.toContain("\u2014");
  });

  it("shows an undefined value as n/a", () => {
    const singles = [rec("a", "one", ["A"]), rec("b", "two", ["B"]), rec("c", "three", ["C"]), rec("d", "four", ["D"])];
    const text = renderAgreement(measureAgreement(singles, 2) as Agreement);
    expect(text).toMatch(/keyword groups +n\/a +n\/a \(0 of 0\) +n\/a \(0 of 0\) +4/);
    expect(text).not.toContain("more than one failure mode");
  });
});

describe("axialGroups", () => {
  it("maps each label id to its mode name and leaves unassigned notes out", async () => {
    const judge: Judge = {
      id: "fixed",
      available: () => true,
      judge: async () => ({ status: "ok", output: { modes: [{ name: "Menu", definition: "d", ids: ["n1", "n2"] }] } as never, model: "fixed", cached: false }),
    };
    const out = await axialCode(CODED, judge);
    if (out.status !== "ok") throw new Error("expected ok");
    expect([...axialGroups(out.coding)]).toEqual([
      ["a", "Menu"],
      ["b", "Menu"],
    ]);
  });
});

function setup(records: LabelRecord[]): { io: CliIo; out: string[]; err: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "ms-agreement-"));
  writeFileSync(join(dir, "labels.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t), env: {}, cwd: dir }, out, err };
}

describe("cmdTaxonomy agreement", () => {
  it("prints the agreement block after the groups", async () => {
    const { io, out } = setup(CODED);
    expect(await cmdTaxonomy(["--labels", "labels.jsonl"], io)).toBe(0);
    const text = out.join("");
    expect(text.indexOf("Agreement with your failure modes (4 failed items")).toBeGreaterThan(text.indexOf("Failure modes from 5 failed items"));
  });

  it("adds an agreement object to the json, with and without a judge", async () => {
    const plain = setup(CODED);
    await cmdTaxonomy(["--labels", "labels.jsonl", "--json"], plain.io);
    const json = JSON.parse(plain.out.join(""));
    expect(Object.keys(json)).toEqual(["schema", "failures", "modes", "unclustered", "agreement"]);
    expect(json.agreement).toMatchObject({ status: "ok", items: 4, keywords: { ari: 1 } });

    const dir = mkdtempSync(join(tmpdir(), "ms-agreement-fixture-"));
    const fixture = join(dir, "fixture.json");
    writeFileSync(fixture, JSON.stringify({ default: { modes: [{ name: "Menu", definition: "d", ids: ["n1", "n2"] }, { name: "Feature", definition: "d", ids: ["n3", "n4"] }] } }));
    const judged = setup(CODED);
    await cmdTaxonomy(["--labels", "labels.jsonl", "--json", "--judge", `mock:${fixture}`], judged.io);
    const both = JSON.parse(judged.out.join(""));
    expect(Object.keys(both)).toEqual(["keywords", "axial", "agreement"]);
    expect(both.agreement.axial).toMatchObject({ ari: 1, pairPrecision: 1, pairRecall: 1, ungrouped: 0 });
  });

  it("prints one line and adds a too-few object when fewer than four items are coded", async () => {
    const records = [rec("a", "wrong menu path", ["Menu"]), rec("b", "wrong menu path"), rec("c", "odd")];
    const text = setup(records);
    await cmdTaxonomy(["--labels", "labels.jsonl"], text.io);
    expect(text.out.join("")).toContain("Agreement with your failure modes is not shown: 1 failed item has one, and it needs at least 4.\n");
    const json = setup(records);
    await cmdTaxonomy(["--labels", "labels.jsonl", "--json"], json.io);
    expect(JSON.parse(json.out.join("")).agreement).toEqual({ status: "too-few", items: 1, needed: 4 });
  });

  it("says nothing about agreement when no item is coded", async () => {
    const { io, out } = setup([rec("a", "wrong menu path"), rec("b", "wrong menu path")]);
    await cmdTaxonomy(["--labels", "labels.jsonl"], io);
    expect(out.join("")).not.toContain("Agreement");
  });
});
