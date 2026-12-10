// One render function per report section. All run data is escaped: text through escapeHtml, plain numbers through num
// (which prints "n/a" for anything that is not a finite number), and statuses only from a fixed list.

import type { AttemptResult, CalibrationReport, CaseReliability, CaseResult, CheckResult, ClassifierMetrics, RunResult, Status, SuiteReliability, Usage } from "../types.ts";
import { FEW_CASES, passRateInterval, scoredSuite } from "../reliability/index.ts";
import { mockJudgeText, passHatKFallback } from "../score.ts";
import { costEstimate, duration, fixed, integer, interval, num, percent } from "./format.ts";
import { definitionList, escapeHtml, preBlock, slug, table } from "./html.ts";

export const MAX_OUTPUT_CHARS = 20_000;
const MAX_DETAILS_CHARS = 2_000;

const STATUS_LABEL: Record<Status, string> = { pass: "PASS", fail: "FAIL", skipped: "SKIPPED", error: "ERROR" };

function status(s: Status): string {
  const label = Object.hasOwn(STATUS_LABEL, s) ? STATUS_LABEL[s] : undefined;
  return label === undefined ? '<span class="status">UNKNOWN</span>' : `<span class="status ${s}">${label}</span>`;
}

function section(id: string, title: string, body: string): string {
  return `<section id="${id}" aria-labelledby="h-${id}"><h2 id="h-${id}">${escapeHtml(title)}</h2>${body}</section>`;
}

function caseFailed(c: CaseResult): boolean {
  return c.checks.some((k) => k.status === "fail" || k.status === "error");
}

// 1. Header

