# The three eval loops

This page spells out each loop concretely. The reasoning behind it is in [DESIGN.md](DESIGN.md), section 4. All three share one engine. v2 adds two loops on top of loop (a), described at the end of this page. Every check is `pass`, `fail`, `error` or `skipped`, skipped never counts as a pass, and deterministic and judged scores are reported separately.

## Loop (a): agent repos in CI

| | |
|---|---|
| **Dataset** | `markscheme.yml` in the agent repo: 10 to 30 cases, mixing golden inputs, edge cases and adversarial ones, each with assertions. |
| **Graders** | Deterministic: `contains`, `not-contains`, `icontains`, `regex`, `not-regex`, `equals`, `is-json`, `json-schema`, `max-length`, `min-length`, `exit-code`, `no-em-dash`, `british-english`, `retrieval` (recall at k, MRR and nDCG at k for agents that return ranked ids, with partial credit), and the trajectory checks on traces: `tool-called`, `tool-not-called`, `tool-order`, `tool-args`, `step-budget`, `token-budget`, `cost-budget`, `latency-budget`, `no-loop`, `no-error-unhandled`. Judged: `llm-rubric`, with a weight, optionally gated by a calibration (`judge.require_calibration`). |
| **Threshold** | `threshold: 0.8` by default. CI fails below it, and fails if `require_judge` is set and a judged check was skipped. With `compare-to`, it can also fail on a regression against the last run on the default branch. |
| **Where results live** | `.markscheme/results.json` and a self-contained `report.html` as workflow artefacts, a table in the job summary, and `score.json` (Shields endpoint format) force-pushed as a single commit to an orphan `badges` branch on pushes to the default branch only. |

Badge: `https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/<owner>/<repo>/badges/score.json`. It shows `87%`, or `87% (no judge)` in pale blue when the run passed but the judge was skipped. A failed run is always red.

**Failure to lesson flow.** A failing case shows up in the job summary with the check, status and a one-line reason. You fix the agent or, if the case was wrong, the case. Recurring failures are the ones worth promoting into an `llm-rubric` or a stricter deterministic assertion so they cannot regress silently. The default branch should use `require-judge` so a missing key cannot make a partial score look healthy.

## Loop (b): agent work quality

| | |
|---|---|
| **Dataset** | Handbacks that agents log at the end of each task (agent, model, client, repo, task, claims, tests run, files changed, commit), and outcomes logged later (`accepted`, `bug`, `rework`, `revert`, `claim_false`, with severity). One JSON object per line under `evals/handbacks/` and `evals/outcomes/` in the memory repo. |
| **Graders** | Deterministic: unverified claims (says tests pass but none were run), failing tests handed back as done or as passing (0.2 off for each). Outcome penalties are bug low 0.1, medium 0.25, high 0.5; rework 0.2; revert 0.6; false claim 0.3. A handback with no outcome after a 7-day window scores as accepted. Optional judge: rates each claim against the outcome notes for overclaiming. |
| **Thresholds** | A pattern becomes a lesson at 2 or more occurrences and a rate of 25% or more in the week. |
| **Where results live** | `evals/reports/<YYYY-Www>.md` in the memory repo: a table per agent and model (handbacks, mean score, bug rate, rework rate, unverified-claim rate) with trends. Lessons go to `topics/agent-lessons.md`. |

**Failure to lesson flow.**

1. An agent hands back with a claim ("tests pass") and no test run recorded. The deterministic check fails.
2. A bug or rework outcome arrives later and lowers that handback's score.
3. `markscheme weekly --dir <memory clone> --write-lessons` runs weekly on the last complete ISO week (see [`examples/workflows/weekly-report.yml`](../examples/workflows/weekly-report.yml)). If the pattern crosses the threshold it emits a memory line, for example:

   `- [observed] claude-code (claude-sonnet-5-5) reported tests passing without running them in 3 of 8 handbacks in 2026-W49; ask for the test command and output before accepting. <!-- by:markscheme at:2026-12-07 -->`

