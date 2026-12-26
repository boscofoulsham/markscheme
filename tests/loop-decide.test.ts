import { describe, expect, it } from "vitest";
import { checkDiagnosis, decide, sameKind } from "../src/loop/index.ts";
import type { Diagnosis, LoopRound } from "../src/loop/index.ts";

const round = (...failures: Array<string | [string, string]>): LoopRound => ({
  at: "2026-03-01T10:00:00Z",
  failures: failures.map((f) => (Array.isArray(f) ? { kind: f[0], text: f[1] } : { text: f })),
});
const measured = (text: string, tokens: number, value: number): LoopRound => ({ ...round(text), cost: { tokens }, value });
const diag = (afterRound: number, extra: Partial<Diagnosis> = {}): Diagnosis => ({
  why: "Each caller builds the customer object by hand so nothing guarantees it exists",
  change: "Load customers through one function that returns a checked type",
  kind: "fix_cause",
  afterRound,
  ...extra,
});
const NULL_A = "Missing null check on customer record in src/a.ts line 4";
const NULL_B = "Missing null check on customer record in src/b.ts line 90";

describe("sameKind", () => {
  it("ignores numbers, paths, hashes and quoted text", () => {
    expect(sameKind({ text: NULL_A }, { text: NULL_B })).toBe(true);
    expect(sameKind({ text: "schema rejects payload: missing field 'email'" }, { text: "Schema rejects payload: missing field 'phone'" })).toBe(true);
    expect(sameKind({ text: "build broke at 9f3a1c2d on the pricing module" }, { text: "build broke at 41bb07ee on the pricing module" })).toBe(true);
  });
  it("keeps different tests apart even with the same boilerplate", () => {
    expect(sameKind({ text: "test_parse_date fails: expected 3 got 4" }, { text: "test_export_csv fails: expected 1 got 0" })).toBe(false);
    expect(sameKind({ text: "test failed in tests/a.test.ts" }, { text: "test failed in tests/b.test.ts" })).toBe(false);
  });
  it("lets an explicit kind win either way", () => {
    expect(sameKind({ text: "late in Lisbon", kind: "Timezone " }, { text: "counted twice", kind: "timezone" })).toBe(true);
    expect(sameKind({ text: NULL_A, kind: "a" }, { text: NULL_A, kind: "b" })).toBe(false);
  });
  it("is quick on hostile text", () => {
    const hostile = `${"'".repeat(2000)}${"a/".repeat(2000)}${"\"x".repeat(2000)}`;
    const start = Date.now();
    for (let i = 0; i < 50; i++) sameKind({ text: hostile }, { text: `${hostile}z` });
    expect(Date.now() - start).toBeLessThan(5000);
  });
});

