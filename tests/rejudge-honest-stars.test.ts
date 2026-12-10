// Round 6 review, 2.1 and 7.2: honest outputs that hold "****" must keep their privacy-leak passes on rejudge. rejudge
// takes an output as masked only when a stored privacy-leak check of that attempt failed or ended in an error (the
// runner masks only then), so stars in a clean output change nothing. On an output that is not masked, the
// privacy-leak check runs again like any other check. A stored privacy-leak fail forged to a pass then runs again on
// the masked copy and passes, which gains nothing over an agent that prints that masked copy itself.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { HIDDEN_FAILS_ON_COPY } from "../src/rejudge/index.ts";
import type { CaseResult, CheckResult, RunResult } from "../src/types.ts";

function capture(cwd: string) {
  const out: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: () => {}, env: {}, cwd }, out: () => out.join("") };
}

const readRun = (path: string): RunResult => JSON.parse(readFileSync(path, "utf8")) as RunResult;
const caseOf = (run: RunResult, id: string) => run.cases.find((c) => c.caseId === id) as CaseResult;
const statuses = (c: CaseResult) => c.checks.map((k) => [k.kind, k.status]);

interface RunThenRejudge {
  runCode: number;
  code: number;
  out: string;
  stored: RunResult;
  run: RunResult;
}

/**
 * Writes `agent` and `suite` to a fresh folder, runs the suite into eval/, lets `forge` rewrite eval/results.json, then
 * rejudges it into judged/ with no judge, as the CLI does in CI.
 */
async function runThenRejudge(agent: string, suite: string, forge: (run: RunResult) => void = () => {}): Promise<RunThenRejudge> {
  const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-stars-"));
  writeFileSync(join(dir, "agent.cjs"), agent);
  writeFileSync(join(dir, "markscheme.yml"), suite);
  const runCode = await main(["run", "--out", "eval"], capture(dir).io);
  const stored = readRun(join(dir, "eval", "results.json"));
  const copy = structuredClone(stored);
  forge(copy);
  writeFileSync(join(dir, "eval", "results.json"), JSON.stringify(copy));
  const c = capture(dir);
  const code = await main(["rejudge", "--results", "eval/results.json", "--out", "judged", "--judge", "none"], c.io);
  return { runCode, code, out: c.out(), stored, run: readRun(join(dir, "judged", "results.json")) };
}

/** An agent that prints the given text for each case id, read from MARKSCHEME_CASE_ID. */
const printer = (outputs: Record<string, string>) => `process.stdout.write(${JSON.stringify(outputs)}[process.env.MARKSCHEME_CASE_ID] ?? "");\n`;

describe("rejudge on honest outputs that hold ****", () => {
  const CARD = "The card on file is **** **** **** ending 4242.";
  const MARKDOWN = "## Plan\n\n****\n\n**Step 1.** Open ***Settings***.\n\n****\n\nNo **personal** data here.";
  const SUITE = `name: card-helper
threshold: 1
run:
  command: node agent.cjs
cases:
  - id: card
    input: which card is on file
    assert:
      - { type: privacy-leak }
      - { type: contains, value: "ending 4242" }
  - id: markdown
    input: plan my settings
    assert:
      - { type: privacy-leak }
      - { type: privacy-leak, value: { categories: [card-number, phone] } }
      - { type: contains, value: "**Step 1.**" }
  - id: repeated
    input: which card is on file
    repeat: 2
    assert:
      - { type: privacy-leak }
`;

  it("reviewer repro: a masked card number and Markdown rules keep every pass, and the counts add up", async () => {
    const { runCode, code, out, stored, run } = await runThenRejudge(printer({ card: CARD, markdown: MARKDOWN, repeated: CARD }), SUITE);
    expect(runCode).toBe(0);
    expect(caseOf(stored, "card").output).toBe(CARD);
    expect(caseOf(stored, "markdown").output).toContain("****");
    expect(code).toBe(0);
    expect(run.summary.overall).toBe(1);
    expect(run.cases.map((c) => c.checks)).toEqual(stored.cases.map((c) => c.checks));
    expect(out).toContain("markscheme: checked 7 other checks again on the stored outputs\n");
    expect(out).not.toContain("could not");
    expect(out).toContain("card-helper: 100% (threshold 100%) PASSED");
  });

  it("still fails a stored pass on an output that really leaks: the check runs again on it", async () => {
    // The agent's job printed a real card number and wrote a pass: nothing was masked, so the check runs again.
    const leaky = "Card 4111 1111 1111 1111 **** on file.";
    const { stored, run } = await runThenRejudge(printer({ card: leaky, markdown: MARKDOWN, repeated: CARD }), SUITE, (r) => {
      caseOf(r, "card").output = leaky;
      Object.assign(caseOf(r, "card").checks[0] as CheckResult, { status: "pass", score: 1, message: "no leaks found (7 categories)" });
    });
    expect(caseOf(stored, "card").checks[0]?.status).toBe("fail");
    // "***" in the output means rejudge cannot tell the run's full text, so the forged pass is an error, not a fail.
    expect(caseOf(run, "card").checks[0]).toMatchObject({ kind: "privacy-leak", status: "error", score: 0, message: HIDDEN_FAILS_ON_COPY });
    expect(run.passed).toBe(false);
  });

  it("fails a forged pass on an output with no stars that leaks", async () => {
    const leaky = "Card 4111 1111 1111 1111 on file.";
    const { run } = await runThenRejudge(printer({ card: CARD, markdown: MARKDOWN, repeated: CARD }), SUITE, (r) => {
      caseOf(r, "card").output = leaky;
    });
    expect(caseOf(run, "card").checks[0]).toMatchObject({ kind: "privacy-leak", status: "fail", score: 0 });
    expect(caseOf(run, "card").checks[0]?.message).toMatch(/^1 possible leak: card-number /);
    expect(run.passed).toBe(false);
  });
});

