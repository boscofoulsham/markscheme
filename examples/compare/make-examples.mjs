// Regenerates baseline.json, candidate.json and candidate-bad.json for a fictional support agent.
// Deterministic: no clocks, no randomness. Run with: node examples/compare/make-examples.mjs
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

const TOPICS = [
  "refund-policy", "reset-password", "change-email", "cancel-subscription", "invoice-copy", "delivery-delay",
  "damaged-item", "wrong-item", "update-address", "gift-card", "student-discount", "export-data",
  "delete-account", "two-factor", "payment-failed", "price-match", "opening-hours", "contact-human",
  "warranty-claim", "order-status", "promo-code", "currency-change", "vat-receipt", "bulk-order",
  "accessibility-help", "app-crash", "language-setting", "privacy-question", "shipping-cost", "return-label",
];
const CHECKS = [
  { kind: "contains", message: (ok) => (ok ? "found the policy wording" : "policy wording not found") },
  { kind: "tool-called", message: (ok) => (ok ? "called lookup_order" : "lookup_order was never called") },
  { kind: "max-length", message: (ok) => (ok ? "reply is within 600 characters" : "reply is longer than 600 characters") },
  { kind: "no-em-dash", message: (ok) => (ok ? "no em dash found" : "reply contains an em dash") },
];

/** failures maps a case index to how many of its four checks fail (the first ones). */
function makeRun(name, failures, startedAt) {
  const cases = TOPICS.map((topic, i) => {
    const failing = failures[i] ?? 0;
    const checks = CHECKS.map((c, n) => {
      const ok = n >= failing;
      return {
        id: `case:${topic}/${c.kind}#${n}`,
        kind: c.kind,
        status: ok ? "pass" : "fail",
        score: ok ? 1 : 0,
        weight: 1,
        judged: false,
        message: c.message(ok),
      };
    });
    return { caseId: topic, input: `Customer question about ${topic.replace(/-/g, " ")}`, output: `Reply about ${topic}`, exitCode: 0, durationMs: 800 + i * 13, checks };
  });
  const all = cases.flatMap((c) => c.checks);
  const pass = all.filter((c) => c.status === "pass").length;
  const overall = pass / all.length;
  const threshold = 0.8;
  return {
    schema: "markscheme.run/v1",
    suite: "support agent",
    startedAt,
    finishedAt: startedAt.replace(":00.000Z", ":42.000Z"),
    harnessVersion: "0.2.0",
    judge: { id: null, available: false },
    threshold,
    passed: overall >= threshold,
    failureReasons: overall >= threshold ? [] : [`overall score ${Math.round(overall * 100)}% is below the threshold of ${Math.round(threshold * 100)}%`],
    summary: { deterministic: overall, judged: null, overall, counts: { pass, fail: all.length - pass, skipped: 0, error: 0 }, judgeSkipped: 0 },
    cases,
    note: name,
  };
}

const baselineFailures = { 3: 2, 11: 1, 17: 2, 22: 2, 27: 1, 29: 2 };
// Seven cases pass in the baseline and fail here, and one baseline failure (index 11) is fixed. Among the cases that
// fail both times, some score higher and one scores lower, so the score changes are noisy as they are in real runs.
const candidateFailures = { 3: 1, 17: 1, 22: 3, 27: 1, 29: 2, 1: 1, 5: 1, 8: 1, 12: 2, 15: 1, 19: 1, 24: 1 };
// Ten regressions and no fixes.
const badFailures = { ...baselineFailures, 1: 1, 5: 1, 8: 1, 12: 2, 15: 1, 19: 1, 24: 1, 6: 1, 9: 2, 26: 1 };

const files = {
  "baseline.json": makeRun("baseline", baselineFailures, "2026-12-01T09:00:00.000Z"),
  "candidate.json": makeRun("candidate", candidateFailures, "2026-12-08T09:00:00.000Z"),
  "candidate-bad.json": makeRun("candidate-bad", badFailures, "2026-12-08T10:00:00.000Z"),
};
for (const [file, run] of Object.entries(files)) {
  delete run.note;
  writeFileSync(join(here, file), `${JSON.stringify(run, null, 2)}\n`);
}