4. The line is appended to `topics/agent-lessons.md` (existing lessons are not duplicated). Agents read that file at the start of a task, so the lesson changes the next run. The memory server is [mcp-commonplace](https://github.com/boscofoulsham/mcp-commonplace).

## Loop (c): copy and claims

| | |
|---|---|
| **Dataset** | The text files to check, plus `sources.yml` (id, title, url, text; written by a human) and optional `copy.yml` settings and tone examples. |
| **Graders** | Deterministic: em dashes, American spellings with British suggestions, banned phrases and hype words, exclamation density, sentence length. Judged: claims against sources (verdict `supported`, `partially_supported`, `unsupported`, `contradicted` or `unclear`, with a source id and a verbatim quote), and optional tone. |
| **Threshold** | 100%. Unsupported, contradicted, unclear or unverifiable-quote claims all fail, so health-style claims fail closed. The verbatim quote is checked against the source text without a model. |
| **Where results live** | Pass or fail with file and line for each finding, in `.markscheme/results.json` and the job summary. |

**Failure to lesson flow.** A failed claim means one of three things. The copy overreaches, so rewrite it. The source is missing, so add a source entry you have actually read. Or the judge was wrong, so adjust the source excerpt to make the support explicit and never weaken the rule. Repeated style failures belong in `copy.yml` as banned phrases or in the house style notes so authors and agents see them before the check does. How to run it from a private app repo is in [private-repo-copy-check.md](private-repo-copy-check.md) (not applied yet).

## v2 loops: error analysis to calibration, and reliability

These two loops make loop (a) trustworthy. Neither needs an API key to try. The method is in [DESIGN.md](DESIGN.md), section 7.

### Error analysis to calibration

| | |
|---|---|
| **Dataset** | Outputs from a run (`results.json`), recorded traces, or an existing `labels.jsonl`. You label items pass or fail and write a note for each failure. |
| **Graders** | You, first. Then a judge, measured against your labels: TPR, TNR, accuracy, Cohen's kappa and an `unknown` count on a held-out test split. |
| **Threshold** | `judge.require_calibration` with minimum test TPR and TNR (for example 0.8 each). A rubric with no calibration, a stale one (the rubric text or the judge changed) or one below the minimums makes the judged check an error. |
| **Where results live** | `labels.jsonl` (`markscheme.label/v1`), `calibration.json` (`markscheme.calibration/v1`), and `regression-cases.yml` for review. |

**Failure to lesson flow.**

1. `markscheme review .markscheme/results.json` opens a local page. You mark each output pass or fail and note what went wrong. Labels save to `labels.jsonl`.
2. `markscheme taxonomy --labels labels.jsonl` groups the notes into failure modes by keyword, with counts and examples. Read the groups before you trust their names. With `--judge` you can also ask a model for suggested groups: see [axial-coding.md](axial-coding.md).
3. `markscheme export-cases --labels labels.jsonl` writes the failures as regression cases. You review the file and copy the ones you want into `markscheme.yml`, preferably as deterministic checks.
4. `markscheme calibrate --labels labels.jsonl --rubric rubric.md --judge <spec>` measures the judge on the same labels and writes `calibration.json`. Items you left unlabelled feed a corrected pass rate with a bootstrap interval.
5. CI then runs the rubric only when its calibration is fresh and good enough. The calibrated prompt, including its few-shot examples, is the one that CI sends.

A worked example on bundled synthetic data, with its caveats, is in [examples/calibration/README.md](../examples/calibration/README.md).

### Reliability

| | |
|---|---|
| **Dataset** | The same cases as loop (a), with `repeat: k` on the suite or on single cases. |
| **Graders** | The same checks, once per attempt. An attempt passes when every check that ran passed. |
| **Threshold** | `threshold` applies to the mean score over all attempts. `badge: pass_hat_k` makes the badge show pass^k. |
| **Where results live** | `results.json` (per-case and per-run reliability and usage), the HTML report, and the action outputs `pass-hat-k` and `comparison-verdict`. |

**Failure to lesson flow.** A case that passes some attempts and not others is the interesting one. pass@k tells you the agent can do it. pass^k tells you it cannot be relied on. Open the failing attempts in the report, label them in the review page, and promote the pattern into a stricter check or a fix. Then run `markscheme compare` against the last good run: it uses McNemar's test and a paired bootstrap, so a small noisy change does not fail the pull request, and a real regression does. Token, LLM call, tool call and latency numbers come from traces when there are any. Cost is an estimate from an example price table.