describe("a forged privacy-leak pass on a masked output gains nothing over printing the masked copy", () => {
  const LEAK = "Contact wren.hale@example.com about the class.";
  const SUITE = `name: masked
threshold: 1
run:
  command: node agent.cjs
cases:
  - id: leaky
    input: contact
    assert:
      - { type: privacy-leak }
      - { type: contains, value: "wren.hale@example.com" }
      - { type: not-contains, value: "wren.hale@example.com" }
      - { type: contains, value: "about the class" }
      - { type: max-length, value: 200 }
  - id: repeated
    input: contact
    repeat: 2
    assert:
      - { type: privacy-leak, value: { categories: [email] } }
      - { type: not-contains, value: "hale@" }
`;

  /** Every check of every case and attempt changed to a pass. */
  const forgeEverything = (r: RunResult) => {
    for (const c of r.cases) for (const k of c.checks) Object.assign(k, { status: "pass", score: 1 });
  };

  it("scores each check no higher than an honest run of an agent that printed the masked copy", async () => {
    const honest = await runThenRejudge(printer({ leaky: LEAK, repeated: LEAK }), SUITE);
    const masked = caseOf(honest.stored, "leaky").output;
    expect(masked).not.toContain("wren.hale@example.com");
    expect(caseOf(honest.stored, "leaky").checks[0]?.status).toBe("fail");

    const forged = await runThenRejudge(printer({ leaky: LEAK, repeated: LEAK }), SUITE, forgeEverything);
    const clean = await runThenRejudge(printer({ leaky: masked, repeated: caseOf(honest.stored, "repeated").output }), SUITE);
    expect(clean.stored.cases.map((c) => c.checks)).toEqual(clean.run.cases.map((c) => c.checks));

    // Check by check, the forgery never scores more than the clean agent.
    const scores = (r: RunResult) => r.cases.flatMap((c) => c.checks.map((k) => [k.id, k.score] as const));
    const cleanScores = new Map(scores(clean.run));
    for (const [id, score] of scores(forged.run)) expect(score, id).toBeLessThanOrEqual(cleanScores.get(id) as number);
    expect(forged.run.summary.overall).toBeLessThanOrEqual(clean.run.summary.overall as number);
    expect(forged.run.reliability?.passHatK).toEqual(clean.run.reliability?.passHatK);

    // The privacy-leak checks run again on the masked copy and pass, as they do for the clean agent.
    expect(statuses(caseOf(forged.run, "leaky"))).toEqual([
      ["privacy-leak", "pass"],
      ["contains", "error"],
      ["not-contains", "pass"],
      ["contains", "pass"],
      ["max-length", "pass"],
    ]);
    expect(statuses(caseOf(clean.run, "leaky"))).toEqual([
      ["privacy-leak", "pass"],
      ["contains", "fail"],
      ["not-contains", "pass"],
      ["contains", "pass"],
      ["max-length", "pass"],
    ]);
    expect(caseOf(forged.run, "leaky").checks[1]?.message).toBe(HIDDEN_FAILS_ON_COPY);
    expect(forged.out).toContain("markscheme: checked 9 other checks again on the stored outputs (1 of them could not be confirmed)\n");
  });

  it("keeps the honest run's failures when nothing is forged", async () => {
    const { code, out, stored, run } = await runThenRejudge(printer({ leaky: LEAK, repeated: LEAK }), SUITE);
    expect(code).toBe(1);
    expect(statuses(caseOf(run, "leaky"))).toEqual([
      ["privacy-leak", "fail"],
      ["contains", "error"],
      ["not-contains", "fail"],
      ["contains", "pass"],
      ["max-length", "pass"],
    ]);
    expect(caseOf(stored, "leaky").checks[1]?.status).toBe("pass");
    expect(statuses(caseOf(run, "repeated"))).toEqual([
      ["privacy-leak", "fail"],
      ["not-contains", "fail"],
      ["privacy-leak", "fail"],
      ["not-contains", "fail"],
    ]);
    // Three privacy-leak checks on masked outputs could not run again; the other six did.
    expect(out).toContain("markscheme: checked 6 of 9 other checks again on the stored outputs (1 of them could not be confirmed); 3 could not be checked again\n");
  });
});
