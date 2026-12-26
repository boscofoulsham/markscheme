import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { patternProblem, validateCases } from "../src/write-evals/cases.ts";
import { cutInstructions, verdictFor } from "../src/write-evals/discriminate.ts";
import { splitCases } from "../src/write-evals/suite.ts";
import { copyTarget, loadTarget } from "../src/write-evals/target.ts";

const raw = (id: string, input: string, checks: unknown[]) => ({ id, kind: "ordinary", input, why: "", good_answer_must: "Answer the question.", checks });
const rejectedFor = async (checks: unknown[], input = "How long is a loan at the invented tool shed?") => (await validateCases([raw("a", input, checks)])).rejected[0]?.reason;

describe("validateCases", () => {
  it("keeps a case that needs a real answer", async () => {
    const { cases, rejected } = await validateCases([raw("Loan Length!", "How long is a loan?", [{ type: "contains", value: "7 days" }])]);
    expect(rejected).toEqual([]);
    expect(cases[0]).toMatchObject({ id: "loan-length", assert: [{ type: "contains", value: "7 days" }] });
  });

  it("rejects checks that pass on an empty or echoed answer", async () => {
    expect(await rejectedFor([{ type: "not-contains", value: "sorry" }])).toMatch(/empty answer/);
    expect(await rejectedFor([{ type: "max-length", value: "100" }])).toMatch(/empty answer/);
    expect(await rejectedFor([{ type: "icontains", value: "loan" }])).toMatch(/echoed/);
  });

  it("allows only checks that execute nothing", async () => {
    for (const type of ["exit-code", "tool-called", "command", "retrieval"]) expect(await rejectedFor([{ type, value: "rm -rf /" }])).toMatch(/not allowed/);
    expect(await rejectedFor([])).toMatch(/no checks/);
    expect(await rejectedFor([{ type: "json-schema", value: '{"type":"object","properties":{"a":{"type":"string","pattern":"(a+)+"}}}' }])).toMatch(/pattern|schema/);
  });

  it("refuses patterns that can run away", () => {
    for (const bad of ["(a+)+$", "(a|a)*b", "((ab)*c)+", "(x)\\1", ".*a.*b.*c.*d.*e", "a".repeat(300)]) expect(patternProblem(bad), bad).toBeDefined();
    for (const good of ["/\\bmember number\\b/i", "(yes|no)", "\\d{4}-\\d{2}", "coordinator.*Monday"]) expect(patternProblem(good), good).toBeUndefined();
  });

  it("drops near duplicates and caps sizes", async () => {
    const check = [{ type: "contains", value: "zzz" }];
    const { cases, rejected } = await validateCases([raw("a", "Can I renew my drill loan this week?", check), raw("a", "Can I renew my drill loan this week", check), raw("b", "x".repeat(5000), check)]);
    expect(cases.map((c) => c.id)).toEqual(["a"]);
    expect(rejected.map((r) => r.reason).sort()).toEqual(["near duplicate of a", "the input is empty or too long"]);
  });
});

describe("discrimination verdicts", () => {
  const d = (current: number | null, reference: number | null, removed: number | null, lazy: number | null = 0) => ({ id: "a", current, reference, broken: { removed, cut: removed, lazy } });

  it("flags a case that the instructions make no difference to", () => {
    expect(verdictFor(d(1, 1, 1), true).flag).toMatch(/instructions make no difference/);
    expect(verdictFor(d(1, 1, 0), true)).toEqual({});
  });
  it("says when a case the current target often fails is kept, and why one it never passes is not", () => {
    expect(verdictFor(d(0.5, 1, 0), true).note).toMatch(/bad case or a real weakness/);
    expect(verdictFor(d(0, 1, 0), true).flag).toMatch(/could be a real weakness/);
    expect(verdictFor(d(0, null, 0), true).flag).toMatch(/neither the target nor any example/);
  });
  it("flags checks that fail the writer's own good answer", () => {
    expect(verdictFor(d(1, 0, 0), true).flag).toMatch(/own example/);
  });
  it("cuts directive lines, else list items", () => {
    expect(cutInstructions("# T\nBe kind.\nNever promise refunds.")).toBe("# T\nBe kind.");
    expect(cutInstructions("Hello\n- a\n- b")).toBe("Hello");
  });
});

describe("split and copy", () => {
  const cases = Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, kind: (i % 3 === 0 ? "refuse" : "ordinary") as "refuse" | "ordinary", input: `${i}`, why: "", must: "", fails: "", assert: [] }));
  it("splits by seed, the same every time, with both kinds held out", () => {
    const a = splitCases(cases, 0.4, 1);
    expect(a.heldout).toHaveLength(4);
    expect(a.dev).toHaveLength(6);
    expect(splitCases(cases, 0.4, 1)).toEqual(a);
    expect(new Set(a.heldout.map((c) => c.kind)).size).toBe(2);
    expect(splitCases(cases, 0.4, 2).heldout.map((c) => c.id)).not.toEqual(a.heldout.map((c) => c.id));
  });
  it("never copies a folder of generated evals or a secret file", () => {
    const repo = mkdtempSync(join(tmpdir(), "we-repo-"));
    writeFileSync(join(repo, "AGENTS.md"), "Be brief.");
    writeFileSync(join(repo, ".env"), "X=1");
    mkdirSync(join(repo, "evals"));
    writeFileSync(join(repo, "evals", "heldout.yml"), "cases: []");
    const to = mkdtempSync(join(tmpdir(), "we-copy-"));
    copyTarget(loadTarget(repo), to);
    expect(readdirSync(to)).toEqual(["AGENTS.md"]);
  });
});