/** A note as a sentence: first letter upper case, full stop at the end. */
function sentence(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}${text.endsWith(".") ? "" : "."}`;
}

export function renderHeader(run: RunResult): string {
  const score = run.summary.overall;
  const verdict = run.passed ? "pass" : "fail";
  const judge = run.judge.id === null ? "none" : `${run.judge.id} (${run.judge.available ? "available" : "not available"})`;
  const mock = mockJudgeText(run);
  const badgeNote = passHatKFallback(run);
  const reasons =
    run.failureReasons.length === 0
      ? ""
      : `<h2 id="h-reasons" class="fail">Failure reasons</h2><ul>${run.failureReasons.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>`;
  return `<header>
<p class="muted">markscheme report</p>
<h1>${escapeHtml(run.suite)}</h1>
<p><span class="verdict ${verdict}">${run.passed ? "PASSED" : "FAILED"}</span> overall score ${escapeHtml(percent(score))}${mock === null ? "" : " (mock judge)"} against a threshold of ${escapeHtml(percent(run.threshold))}</p>
${mock === null ? "" : `<p class="note"><strong>Mock judge.</strong> ${escapeHtml(sentence(mock))}</p>\n`}${badgeNote === null ? "" : `<p class="note">${escapeHtml(sentence(badgeNote))}</p>\n`}${definitionList([
  ["Judge", escapeHtml(judge)],
  ["Harness version", escapeHtml(run.harnessVersion)],
  ["Started", escapeHtml(run.startedAt)],
  ["Finished", escapeHtml(run.finishedAt)],
])}
${reasons}
</header>`;
}

export function renderNav(run: RunResult, hasCalibration: boolean): string {
  const links: Array<[string, string]> = [["summary", "Scores"]];
  if (run.reliability) links.push(["reliability", "Reliability"]);
  if (run.retrieval) links.push(["retrieval", "Retrieval"]);
  if (hasCalibration) links.push(["calibration", "Calibration"]);
  links.push(["cases", "Cases"], ["methodology", "Methodology"]);
  return `<nav aria-label="Report sections"><ul>${links.map(([id, label]) => `<li><a href="#${id}">${label}</a></li>`).join("")}</ul></nav>`;
}

// 2. Score summary

export function renderSummary(run: RunResult): string {
  const s = run.summary;
  const counts = (["pass", "fail", "error", "skipped"] as const).map((k): [string, string] => [k, num(s.counts[k] ?? 0)]);
  const note =
    s.judgeSkipped > 0
      ? `<p class="note"><strong>${num(s.judgeSkipped)} judged ${s.judgeSkipped === 1 ? "check was" : "checks were"} skipped.</strong> Skipped checks never count as a pass, so the judged score covers only the checks that ran.</p>`
      : `<p class="muted">Skipped checks never count as a pass.</p>`;
  return section(
    "summary",
    "Score summary",
    `${definitionList([
      ["Overall", percent(s.overall)],
      ["Deterministic", percent(s.deterministic)],
      ["Judged", percent(s.judged)],
      ...counts.map(([k, v]): [string, string] => [`Checks ${k}`, v]),
    ])}${note}`,
  );
}

// 3. Reliability

function usageItems(u: Usage): Array<[string, string]> {
  const items: Array<[string, string]> = [
    ["LLM calls", integer(u.llmCalls)],
    ["Tool calls", integer(u.toolCalls)],
    ["Input tokens", integer(u.inputTokens)],
    ["Output tokens", integer(u.outputTokens)],
    ["Estimated cost", escapeHtml(costEstimate(u.costUsd))],
    ["Latency", escapeHtml(duration(u.latencyMs))],
  ];
  if (u.unpricedModels && u.unpricedModels.length > 0) items.push(["Models without a price", escapeHtml(u.unpricedModels.join(", "))]);
  return items;
}

/** Per-case reliability for the table: n is the case's own scored attempt count. */
type ReliableCase = CaseResult & { reliability: CaseReliability };

function caseRate(r: CaseReliability, text: string): string {
  return r.n === 0 ? "not scored" : escapeHtml(text);
}

function reliabilityTable(cases: ReliableCase[]): string {
  const anySkipped = cases.some((c) => (c.reliability.skippedAttempts ?? 0) > 0);
  return table(
    "Reliability per case. n is the number of scored attempts of that case, so pass@n and pass^n use each case's own n",
    [
      { header: "Case", cell: (c) => escapeHtml(c.caseId), rowHeader: true },
      { header: "n", cell: (c) => num(c.reliability.n), numeric: true },
      ...(anySkipped ? [{ header: "Not scored", cell: (c: ReliableCase) => num(c.reliability.skippedAttempts ?? 0), numeric: true }] : []),
      { header: "Passes", cell: (c) => num(c.reliability.passes), numeric: true },
      { header: "Pass rate [Wilson 95% interval]", cell: (c) => caseRate(c.reliability, interval(c.reliability.passRate, c.reliability.wilson.lo, c.reliability.wilson.hi)), numeric: true },
      { header: "pass@n", cell: (c) => caseRate(c.reliability, fixed(c.reliability.passAtK)), numeric: true },
      { header: "pass^n", cell: (c) => caseRate(c.reliability, fixed(c.reliability.passHatK)), numeric: true },
      { header: "Mean score", cell: (c) => escapeHtml(fixed(c.reliability.meanScore)), numeric: true },
    ],
    cases,
  );
}

/** How many times cases ran, and what k the suite figures use. */
function attemptsIntro(run: RunResult, r: SuiteReliability): string {
  const scored = scoredSuite(run.cases);
  const counts = scored.cases.map((c) => c.n);
  let text: string;
  if (counts.length === 0) text = `Suite pass@k and pass^k use k = ${num(r.k)}.`;
  else if (Math.min(...counts) === Math.max(...counts)) text = `Each case ran ${num(r.k)} scored ${r.k === 1 ? "attempt" : "attempts"}, so k = ${num(r.k)}.`;
  else {
    text = `Cases ran between ${num(Math.min(...counts))} and ${num(Math.max(...counts))} scored attempts. Suite pass@k and pass^k use k = ${num(r.k)}, the smallest count, with the unbiased estimators for cases that ran more.`;
  }
  if (scored.skippedAttempts > 0) {
    const leftOut = scored.casesLeftOut > 0 ? ` ${num(scored.casesLeftOut)} ${scored.casesLeftOut === 1 ? "case has" : "cases have"} no scored attempt and ${scored.casesLeftOut === 1 ? "is" : "are"} left out of the suite figures.` : "";
    text += ` ${num(scored.skippedAttempts)} ${scored.skippedAttempts === 1 ? "attempt was" : "attempts were"} not scored (no check ran) and ${scored.skippedAttempts === 1 ? "is" : "are"} left out.${leftOut}`;
  }
  return `<p>${text}</p>`;
}

/** A caveat under the pass-rate interval when it rests on fewer than FEW_CASES cases; empty otherwise. */
function roughIntervalNote(r: SuiteReliability): string {
  if (!(r.cases < FEW_CASES)) return "";
  return `<p>Rough: fewer than ${FEW_CASES} cases. With few cases a 95% interval covers the true pass rate less often than it says. In a seeded simulation with 4 cases (scripts/interval-coverage.ts), it did so only 77% to 94% of the time.</p>`;
}

export function renderReliability(run: RunResult): string {
  const r = run.reliability as SuiteReliability | undefined;
  if (!r) return "";
  const per = r.perAttempt;
  const cases = run.cases.filter((c): c is ReliableCase => c.reliability !== undefined);
  const clustered = r.passRateInterval ?? passRateInterval(run.cases);
  const rateItems: Array<[string, string]> = clustered
    ? [
        ["Pass rate [95% interval, resampling cases]", escapeHtml(interval(r.passRate, clustered.lo, clustered.hi))],
        ["Wilson 95% interval, attempts treated as independent", escapeHtml(interval(r.passRate, r.wilson.lo, r.wilson.hi))],
      ]
    : [["Pass rate [Wilson 95% interval, attempts treated as independent]", escapeHtml(interval(r.passRate, r.wilson.lo, r.wilson.hi))]];
  return section(
    "reliability",
    "Reliability",
    `${attemptsIntro(run, r)}
${definitionList([
  ["k", num(r.k)],
  ["Cases", num(r.cases)],
  ["Mean pass@k", escapeHtml(fixed(r.passAtK))],
  ["Mean pass^k", escapeHtml(fixed(r.passHatK))],
  ...rateItems,
  ["Mean attempt score", escapeHtml(fixed(r.meanScore))],
  ["Variance of attempt scores", escapeHtml(fixed(r.scoreVariance))],
])}${roughIntervalNote(r)}
<h3>Usage, all attempts</h3>${definitionList(usageItems(r.usage))}
<h3>Usage, mean per attempt</h3>${definitionList([
      ["Input tokens", integer(per.inputTokens)],
      ["Output tokens", integer(per.outputTokens)],
      ["Estimated cost", escapeHtml(costEstimate(per.costUsd))],
      ["Latency", escapeHtml(duration(per.latencyMs))],
    ])}
${reliabilityTable(cases)}`,
  );
}

// 4. Retrieval

export function renderRetrieval(run: RunResult): string {
  const r = run.retrieval;
  if (!r) return "";
  const k = r.k === null ? "mixed across cases" : String(r.k);
  return section(
    "retrieval",
    "Retrieval",
    `<p>Means over ${num(r.checks)} retrieval ${r.checks === 1 ? "check" : "checks"} that ran. ${r.errored > 0 ? `${num(r.errored)} errored (for example the agent timed out) and ${r.errored === 1 ? "counts" : "count"} as 0.` : "None errored."}</p>${definitionList([
      ["k", escapeHtml(k)],
      ["Mean recall@k", escapeHtml(fixed(r.recall_at_k))],
      ["Mean MRR", escapeHtml(fixed(r.mrr))],
      ["Mean nDCG@k", escapeHtml(fixed(r.ndcg_at_k))],
    ])}`,
  );
}

// 5. Calibration

function metricsItems(m: ClassifierMetrics): Array<[string, string]> {
  return [
    ["Test n", num(m.n)],
    ["TPR", escapeHtml(percent(m.tpr))],
    ["TNR", escapeHtml(percent(m.tnr))],
    ["Cohen's kappa", escapeHtml(fixed(m.kappa))],
    ["Accuracy", escapeHtml(percent(m.accuracy))],
    ["Unknown verdicts", num(m.unknown)],
  ];
}

function confusionMatrix(m: ClassifierMetrics): string {
  const rows: Array<{ label: string; pass: number; fail: number }> = [
    { label: "Human pass", pass: m.tp, fail: m.fn },
    { label: "Human fail", pass: m.fp, fail: m.tn },
  ];
  return table(
    "Confusion matrix on the test split (unknown verdicts count as judge fail)",
    [
      { header: "", cell: (r) => r.label, rowHeader: true },
      { header: "Judge pass", cell: (r) => num(r.pass), numeric: true },
      { header: "Judge fail", cell: (r) => num(r.fail), numeric: true },
    ],
    rows,
  );
}

function renderOneCalibration(c: CalibrationReport): string {
  const corrected = c.correctedPassRate;
  const correctedHtml = corrected
    ? definitionList([
        ["Observed pass rate (unlabelled)", escapeHtml(percent(corrected.observed))],
        ["Corrected pass rate [95% interval]", escapeHtml(interval(corrected.corrected, corrected.lo, corrected.hi))],
        ["Unlabelled items", num(corrected.n)],
      ])
    : `<p class="muted">No corrected pass rate: there were no unlabelled items, or the judge was too close to guessing.</p>`;
  const warnings =
    c.warnings.length === 0 ? "" : `<div class="note"><strong>Warnings</strong><ul>${c.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}</ul></div>`;
  return `<h3>Rubric ${escapeHtml(c.rubric.id)}</h3>
<p>Judge ${escapeHtml(c.judge.id)}, source ${escapeHtml(c.judge.source)}. Rubric hash ${escapeHtml(c.rubric.sha256.slice(0, 12))}. Measured ${escapeHtml(c.createdAt)}.</p>
${definitionList(metricsItems(c.metrics.test))}${confusionMatrix(c.metrics.test)}${correctedHtml}${warnings}`;
}

export function renderCalibration(calibrations: CalibrationReport[] | undefined): string {
  if (!calibrations || calibrations.length === 0) return "";
  return section("calibration", "Judge calibration", calibrations.map(renderOneCalibration).join(""));
}

// 6. Cases

function detailsCell(check: CheckResult): string {
  const text = check.details && Object.keys(check.details).length > 0 ? JSON.stringify(check.details, null, 2) : "";
  const extra = text === "" ? "" : `<details><summary>details</summary>${preBlock(text, MAX_DETAILS_CHARS, "details")}</details>`;
  const where = check.location ? ` <span class="muted">(${escapeHtml(check.location.file)}:${num(check.location.line)})</span>` : "";
  return `${escapeHtml(check.message)}${where}${extra}`;
}

function checksTable(c: CaseResult): string {
  return table(
    `Checks for ${c.caseId}`,
    [
      { header: "Check", cell: (k) => escapeHtml(k.id), rowHeader: true },
      { header: "Kind", cell: (k) => escapeHtml(k.judged ? `${k.kind} (judged)` : k.kind) },
      { header: "Status", cell: (k) => status(k.status) },
      { header: "Score", cell: (k) => (k.status === "skipped" ? "not scored" : escapeHtml(fixed(k.score, 2))), numeric: true },
      { header: "Message", cell: detailsCell },
    ],
    c.checks,
  );
}

function attemptResult(a: AttemptResult): string {
  if (a.passed === null) return '<span class="status skipped">NOT SCORED</span>';
  return a.passed ? '<span class="status pass">PASS</span>' : '<span class="status fail">FAIL</span>';
}

function attemptsTable(c: CaseResult, attempts: AttemptResult[]): string {
  return table(
    `Attempts for ${c.caseId}`,
    [
      { header: "Attempt", cell: (a) => num(a.attempt), numeric: true, rowHeader: true },
      { header: "Result", cell: (a) => attemptResult(a as AttemptResult) },
      { header: "Score", cell: (a) => escapeHtml(fixed(a.score, 2)), numeric: true },
      { header: "Exit code", cell: (a) => (a.exitCode === null ? "none" : num(a.exitCode)), numeric: true },
      { header: "Duration", cell: (a) => escapeHtml(duration(a.durationMs)), numeric: true },
      { header: "Output (first 120 characters)", cell: (a) => escapeHtml(a.output.length > 120 ? `${a.output.slice(0, 120)}...` : a.output) },
    ],
    attempts,
  );
}

function renderCase(c: CaseResult, index: number): string {
  const failed = caseFailed(c);
  const failures = c.checks.filter((k) => k.status === "fail" || k.status === "error").length;
  const label = failed ? `<span class="status fail">FAIL</span> ${num(failures)} of ${num(c.checks.length)} checks` : `<span class="status pass">PASS</span> ${num(c.checks.length)} checks`;
  const input = c.input === undefined ? "" : `<p class="muted">Input</p>${preBlock(c.input, MAX_OUTPUT_CHARS, "input")}`;
  const usage = c.usage ? `<p class="muted">Usage (all attempts)</p>${definitionList(usageItems(c.usage))}` : "";
  const traces =
    c.traceFiles && c.traceFiles.length > 0 ? `<p class="muted">Trace files</p><ul>${c.traceFiles.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}</ul>` : "";
  return `<details class="case" id="case-${index + 1}-${slug(c.caseId)}"${failed ? " open" : ""}>
<summary>${escapeHtml(c.caseId)} <span class="muted">${label}</span></summary>
<p class="muted">Exit code ${c.exitCode === null ? "none" : num(c.exitCode)}, ${escapeHtml(duration(c.durationMs))}</p>
${input}<p class="muted">Output</p>${preBlock(c.output, MAX_OUTPUT_CHARS, "output")}
${checksTable(c)}${c.attempts && c.attempts.length > 0 ? attemptsTable(c, c.attempts) : ""}${usage}${traces}
</details>`;
}

export function renderCases(run: RunResult): string {
  const body = run.cases.length === 0 ? `<p>This run has no cases.</p>` : run.cases.map(renderCase).join("");
  return section("cases", "Cases", `<p class="muted">Cases with a failed or errored check are open.</p>${body}`);
}