describe("decide", () => {
  it("continues with no rounds, and says converged when a round has no failures", () => {
    expect(decide([]).action).toBe("continue");
    const done = decide([round(NULL_A), round(NULL_B), round()]);
    expect(done).toMatchObject({ action: "continue", converged: true });
  });
  it("asks for a diagnosis when the same kind fails twice running, and says what and what next", () => {
    const d = decide([round(NULL_A), round(NULL_B)], [], { loopId: "orders" });
    expect(d.action).toBe("diagnose");
    expect(d.message).toContain("round 1");
    expect(d.message).toContain("round 2");
    expect(d.message).toContain("src/b.ts");
    expect(d.message).toContain("src/cli.ts loop diagnose --loop orders");
    expect(d.reasons.length).toBeGreaterThan(0);
  });
  it("continues when failures shrink and differ", () => {
    expect(decide([round("Signup accepts a blank email", "Price column is not aligned"), round("Error message is not announced")]).action).toBe("continue");
  });
  it("continues after a diagnosis, then redesigns, then stops", () => {
    const rounds = [round(NULL_A), round(NULL_B)];
    expect(decide(rounds, [diag(2)]).action).toBe("continue");
    rounds.push(round(NULL_A));
    expect(decide(rounds, [diag(2)]).action).toBe("redesign");
    const second = diag(3, { kind: "redesign" });
    expect(decide(rounds, [diag(2), second]).action).toBe("continue");
    rounds.push(round(NULL_B));
    expect(decide(rounds, [diag(2), second]).action).toBe("stop");
  });
  it("stays stopped after a hand-over, even when a later round is clean", () => {
    const failing = { failures: [{ text: "Export drops rows that hold a comma" }], at: "2026-01-01T00:00:00Z" };
    const rounds = [failing, failing, { failures: [], at: "2026-01-01T00:00:00Z" }] as unknown as Parameters<typeof decide>[0];
    const diagnoses = [{ afterRound: 2, kind: "hand_over", why: "w", change: "c", at: "2026-01-01T00:00:00Z" }] as unknown as Parameters<typeof decide>[1];
    expect(decide(rounds, diagnoses).action).toBe("stop");
  });

  it("stops once handed over", () => {
    expect(decide([round(NULL_A), round(NULL_B)], [diag(2, { kind: "hand_over" })]).action).toBe("stop");
  });
  it("notices a kind that alternates", () => {
    const a = "CSV export drops the final row";
    const b = "CSV export writes a duplicate header";
    expect(decide([a, b, a, b].map((t) => round(t))).action).toBe("continue");
    expect(decide([a, b, a, b, a].map((t) => round(t))).action).toBe("diagnose");
  });
  it("diagnoses then stops when cost rises while value falls", () => {
    const rounds = [measured("Sidebar overlaps footer", 100, 8), measured("Focus lost on close", 200, 5), measured("Chart labels invisible", 300, 2)];
    expect(decide(rounds).action).toBe("diagnose");
    rounds.push(measured("Toast never disappears", 400, 1));
    expect(decide(rounds, [diag(3)]).action).toBe("stop");
  });
  it("says nothing about cost when a figure is missing", () => {
    expect(decide([measured("Sidebar overlaps footer", 100, 8), round("Focus lost on close"), measured("Chart labels invisible", 300, 2)]).action).toBe("continue");
  });
  it("notices new problems that never get fewer", () => {
    const texts = ["Blank password accepted", "Results sorted backwards", "PNG upload refused", "Currency symbol absent", "Second page skipped", "Webhook never backs off"];
    expect(decide(texts.slice(0, 5).map((t) => round(t))).action).toBe("continue");
    expect(decide(texts.map((t) => round(t))).action).toBe("diagnose");
    expect(decide(texts.map((t) => round(t)), [], { stallRounds: 0 }).action).toBe("continue");
  });
  it("counts the round limit from the last finished round", () => {
    const rounds = [round("Blank password accepted"), round(), round("PNG upload refused")];
    expect(decide(rounds, [], { maxRounds: 2 }).action).toBe("continue");
  });
  it("stays quick with a great many different failures", () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ at: String(i), failures: Array.from({ length: 50 }, (_, j) => ({ text: `alpha${"abcdefghij"[j % 10]} word${String.fromCharCode(97 + (i % 26), 97 + Math.floor(i / 26), 97 + (j % 26), 97 + Math.floor(j / 26))} thing` })) }));
    const start = Date.now();
    decide(many);
    expect(Date.now() - start).toBeLessThan(20_000);
  });
  it("stops at the round limit", () => {
    expect(decide([round("Blank password accepted"), round("PNG upload refused")], [], { maxRounds: 2 }).action).toBe("stop");
  });
});

describe("checkDiagnosis", () => {
  const rounds = [round(NULL_A), round(NULL_B)];
  const good = { why: diag(0).why, change: diag(0).change, kind: "fix_cause" as const };
  it("accepts a real one", () => expect(checkDiagnosis(good, rounds, [])).toBeUndefined());
  it("refuses empty, repeated failure text, repeated diagnosis and bad kind", () => {
    expect(checkDiagnosis({ ...good, why: "  " }, rounds, [])).toMatch(/why/);
    expect(checkDiagnosis({ ...good, change: "fix it" }, rounds, [])).toMatch(/change/);
    expect(checkDiagnosis({ ...good, why: NULL_A }, rounds, [])).toMatch(/failure/);
    expect(checkDiagnosis({ ...good, change: good.why }, rounds, [])).toMatch(/same/);
    expect(checkDiagnosis({ ...good, kind: "redesign" }, [...rounds, round(NULL_A)], [diag(2)])).toMatch(/earlier/);
    expect(checkDiagnosis({ ...good, kind: "try_again" }, rounds, [])).toMatch(/kind/);
  });
  it("after redesign accepts only redesign, narrow_promise or hand_over", () => {
    const three = [...rounds, round(NULL_A)];
    const fresh = { why: "The record is optional in the schema itself so callers cannot rely on it", change: "Make the column required and migrate old rows", kind: "fix_cause" as const };
    expect(checkDiagnosis(fresh, three, [diag(2)])).toMatch(/redesign/);
    expect(checkDiagnosis({ ...fresh, kind: "redesign" }, three, [diag(2)])).toBeUndefined();
  });
});
