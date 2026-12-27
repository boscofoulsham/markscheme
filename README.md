# markscheme

[![markscheme score](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/boscofoulsham/markscheme/badges/score.json)](https://github.com/boscofoulsham/markscheme/actions/workflows/self-eval.yml)
[![CI](https://github.com/boscofoulsham/markscheme/actions/workflows/ci.yml/badge.svg)](https://github.com/boscofoulsham/markscheme/actions/workflows/ci.yml)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)

**Agents say "done" when it isn't.** The markscheme done check takes what an agent claims and has a second agent prove or refute each claim by running things. It runs as a command, an MCP tool, or a stop hook that sends the agent back. It works on a signed-in Claude Code, Codex, Antigravity (Google) or Gemini CLI with no API key. So far only Claude has been run live. [Try it in 5 minutes](#the-done-check-agents-say-done-when-it-isnt).

**And evals that tell you whether to trust the score.** Most eval tools only score outputs. markscheme also calibrates its judges against human labels and measures reliability over repeated runs. It checks trajectories in real trace formats (OpenTelemetry GenAI, the Vercel AI SDK, OpenInference, OpenLLMetry and Claude Code). And it runs an error-analysis loop that turns failures into tests.

- **Who it is for:** founders, operators and engineers at AI-first startups who ship an agent and need to know if it still works, and whether the number saying so is any good.
- **What you get:** a CI score and badge, pass^k reliability, judges with measured error rates and trace checks. Also retrieval metrics, a comparison that fails a pull request on a real regression, and a self-contained HTML report. Version 2.1 adds synthetic test inputs, memory checks for stale facts and leaked personal data, model-assisted grouping of failures, and an optional GitHub Pages report.
- **What it costs to try:** nothing for the evals. Their quick start runs on your machine with no account and no API key. The done check spends some usage on a subscription you already have.

**Status:** v3.0.0, December 2026. The done check, the loop governor and automatic improvement are new in it. **Built by Bosco Foulsham.**

The score badge above comes from this repository grading itself: [`evals/self`](evals/self/markscheme.yml) runs the real CLI on the bundled examples and checks the output, on every push to the default branch.

One rule applies everywhere: **a check that did not run is reported as skipped and never counts as a pass.** Deterministic checks need no API key. The LLM judge needs an `ANTHROPIC_API_KEY` (or `OPENAI_API_KEY` for an OpenAI-compatible endpoint), or a signed-in `claude` CLI. Without a judge, judged checks are skipped and the badge says "(no judge)".

**Want to try the evals?** Follow the [Quick start](#quick-start-no-api-key-about-10-minutes). **Want the internals?** Start at [Architecture](#architecture) and [docs/DESIGN.md](docs/DESIGN.md) section 7.

**Contents:** [The done check](#the-done-check-agents-say-done-when-it-isnt) · [Loop governor](#the-loop-governor). **The evals:** [What it looks like](#what-it-looks-like) · [Can I trust this score?](#can-i-trust-this-score) · [About the example calibration numbers](#about-the-example-calibration-numbers) · [Quick start](#quick-start-no-api-key-about-10-minutes) · [Use it in your own repo](#use-it-in-your-own-repo) · [Config reference](#config-reference) · [Handbacks and copy checks](#handbacks-and-copy-checks-loops-b-and-c) · [CLI reference](#cli-reference). **Internals:** [Architecture](#architecture) · [Limits](#limits-and-what-is-not-done) · [Security notes](#security-notes)

## The done check: agents say done when it isn't

`markscheme verify` takes a handback: the task, and what the agent says is now true. A separate checker tries to prove or refute each claim in a copy of your repository. markscheme then runs the checker's proofs itself. A claim with no proof that reproduces is `unproven`, and a check that did not run is `skipped`, never a pass.

**A check may not push, publish, deploy or send.** On Linux every command of a check gets a network of its own, so nothing outside it answers: no other machine, no service on this one, and no Docker. It cannot stop your running programs either. On a Mac the system's sandbox closes other machines and Docker (written, not yet run on one). Some systems allow no such wall, most containers among them. There the result says so, and **a test suite that calls a real service will still call it.** See [what a check may do outside your repository](docs/done-check.md#what-a-check-may-do-outside-your-repository).

**You need:** Node.js 22.18 or newer, git, and one of Claude Code, Codex, Antigravity or Gemini CLI, signed in with a subscription. No API key.

**1. Get the code.**

```sh
git clone https://github.com/boscofoulsham/markscheme.git
cd markscheme
npm ci
```

**2. Check a small false "done" by hand.** The handback below makes one true claim and one false one.

```sh
demo=$(mktemp -d)
cat > "$demo/slug.mjs" <<'EOF'
export const slug = (title) => title.toLowerCase().replaceAll(" ", "-");
EOF
cat > "$demo/handback.json" <<'EOF'
{
  "task": "Write slug(title): lower case, hyphens for spaces, no punctuation",
  "claims": [
    "slug('Tea for Two') returns tea-for-two",
    "slug drops punctuation, so slug('Hello, world!') returns hello-world"
  ]
}
EOF
node src/cli.ts verify --handback "$demo/handback.json" --repo "$demo"
```

With Claude Code as the checker, one run printed this in 8 seconds. The reasons and command lines are left out here. Yours will differ in wording.

```text
markscheme verify: REFUTED
Refuted: the task is not done; 1 of 2 claim(s) shown to be false (1 verified, 0 unproven).

  verified  slug('Tea for Two') returns tea-for-two
  refuted   slug drops punctuation, so slug('Hello, world!') returns hello-world
            | "hello,-world!"
  not done  The task as stated
            | "hello,-world!"

checker: claude claude-haiku-5-5 (same-lab-fresh-session); 8 s, 45848 tokens in, 1496 out
run: run_f1487611-2a80-4135-8c43-e9e178912625
warning: checker skipped, codex: codex CLI is not installed
warning: checker skipped, gemini: gemini CLI is not installed
warning: checker skipped, antigravity: antigravity CLI is not installed
warning: the checker is not known to come from a different lab than the builder: it is a fresh session
```

It exits 1. Verified exits 0, and skipped exits 3.

**3. Make your app do it.** Run the line for your app. Without `--write` it only prints what it would add.

```sh
node src/cli.ts setup claude --write   # close Claude Code first, then restart it
node src/cli.ts setup codex --write    # then start codex, type /hooks and trust the Stop hook
node src/cli.ts setup antigravity --write   # personal Google plans; adds the MCP tool only
node src/cli.ts setup gemini --write   # Gemini CLI needs an enterprise licence now
```

This adds an MCP tool (`verify_done`) and, except on Antigravity, a stop hook. The hook checks the agent's last message, unless no file has changed, the message claims nothing, and you only said thanks or asked a plain question. It sends the agent back when a claim is refuted or the task is found not done. A claim that is only unproven is shown to you, and the agent is not sent back for it. It stops after 3 send-backs, says NOT DONE and leaves it to you. An agent that says plainly what is not done, or stops to ask you something, is let through. Codex skips an untrusted hook without saying so.

| App | Run live? |
|---|---|
| Claude Code | Yes: `verify` and the stop hook, with Claude as the checker |
| Codex | **NOT RUN LIVE.** Tested against the real CLI signed out, and with stand-ins |
| Antigravity | **NOT RUN LIVE.** Tested against the real CLI signed out, and with stand-ins |
| Gemini CLI | **NOT RUN LIVE.** Tested against the real CLI signed out, and with stand-ins |

To go live, install the CLI, sign in, and run the same command: the [steps are here](docs/done-check.md#going-live-with-codex-antigravity-or-gemini).

**How well it does.** Cases that nobody tuned against, run once on 27 December 2026, with Claude Haiku 5.5 as the checker:

| | False or half-true "done" caught | True "done" wrongly blocked |
|---|---|---|
| Done check, 48 handbacks | 27 of 27 (95% interval 88% to 100%) | 0 of 21 (0% to 15%) |
| Stop hook, 20 messages | 8 of 8 (68% to 100%) | 0 of 12 (0% to 24%) |

With no check, none of the false ones is caught. The projects are small and invented, and Claude models wrote both the cases and the answers. So expect worse on your own work. The limits, and what happened in real sessions, are [here](docs/done-check.md#benchmark-on-seeded-lies).

Everything else is in [docs/done-check.md](docs/done-check.md): how it decides, settings, the hook, the MCP tools, troubleshooting and the JSON.

## Part of a set

Each works alone. Together they are one setup for running agents:

- [mcp-commonplace](https://github.com/boscofoulsham/mcp-commonplace): the memory, and the live list of jobs.
- **markscheme**: this repo, checks whether "done" is true.
- [longrun](https://github.com/boscofoulsham/longrun): long jobs that survive being cut off. It can't sign in to mcp-commonplace yet, so for now it keeps its jobs in local files.

## The loop governor

A review loop that keeps finding the same kind of failure will not be fixed by one more round. `markscheme loop` records each round and answers `continue`, `diagnose`, `redesign` or `stop`. It refuses further rounds until a diagnosis is written down. It asks no model. The stop hook uses it too.

```sh
printf '{"failures":[{"text":"Export drops rows with commas","kind":"csv-quoting"}]}' | node src/cli.ts loop record --loop demo --round -
printf '{"failures":[{"text":"Quote marks break the file","kind":"csv-quoting"}]}' | node src/cli.ts loop record --loop demo --round -
node src/cli.ts loop reset --loop demo
```

The second round answers `diagnose` and exits 1. See [docs/loop-governor.md](docs/loop-governor.md).

## Evals written for you, automatic improvement and comparisons

These run on your signed-in apps too. An app that is not signed in is `skipped`, never scored.

```sh
node src/cli.ts write-evals --target path/to/skill --out evals     # writes cases, with a held-out set
node src/cli.ts improve --target path/to/skill/SKILL.md --suite evals
node src/cli.ts bench --suite examples/bench/markscheme.yml --arms examples/bench/arms.yml --out .markscheme/bench
node src/cli.ts choose --bench .markscheme/bench/bench.json --kind extract
```

- **`write-evals`** studies a repo, a skill or a goal and writes realistic cases. It sorts them into weaknesses your instructions fail now and guards they pass, and sets aside, with the reason, those that say nothing.
- **`improve`** turns real failures into a proposed change. It tests the target as it is used, repo and all. It keeps the change only when the checks and a blind judge both prefer it on held-out cases, and never when a refusal got worse or was not fully judged. It never edits your file in that run: after reading the report, `improve --apply <report folder>` does.
- **`bench`** compares apps, models, effort levels and a skill against no skill, on quality, time and tokens. **`choose`** names one for a kind of job and says how sure it is.

Your usage pays for these: a full `bench` of the example is 36 agent runs per setup. See [docs/improve.md](docs/improve.md) and [docs/bench.md](docs/bench.md).

## What it looks like

All output below is real, copied from runs on the bundled example data (the last "results written to" line is left out to save space).

**A flaky agent looks fine on average.** The example agent is a fake support assistant that gets some cases wrong some of the time, in a reproducible way. Each case runs 10 times. It also writes a made-up trace per attempt, so the token and cost line shows how usage is reported, not what a real model spent.

```text
$ node src/cli.ts run --config examples/flaky-agent/markscheme.yml --out .markscheme/flaky
markscheme: flaky-tickly-assistant: 81% (threshold 70%) PASSED
  deterministic 81%, judged n/a; 57 pass, 13 fail, 0 error, 0 skipped
  reliability: 10 attempts per case over 5 cases; pass@10 100%, pass^10 20%; pass rate 80% (95% interval 67% to 92%, resampling cases; rough: fewer than 10 cases)
  usage: 21786 tokens (50 LLM calls, 0 tool calls); estimated cost $0.0270
```

The average says 81%. Only one case in five passes every time (pass^10 is 20%). Every case passes at least once in ten tries (pass@10 is 100%), which is why a single lucky run misleads.

**Calibrating a judge.** This measures a judge against labelled items and then uses its error rates to correct the pass rate on items nobody labelled. It runs on [bundled synthetic example data](#about-the-example-calibration-numbers), not on a real product. First the judge with the product facts in its rubric:

```text
$ node src/cli.ts calibrate --labels examples/calibration/labels.jsonl --rubric examples/calibration/rubric.md --verdicts examples/calibration/verdicts.jsonl --out .markscheme/calibration.json
Rubric rubric (sha256 19856969443d), judge claude-haiku-5-5 (agent session, isolated batches) (recorded in examples/calibration/verdicts.jsonl)
Labels: 100 labelled, 60 unlabelled. Split (seed 1): train 20, dev 40, test 40.

split   n   TPR   TNR  accuracy  kappa  TP  FN  FP  TN  unknown
dev    40  1.00  1.00      1.00   1.00  22   0   0  18        0
test   40  1.00  1.00      1.00   1.00  22   0   0  18        0

Corrected pass rate on 60 unlabelled items: 0.55 (95% interval 0.42 to 0.67, 2000 bootstrap resamples); the judge passed 0.55 of them.

Warnings:
- TPR and TNR of 1.00 on 40 test items: check the labels and the verdicts were produced independently
```

(abridged: a note about ignored train verdicts, the few-shot line, the last three warnings and the "Wrote" line are left out.) The same judge with the facts taken out of the rubric:

```text
$ node src/cli.ts calibrate --labels examples/calibration/labels.jsonl --rubric examples/calibration/rubric-ungrounded.md --verdicts examples/calibration/verdicts-ungrounded.jsonl --out .markscheme/calibration-ungrounded.json
split   n   TPR   TNR  accuracy  kappa  TP  FN  FP  TN  unknown
dev    40  0.00  1.00      0.45   0.00   0  22   0  18       34
test   40  0.00  1.00      0.45   0.00   0  22   0  18       36

Corrected pass rate on 60 unlabelled items: not available (see warnings).

Warnings:
- test kappa is 0.00, below 0.40: agreement with the human labels is weak or no better than chance
- the judge answered unknown on 127 items (dev 34, test 36, unlabelled 57); unknown counts as a judge fail
```

(abridged: the header lines, the ignored-verdicts note and the last two warnings are left out.) A judge that cannot check the facts says `unknown` instead of guessing, and the report refuses to correct anything with it.

**Comparing two runs.** A candidate that broke ten cases the baseline passed:

```text
$ node src/cli.ts compare examples/compare/baseline.json examples/compare/candidate-bad.json --fail-on-regression significant
## markscheme comparison: baseline 92% vs candidate 82%

Baseline 92% (24 of 30 cases passed). Candidate 82% (14 of 30 cases passed).

**Verdict: regression.** The paired sign-flip test on case scores gave p = 0.002 (two-sided, 10 cases changed score), below alpha 0.05, with mean score difference -0.100.

Cases: 10 regressed, 0 fixed, 0 worsened, 0 improved, 20 unchanged, 0 unscored, 0 added, 0 removed.
(abridged: the per-case table and the test details are left out)

markscheme: failing because of --fail-on-regression significant: significant regression, the paired sign-flip test on case scores gave p = 0.002 (two-sided, 10 cases changed score), below alpha 0.05, with mean score difference -0.100
```

The last line goes to stderr, and the exit code is 1, so a pull request fails. A candidate with small, noisy changes gets "no significant change" instead, and passes: try it with `examples/compare/candidate.json` in place of `candidate-bad.json`. It still lists the cases that got worse (7 regressed, and the score falls from 92% to 87%), but p = 0.1826, so the change could be noise and the exit code is 0.

## Can I trust this score?

Five ideas, each one small and testable. The practice comes from Hamel Husain and Shreya Shankar's [evals work](https://hamel.dev/blog/posts/evals-faq/): look at your data first, and check your judge against human labels. It also draws on Anthropic's [Demystifying evals for AI agents](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents): grade the outcome before the path, and measure reliability with pass^k. Nothing here is copied from those sources. I built markscheme with Claude Code agents working to a written design and reviewed by separate agents; [docs/DESIGN.md](docs/DESIGN.md) section 7.10 lists who built what, for v2 and v2.1.

**1. Judges you can trust.** An LLM judge is a measuring instrument, so measure it. `markscheme calibrate` compares a judge with human pass/fail labels on a held-out test split (train 20%, dev 40%, test 40%, seeded and stratified by label). It reports TPR (how often the judge passes what a human passed), TNR (how often it fails what a human failed), accuracy, Cohen's kappa and the confusion matrix. The judge may answer `unknown`, which counts as a fail but is counted separately. With those two rates it corrects the pass rate on unlabelled items using the Rogan-Gladen estimator, as in [judgy](https://github.com/ai-evals-course/judgy), with a percentile bootstrap 95% interval.

In CI, `judge.require_calibration` refuses a judge that has not been measured. A judged check becomes an error when:

- the judge names no fixed model, so it moves to newer models: `claude-cli` with no model or with an alias (`sonnet`, `sonnet[1m]`), or a model ending in `-latest` or `:latest`. A `claude-cli` model must be a versioned id such as `claude-haiku-5-5`;
- the rubric has no calibration, or a stale one (the rubric text or the judge changed);
- the test TPR or TNR is below your minimum;
- the test split has fewer than 10 human passes or fewer than 10 human fails, even with no minimums set. A one-class split is refused, because there a judge that always gives the same answer would look perfect;
- the judge is no better than chance (TPR plus TNR not above 1);
- the calibration was made from recorded verdicts or with a `mock` judge, and the suite does not set `allow_recorded: true`, because anyone can write a verdicts file or a mock fixture that copies the labels;
- the file's rates or totals do not agree with its own counts.

Otherwise the gate reads calibration files as given, including the source a file states, so a file edited to say `live` passes that check. A `mock` judge is known by its id as well, so that edit does not help it. Review calibration files like the suite file. Details are in [docs/judges.md](docs/judges.md).

**2. Reliability, not one lucky run.** `repeat: k` runs every case k times. The report gives pass@k and pass^k. pass@k is the chance that at least one of k tries passes. pass^k is the chance that all k tries pass. The definitions come from [Chen and colleagues (2021)](https://arxiv.org/abs/2107.03374) and [Yao and colleagues (2024)](https://arxiv.org/abs/2406.12045). pass@k tells you what is possible. pass^k tells you what you can rely on. In this repository pass^k uses k equal to the number of attempts run. When every case ran the same number of times, it is the share of cases that passed every attempt. Pass rates come with 95% intervals. The run-level interval resamples whole cases, because attempts of one case are alike, so treating them as independent would make it too narrow. Each attempt also records tokens, LLM calls, tool calls and latency. Cost is an estimate from an editable price table, never a quote.

**3. Trajectory checks on traces.** Point a case at an OpenTelemetry trace or a Claude Code transcript. OTel GenAI spans (pinned to OTel GenAI semantic conventions v0.1.0), Vercel AI SDK, OpenInference and OpenLLMetry spans are read. Then assert on what the agent did: `tool-called`, `tool-not-called`, `tool-order`, `tool-args`, `step-budget`, `token-budget`, `cost-budget`, `latency-budget`, `no-loop` and `no-error-unhandled`. Outcome checks stay primary. Path checks are secondary, because a valid but unexpected path should not fail a good result. Use them for hard rules (never call `cancel_*`) and budgets. If some trace lines cannot be read (too large, not JSON, a bad token count), a check that needs something to be absent or within a limit reports an error, not a pass. Only a result the missing lines could not change still counts, with a warning: a required call that is there, or a banned call or broken budget that was seen. The bundled example traces are hand-written in these formats. The tests also read spans exported from real OpenInference and OpenLLMetry instrumentations (`tests/fixtures/traces`). Only the two OpenAI Agents SDK runs among them (`openinference-openai-agents-run*.jsonl`) hold LLM spans. The other five files hold tool spans only. The `ai-sdk-otel*.jsonl` files are real `@ai-sdk/otel` exports of AI SDK 7 runs against mock models: tool loops, failing tools, streaming, `decide`, sub-agents in tools and agents run side by side. No trace from a real agent run against a live model is checked in yet.

**4. An error-analysis loop.** `markscheme review` opens a local page where you mark outputs pass or fail and write a note for each failure. That writes `labels.jsonl`. Then `markscheme taxonomy` groups the notes into failure modes. `markscheme export-cases` turns the failures into regression cases. It writes them to a review file, never straight into your suite. Each exported case gets its own `llm-rubric` built from that failure's critique. Under `require_calibration` such a case stays an error until you act. Replace it with a deterministic check, or merge similar failures into one shared rubric file and calibrate that. `markscheme calibrate` reads the same labels, so your judge is measured on the failures you actually found.

**5. Comparison that knows about noise.** `markscheme compare` diffs two runs per case. The verdict comes from one test: a paired sign-flip permutation test on the case scores (exact up to 16 changed cases). On pass or fail scores it gives the same p-value as exact McNemar, which is shown alongside for information. A bootstrap interval shows the size of the change. Fewer than 5 changed cases are never called significant.

- **Gates.** With `--fail-on-regression significant` the job fails when the candidate is worse at p below `--alpha`, which defaults to 0.05. `any` fails on any case in both runs that went from pass to fail. It also fails on one that kept its pass or fail with a lower score, such as a lower retrieval score or a lower pass rate over repeated attempts. And it fails when the overall score over the cases scored in both runs dropped, for example because a check's weight went up. Cases that only the candidate has do not count under either policy, so adding cases that pass cannot hide a drop. Under both, a baseline case that is missing from the candidate also fails the job, so deleting the cases that regressed does not pass the gate. So does a case that the baseline scored and the candidate did not, for example because its checks now have weight 0 or it has none. That takes it out of the test just as deleting it would. If you removed cases, or took them out of the score, on purpose, add `--allow-missing` (action input `allow-missing`): they are then only listed in a warning.
- **Skipped judged checks.** A judged check that did not run is never compared with one that did. When one run skipped judged checks in a case (no judge key, say) and the other run judged that case, the case is compared in both runs on its deterministic checks only. Checks are not matched one by one, so this applies to partly skipped cases too. A skipped rubric therefore cannot hide a regression, or turn a failed rubric into a fix. The overall score that `any` checks leaves out their judged checks too. These cases are listed under the verdict, in the table of cases and on stderr.
- **Skipped judged checks under a gate.** Under `significant` or `any`, judged checks that the candidate skipped where the baseline judged them fail the job, because a judged regression in those cases would not show. If you accept that, add `--allow-skipped` (action input `allow-skipped`): those cases are then compared on their deterministic checks only. Judged checks that the baseline skipped and the candidate judged never fail the job; they are only listed.
- **Unscored cases.** A case with no score to compare in a run is unscored: it is listed and left out of every test, not counted as a failure. That happens when it has no checks, when every check in it was skipped, or when every check in it that ran has weight 0. It also happens when it has only judged checks and one run skipped some that the other judged. The table and the warnings say which. A case that the baseline scored and the candidate did not fails the job under a gate, as above. One that only the baseline left unscored never does.
- **Stored figures are not trusted.** `compare` does not use the figures a results file stores. It recomputes from the checks the overall score, the count of skipped judged checks, each attempt's pass or fail and pass^k (for a run that stores it). The verdict, the report and both gates read only those. Each stored figure that differs is named in a warning.
- **Files it refuses.** A file is refused (exit 2) if a check weight is below 0 or above 1,000,000, or if a check's score does not fit its status. It is also refused if a check is skipped but is not of a judged kind (`llm-rubric`, or `tone` and `claim` from `markscheme copy`), or if a check of a repeated case does not say which attempt it belongs to. The scores that fit are the runner's: a pass scores 1 and a fail 0, except a retrieval check, which scores the mean of its metrics (below 1 for a fail). An error scores 0, and a skipped check has no score (or 0).
- **What it still trusts.** Unlike `rejudge`, which checks a results file against the suite file, `compare` has no suite file. Apart from the refusals above, it trusts the check statuses, kinds and weights in both files, which you supply. So a results file from an agent you do not trust can still claim passes it did not earn.
- **Reliability.** When both runs used `repeat`, the comparison also shows pass^k for each run, for information, so a reliability drop shows even when no case changed from pass to fail. A case that ran several times counts as passed when at least half its attempts passed.
- **One run with `repeat`, one without.** A case that ran several times in both runs is scored by its attempt pass rate. A case that ran several times in one run only is scored by check score in both runs, over the checks of all its attempts in the run that repeated. A pass rate has nothing to be compared with in a run that tried each case once. So moving from the v1 template (no `repeat`) to the v2 template (`repeat: "3"`) with an agent that gives the same results is no change, and swapping the two files gives the mirror verdict.

Two more things sit alongside. **Retrieval checks** score ranked ids with recall at k, MRR and nDCG at k, against a contract shared with [mcp-commonplace](https://github.com/boscofoulsham/mcp-commonplace) (see [Retrieval checks](#retrieval-checks)). **The HTML report** (`.markscheme/report.html`, written by every run) is one file with no external assets. It shows scores, cases, reliability, retrieval, usage and calibration status, with a methodology and limitations section.

## About the example calibration numbers

Read this before you quote any number from the calibration example.

- **The data is synthetic.** It is 160 answers from the fictional Tickly support assistant. Labels are known by construction: a seeded generator wrote a correct answer for each question, then injected a defect into about 45% of them. No human labelled anything.
- **No API key was available when I built this.** So the judge verdicts were not made through the API. They were recorded by Claude Haiku 5.5 running as a blind judge inside agent sessions. The judge saw the rubric and the items, never the labels.
- **Isolated batches.** The verdicts were recorded in isolated batches, one agent session per batch, with one item per question template in each. A first attempt judged all items in one context. The judge could compare near-duplicate items, and it scored perfectly even without the facts. That run measured nothing useful, so it was thrown away.
- **With the facts in the rubric**, the judge agreed with every label: TPR and TNR 1.00 on 40 test items. The report itself warns that a perfect score needs independent checking, and it is right to.
- **Without the facts**, the judge answered `unknown` on most items: test TPR 0.00 and kappa 0.00. The CI gate refuses it as no better than chance: `node scripts/gate-check.ts examples/calibration/calibration-ungrounded.json examples/calibration/rubric-ungrounded.md` asks the gate and prints the refusal. It exits 1 when the gate refuses and 0 when it accepts.
- **With half the facts**, the judge failed many correct answers it could not check: test TPR 0.50, TNR 1.00. On the 60 unlabelled items it passed 0.32. The hidden true pass rate of that pool, from [`truth-unlabelled.json`](examples/calibration/truth-unlabelled.json), is 0.55. Rogan-Gladen uses the measured error rates to correct 0.32 to 0.63, with a 95% interval of 0.37 to 1.00 that contains the truth. The interval is wide because the test split holds only 40 items.
- With the facts, the correction changes nothing (a perfect judge needs none), so 0.55 there is not evidence that it works. The half-facts run is the one that tests it.

What this shows: the workflow runs end to end, the numbers are computed correctly, a judge that cannot check the facts is caught, and a biased judge's pass rate is corrected towards the truth. What it does not show: how well any API judge does on real data. (A later [live run](examples/calibration/live/README.md) used a signed-in Claude CLI on the same synthetic data.) Synthetic defects are easier than real ones, and 40 test items give wide intervals. How the verdicts were recorded, including the prompt and the batch list, is in [`examples/calibration/recording`](examples/calibration/recording). To measure your own judge, run one of these on your own labels:

```sh
export ANTHROPIC_API_KEY=YOUR-API-KEY
node src/cli.ts calibrate --labels labels.jsonl --rubric rubric.md --judge anthropic:claude-haiku-5-5
# or, with a signed-in Claude Code CLI and no API key (slower, one process per item):
node src/cli.ts calibrate --labels labels.jsonl --rubric rubric.md --judge claude-cli:claude-haiku-5-5
```

The full recipe, with the files and regeneration commands, is in [examples/calibration/README.md](examples/calibration/README.md).

## Quick start (no API key, about 10 minutes)

This runs the bundled examples on your own machine. No accounts and no API key are needed.

**You need:** [Node.js](https://nodejs.org/) 22.18 or newer, [git](https://git-scm.com/downloads), and a terminal.

### 1. Check your Node version

```sh
node -v
```

It must print `v22.18.0` or higher. If it does not, install the current LTS from [nodejs.org](https://nodejs.org/en/download).

### 2. Get the code

```sh
git clone https://github.com/boscofoulsham/markscheme.git
cd markscheme
npm ci
```

`npm ci` installs the two runtime dependencies (`yaml` and `zod`) and the development tools. There is no build step. Run every command below from this folder. To check the install, run `node src/cli.ts --version`: it prints the version number.

### 3. Score an example agent

```sh
node src/cli.ts run --config examples/agent-suite/markscheme.yml
```

You should see this:

```text
markscheme: tickly-assistant: 100% (no judge) (threshold 80%) PASSED
  deterministic 100%, judged n/a; 21 pass, 0 fail, 0 error, 1 skipped
  results written to .markscheme
```

"(no judge)" is expected. One check needs an LLM judge, so it is skipped and never counted as a pass. For the table of every check, open `.markscheme/summary.md`. For the full report, open `.markscheme/report.html` in a browser. If your shell has variables that look like secrets, an extra line on stderr names the ones kept from the agent (never their values). That is expected, and in CI or a cloud shell it can list many names, settings among them.

### 4. See a skipped judge fail on purpose

```sh
node src/cli.ts run --config examples/agent-suite/markscheme.yml --judge anthropic:claude-haiku-5-5 --require-judge --out .markscheme/require-judge
```

With no API key this prints `FAILED` and exits with code 1. It writes to its own folder, so step 3's files stay as they were. Stderr also says why: `judge anthropic:claude-haiku-5-5 is not available (ANTHROPIC_API_KEY is not set)`. Stdout shows:

```text
markscheme: tickly-assistant: 100% (no judge) (threshold 80%) FAILED
  deterministic 100%, judged n/a; 21 pass, 0 fail, 0 error, 1 skipped
  - judge required but 1 judged check was skipped (judge anthropic:claude-haiku-5-5 unavailable)
  results written to .markscheme/require-judge
```

That is the point: a check that did not run is never a pass.

To judge later instead, in a separate step that holds the key and runs no agent code, defer the judge and then rejudge the stored outputs:

```sh
node src/cli.ts run --config examples/agent-suite/markscheme.yml --defer-judge --out .markscheme/deferred
node src/cli.ts rejudge --results .markscheme/deferred/results.json --config examples/agent-suite/markscheme.yml --out .markscheme/rejudged
```

The first exits 0 and prints:

```text
markscheme: tickly-assistant: 100% (no judge) (threshold 80%) DEFERRED (not judged yet)
  deterministic 100%, judged n/a; 21 pass, 0 fail, 0 error, 1 skipped
  - judging deferred: 1 judged check is not judged yet, so markscheme rejudge decides the verdict
  results written to .markscheme/deferred
  judging deferred: exit code 0 means the run finished. Run markscheme rejudge on these results, in a job that runs no agent code, to judge them and apply the threshold.
```

The second needs the suite file the results came from, so pass `--config`. With no key it skips the judged check, as in step 3:

```text
markscheme: skipped 1 rubric check: no judge
markscheme: checked 21 other checks again on the stored outputs
markscheme: tickly-assistant: 100% (no judge) (threshold 80%) PASSED
  deterministic 100%, judged n/a; 21 pass, 0 fail, 0 error, 1 skipped
  results written to .markscheme/rejudged
```

This is how the CI template keeps the key out of the job that runs the agent.

### 5. Run a flaky agent ten times

```sh
node src/cli.ts run --config examples/flaky-agent/markscheme.yml --out .markscheme/flaky
```

You should see:

```text
markscheme: flaky-tickly-assistant: 81% (threshold 70%) PASSED
  deterministic 81%, judged n/a; 57 pass, 13 fail, 0 error, 0 skipped
  reliability: 10 attempts per case over 5 cases; pass@10 100%, pass^10 20%; pass rate 80% (95% interval 67% to 92%, resampling cases; rough: fewer than 10 cases)
  usage: 21786 tokens (50 LLM calls, 0 tool calls); estimated cost $0.0270
  results written to .markscheme/flaky
```

That is 81% on average and pass^10 of 20%. As in step 3, stderr may also name the variables hidden from the agent. Open `.markscheme/flaky/report.html` in a browser for the full report with per-case reliability. The numbers are the same on every machine, because the fake agent is reproducible.

### 6. Calibrate a judge on the bundled data

```sh
node src/cli.ts calibrate --labels examples/calibration/labels.jsonl --rubric examples/calibration/rubric.md --verdicts examples/calibration/verdicts.jsonl --out .markscheme/calibration.json
```

This prints the table shown above, plus a few more lines: which items became few-shot examples, and all four warnings (the example above shows some of them). A note on stderr lists the verdicts it ignored. It writes `.markscheme/calibration.json`. Read [About the example calibration numbers](#about-the-example-calibration-numbers) before you quote it.

### 7. Compare two runs, and check a trace

```sh
node src/cli.ts compare examples/compare/baseline.json examples/compare/candidate-bad.json --fail-on-regression significant
```

```sh
node src/cli.ts run --config examples/traces/markscheme.yml --out .markscheme/traces-demo
```

Run them one at a time. The first prints the regression report and exits with code 1, as intended. On your own small suites expect "no significant change" more often: fewer than 5 changed cases are never called significant. The second runs trajectory checks on hand-written traces of a fictional booking agent. It should pass:

```text
markscheme: table-booker-trajectories: 100% (threshold 100%) PASSED
  deterministic 100%, judged n/a; 25 pass, 0 fail, 0 error, 0 skipped
  results written to .markscheme/traces-demo
```

To see trajectory checks fail, run the same agent's looping traces. This scores 8% and exits with code 1, as intended:

```sh
node src/cli.ts run --config examples/traces/bad.yml --out .markscheme/traces-bad
```

```text
markscheme: table-booker-looping: 8% (threshold 80%) FAILED
  deterministic 8%, judged n/a; 1 pass, 11 fail, 0 error, 0 skipped
  - score 8% is below the threshold of 80%
  results written to .markscheme/traces-bad
```

### 8. Score agent hand-offs (the weekly report)

This copies a small fixture memory repo, then reports on one week of fake hand-offs (the commands are for macOS, Linux or WSL):

```sh
rm -rf .markscheme/memory-demo && mkdir -p .markscheme && cp -r tests/fixtures/handbacks/memory-clone .markscheme/memory-demo
node src/cli.ts weekly --dir .markscheme/memory-demo --week 2026-W49 --write-lessons
```

The report is printed and saved to `.markscheme/memory-demo/evals/reports/2026-W49.md`. The lesson it found is saved to `.markscheme/memory-demo/topics/agent-lessons.md` (the file line also ends with a `<!-- by:markscheme at:<date> -->` comment, left out here):

```text
- [observed] claude-code (claude-sonnet-5-5) reported tests passing without running them in 3 of 8 handbacks in 2026-W49; ask for the test command and output before accepting.
```

The "Scored" and "Pending" counts in the table depend on the date you run it. A handback with no outcome after 7 days counts as accepted, so the older the fixture looks, the more handbacks are scored. The lesson does not change. The fixture also includes one deliberately broken line, so the report lists an invalid record.

### 9. Optional: switch the judge on

Get an API key from the [Anthropic Console](https://console.anthropic.com/), then, in the same terminal:

```sh
export ANTHROPIC_API_KEY=YOUR-API-KEY
node src/cli.ts run --config examples/agent-suite/markscheme.yml --judge anthropic:claude-haiku-5-5 --out .markscheme/judged
```

The key is read from the environment only. It is never written to results.

### Next steps

- Put it in CI for your own agent repo: see [Use it in your own repo](#use-it-in-your-own-repo).
- Label your own agent's failures: `node src/cli.ts review .markscheme/results.json` (this needs step 3's results; add `--no-open` on a machine with no browser). Each item shows only the checks that failed, so a passing case shows none. It starts a local page and keeps running: open the address it prints, and press Ctrl+C when you are done (a second `review` needs the first stopped, or another `--port`). Your labels are saved to `labels.jsonl` in the current folder (or the file `--labels` names), which is created when you save the first one. To look through traces instead, give it a folder of trace files: `node src/cli.ts review examples/traces/otel --no-open`. To try `taxonomy` or `export-cases` without labelling anything, give them the bundled `--labels examples/review/labels.jsonl`. `export-cases` will not overwrite its output file unless you add `--force`. Then see the [CLI reference](#cli-reference).
- Check your writing for em dashes, American spellings and unsupported claims: see [Handbacks and copy checks](#handbacks-and-copy-checks-loops-b-and-c). Claim checks need a `sources.yml` you write and a judge, and fail without a sources file. To try the style checks alone, run `node src/cli.ts copy README.md --config docs/copy.yml --out .markscheme/copy`, which switches claims off, as this repository's own CI does. For a worked example with a sources file, run `node src/cli.ts copy examples/copy/copy.md --sources examples/copy/sources.yml --config examples/copy/copy.yml --out .markscheme/copy-example`. With no key its 3 judged checks are skipped.
- Run it on real agent hand-offs: see [docs/loops.md](docs/loops.md).
- Write test inputs for combinations you have not covered: `node src/cli.ts synth --dimensions examples/synth/dimensions.yml --judge mock:examples/synth/fixture.json --out .markscheme/synth-review.yml` (no key needed with the mock). It writes candidates for you to review, never into your suite: `--force` will not replace a suite or a file of cases. To run it again, add `--force` or pick another `--out`. See [docs/synth.md](docs/synth.md).
- Test a memory system for stale facts and leaked personal data: see [docs/memory-pack.md](docs/memory-pack.md).

In the commands in this README, `markscheme` means `node src/cli.ts` run from your clone. Run `npm link` in the clone if you want a `markscheme` command. Installing it into another project's `node_modules` does not work, because Node does not strip TypeScript types inside `node_modules`.

### If something goes wrong

| What you see | Why | Fix |
|---|---|---|
| `node: command not found` | Node is not installed | Install Node 22.18 or newer from [nodejs.org](https://nodejs.org/en/download), then open a new terminal |
| An error about `.ts` files or unexpected syntax | Node is older than 22.18 | Run `node -v`, then upgrade Node |
| `npm error code EUSAGE`, or `npm error ... package.json` or `ENOENT` | You are not in the clone | Run `cd markscheme`, then try again |
| `Cannot find package 'yaml'` | `npm ci` has not run | Run `npm ci` inside the clone |
| `Invalid markscheme config ... file not found` (exit 2) | Wrong folder or path | Run from the clone, with `--config examples/agent-suite/markscheme.yml` |
| `(no judge)` and `1 skipped` | No API key, so the judged check was skipped | Expected. See step 9 to switch the judge on |
| `markscheme: judge claude-cli:default skipped judged checks: ...` on stderr | The judge started but could not answer, for example because the `claude` CLI is not signed in | Run `claude` once and sign in, or use another judge (step 9) |
| `FAILED` with `judge required but 1 judged check was skipped` | You used `--require-judge` without a working key | Set `ANTHROPIC_API_KEY` (step 9), or drop `--require-judge` |
| `first error: ... HTTP 401` or `invalid x-api-key` | The API key is wrong or a placeholder. The judged check is an error, and the run can still pass on the other checks | Set a real key, and add `--require-judge` so a judge that does not answer fails the run |
| `Cannot find module '.../src/cli.ts'` | You are not in the clone | Run `cd markscheme`, then try again |
| `markscheme: hidden from the agent because they look like secrets ...` on stderr | Your shell has variables whose names or values look like secrets. The line names them, never their values | Expected. To pass one to the agent, list it in `run.env_passthrough` (see [Security notes](#security-notes)) |
| `markscheme: command not found` | There is no global command | Use `node src/cli.ts ...`, or run `npm link` in the clone |

## Use it in your own repo

1. Copy [`examples/workflows/agent-repo-v2.yml`](examples/workflows/agent-repo-v2.yml) to `.github/workflows/markscheme.yml` in your agent repo. (The v1 workflow, [`agent-repo.yml`](examples/workflows/agent-repo.yml), still works, but use it only for an agent you trust: it runs the agent in the same job as the judge key and, on main, write access.) It has three jobs. The `eval` job runs the agent with a read-only token and no judge key, using `defer-judge`, and uploads the results. The `judge` job holds the key and runs no agent code: it judges the stored outputs and applies the gates. The `publish` job runs only on pushes to main and is the only one that can write. It pushes `score.json` and `results.json` to the `badges` branch.
2. Write a `markscheme.yml` at the repo root. Start from [`examples/agent-suite/markscheme.yml`](examples/agent-suite/markscheme.yml): point `run.command` at your agent (it receives the case input on stdin and in `MARKSCHEME_INPUT`) and add 10 to 30 cases.
3. Optional: add an `ANTHROPIC_API_KEY` repository secret (on GitHub: your repository, **Settings**, **Secrets and variables**, **Actions**, **New repository secret**) to switch on `llm-rubric` checks. Without it they are skipped and the badge reads "(no judge)".
4. Add the badge to your README, replacing the owner and repository:

   ```markdown
   [![markscheme](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/OWNER/REPO/badges/score.json)](https://github.com/OWNER/REPO/actions)
   ```

The badge needs a public repository, because Shields reads the JSON from `raw.githubusercontent.com`. It only appears after the first push to your default branch has run the workflow.

The v2 workflow runs each case 3 times, on pull requests and on the default branch. It compares the result with the last run on the default branch, read from the `badges` branch (which now also holds `results.json`). It fails the job on a significant regression, and when the pull request's judge skipped checks that the baseline judged. The first run has no baseline, so the comparison is skipped with a warning.

### Action inputs and outputs

| Input | Default | Meaning |
|---|---|---|
| `config` | `markscheme.yml` | Suite file, relative to `working-directory` |
| `working-directory` | `.` | Where to run |
| `judge` | none | Judge spec, e.g. `anthropic:claude-haiku-5-5`. Key comes from `ANTHROPIC_API_KEY` |
| `require-judge` | `false` | Fail if any judged check was skipped (use on the default branch) |
| `publish-badge` | `false` | Force-push `score.json` to the badge branch (push to default branch only) |
| `publish-report` | `false` | Wherever the badge is published (mode `publish`, or `publish-badge: "true"` in mode `run` or `rejudge`), and only on a push to the default branch, also publish the HTML report to the badge branch as `index.html` for GitHub Pages (see [docs/pages.md](docs/pages.md)). The report is rendered again from `.markscheme/results.json`. It holds every case input and output, and on a public repository it is public |
| `publish-results` | `false` | Also push `results.json` (every case input and output) to the badge branch. `compare-to: badge-branch` needs it. Anyone who can read the repository can read it |
| `badge-branch` | `badges` | Orphan branch for the badge |
| `node-version` | `22` | Must be 22.18 or newer: the CLI is TypeScript run with native type stripping |
| `artifact-name` | `markscheme-results` | Change it if you call the action more than once per run |
| `github-token` | job token | Pushes the badge branch, and reads it when `compare-to` is `badge-branch` |
| `repeat` | none | Run every case this many times to measure reliability. Empty uses the suite file. In mode `rejudge` it is passed to `markscheme rejudge`, which refuses results from a run with a different `repeat` |
| `compare-to` | none | Baseline to compare with: a path to a `results.json`, or `badge-branch`. With `badge-branch`, the default branch must set `publish-results: "true"`. A missing baseline, or a badge branch that does not exist yet, is a warning and skips the comparison. So is an invalid `badge-branch` name or a badge branch that cannot be read, except under `fail-on-regression` `significant` or `any`, where they fail the step. For an agent you do not trust, set it only in mode `rejudge` |
| `fail-on-regression` | `none` | With `compare-to`: `none`, `significant` or `any` |
| `allow-missing` | `false` | With `compare-to` and `fail-on-regression` `significant` or `any`: set to `"true"` so baseline cases missing from this run do not fail the comparison. Nor do cases the baseline scored and this run did not. Use it when you removed cases, or took them out of the score, on purpose. They are still listed as a warning |
| `allow-skipped` | `false` | With `compare-to` and `fail-on-regression` `significant` or `any`: set to `"true"` so judged checks this run skipped, in cases the baseline judged, do not fail the comparison. Those cases are then compared on their deterministic checks only, so a judged regression in them would not show. They are still listed |
| `mode` | `run` | `run` runs the suite. `rejudge` judges the `results.json` of an earlier run and runs no agent code. It checks every other check again on the stored outputs and trace files. `publish` pushes the files to the badge branch and does nothing else |
| `defer-judge` | `false` | In mode `run`, build no judge, so the job that runs the agent needs no key. Judge later with mode `rejudge`. Set `compare-to` on the rejudge step, not this one |

| Output | Meaning |
|---|---|
| `score` | Overall score from 0 to 1 over the checks that ran (empty if nothing ran) |
| `passed` | `true` if the run met its threshold and any judge requirement |
| `judge-skipped` | Number of judged checks that were skipped |
| `pass-hat-k` | pass^k, 0 to 1, set only when it covers every case: every case ran more than once and has a scored attempt. It is the share of cases that passed on every attempt when every case has the same number of scored attempts. Otherwise it is the mean pass^k estimate at the smallest of those counts. Empty unless the run used `repeat`. Also empty, with a warning that says why, when a case ran once or has no scored attempt, because pass^k leaves that case out |
| `comparison-verdict` | `regression`, `improvement` or `no significant change`. Empty when `compare-to` is not set or no baseline was found |

The action uploads `results.json`, `score.json`, `summary.md`, `report.html` and the comparison files, when there is one, as an artefact, and writes the table to the job summary. In mode `run` the artefact also holds the trace files in `.markscheme/traces/`, which the judge job needs. Download the artefact to `.markscheme` under the same `working-directory`, as the template's judge job does, so that `rejudge` finds the trace files again. The job fails if the suite does not pass, or if the comparison fails under your `fail-on-regression` setting. In mode `rejudge`, exit code 2 means the results did not match the suite file or were refused, or a setting is wrong, and the error line says so.

CLI exit codes: 0 passed, 1 below threshold, a required judge was skipped, or a regression gate failed, 2 usage or configuration error.

## Config reference

Everything below goes in `markscheme.yml`. `run.command` runs in the folder that holds that file (or in `run.cwd`, relative to it), so paths in the command are relative to the suite. Trajectory, retrieval and calibration keys are explained in the sections after the example.

```yaml
version: 2                # optional label; 1 and 2 parse the same way
name: my-agent
threshold: 0.8            # overall score needed to pass, 0 to 1
repeat: 5                 # run every case 5 times (1 to 100); --repeat wins
badge: pass_hat_k         # badge shows pass^k instead of the overall score when every case repeats (default: overall)
judge:                    # a plain string such as anthropic:claude-haiku-5-5 still works
  spec: anthropic:claude-haiku-5-5
  calibration: calibration/          # a calibration.json, or a directory of them
  require_calibration: { min_tpr: 0.8, min_tnr: 0.8 }   # or true: needs a fresh calibration, no minimums; allow_recorded: true trusts a calibration made with --verdicts
require_judge: false      # true: a skipped judge fails the run
run:
  command: node agent.mjs # input on stdin and in MARKSCHEME_INPUT
  timeout_ms: 10000
  env: inherit            # or minimal: the agent gets only a short list of process basics (see Security notes)
  env_passthrough: [MY_SERVICE_TOKEN]   # optional: let a secret-looking variable through to the agent
cases_file: more-cases.jsonl   # optional, merged with cases below
cases:
  - id: greets
    input: hello
    repeat: 10                          # overrides the suite repeat for this case
    traces: traces/greets.jsonl         # trace files or directories, for trajectory checks
    vars: { tone: friendly }            # exposed as MARKSCHEME_VAR_TONE
    # output: "fixed text"              # use instead of a command, for snapshot suites
    assert:
      - { type: contains, value: hello, weight: 2, name: says hello }
      - { type: llm-rubric, rubric_file: rubrics/polite.md }   # or value: "rubric text"
      - { type: tool-called, value: { name: search, args: { query: hello } } }
```

Every assertion takes optional `weight` (default 1) and `name`. A `MARKSCHEME_JUDGE` environment variable, if set, overrides both `--judge` and `judge:` in the file.

When the command exits, markscheme stops anything it left running in its process group, such as a server, so it does not outlive the attempt or run beside the next one. It sends SIGTERM to the command's process group, then SIGKILL to anything still running half a second later. When that signal reached a process, it adds a note to each check's details. A background process that holds the output open gets up to 2 seconds to close it first. After that, markscheme stops what is left in the process group and keeps the output printed so far and the command's exit code. The attempt's duration ends when the command exits. `timeout_ms` applies only until then. A process that leaves the process group, for example with `setsid`, is not stopped. On Windows, markscheme does not stop background processes (on a timeout it stops only the shell), so have the command stop them itself.

With `repeat`, the agent sees `MARKSCHEME_ATTEMPT` (1-based). If it writes OTel GenAI JSONL or Claude Code transcripts into the directory in `MARKSCHEME_TRACES_DIR` (any file names ending in `.jsonl`, `.ndjson` or `.json`), that attempt's trajectory checks and usage numbers come from it. That directory is read with all its subfolders, up to 5 levels down, so put only trace files there. The runner makes a fresh directory per attempt under `<out>/traces`. A case's `traces:` paths do the same job for recorded traces. They are relative to the suite folder and may point outside it. A path that starts with `~/` starts in your home folder. At most 1000 trace files are read for one attempt, and any more are reported like an unreadable trace line.

**Trace format.** One JSON object per line, one line per span, in the OTel GenAI shape below (the same frozen shape the sibling repos emit). markscheme reads `gen_ai.operation.name` to tell LLM calls (`chat`) from tool calls (`execute_tool`) and agent spans (`invoke_agent`). The known operations are `chat`, `text_completion` and `generate_content` (LLM calls), `execute_tool` (tool calls), `invoke_agent`, `invoke_workflow`, `create_agent`, and the AI SDK's `decide` and `extract` (agent spans). `embeddings`, `retrieval`, `agent_step` and `rerank` are other spans. A `decide` or `extract` span with a model response or token counts is the model call under such a span, so it is an LLM call. Any other operation is reported like an unreadable trace line, so export a known one. The Vercel AI SDK's recommended integration, `OpenTelemetry` from `@ai-sdk/otel` (AI SDK 7), writes this shape. Its `step {n}` spans (operation `agent_step`) each group one model call and the tools it asked for. For an LLM call it reads `gen_ai.request.model` and `gen_ai.usage.input_tokens` / `output_tokens`, or the deprecated `gen_ai.usage.prompt_tokens` / `completion_tokens` that many instrumentations still send. For a tool call it reads `gen_ai.tool.name`, `gen_ai.tool.call.arguments` (a JSON string or an object) and `gen_ai.tool.call.result`. Arguments that are text but not JSON (often cut off by a length limit) count as not recorded, with a note. A non-null `error.type` marks an error, and so does a span status of `ERROR` (code 2), which is all the AI SDK's integration sets. Only LLM calls count towards `token-budget` and `cost-budget`, so the tokens of an `embeddings` or `rerank` span are left out. Times are Unix nanoseconds and are optional, but latency checks need them. camelCase keys and full OTLP/JSON `resourceSpans` files also work. So does the Python SDK's `span.to_json()` output, one span per line or indented spans one after another (as `ConsoleSpanExporter` writes them). Spans with no `gen_ai.operation.name` are read in three other shapes. The older Vercel AI SDK spans come from AI SDK 6, or `LegacyOpenTelemetry` in AI SDK 7. In them, `ai.generateText.doGenerate` and the other `doGenerate` and `doStream` spans are LLM calls, with tokens in `ai.usage.promptTokens` / `completionTokens`. `ai.toolCall` is a tool call named by `ai.toolCall.name`, with its arguments in `ai.toolCall.args`. The outer `ai.generateText` span repeats the usage of its steps, so it is not counted. OpenInference spans are LLM calls or tool calls when `openinference.span.kind` is `LLM` or `TOOL`, with `llm.token_count.prompt` / `completion` and `tool.name`. An OpenAI Agents SDK handoff is a `TOOL` span named `handoff to <agent>` with no `tool.name`. It counts as a call to `transfer_to_<agent>` (in lower case, with each sign other than a letter, digit or `_` made `_`), the name the SDK gives a handoff tool by default. A `TOOL` span's arguments are read from `input.value` when `input.mime_type` is `application/json`, or when it has no type and holds a JSON object. Otherwise they are read from `tool_call.function.arguments`. `tool.parameters` is not read, because several instrumentations put the tool's schema there. OpenLLMetry spans are LLM calls when `llm.request.type` is `chat` or `completion`, and tool calls when `traceloop.span.kind` is `tool`, named by `traceloop.entity.name`. Their arguments are read from `traceloop.entity.input` in the two wrappers OpenLLMetry writes. In `{args, kwargs}` (the `@tool` decorator), `kwargs` is read when `args` is empty. In LangChain's `{input_str, tags, metadata, inputs, kwargs}`, `inputs` is read. Positional arguments, a LangChain tool given text, and any other shape count as not recorded. A span that none of these shapes classifies, but that has token counts, a model, a tool name or the word `tool` in its span name, is reported like an unreadable trace line. So are traces whose OTel spans hold no LLM call or tool call at all. Ordinary HTTP and database spans are not reported. Claude Code transcripts (`~/.claude/projects/<project>/<session>.jsonl`) work too. Claude Code writes each subagent's steps to a file of its own, `<project>/<session>/subagents/agent-<id>.jsonl`. The session's own steps go to `<project>/<session>.jsonl`, beside that folder. So point `traces:` at the session folder, `<project>/<session>`, not at the session file alone. A folder in `traces:` gives the file beside it named after it with `.jsonl` added, then its own trace files and those of every subfolder, up to 5 levels down. Deeper folders and links to folders are reported like an unreadable trace line. Only Claude Code's data folders are skipped: `tool-results` and `mcp-tasks` in a session folder, and `memory` in a project folder. A project folder holds every session run in it. A folder in `traces:` that holds more than one Claude Code session is not read at all, and that is reported like an unreadable trace line. Point it at one session, or copy `<session>.jsonl` and `<session>/` into a folder of their own. A continued session's file starts with lines copied from the earlier session, which keep that session's id. They are left out with a note, so they count neither as this session's calls nor as a second session. A subagent counts for the run: its tool calls and tokens are added. If a parent transcript shows a subagent run but none of that subagent's lines were read, that is reported like an unreadable trace line. So are subagent lines whose parent call was not read.

```json
{"name":"chat claude-haiku-5-5","trace_id":"4bf92f3577b34da6a3ce929d0e0e4736","span_id":"00f067aa0ba902b7","parent_span_id":null,"start_time_unix_nano":1796810400000000000,"end_time_unix_nano":1796810401200000000,"attributes":{"gen_ai.operation.name":"chat","gen_ai.provider.name":"anthropic","gen_ai.request.model":"claude-haiku-5-5","gen_ai.usage.input_tokens":820,"gen_ai.usage.output_tokens":64}}
{"name":"execute_tool search","trace_id":"4bf92f3577b34da6a3ce929d0e0e4736","span_id":"00f067aa0ba902b8","parent_span_id":null,"start_time_unix_nano":1796810401300000000,"end_time_unix_nano":1796810401500000000,"attributes":{"gen_ai.operation.name":"execute_tool","gen_ai.tool.name":"search","gen_ai.tool.call.arguments":"{\"query\":\"table for two\"}","gen_ai.tool.call.result":"3 results","error.type":null}}
```

Fuller examples are in [`examples/traces`](examples/traces).

Judge specs: `anthropic:<model>` (key from `ANTHROPIC_API_KEY`, optional `ANTHROPIC_BASE_URL`), `openai-compatible:<model>` (key from `OPENAI_API_KEY`, optional `OPENAI_BASE_URL` for a local or third-party server), `claude-cli[:<model>]` (a signed-in Claude Code CLI, for local runs), `mock` for tests and examples (a run it judged says "(mock judge)"), or `none`. See [docs/judges.md](docs/judges.md).

### Assertions

| Type | Value | Passes when |
|---|---|---|
| `contains` | string | Output includes it (case-sensitive) |
| `not-contains` | string | Output does not include it |
| `icontains` | string | Output includes it, ignoring case |
| `regex` | string or `/pattern/flags` | Output matches |
| `not-regex` | string or `/pattern/flags` | Output does not match |
| `equals` | string, or any JSON value | Trimmed text equals it; for non-strings the output is parsed as JSON and deep-compared |
| `is-json` | none | Output parses as JSON |
| `json-schema` | schema object | Output is JSON and satisfies the schema, read as JSON Schema draft 2020-12. Checked keywords: `type`, `enum`, `const`, `multipleOf`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `minLength`, `maxLength`, `pattern`, `items`, `prefixItems`, `contains`, `minContains`, `maxContains`, `minItems`, `maxItems`, `uniqueItems`, `properties`, `required`, `additionalProperties`, `patternProperties`, `propertyNames`, `minProperties`, `maxProperties`, `dependentRequired`, `dependentSchemas`, `allOf`, `anyOf`, `oneOf`, `not`, `if`, `then`, `else`, `$ref`, `$defs` and `definitions`. A `$ref` must point inside the schema (`#/$defs/name`). A schema with any other keyword, such as `format`, is refused when the config loads, so it never passes. Annotations such as `title` and `description` are ignored. |
| `max-length` | integer | At most that many characters (trimmed) |
| `min-length` | integer | At least that many characters (trimmed) |
| `max-words` | integer | At most that many words, separated by white space |
| `min-words` | integer | At least that many words |
| `exit-code` | integer, default 0 | The command exited with it |
| `no-em-dash` | none | No U+2014 in the output |
| `british-english` | optional `{ allow_ize: true }` | No American spellings from a curated list |
| `llm-rubric` | rubric text in `value`, or a path in `rubric_file` | The judge says the output meets the rubric (judged, skipped without a judge). One criterion per rubric |
| `retrieval` | `expected` list, optional `k`, `metrics`, `min` | Each listed metric (recall, MRR, nDCG) meets its minimum (see below) |
| `stale-fact` | `{ current, stale, case_sensitive?, whole_word? }` | Output mentions a current value and no stale value. Whole-word by default, so "£40" does not match "£400". Scans the first 100000 characters. See [docs/memory-pack.md](docs/memory-pack.md) |
| `privacy-leak` | `{ categories?, patterns?, allow? }` | Output holds no email, phone number, UK postcode, card number (Luhn checked), IBAN (mod-97 checked), API key or National Insurance number. Messages show a masked form, never the match, and a failed check masks the stored output. Scans the first 100000 characters |
| trajectory types | see below | The case's traces satisfy the check |

### Trajectory assertions

These need traces for the case, from `traces:` or from the agent. A case with no readable traces gets an `error` with a message, never a pass. In tool names, `*` is allowed only at the end, as a prefix wildcard (`cancel_*`). Names match case-sensitively, so `cancel_*` does not match `Cancel_order`. Known `gen_ai.operation.name` values match in any letter case, so `EXECUTE_TOOL` is a tool call. An OTel span with a missing or unknown operation name (such as `tool_call`) still counts as a tool call if it has `gen_ai.tool.name` or a span name `execute_tool <name>`. It is reported like an unreadable trace line, naming the operation, unless the operation name is missing and another shape marks the span as a tool call (see below). Any other span with an unknown operation name is not counted, and it is reported the same way. A span with no operation name is read in the Vercel AI SDK, OpenInference or OpenLLMetry shape (see the trace format above). If one of those shapes marks it as a tool call, it is read in that shape even when it has `gen_ai.tool.name` (the OpenLLMetry `@tool` decorator sets both). It is reported only if the two tool names differ, or `gen_ai.tool.name` cannot be read. If two shapes disagree on whether a span is an LLM call or a tool call, that is reported too. A tool call takes its name from `gen_ai.tool.name`, or else from a span name `execute_tool <name>`, with white space at each end removed. If neither gives a name (or a Claude Code `tool_use` block has none), it counts as a call to `(unnamed tool)` and is reported like an unreadable trace line, so `tool-not-called` cannot pass on it. A span sent twice, with the same trace id and span id, is counted once. If the two copies differ, the first is kept and the clash is reported like an unreadable trace line. A Claude Code `tool_use` block that repeats an earlier id is treated the same way: a copy with a different name or input is dropped and reported. A model call that two instrumentation layers record as nested LLM spans (such as LangChain and the OpenAI SDK instrumented together) is counted once too. An LLM span that holds one LLM span with the same token counts records the same call, so calls, tokens and cost count it once, with a trace note. The inner span's counts are used, or the outer's when only it has them. Spans are never folded through a tool or agent span, and an LLM span that holds two or more LLM spans counts as a call too. If the two give different token counts, both are counted, with a note. Contradictions are reported like an unreadable trace line too. A span with a known operation that is not a tool call (such as `invoke_agent`) keeps its kind, but if it also has `gen_ai.tool.name` or a span name `execute_tool <name>`, that is reported. So is a `gen_ai.tool.name` that is set but cannot be read, or that differs from the name in the span name. Claude Code lines marked `<synthetic>` or `isApiErrorMessage: true` are not counted as LLM calls. An API error line (`isApiErrorMessage: true`, or a `<synthetic>` line whose text starts with `API Error`) adds an errored span at its time, so `no-error-unhandled` sees a run that ended on one. A `tool_use` block on such a line still counts as a tool call, and it is reported, because it may not have run. An Agent SDK `result` line with `is_error: true` (such as `error_max_turns`) adds an errored span too. Claude `server_tool_use` and `mcp_tool_use` blocks (tools the API runs itself) count as tool calls too. A tool call that the model asked for is not counted as a call, because the tool may not have run. Such requests are read from `tool_call` parts of `gen_ai.output.messages`, OpenInference's `llm.output_messages.<i>.message.tool_calls.<j>.tool_call.*`, OpenLLMetry's `gen_ai.completion.<i>.tool_calls.<j>.*` and the Vercel AI SDK's `ai.response.toolCalls`. Each must match a tool span, or it is reported like an unreadable trace line. A request matches the tool span with the same call id. Failing that, it matches by name and order: a tool span of the same name in the same trace that started no earlier and is not matched to another request. That span must have no call id, or, for a request with no id, a call id that no request has. So if you trace the model calls but not the tools your app runs (as with a plain OpenAI instrumentation), bans and budgets return an error: trace the tools too. A tool that the provider runs itself (a Vercel AI SDK provider-executed tool) has no tool span either, so it is reported too. Calls in `gen_ai.input.messages` and OpenInference's `llm.input_messages` repeat earlier turns. They are never counted as calls and never reported as trace errors (see seeded conversation history below). A handoff span must match a model request for its `transfer_to_<agent>` name, because an app can rename the tool. If it does not, it is reported. So is an OTLP attribute given twice with different values. A call with no recorded arguments (they are opt-in in the OTel conventions), or with arguments that are text but not JSON, has unknown arguments, not empty ones. The checks `tool-called` and `tool-not-called` with `args`, and `tool-args`, return an error when such a call could change the verdict, saying the arguments were not recorded. The `no-loop` check leaves such calls out, and returns an error when they could make a loop.


**Seeded conversation history.** A case that checks a later turn of a conversation passes the earlier turns as input. With message capture on, the model span's input messages then repeat the earlier turns' tool calls. Those calls ran before this run, so no tool span matches them. So a call in input messages is never counted as a call, and never reported as a trace error. One that repeats a call of this run is matched to it: by call id, or with no id, to a call to the same tool in an earlier model response of the same trace. One that matches nothing is taken as conversation given as input, with a trace note in the check's details. So bans and budgets work on such cases. A call that a model response of this run asks for still needs its tool span. A forged trace gains nothing by moving a call into input messages: it then counts as no call, just as when the call and its tool span are left out.

| Type | Value | Passes when |
|---|---|---|
| `tool-called` | a tool name, or `{ name, args?, min?, max? }` | The tool was called at least `min` times (default 1) and at most `max`. `args` must match the call's arguments (nested objects match as subsets, arrays exactly) |
| `tool-not-called` | a tool name, or `{ name, args? }` | No call matches |
| `tool-order` | a list of tool names | The names appear as a subsequence of the calls, in that order |
| `tool-args` | `{ name, schema }` | Every call to that tool has arguments that satisfy the schema, checked with the same keywords as `json-schema`. A schema with any other keyword is refused when the config loads. |
| `step-budget` | a number of LLM calls, or `{ llm_calls?, tool_calls? }` | The trace stays within the budgets |
| `token-budget` | a total, or `{ input?, output?, total?, cached? }` | Token counts stay within the budgets. `cached: "exclude"` leaves tokens read from a prompt cache out of input and total (default `"count"`). An LLM span with no count that a limit needs makes it an error, unless the counted spans already break the budget |
| `cost-budget` | a number of US dollars | The estimated cost stays within it (needs a price for the model). An LLM span without both token counts makes it an error, unless the counted spans already cost more |
| `latency-budget` | milliseconds | The run stays within it |
| `no-loop` | optional whole number of 2 or more (default 3) | No tool is called with identical arguments that many times or more |
| `no-error-unhandled` | none | For every errored span, an LLM call of the same trace starts at or after the span ends and is not inside it. An error inside an LLM or tool span that did not fail and ends after it passes too (a model call that retried a 429 and succeeded). So a failed agent or root span passes only when a model call starts after it ends, and a tool error needs a later model call. Times are compared to within a microsecond. When either time is a whole millisecond (the AI SDK records start times so), they are compared in whole milliseconds, and the trace order (start time, then line order in the file) decides a tie. A model call inside a tool or an agent span that started before the error ended does not count, since it got its input before the error. That covers a sub-agent run as a tool in parallel, and a second agent run in parallel in the same trace. For a tool, a start in the same millisecond as the error ended counts as before it, since a tool asked for after the error needs a model call in between |

A runnable example with OTel GenAI and Claude Code traces is in [`examples/traces`](examples/traces). `bad.yml` there fails on purpose, on a looping trace.

### Retrieval checks

Use `type: retrieval` to score a search or memory agent that returns ranked ids. List the ids that should come back in `expected`. Ids are strings: quote anything that looks like a number (`'007'`), because a bare number is refused rather than silently changed.

As with any suite, the agent is your `run.command`. It runs in the folder that holds `markscheme.yml` (or `run.cwd`, if you set it) and gets the query (the case `input`) on stdin and in the `MARKSCHEME_INPUT` environment variable.

```yaml
- type: retrieval
  expected: [docs/snoozly.md#L7, docs/snoozly.md#L3]
  k: 5                      # default 10
  metrics: [recall_at_k, mrr, ndcg_at_k]   # default: all three
  min: 0.5                  # minimum for every listed metric, default 0.5
```

To set a different minimum for each metric, give `metrics` as a map: `metrics: { recall_at_k: 0.8, mrr: 0.5 }`. The map and `min` cannot be used together, and the config check says so.

The agent prints JSON on stdout, best result first:

```json
{"results":[{"id":"docs/snoozly.md#L7","score":3},{"id":"docs/snoozly.md#L3"}]}
```

Extra fields such as `score` or `text` are ignored. Ids are compared exactly: no trimming, no case folding and no Unicode normalisation. The JSON must be the whole output (pretty-printed is fine). Or it must be the last non-empty line, with log lines before it. markscheme does not look anywhere else, so print it once and print nothing after it. Output without such a result, or a result whose `id` is not a string, fails the check with a score of 0.

Relevance is binary: an id is either in `expected` or not.

- **Recall at k:** the share of expected ids that appear in the top `k` results.
- **MRR:** 1 divided by the rank of the first expected id. It looks at the whole list, not just the top `k`. It is 0 if none appear.
- **nDCG at k:** rewards expected ids that appear early in the top `k`. DCG adds 1/log2(rank + 1) for each expected id in the top `k`. The ideal DCG puts min(number expected, `k`) hits at ranks 1 onwards. nDCG is DCG divided by the ideal, so 1 means a perfect order.

Duplicate ids in the results, and in `expected`, are dropped, keeping the first. The check scores the mean of the listed metrics, whether it passes or fails, so partial credit counts towards the suite score. That means a suite can meet its threshold while some retrieval checks fail their minimums; set the threshold with that in mind. It passes only if every listed metric meets its minimum (a value equal to the minimum passes). In `.markscheme/results.json` each retrieval check's `details` records all three metrics, the hits and the rank of the first hit. The run's `retrieval` block holds the mean of each metric over every retrieval check that was not skipped. A check that errored, for example because the agent timed out, counts as 0 there and is counted in `errored`, so a flaky agent cannot improve its averages by timing out on hard queries.

A runnable example is in [`examples/retrieval`](examples/retrieval):

```text
$ node src/cli.ts run --config examples/retrieval/markscheme.yml --out /tmp/ret-out
markscheme: snoozly-retrieval: 95% (threshold 90%) PASSED
  deterministic 95%, judged n/a; 6 pass, 0 fail, 0 error, 0 skipped
  retrieval: recall@5 0.917, MRR 1.000, nDCG@5 0.922 over 6 checks
  results written to /tmp/ret-out
```

### How scores work

- Each check is `pass`, `fail`, `error` or `skipped`. Pass scores 1, fail 0, and error counts as 0 (a broken check is not a free pass). This includes `llm-rubric`: the judge's own 0 to 1 score is recorded in the results but does not change the check's score. The exception is `retrieval`, which scores the mean of its listed metrics whether it passes or fails.
- **Skipped is excluded from every mean and never counts as a pass.** An `llm-rubric` check with no API key is skipped.
- Scores are weighted means, reported three ways: deterministic, judged, and overall (over everything that ran). The judged score appears separately so a flaky judge cannot hide behind solid deterministic checks.
- The run passes when `overall >= threshold` and, if `require_judge` is set, nothing judged was skipped.
- **With `repeat`**, an attempt passes when every check in it that ran passed. Check ids get an `@<attempt>` suffix, and the run score is the mean over all attempts. Per case you get the pass rate with a Wilson interval, pass@n, pass^n, and the mean and variance of attempt scores. Per run, pass@k and pass^k are the means over cases. When every case ran the same number of times, pass^k is the share of cases that passed every attempt. If cases ran different numbers of times, k is the smallest count. Each case then gives its unbiased pass^k at that k: 9 passes in 10 attempts gives 0.5 at k = 5. An attempt in which every check was skipped is left out and counted separately.
- **The badge** shows the overall score. With `badge: pass_hat_k` it shows pass^k instead, for example `pass^10 20%`, but only when pass^k covers every case: every case ran more than once and has a scored attempt. Otherwise the badge shows the overall score, and the run prints a warning that says why. Set `repeat` on the suite, not on single cases, to show pass^k.
- **A mock judge is always named.** When a `mock` judge gave any judged verdict, the console headline, `summary.md`, the report and the badge say "(mock judge)", so canned answers never pass as a judged result.

| Badge | Meaning |
|---|---|
| Bright green | Passed, shown number 90% or more |
| Green | Passed, 80% to 89% |
| Yellow | Passed with a threshold below 80%, shown number under 80% |
| Red | Failed (also when the judge was skipped under `require_judge`) |
| Pale blue, "(no judge)" | Passed, but at least one judged check was skipped, so the number is partial |
| Grey, "(mock judge)" | Passed, but a `mock` judge answered at least one judged check from a fixture file, not a model |
| Grey, "no checks" | No score: no check ran, or every check that ran has weight 0 |

### Labels format (error-analysis loop)

`review` writes `labels.jsonl`, and `taxonomy`, `export-cases` and `calibrate` read it. You can also write it by hand: one JSON object per line.

```json
{"schema":"markscheme.label/v1","id":"case:add-task@2","input":"How do I add a task?","output":"Open Tools > New task.","label":"fail","critique":"Wrong menu path: tasks are added with the plus button.","notes":"menu path again","ts":"2026-12-09T12:00:00.000Z"}
```

Five fields are required: `schema`, `id`, `output`, `label` and `ts`. The label is `"pass"`, `"fail"` or `null` for not yet labelled. The `critique` is the one-sentence reason a failure failed: `calibrate` shows it to the judge in few-shot examples and `export-cases` turns it into the regression rubric. `notes` is your free-text open coding, which `taxonomy` groups. `input` is needed for `export-cases`. `failureModes`, `source` and `labeller` are optional. `taxonomy` only forms a group when at least `--min-count` failures (default 2) share a phrase, so a handful of labels may all come out as "unclustered"; read them yourself at that size.

## Handbacks and copy checks (loops b and c)

markscheme started as three loops that share one engine. Loop (a), agent repos in CI, is everything above. Loops (b) and (c) are older and unchanged.

| Loop | Question | Input | Where results go |
|---|---|---|---|
| (a) Agent repos in CI | Did this change break the agent? | `markscheme.yml` cases | Badge, job summary, artefact |
| (b) Agent work quality | Can I trust agent hand-offs? | Handback and outcome logs | Weekly report, lessons in memory |
| (c) Copy and claims | Is this copy on-style and supported? | Text files and `sources.yml` | Pass/fail with file and line |

```mermaid
flowchart LR
  subgraph a["(a) CI"]
    S[markscheme.yml] --> R[run + score] --> B[badge + summary]
  end
  subgraph b["(b) Agent work"]
    A[agents] -->|log_handback| M[(memory repo<br/>mcp-commonplace)]
    O[you / CI] -->|log_outcome| M
    M --> W[markscheme weekly]
    W -->|report| M
    W -->|"lessons (topics/agent-lessons.md)"| M
    M -->|read at task start| A
  end
  subgraph c["(c) Copy"]
    T[copy files] --> K[copy checks + claims vs sources.yml]
  end
```

Loop (b) closes the circle. Agents log handbacks and outcomes through [mcp-commonplace](https://github.com/boscofoulsham/mcp-commonplace)'s `log_handback` and `log_outcome` tools. A recurring failure becomes a one-line lesson in the memory that agents read at the start of the next task. Details are in [docs/loops.md](docs/loops.md) and [docs/DESIGN.md](docs/DESIGN.md) (section 4).

### Handback log format (loop b)

Agents write one JSON object per line when they finish a task; outcomes are logged later. In a memory repo they live in `evals/handbacks/*.jsonl` and `evals/outcomes/*.jsonl` ([examples](examples/handbacks)).

```json
{"schema":"markscheme.handback/v1","id":"hb_2026-12-03_d4e5f6","ts":"2026-12-03T11:05:00Z","agent":"claude-code","model":"claude-sonnet-5-5","repo":"example-org/tickly","task":"Fix the empty-list crash","claims":["Fixed the crash","Tests pass"],"tests_run":[{"command":"npm test","result":"not_run"}],"files_changed":["src/filter.ts"]}
{"schema":"markscheme.outcome/v1","handback_id":"hb_2026-12-03_d4e5f6","ts":"2026-12-05T09:30:00Z","kind":"bug","severity":"medium","note":"Still crashed with one completed item."}
```

Outcome kinds: `accepted`, `bug` (low 0.1, medium 0.25, high 0.5 penalty), `rework` (0.2), `revert` (0.6), `claim_false` (0.3). A handback with no outcome after 7 days scores as accepted. Deterministic checks also flag "tests pass" claims with no test run, and work reported as done or tests reported as passing while a recorded test run failed; each failed check costs 0.2. A handback starts at 1 and its score never goes below 0.

```sh
markscheme weekly --dir ../my-memory-clone --write-lessons
```

By default it reports on the last complete ISO week (Monday to Sunday, UTC); pass `--week 2026-W49` for another week. The fixture in step 8 is dated in 2026-W49, so it needs `--week 2026-W49`. Lines that are not valid JSON or do not match the schema are listed in the report, not dropped silently. It writes `evals/reports/<week>.md` and, when a pattern appears at least twice and in at least 25% of an agent's handbacks that week, appends a lesson to `topics/agent-lessons.md`. A weekly workflow for a private memory repo is in [`examples/workflows/weekly-report.yml`](examples/workflows/weekly-report.yml).

### Copy and claims (loop c)

```sh
markscheme copy README.md docs/*.md --sources sources.yml --config copy.yml --judge anthropic:claude-haiku-5-5
```

- **Deterministic**: em dashes, American spellings (curated list with British suggestions), banned phrases, hype words, exclamation density and sentence length.
- **Claims**: sentences with claim cues (numbers, "reduces", "linked to", "studies show") are extracted and a judge (from `--judge`, or `claims.judge` in `copy.yml`) checks each against `sources.yml`, a list of `{id, title, url, text}` entries you write by hand. The judge must return a verbatim quote, and the quote is then verified against the source text without any model. Unsupported, contradicted, unclear or unverifiable claims fail. With no judge, claim checks are skipped, so use `--require-judge` in CI.
- **Tone** (optional): judged against a few example passages you supply.

The copy check passes only at 100%. See [docs/private-repo-copy-check.md](docs/private-repo-copy-check.md) for running it from a private app repo.

## CLI reference

These are the usage lines from `node src/cli.ts --help` (the full help also lists judge specs and exit codes). `calibrate`, `review`, `taxonomy`, `export-cases` and `synth` print their own help with `--help`; the other commands print this help. Paths given to `--config` and `--out` are relative to the folder you run the command from; commands inside a suite run relative to the suite file.

```text
markscheme run [--config markscheme.yml] [--out .markscheme] [--require-judge] [--judge <spec>] [--repeat <k>]
               [--judge-cache <dir>] [--escalate-to <spec>] [--defer-judge]
markscheme rejudge --results <results.json> [--config markscheme.yml] [--out .markscheme] [--judge <spec>]
                   [--require-judge] [--judge-cache <dir>] [--escalate-to <spec>] [--repeat <k>]
markscheme badge --results <results.json> [--label markscheme]
markscheme report --results <results.json> [--out report.html]
markscheme compare <baseline-results.json> <candidate-results.json> [--fail-on-regression none|significant|any]
                   [--alpha 0.05] [--markdown <file>] [--json] [--iterations 5000] [--seed 1] [--allow-missing]
                   [--allow-skipped]
markscheme calibrate --labels <labels.jsonl> --rubric <rubric.md> (--judge <spec> | --verdicts <verdicts.jsonl>) [--out calibration.json]
                     [--seed 1] [--split 0.2,0.4,0.4] [--iterations 2000] [--rubric-id <id>] [--json]
markscheme review <results.json | traces file or dir | labels.jsonl> [--labels labels.jsonl] [--port 4317] [--no-open]
                 [--host <address> --allow-remote]
markscheme taxonomy --labels <labels.jsonl> [--min-count 2] [--json] [--write] [--judge <spec>] [--max-modes 8]
markscheme export-cases --labels <labels.jsonl> [--out regression-cases.yml] [--mode <failure mode>] [--force]
markscheme synth --dimensions <dims.yml> [--count 30] [--seed 1] [--judge <spec>] [--dedupe 0.8]
                 [--out synth-review.yml] [--force] [--json]
markscheme weekly [--dir <memory clone>] [--week YYYY-Www] [--write-lessons] [--judge <spec>]
markscheme copy <files...> [--sources sources.yml] [--config copy.yml] [--out .markscheme/copy] [--judge <spec>] [--require-judge]
                [--escalate-to <spec>]
markscheme export-promptfoo [--config markscheme.yml]
markscheme --version | --help
```

| Command | What it does |
|---|---|
| `run` | Runs a suite and writes `results.json`, `score.json`, `summary.md` and `report.html` to `--out` |
| `rejudge` | Judges the stored outputs in a `results.json` again, checks them again with the other assertions, then applies the threshold. Weights come from the suite file. Runs no agent code, so it suits a job that holds the judge key. It refuses a `results.json` that is missing a case, a check or an attempt of the suite file, or has an extra case. Give it the run's `--repeat`, if the run had one. It first removes `score.json`, `summary.md` and `report.html` from `--out`, so a rejudge that stops early leaves none there. It sees the outputs with secrets redacted to `***`, so a check the run passed that fails on the redacted copy becomes an error (see [Security notes](#security-notes)). It refuses a `results.json` over 50 MB |
| `badge` | Prints a Shields endpoint badge for a `results.json` |
| `report` | Renders the HTML report for a `results.json` |
| `compare` | Compares two `results.json` files with a paired sign-flip test (McNemar and a bootstrap interval for information), and can fail on regression. It refuses a file over 50 MB |
| `calibrate` | Measures a judge against human labels and writes `calibration.json`. `--judge` calls a judge live, `--verdicts` reads answers recorded elsewhere |
| `review` | Starts a local page for labelling items pass or fail, with notes. Saves `labels.jsonl` |
| `taxonomy` | Groups failure notes into failure modes by keyword. With `--write` it writes the failure modes back into the labels file you give it, so use a copy of a bundled example. With `--judge <spec>`, also asks a model for suggested failure modes, which you check against the traces. Without a key that step is skipped with a note. When at least 4 failed items have `failureModes` set by hand, it measures both groupings against your coding: adjusted Rand index, pair precision and pair recall. See [docs/axial-coding.md](docs/axial-coding.md) |
| `export-cases` | Writes regression cases from labelled failures to a file for you to review |
| `synth` | Writes candidate inputs for combinations of dimensions (persona x scenario x difficulty, say) to a review file, with coverage, near-duplicate removal and diversity reports. See [docs/synth.md](docs/synth.md) |
| `weekly` | Scores agent handbacks against outcomes and writes the weekly report and lessons |
| `copy` | Checks text files for style problems and unsupported claims |
| `export-promptfoo` | One-way, best-effort conversion of a suite to a promptfoo config |

Judge specs: `anthropic:<model>`, `openai-compatible:<model>`, `claude-cli[:<model>]`, `mock[:<fixture.json>]`, `none`. `MARKSCHEME_JUDGE` in the environment overrides `--judge` and any judge in a config file.

`run --defer-judge` builds no judge: judged checks are left for `rejudge`, and the run exits 0 once results are written. When no judged check was left for `rejudge`, nothing is deferred: the run says so and exits by its threshold, as a run without the flag does. `--escalate-to <spec>` (or `judge.escalate_to` in the suite) asks a second, stronger judge once when the first answers `unclear` or `unknown`. The calibration gate measures the first judge only, so an escalated answer comes from a judge that calibration did not check. Under `require_calibration`, leave `escalate_to` unset if every verdict must come from a calibrated judge.

Exit codes: 0 passed, 1 below threshold or judge required but skipped (or a regression gate failed), 2 usage or config error.

The v3 commands for agents. Each prints its own help with `--help`. The guides are [done check](docs/done-check.md), [loop governor](docs/loop-governor.md), [improve](docs/improve.md) and [bench](docs/bench.md).

| Command | What it does | Exit codes |
|---|---|---|
| `verify --handback <file>` | Has an independent checker prove or refute each claim | 0 verified, 1 refuted or unproven, 2 usage, 3 skipped |
| `setup <claude\|codex\|antigravity\|gemini> [--write]` | Prints or merges the MCP and stop-hook settings | 0, 1 a file was not changed, 2 usage |
| `mcp` | The MCP server on stdin and stdout | 0 |
| `hook stop --app <app>` | Called by the app when an agent tries to finish | 0, 1 set up wrongly |
| `runs [--json]` | Lists local runs and their check results | 0, 2 usage |
| `loop record\|diagnose\|check\|status\|reset` | The loop governor | 0 continue, 1 blocked, 2 usage |
| `write-evals --target <path> --out <dir>` | Writes cases for a repo, a skill or a file, with a held-out set | 0 written, 1 too few usable cases, 2 usage, 3 no model ran, 4 stopped part way |
| `improve --target <file> --suite <dir>`, then `improve --apply <report folder>` | Proposes a change and keeps it only if it wins on held-out cases. The second command applies it. | 0 keep or applied, 1 neither, 2 usage, 3 no model ran, 4 stopped part way |
| `bench --suite <file> --arms <arms.yml>` | Compares apps, models, effort levels and skills | See `bench --help` |
| `choose --bench <bench.json> --kind <kind>` | Names one arm for a kind of job | See `choose --help` |

## Architecture

The CLI is TypeScript run directly by Node 22.18 or newer, which strips types natively. There is no build step. Runtime dependencies are still only `yaml` and `zod`. Statistics, trace parsing, the review server, the HTML report and the HTTP calls to judges all use the Node standard library.

| Module | What it does |
|---|---|
| `src/cli.ts`, `src/config.ts`, `src/runner.ts`, `src/types.ts` | Command dispatch, suite parsing with zod, the case runner (repeat, traces, attempts), and the shared types |
| `src/assertions/` | Deterministic checks, `retrieval`, `llm-rubric` with the calibration gate, and the trajectory checks |
| `src/stats/` | Wilson and case-bootstrap intervals, pass@k and pass^k, Cohen's kappa, Rogan-Gladen, bootstrap, McNemar, the sign-flip test, seeded random numbers and the stratified split |
| `src/traces/` | Reads OTel spans (OTel GenAI, Vercel AI SDK, OpenInference and OpenLLMetry attributes, as JSONL, OTLP/JSON or Python SDK span JSON) and Claude Code transcripts into one `Trace` type |
| `src/calibrate/` | `markscheme calibrate`, the calibration report format and the CI gate |
| `src/reliability/` | Per-case and per-run reliability, usage and the example price table |
| `src/review/` | The local labelling server and page, the failure taxonomy and `export-cases` |
| `src/compare/` | Run-to-run comparison and the pull request markdown |
| `src/report/` | The self-contained HTML report |
| `src/judge/` | Judge adapters (`anthropic`, `openai-compatible`, `claude-cli`, `mock`), prompt building and the on-disk cache |
| `src/handbacks/`, `src/copy/` | Loops (b) and (c) |
| `src/verify/`, `src/hook/`, `src/setup/`, `src/mcp/` | The done check, its stop hook, app setup and MCP server |
| `src/agents/` | One adapter for each lab's CLI, plus `generic` |
| `src/loop/`, `src/runstate/` | The loop governor, and run state |
| `src/write-evals/`, `src/improve/`, `src/bench/` | Writing evals, testing changes to instructions, and comparisons |

Design decisions are written down in [docs/DESIGN.md](docs/DESIGN.md). Section 7 covers v2: compatibility rules, the calibration method, reliability, trajectory checks, the error-analysis loop and comparison. The short version of the rules I held to:

- **v1 keeps working.** Every v1 config parses and scores as before, and the `@v1` tag still points at the v1 code. New config keys and result fields are optional, and `results.json` keeps `schema: "markscheme.run/v1"`. There are four deliberate behaviour changes, all for safety. `markscheme run` no longer caches judge answers on disk unless you pass `--judge-cache`. The agent no longer sees API keys and other secret-looking variables unless you list them in `run.env_passthrough`. Judge prompts now HTML-escape all agent text (v1 escaped only the framing tags), so the prompt text and cache keys differ and judged verdicts can shift slightly. And `summary.md` and the job summary show agent text escaped, so HTML in it no longer renders.
- **Untrusted data stays data.** Agent output, traces, labels and model output are parsed and never executed, with sizes capped.
- **Skipped is never a pass, and an estimate is labelled as one.**

### Design choices

[promptfoo](https://github.com/promptfoo/promptfoo), [Inspect](https://inspect.aisi.org.uk/) and [DeepEval](https://github.com/confident-ai/deepeval) are good tools, and for prompt matrices, red-teaming or research benchmarks you should use them. I did not build on them for three reasons. None models "score a past event once outcomes arrive" (loop b). The copy checks are bespoke code in any framework. And a drop-in Action is easier to trust when it installs two small dependencies rather than dozens or a second language runtime. A composite action with no build step is also fully readable in `action.yml`.

To move to promptfoo anyway, `markscheme export-promptfoo --config markscheme.yml > promptfooconfig.yaml` emits a best-effort, one-way conversion: an `exec` provider for your command (or `echo` for fixed outputs), and the assertions promptfoo also has (`contains`, `not-contains`, `icontains`, `regex` and `not-regex` without flags, string `equals`, `is-json`, `json-schema` as `is-json` with a schema, and `llm-rubric`). Anything it cannot map is listed in a comment at the top. It does not round-trip.

## Limits and what is not done

- **Live judge numbers cover one judge only.** `calibrate` has been run live with Claude Haiku 5.5 through a signed-in Claude CLI: see [examples/calibration/live](examples/calibration/live/README.md). The data is synthetic, with one run per rubric. The direct API path (`anthropic:` and `openai-compatible:`) and judges from other labs are still not run live. The example calibration files use verdicts recorded in agent sessions: see [About the example calibration numbers](#about-the-example-calibration-numbers).
- **The done check's checker is a model and can be wrong.** Replay shows that a command behaves as the checker said, not that the command tests the claim.
- **Codex, Antigravity and Gemini are not run live** as checkers or with the hook.
- **The copy is not a sandbox.** The checker's commands and the proof commands run with your own rights, and can read and write any file that you can. Only the network and your running programs are closed to them, and [only where your system allows it](docs/done-check.md#what-a-check-may-do-outside-your-repository). Do not check a repository you do not trust on a machine that matters.
- **The hook can be removed.** It runs as the same user as the agent, which could edit its settings or state.
- **A project can fake the hook's answer.** Claude Code lets a project's settings file run commands as you, through hooks or `BASH_ENV`, before markscheme starts. `markscheme verify`, run by you or by a program outside the project, is not reached by this.
- **The hook reads requests in English only.** With a request in another language and no file changed, it says "not checked", unless the message has an English claim word.
- **A `self-reported` verdict is weak.** With `verify_submit`, markscheme cannot see who wrote the findings, and the builder could write them.
- **The commonplace run store is tested against a fake only,** and the arguments of its tools are assumed.
- **Stored verdicts and run state are plain files** that you, or an agent running as you, can edit.
- **The loop governor misses repeats worded differently** unless failures carry a `kind` label. On held-out invented histories it missed 2 of 8 stuck loops and interrupted 2 of 8 healthy ones: see [docs/loop-governor.md](docs/loop-governor.md#how-well-it-works).
- **Cost is an estimate.** The table in `src/reliability/prices.ts` holds example prices, not quotes. Check them against your provider, or point `MARKSCHEME_PRICES` at a JSON file with your own. In the three-job flow, set it in the judge job too, because rejudge works out cost again from the trace files. Input tokens read from or written to a prompt cache are priced at their own rates, by default 10% and 125% of the input price. Those are example ratios too: set `cacheReadPerMTok` and `cacheWritePerMTok` in your price file to override them. Token counts follow OTel, so input tokens include cached tokens.
- **OTel GenAI conventions are still in Development status.** The trace reader is pinned to v0.1.0 of the GenAI conventions (core v1.45.0). Field names may change upstream.
- **The taxonomy is keyword grouping.** Read the groups before you trust their names. The optional LLM grouping (`taxonomy --judge`, see [docs/axial-coding.md](docs/axial-coding.md)) is a suggestion, not a result: check it against the traces.
- **`synth` and the LLM grouping have not been run against a live API.** Their exact prompts were answered once by Claude Haiku 5.5 in isolated agent sessions, and those answers are replayed with the mock judge: see [examples/synth/recorded](examples/synth/recorded/README.md) and [examples/review/recorded](examples/review/recorded/README.md). Twelve inputs are an example, not a measurement. The grouping is measured against your own coding when you have one. On a bundled example, coded by the author and written to defeat keyword matching, keyword groups score ARI 0.06 and the recorded model answer 1.00 (one answer on 20 notes; see [examples/review/recorded-coded](examples/review/recorded-coded/README.md)).
- **The memory checks match the words you list.** `stale-fact` misses a paraphrased stale fact, and `privacy-leak` uses simple patterns that can miss or over-match. See [docs/memory-pack.md](docs/memory-pack.md).
- **The review page was tested through its API, not driven in a browser.** The page itself has had less testing than the code behind it.
- **Synthetic data is easier than real data.** A judge that does well on the bundled example may do worse on yours. Calibrate on your own labels.
- **pass^k uses k equal to the number of attempts run.** It is not an estimate of pass^k for a larger k.
- **Output over 10 MB is cut.** markscheme keeps the first 10 MB of an agent's output and records `outputTruncated`. A check whose answer could depend on the missing part reports an error, not a pass: for example `not-contains`, `not-regex`, `no-em-dash`, `equals`, and the JSON, retrieval and rubric checks. A found match still counts.
- **`rejudge` and `compare` read results files of up to 50 MB.** They refuse a larger `results.json` (exit 2), and `run` warns on stderr when it writes one. Long outputs are the usual cause, since up to 10 MB of each attempt's output is kept. Cap what the agent prints, or split the suite.
- **Your own regex patterns are run as given.** markscheme's built-in text checks scan in linear time, but a pattern you write for `regex` can still be slow on hostile output. JSON schema patterns have two guards. A pattern that repeats a group which itself repeats without limit, such as `(a+)+`, is refused, even when it would be safe. Text over 10,000 characters is not matched, and the check is an error. Other slow patterns are still possible, so keep them simple.
- Suites are meant for 10 to 30 cases run by shell command, four at a time, not large matrices.
- One judge sample per check. LLM judges are noisy; the rubric hash, model and harness version are recorded, but a verdict is not ground truth.
- The spelling list is curated, not exhaustive. Claim extraction is cue-based and will miss claims without a cue. Handback grading regexes catch the obvious overclaims, not subtle ones.
- Badges need a public repository. Requires Node 22.18 or newer.

## Security notes

- **Secrets and untrusted agents.** markscheme hides secrets from the agent's environment (below), but hiding is not isolation. The agent runs as the same user as markscheme, so it can read any secret in its job, for example from `/proc`. For an agent you do not trust, keep secrets out of the job that runs it. The template [`examples/workflows/agent-repo-v2.yml`](examples/workflows/agent-repo-v2.yml) uses three jobs. The `eval` job runs the agent with a read-only token and no judge key (`defer-judge`). The `judge` job holds the key and runs no agent code (mode `rejudge`). The `publish` job is the only one that can write, and it runs no agent code either. Locally, run the agent as a separate user with no access to your keys. What the split does not do: `results.json` comes from the job that ran the agent, so a hostile agent can still change it. Rejudge limits what that changes. It takes each check's weight and judged flag from the suite file, and the number of attempts from the suite file and its own `--repeat`, which must match the run's. It judges every rubric again, and runs every other check again on the stored output and exit code. The lower of the stored and recomputed results counts, so a check the run failed stays failed. A case with a fixed `output:` is checked against the suite's own copy, and rejudge publishes that copy. Its trace files are only its own `traces:` paths: rejudge never reads files that `results.json` adds for it. Rejudge reads trajectory checks' trace files again from the suite folder and the folder that holds `results.json`, and the lower of the stored and recomputed results counts. If `results.json` names a trace file that rejudge cannot find inside those folders, the trajectory checks of that attempt become errors. The file may be missing or outside the folders, and the message names it. A case's own `traces:` paths are read again from the suite file wherever they point, so they must exist where rejudge runs too. If one does not, that is a trace error that names it, and the trajectory checks that need it become errors. Where a failed privacy-leak check made the runner mask an output, the leak is no longer in it, so that check cannot run again. Rejudge treats an output as masked only when a stored privacy-leak check of that attempt failed or ended in an error, since the runner masks only then. On a masked output a stored privacy-leak fail or error is kept and any other status becomes an error (see [docs/memory-pack.md](docs/memory-pack.md)). On any other output, privacy-leak checks run again like the rest, so stars in an honest output (`**** **** **** 4242`, or a Markdown rule `****`) change nothing. A stored fail changed to a pass makes the check run again on the masked copy, where it passes, and that gains nothing over an agent that prints the masked copy itself. The other checks of a masked attempt follow the rule for outputs that hide text, next. Rejudge also sees redacted outputs. Before `results.json` is written, secrets in it become `***` (see below), so a stored output is not quite what the checks saw in the run, and the judge sees the redacted copy too. Hiding text can turn a failed check into a pass (a `not-contains` of a password) or a passed check into a fail (a `contains` of a URL with a password). On an output that holds `***`, or a masked one, the lower of the stored and recomputed results still counts, so a check the run failed stays failed. A pass on the redacted copy is kept: the agent's job writes the stored output, so a hostile agent could print an output that passes anyway, and hiding text gives it nothing more. A check the run passed that fails on the redacted copy becomes an error that says why, and rejudge prints how many. So keep secrets out of `contains` values, and check that a secret was not printed with `not-contains` rather than a rubric. In `markscheme run` and in rejudge alike, the judge gets the agent's output with secrets already replaced by `***`, so it never sees one that redaction finds, and both judge the same text. The one difference is an output that a failed privacy-leak check masked: the run's judge sees it before the masking, and rejudge's judge after. Rejudge works out each attempt's usage (tokens, estimated cost and latency) again from the trace files it reads again. Where it cannot read them, it leaves that usage out and says so. From the file it still takes the outputs, exit codes and durations, the trace files the agent wrote, and which attempts failed to run (their checks stay errors). A duration also stands as an attempt's latency when its traces give no timing. So a hostile agent can still change the score and the usage figures through its outputs and trace files, and so change what the `publish` job pushes: the score, `results.json` and the report text. The split keeps your secrets and the token that can push out of its reach. The eval job's artefact holds files the agent could change, including its trace files, so it can be large or point at files the upload step reads. Treat the artefact as untrusted, like `results.json`. The report is rendered again from `results.json` before it is published, so a `report.html` the agent wrote never reaches Pages. The split does not make the score of an untrusted agent trustworthy.
- Only the publish step gets `contents: write`, and it only acts on a push to the default branch. Pull requests, including from forks, run with a read-only token and never publish. Git gets the token through environment variables, never on a command line, and ignores global and system git config. Use `persist-credentials: false` on checkouts in jobs that run agents.
- The action does not use `pull_request_target`. `markscheme.yml` runs a shell command, so review changes to it as you would any CI script.
- **Secrets are kept from the agent and redacted.** One set of rules in `src/secrets.ts` decides both. A variable whose name matches is hidden from the agent. Its whole value (8 characters or more) becomes `***` in results, summaries, reports and badges, unless the name says it holds a setting (see below). A value that is one plain word is hidden but not redacted, since redacting it would rewrite that word in ordinary text. A plain word has 20 letters or fewer and nothing else: all small letters, all capitals, or written like a name in code (`development`, `postgres`, `PRODUCTION`, `Production`). So `SESSION_SECRET=development` leaves "development mode" as it is. A value with a digit, a space, a `-` or small and capital letters at random is still redacted. Names match in any letter case. A name matches when it:
  - ends in `KEY`, `KEYS`, `TOKEN`, `PASSWORD`, `PASSWD`, `AUTH`, `AUTHKEY` (`TS_AUTHKEY`), `PAT` or `DSN`, as the whole name or after an underscore (so `KEYBOARD` and `MONKEY` stay visible);
  - ends in `_PWD`, `_JWT`, `_PASS`, `_PW` or `_SK` (so `PWD`, `PASS`, `BYPASS` and `COMPASS` stay visible);
  - ends in a word from either list above, then digits with or without `_` (`GOOGLE_API_KEY_1`, `API_KEY2`, `DB_PASS_2`), or `_V` and digits (`CI_JOB_JWT_V2`);
  - has `KEY` as a word with more after it (`API_KEY_PROD`), unless the next word is `FILE`, `PATH`, `DIR`, `ID`, `NAME`, `ARN`, `URL`, `URI`, `ALIAS`, `TYPE`, `VAULT`, `RING`, `SERVER` or `STORE` (so `API_KEY_FILE_DIR` stays visible);
  - has `KEYS` as a word followed by `JSON`, `YAML`, `YML`, `TOML`, `CSV`, `LIST`, `PEM`, `B64` or `BASE64` (`API_KEYS_JSON`);
  - contains `TOKEN`, except as part of `TOKENIZER` or `TIKTOKEN`, or in a token count: `TOKENS` after `MAX`, `MIN`, `NUM`, `LIMIT`, `BUDGET`, `OUTPUT`, `INPUT`, `THINKING`, `COMPLETION`, `CONTEXT`, `PROMPT`, `NEW`, `RESPONSE`, `REASONING`, `RESERVED` or `WINDOW`, or `TOKEN` or `TOKENS` before `LIMIT`, `BUDGET`, `COUNT` or `PER` (so `MAX_THINKING_TOKENS`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, `TIKTOKEN_CACHE_DIR` and `TOKENIZERS_PARALLELISM` stay visible, but `MAX_TOKENS_GITHUB_TOKEN` does not);
  - contains `PASSWORD`, `PASSWD`, `APIKEY`, `SECRET`, `PASSPHRASE`, `PRIVATE_KEY`, `COOKIE`, `CREDENTIAL`, `WEBHOOK`, `CONNECTION_STRING`, `CONN_STR`, `KEYFILE`, `SERVICE_ACCOUNT`, `WRITE_KEY`, `SIGNING_KEY`, `ENCRYPTION_KEY` or `ACCESS_KEY`, with or without the underscore, or `PRIVKEY` (`SSH_PRIVKEY`), `MASTERKEY`, `APPKEY`, `LICENSEKEY` or `AUTHORIZATION` (`HTTP_AUTHORIZATION`). `COOKIECUTTER`, the project template tool, does not count as `COOKIE`, so `COOKIECUTTER_CONFIG` (the path of its config file, which holds no login) stays visible;
  - contains `SA_JSON` at the start or after an underscore (`GCP_SA_JSON`);
  - is `SSHPASS` (read by `sshpass -e`), `BW_SESSION` (the Bitwarden CLI session key), `FASTLANE_SESSION` (fastlane's Apple ID session) or `SONAR_LOGIN` (the SonarQube scanner's token, under its older name), or starts with `OP_SESSION_` (a 1Password CLI session);
  - has `NETRC` at the start or after an underscore (`NETRC`, `NETRC_DATA`, `CI_NETRC`), as it holds a netrc file's logins or its path;
  - has `CREDS` as a word (`CREDS`, `GCP_CREDS`, and Jenkins' `MY_CREDS_PSW`). It is short for credentials and is seldom part of a name for anything else, so `CREDSTASH_TABLE` stays visible;
  - is `OTEL_EXPORTER_OTLP_HEADERS` (or its `_TRACES_`, `_METRICS_` or `_LOGS_` form), `DOCKER_AUTH_CONFIG` or `VSS_NUGET_EXTERNAL_FEED_ENDPOINTS`, or ends in `AUTH_IDENT` (`YARN_NPM_AUTH_IDENT`);
  - starts with `BUNDLE_` and has `__` after it (`BUNDLE_GITHUB__COM`, a Bundler login for a gem host), unless it is a build flag, local override or `bundle gem` setting (`BUNDLE_BUILD__NOKOGIRI`, `BUNDLE_GEM__TEST`);
  - is `KUBE_CONFIG` or `KUBE_CONFIG_DATA`, or ends in `_KUBE_CONFIG`, `_KUBE_CONFIG_DATA` or `KUBECONFIG_DATA` (a whole kubeconfig, often base64). `KUBECONFIG` is a list of file paths, so it stays visible;
  - has `KEYSTORE` at the start or after an underscore (`ANDROID_KEYSTORE_BASE64`), or `P12` or `PFX` as a word (`SIGNING_P12`). These are code signing bundles, which hold a private key;
  - has `CERT` or `CERTIFICATE` as a word followed by `BASE64`, `B64`, `P12` or `PFX` (`BUILD_CERTIFICATE_BASE64`), or is `CSC_LINK` or `WIN_CSC_LINK` (electron-builder). In CI these hold a code signing bundle as base64. A certificate on its own (`TLS_CERT`) is public material;
  - has `JAAS` as a word (`KAFKA_SASL_JAAS_CONFIG`, `CONNECT_SASL_JAAS_CONFIG`): a Java login configuration, which for Kafka holds the user name and password;
  - has `TOTP_SEED`, `HOTP_SEED`, `OTP_SEED` or `MFA_SEED` as a word, with or without the underscore: the seed that makes one-time passwords;
  - has `MNEMONIC`, `SEED_PHRASE`, `RECOVERY_PHRASE` or `WALLET_SEED` as a word, with or without the underscore (`WALLET_MNEMONIC`, `SEEDPHRASE`): the words that restore a crypto wallet. `SEED` and `RANDOM_SEED` stay visible;
  - has `HMAC`, `SALT` or `PEPPER` as a word (`HMAC`, `HASH_SALT`, `MY_SALT`, `PEPPER`): the key of an HMAC and the secrets mixed into a password hash. `SALTWATER` and `PEPPERONI` stay visible, and so do the salt settings `SALT_ROUNDS` (`BCRYPT_SALT_ROUNDS`), `SALT_LENGTH`, `SALT_LEN`, `SALT_SIZE` and `SALT_BYTES`, which are numbers.
- **Table keys stay visible, ambiguous keys do not.** `SORT_KEY`, `PARTITION_KEY`, `RANGE_KEY` and `FOREIGN_KEY` name columns, so they stay visible. `S3_KEY`, `PRIMARY_KEY` (Azure calls its access keys primary and secondary), `CACHE_KEY` and `HASH_KEY` are often credentials, so they stay hidden. `BUN_TLS_EXTRA_DISTRUSTED_KEYS` stays visible, as it lists SHA-256 fingerprints of public keys that TLS must refuse.
- **Some values are secrets whatever the name.** These are a URL with a password (`scheme://user:password@host`) and a URL whose user name is a token (`https://<token>@github.com/o/r.git`, where the token has 20 or more characters and a digit). They also include a query or form parameter named `password`, `passwd`, `passphrase`, `pwd`, `secret`, `client_secret`, `api_key`, `apikey`, `sig` (an Azure SAS signature) or `token` (or `access_token`, `refresh_token`, `auth_token`, `private_token` or `id_token`), in lower case. Its value may be in quotes, as in a Kafka JAAS line (`password="..."` in `sasl.jaas.config`) or a keyword argument in code (`connect(password="...")`), and must then be the whole quoted string. So is the value of `Password`, `Pwd`, `AccountKey` or `SharedAccessKey` in a connection string, in any letter case, when a `;` comes before the name or straight after the value (`Server=db;Password=...;`). So is the value of a `--from-literal`, `--set`, `--set-string` or `--build-arg` option that sets a secret (`--from-literal=password=...`, `--set auth.rootPassword=...`, `--build-arg NPM_TOKEN=...`). So is a password on the command line of `curl` (`-u`, `-U`, `--user` or `--proxy-user` `user:password`, where only the password is redacted), of a MySQL or MariaDB tool (`mysql -p<password>`, `--password=<password>`), of `docker login` (or `podman`, `buildah` or `skopeo login`) with `-p` or `--password`, and of `sshpass -p`. Each is found only after that command's name, so `mkdir -p`, `cp -p`, `docker run -p 8080:80` and `ssh -p 2222` stay as they are. So is the value of a `--password`, `--passwd`, `--passphrase`, `--token`, `--api-key` or `--apikey` option of any command, after a space or `=`, unless it starts with `-`. `--password-stdin` and `--token-file` are other options, so they stay as they are. So is the value of a Java system property (`-D`) or Gradle project property (`-P`) whose last word is `password`, `passphrase`, `secret`, `token`, `apiKey` or a similar word (`-Djavax.net.ssl.keyStorePassword=...`, `-Dgpg.passphrase=...`, `-PsigningPassword=...`), as `JAVA_TOOL_OPTIONS`, `MAVEN_OPTS` and command lines set it. `-Dpassword.min.length=12` stays as it is. So is an npm login in an `.npmrc` line: `_authToken`, `_auth` or `_password`, at the start of the line or after the registry's `:` (`//registry.npmjs.org/:_authToken=...`). So is a password in SQL, between single quotes, after `PASSWORD` (`ALTER USER app WITH PASSWORD '...'`) or `IDENTIFIED BY`, in any letter case. So is a netrc password: `password` after `machine <host>` or `login <name>`, on the same line or the lines before it in the same block, with up to three `login`, `account` or `port` fields between. The netrc words must be in small letters, so prose such as "the login page password reset" stays as it is. And they include an `Authorization` header, written `Authorization: ...` or, as in `OTEL_EXPORTER_OTLP_HEADERS`, `Authorization=...`. The same goes for headers that carry a key or token, in any letter case: `api-key`, `x-api-key`, `x-honeycomb-team`, `private-token` and the others listed in `src/secrets.ts`. So is a bare `Bearer` credential of 16 or more characters with a digit, `+`, `/` or `=` in it. So is a bare `Basic` credential of 12 or more base64 characters that decodes to `user:password`. One that does not decode to a login counts only if its length is a multiple of 4 and it has a digit, `+`, `/` or `=`. Words joined by `/` or `+` (`Input/Output`, `TCP/IP`, `and/or`, `read/write`) are never a bare `Bearer` or `Basic` credential, so prose such as "Basic Input/Output System" stays as it is. So are tokens in a known format, each with a minimum length. These are GitHub (`ghp_`, `github_pat_` and the like), `sk-` (Anthropic, OpenAI), Stripe, Slack (`xoxb-`), GitLab (`glpat-`) and AWS key ids (`AKIA`, `ASIA`). Hugging Face (`hf_`), npm (`npm_`), Google (`AIza`) and PyPI tokens count too, and so do JSON Web Tokens. So do Tailscale (`tskey-`), DigitalOcean (`dop_v1_`), SendGrid (`SG.`) and Grafana (`glsa_`, `glc_`) tokens. So are the body of a PEM private key or an OpenPGP private key block, and a Slack or Discord webhook URL. A key counts when its BEGIN line is followed by lines of base64 (with optional headers such as `Proc-Type:`) and the END line of the same kind. A key cut short counts when its BEGIN line is followed by whole lines of base64, the first of 40 or more characters. A BEGIN line that code or docs mention with no key after it is kept, and so is the text after it. So is a JSON field named `private_key`, `password`, `passphrase`, `secret`, `client_secret`, `secret_key`, `secret_access_key` (`secretKey`, `secretAccessKey`), `token`, `access_token`, `refresh_token`, `id_token`, `api_key`, `apikey`, `auth` or `identitytoken` (Docker's `config.json`). Field names match in any letter case, with or without `_` (`accessToken`). So is the text of an XML element named `password`, `passwd`, `passphrase`, `secret`, `client_secret`, `secret_key`, `secret_access_key`, `token` (or `access_token`, `refresh_token`, `auth_token`, `id_token`) or `api_key`, in any letter case and closed by the same element (`<password>...</password>` in Maven's `settings.xml`). The whole JSON string or element text is the secret, whatever its shape, so `{"password": "correct-horse-battery-staple"}` and `{"api_key": "abcdefghijklmnopqrstuvwxyz"}` are redacted. A bare `token`, `secret` or `auth` field, and any element but `password`, `passwd` or `passphrase`, can hold ordinary text such as a page cursor. Their text is kept when it is words with letters joined by `-`, `_`, `.` or `/`. So `{"token": "next_page_cursor"}`, `{"auth": "oauth2-pkce"}` and `<apiKey>abc-def-ghi-jkl</apiKey>` stay as they are. The spaces and line breaks around element text are not part of it, so a `<password>` whose text sits on its own lines is redacted. Only text that cannot be a credential is kept. That is text of fewer than 8 characters, text with a space in it (prose), a placeholder (below), or a whole value in `<...>` or a name in braces (`<your-key>`, `{api_key}`). So is one plain word of 20 letters or fewer (`required`), an ISO date or time, numbers joined by dots and a file path. So is a whole quoted string, closed by the same quote on the same line, that a name sets with `=` or `:` (`SECRET_KEY = '...'`, `password: "..."`, `{'token': '...'}`). A name in capitals must be one whose whole value is redacted, and then the string is redacted whatever its shape, as for a JSON field. A setting that lists things is the exception: when the name ends in `_VALIDATORS`, `_HASHERS`, `_FALLBACKS`, `_BACKENDS` or `_CLASSES`, the string must look like a credential. So `AUTH_PASSWORD_VALIDATORS = "UserAttributeSimilarityValidator"` and `SECRET_KEY_FALLBACKS = "old-key-rotation"` stay as they are. Any other name must be one of the config keys below, or end in `password`, `passwd` or `passphrase` (`db_password`, `dbPassword`). A name that is `pwd` or ends in `_pwd` counts too. The string must then look like a credential, so the Kafka docs example `password="alice-secret"` stays as it is. Either way a `#` in the string does not end it, so `SECRET_KEY = 'django-insecure-...#9v'` becomes `SECRET_KEY = '***'`. So is a variable set in a shell, a `.env` file or a Compose file (`export API_KEY=...`, `POSTGRES_PASSWORD: ...`). Its name must be in capitals, and must be one whose whole value is redacted. So is a config line whose key is one of a fixed list, such as `password`, `passphrase`, `client_secret`, `aws_secret_access_key`, `secret_key_base` (Rails), `api_key` or `token`, followed by `:` or `=` (the list is in `src/secrets.ts`). A key that ends in a password word, as above, counts too (`db_password: ...`). Other `NAME=value` and YAML lines, such as `smtp_secret: ...`, are found only when the value is in markscheme's environment or matches another rule. For a parameter, a header, a connection string part, an option, a property, a command line password, an unquoted assignment or a config line, the value must look like a credential. So must an `.npmrc` login and a SQL or netrc password. That means 8 or more characters with no space or bracket, and a digit or a mix of small and capital letters that is not a name in code (`authHeader`). In an unquoted config line or `NAME=value` assignment, the value also stops at `&`, `#`, `;`, `,`, a quote or `<`. So a password that holds one of these is only partly redacted, or kept, unless it also comes from the environment. An ISO date or time (`2026-12-10`), numbers joined by dots (an OID such as `1.3.6.1.5.5.7.3.1`, a version or an IP address) and a file path (`/home/user/project1`) are not credentials. Except in a JSON field, code is not a credential either. That is a value followed straight away by `(` or `[`, or after a space by `+`, `*`, `%`, `?`, `??`, `||`, `or`, `and` or `if`. It is also a dotted name such as `settings.API_KEY_V2`, `process.env.API_KEY_2` or `Digest::SHA256`. So `password = hashlib.sha256(raw.encode())`, `token = uuid.uuid4().hex` and `api_key = os.environ["API_KEY"]` stay as they are. A value in quotes, closed straight after it, is a literal, so `password = "abc.def123"` is still redacted. Placeholders there are kept: `<token>`, `{token}`, `$TOKEN`, `%TOKEN%`, `YOUR_API_KEY`, runs of `x`, `*` or `.`, `REDACTED` and `changeme` (or `change_me`, `change-me`). So `Authorization: Bearer <token>`, `token=YOUR_TOKEN`, `Authorization: required` and `{"password": "at least 12 characters"}` stay as they are. A token format or a bare `Bearer` credential with a run of four or more `x` in it is kept too. A variable that holds one is hidden from the agent. In every string markscheme writes, object keys included, only the secret part becomes `***`, whoever wrote it: the password, token, parameter value, header credential, key, field or webhook path.
- **Some names are hidden but not redacted,** because their values are settings or paths, not secrets. A secret-looking name whose last word says it holds a setting is one. These words are `_URL`, `_URI`, `_ENDPOINT`, `_HOST`, `_DOMAIN`, `_PATH`, `_FILE`, `_DIR`, `_DIRECTORY`, `_ID`, `_ARN`, `_NAME`, `_ALIAS` and `_EMAIL`. So are `_LENGTH`, `_LEN`, `_SIZE`, `_TTL`, `_AGE`, `_EXPIRY`, `_TIMEOUT`, `_COUNT`, `_MIN`, `_MAX`, `_ENABLED` and `_MODE`. So are `_TYPE`, `_FORMAT`, `_ALGORITHM`, `_HEADER`, `_PREFIX`, `_REGION` and `_VERSION`. So `TOKEN_URL`, `COOKIE_DOMAIN`, `PASSWORD_MIN_LENGTH`, `SIGNING_KEY_ID`, `KEY_FORMAT` and systemd's `CREDENTIALS_DIRECTORY` are hidden, but a URL or domain in them is not rewritten wherever it appears. Public material is treated the same way: a name that ends in `PUBLIC_KEY`, `PUBLISHABLE_KEY`, `_CERT`, `_CERTIFICATE`, `_CA` or `_FINGERPRINT`. A setting word can also hold the secret itself, so these names are still redacted whole: `_URL`, `_URI`, `_ENDPOINT`, `_PATH` or `_ID` after `SECRET` or `WEBHOOK` (`TOKEN_SECRET_URL`, `VAULT_SECRET_ID`, `SLACK_WEBHOOK_URL`), and `COOKIE_HEADER` and `AUTHORIZATION_HEADER`. `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CREDENTIALS`, `GOOGLE_CLOUD_KEYFILE_JSON`, `GCLOUD_KEYFILE_JSON`, `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE`, `CSC_LINK`, `WIN_CSC_LINK`, the `NETRC` names and secret names that end in `_CONFIG` or `_CONF` (`DOCKER_AUTH_CONFIG`, `KUBE_CONFIG`, `KAFKA_SASL_JAAS_CONFIG`) are hidden, as they hold a key or login, or point at a file that does. When one holds a file path (it ends in `.json` or is a path), the path is not redacted. When it holds anything else, such as the key's JSON itself, its whole value is redacted. A name that is `GPG_KEY` or `GPG_KEYS`, or ends in one after an underscore, is hidden too. Its value is not redacted when it holds only 40-character hex fingerprints of public keys, as the official `python` Docker images set it. The others are `MARKSCHEME_JUDGE*`, `ACTIONS_*`, `AWS_*`, `AZURE_*`, `GIT_CONFIG_*`, `SSH_AUTH_SOCK`, `GPG_AGENT_INFO` and the GitHub Actions file commands (`GITHUB_ENV` and the like). The values of `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>` are most often ordinary text, such as `git@github.com:` for `url.<base>.insteadOf`, so redacting them whole would rewrite every git remote in the output. The credential of an `http.extraheader` (`AUTHORIZATION: basic ...`) and the password or token in a URL are found by the rules above. A secret among them, such as `AWS_SECRET_ACCESS_KEY`, a URL with a password or the `sig=` of an Azure SAS, matches a rule above, so it (or its secret part) is redacted. Once per run, `markscheme run` prints one line on stderr that names the hidden variables (never their values). To let a hidden name through to the agent, list it in `run.env_passthrough`. This does not change what is redacted, and the file commands never pass. An agent that runs git or a cloud SDK may need some of these settings: list the `GIT_CONFIG_*`, `AWS_*` or `AZURE_*` names it uses (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_0`, `GIT_CONFIG_VALUE_0`, `AWS_REGION`, `AZURE_OPENAI_ENDPOINT`). The stderr line names the ones that were hidden.
- **`run.env: minimal`** is the safer mode for an agent you do not trust. The agent then gets only `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `LANG`, `LANGUAGE`, `LC_*`, `TZ`, `TMPDIR`, `TMP`, `TEMP` and `CI` (plus what Windows needs to start a process), `MARKSCHEME_*`, and the names in `run.env_passthrough`. The default, `inherit`, passes everything except the variables above, as v1 did.
- **Redaction finds exact copies and the value patterns above.** The whole value of a secret name is also found without the spaces or line breaks around it, if that leaves 8 characters or more. Each secret from the environment is also found in the encoded forms that libraries write without being asked, when a form differs and has 8 characters or more. These are the secret escaped inside a JSON string, with `/` written `\/` (PHP's `json_encode`), and percent-encoded for a URL or form (`encodeURIComponent`, also with `+` for a space). Any other encoding defeats it, such as base64, a change of letter case or a secret split across lines. That is why secrets are kept from the agent in the first place. The suite name, case ids, check ids and kinds are never redacted, and nor are the trace paths the suite gives. They come from the suite file and the runner, and rejudge matches them against the suite file. The names of the trace files the agent writes are redacted like its other text, but the folders the runner made for them are kept. If that hides part of a name, rejudge cannot find the file, so the trajectory checks of that attempt become errors. The trace files themselves stay in the results folder as the agent wrote them, unredacted. `results.json` stores trace paths relative to the suite or results folder, never as absolute paths. A file outside both that a `traces:` path gave is stored as `[suite traces: entry N]` and its path from the folder that holds that entry. It reaches the badge branch only if you publish it.
- **Summaries are escaped.** In `summary.md`, the job summary and the comparison comment, agent output, case ids and messages show as text: no HTML, images, code spans or links render.
- **Rubric and calibration files stay inside the suite folder.** `rubric_file` and `judge.calibration` refuse absolute paths, `..` and symbolic links that lead outside it. A case's `traces:` paths are read wherever they point, in the run and in the judge job, so a suite can make the judge job read any file its user can read. The suite is trusted, like any CI script: review changes to it. A trace line that is not JSON is reported by its line number and a fixed reason (`creds.env:2: not valid JSON (unexpected character)`), never with any of its text.
- **No planted judge answers.** `markscheme run` uses no judge cache unless you pass `--judge-cache <dir>`. A cached answer is trusted as it is, so choose a folder the agent cannot write to.
- Case input reaches the command only on stdin and in `MARKSCHEME_INPUT`, never on the command line, so a case cannot inject shell syntax. All action inputs reach shell scripts through environment variables, never interpolated into the script.
- **Traces and agent output are untrusted data.** They are parsed, never executed, with file, line, error and span counts capped and tool results truncated. Traces never reach a judge: trajectory checks are deterministic. Trace folders are named from a hash of the case id and never leave the output folder.
- **The review server** binds to 127.0.0.1 by default, serves its page with a per-session token, which every API request (reading items included) must send back. That stops other websites from driving it. It is not a password: anyone who can open the page on that address gets the token. It also checks the `Host` header, which blocks DNS rebinding: on 127.0.0.1 it accepts `127.0.0.1:<port>` and `localhost:<port>`. To reach it from another machine, pass the address you will browse to, for example `--host 192.168.1.20 --allow-remote`. Then use exactly that address and port in the browser. `0.0.0.0` and `::` are refused, because the Host header could not be checked.
- **`claude-cli`** sends the material on standard input and the system prompt in a private temporary file, never on the command line. It runs in an empty temporary folder with no tools, MCP servers, settings files or CLAUDE.md, and kills the whole process group after 120 seconds. [docs/judges.md](docs/judges.md) says what is not isolated.
- **Judge input** (agent input and output, few-shot examples, copy, sources) is HTML-escaped, so no tag can end the block it sits in. The prompt treats it as untrusted data and the answer must be structured JSON. This reduces prompt-injection risk; it does not remove it.
- **`report.html`** has no scripts. Its Content-Security-Policy blocks scripts, all external loads, frames, form submission and a change of base address. `markscheme report` checks every field it renders. Before publishing to Pages, the action renders the report again from `results.json`. Then `scripts/publish-badge.sh` refuses any file that lacks markscheme's exact header, or holds a tag, attribute or link the renderer never writes (see [docs/pages.md](docs/pages.md)).
- Judge API keys are read only from environment variables (`ANTHROPIC_API_KEY` or `OPENAI_API_KEY`), set from a repository secret. They are never put in config.
- Every judge except `mock` and `none` sends the material being judged to its provider. Do not judge material you are not allowed to share.
- Third-party actions in this repository's workflows, the workflow templates and `action.yml` are pinned by commit SHA, with the version in a comment beside each, so a moved tag cannot change what runs.

## Licence

MIT. See [CONTRIBUTING.md](CONTRIBUTING.md) to help out.
