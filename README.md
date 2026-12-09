# markscheme

[![markscheme score](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/boscofoulsham/markscheme/badges/score.json)](https://github.com/boscofoulsham/markscheme/actions/workflows/self-eval.yml)
[![CI](https://github.com/boscofoulsham/markscheme/actions/workflows/ci.yml/badge.svg)](https://github.com/boscofoulsham/markscheme/actions/workflows/ci.yml)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)

Small, honest eval loops for AI agents: a CI score badge, scoring of agent hand-offs against what happened next, and copy-and-claims checks.

**Want to try it?** Follow the [Quick start](#quick-start-about-5-minutes). It runs the bundled examples on your machine in about five minutes, with no accounts and no API key.

**Status:** v0.1, built December 2026.
**Built by Bosco Foulsham.** Half of a pair with [mcp-commonplace](https://github.com/boscofoulsham/mcp-commonplace), the shared agent memory: public method, private data.

One rule applies everywhere: **a check that did not run is reported as skipped and never counts as a pass.** Deterministic checks need no API key. The LLM judge needs an `ANTHROPIC_API_KEY` (or `OPENAI_API_KEY` for an OpenAI-compatible endpoint); without one, judged checks are skipped and the badge says "(no judge)". The badge above is this repository grading its own example suite on every push.

## What it looks like

Real output from the example suite, with no API key set:

```text
$ node src/cli.ts run --config examples/agent-suite/markscheme.yml
markscheme: tickly-assistant: 100% (no judge) (threshold 80%) PASSED
  deterministic 100%, judged n/a; 21 pass, 0 fail, 0 error, 1 skipped
  results written to /path/to/markscheme/.markscheme

$ node src/cli.ts run --config examples/agent-suite/markscheme.yml --judge anthropic:claude-haiku-5-5 --require-judge
markscheme: tickly-assistant: 100% (no judge) (threshold 80%) FAILED
  deterministic 100%, judged n/a; 21 pass, 0 fail, 0 error, 1 skipped
  - judge required but 1 judged check was skipped (judge anthropic:claude-haiku-5-5 unavailable)
```

And the weekly handback report, which turns a recurring failure into a lesson in agent memory (abridged; run on the fixture in `tests/fixtures/handbacks/memory-clone`, where 7 of 8 handbacks are still waiting for an outcome):

```text
$ node src/cli.ts weekly --dir tests/fixtures/handbacks/memory-clone --week 2026-W49
| Agent | Model | Handbacks | Scored | Mean score | Bug rate | Rework rate | Unverified-claim rate |
| claude-code | claude-sonnet-5-5 | 8 | 1 | 70% | 13% | 0% | 38% |

- [observed] claude-code (claude-sonnet-5-5) reported tests passing without running them in 3 of 8
  handbacks in 2026-W49; ask for the test command and output before accepting.
```

## Why

Most eval tooling answers "did this prompt change score better?". I had three different questions. Is my agent repo still behaving after this pull request? Can I trust my coding agents' hand-offs? Does my written copy stay on-style and within its sources? markscheme answers those three with a small TypeScript core: two runtime dependencies (`yaml`, `zod`) and no build step.

## The three loops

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

## Quick start (about 5 minutes)

This runs the bundled example suite on your own machine. No accounts and no API key are needed.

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

`npm ci` installs the two runtime dependencies (`yaml` and `zod`). There is no build step.

### 3. Try it: score an example agent

```sh
node src/cli.ts run --config examples/agent-suite/markscheme.yml
```

You should see this (the path on the last line will be yours):

```text
markscheme: tickly-assistant: 100% (no judge) (threshold 80%) PASSED
  deterministic 100%, judged n/a; 21 pass, 0 fail, 0 error, 1 skipped
  results written to /path/to/markscheme/.markscheme
```

"(no judge)" is expected. One check needs an LLM judge, so it is skipped and never counted as a pass. For the full table of every check, open `.markscheme/summary.md`.

### 4. See a skipped judge fail on purpose

```sh
node src/cli.ts run --config examples/agent-suite/markscheme.yml --judge anthropic:claude-haiku-5-5 --require-judge
```

With no API key this prints `FAILED` and exits with code 1. That is the point: a check that did not run is never a pass.

### 5. Score agent hand-offs (the weekly report)

This copies a small fixture memory repo, then reports on one week of fake hand-offs:

```sh
cp -r tests/fixtures/handbacks/memory-clone /tmp/memory-demo
node src/cli.ts weekly --dir /tmp/memory-demo --week 2026-W49 --write-lessons
```

The report is printed and saved to `/tmp/memory-demo/evals/reports/2026-W49.md`. The lesson it found is saved to `/tmp/memory-demo/topics/agent-lessons.md`. The fixture includes one deliberately broken line, so the report also lists an invalid record.

### 6. Optional: switch the judge on

Get an API key from the [Anthropic Console](https://console.anthropic.com/), then, in the same terminal:

```sh
export ANTHROPIC_API_KEY=YOUR-API-KEY
node src/cli.ts run --config examples/agent-suite/markscheme.yml --judge anthropic:claude-haiku-5-5
```

The key is read from the environment only. It is never written to results.

### Next steps

- Put it in CI for your own agent repo: see [Use it in your own agent repo](#use-it-in-your-own-agent-repo).
- Check your writing for em dashes, American spellings and unsupported claims: see [Copy and claims](#copy-and-claims-loop-c).
- Run it on real agent hand-offs: see [docs/loops.md](docs/loops.md).

In the commands in this README, `markscheme` means `node src/cli.ts` run from your clone. Run `npm link` in the clone if you want a `markscheme` command. Installing it into another project's `node_modules` does not work, because Node does not strip TypeScript types inside `node_modules`.

### If something goes wrong

| What you see | Why | Fix |
|---|---|---|
| `node: command not found` | Node is not installed | Install Node 22.18 or newer from [nodejs.org](https://nodejs.org/en/download), then open a new terminal |
| An error about `.ts` files or unexpected syntax | Node is older than 22.18 | Run `node -v`, then upgrade Node |
| `npm error ... package.json` or `ENOENT` | You are not in the clone | Run `cd markscheme`, then try again |
| `Cannot find package 'yaml'` | `npm ci` has not run | Run `npm ci` inside the clone |
| `Invalid markscheme config ... file not found` (exit 2) | Wrong folder or path | Run from the clone, with `--config examples/agent-suite/markscheme.yml` |
| `(no judge)` and `1 skipped` | No API key, so the judged check was skipped | Expected. See step 6 to switch the judge on |
| `FAILED` with `judge required but 1 judged check was skipped` | You used `--require-judge` without a working key | Set `ANTHROPIC_API_KEY` (step 6), or drop `--require-judge` |
| `markscheme: command not found` | There is no global command | Use `node src/cli.ts ...`, or run `npm link` in the clone |

## Use it in your own agent repo

1. Copy [`examples/workflows/agent-repo.yml`](examples/workflows/agent-repo.yml) to `.github/workflows/markscheme.yml` in your agent repo.
2. Write a `markscheme.yml` at the repo root. Start from [`examples/agent-suite/markscheme.yml`](examples/agent-suite/markscheme.yml): point `run.command` at your agent (it receives the case input on stdin and in `MARKSCHEME_INPUT`) and add 10 to 30 cases.
3. Optional: add an `ANTHROPIC_API_KEY` repository secret (on GitHub: your repository, **Settings**, **Secrets and variables**, **Actions**, **New repository secret**) to switch on `llm-rubric` checks. Without it they are skipped and the badge reads "(no judge)".
4. Add the badge to your README, replacing the owner and repository:

   ```markdown
   [![markscheme](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/OWNER/REPO/badges/score.json)](https://github.com/OWNER/REPO/actions)
   ```

The badge needs a public repository, because Shields reads the JSON from `raw.githubusercontent.com`.

The badge only appears after the first push to your default branch has run the workflow.

### Action inputs and outputs

| Input | Default | Meaning |
|---|---|---|
| `config` | `markscheme.yml` | Suite file, relative to `working-directory` |
| `working-directory` | `.` | Where to run |
| `judge` | none | Judge spec, e.g. `anthropic:claude-haiku-5-5`. Key comes from `ANTHROPIC_API_KEY` |
| `require-judge` | `false` | Fail if any judged check was skipped (use on the default branch) |
| `publish-badge` | `false` | Force-push `score.json` to the badge branch (push to default branch only) |
| `badge-branch` | `badges` | Orphan branch for the badge |
| `node-version` | `22` | Must be 22.18 or newer: the CLI is TypeScript run with native type stripping |
| `artifact-name` | `markscheme-results` | Change it if you call the action more than once per run |
| `github-token` | job token | Used only to push the badge branch |

Outputs: `score` (0 to 1), `passed`, `judge-skipped`. The action uploads `results.json`, `score.json` and `summary.md` as an artefact and writes the table to the job summary. The job fails if the suite does not pass.

CLI exit codes: 0 passed, 1 below threshold or a required judge was skipped, 2 configuration error.

## Config reference

```yaml
version: 1
name: my-agent
threshold: 0.8            # overall score needed to pass, 0 to 1
judge: anthropic:claude-haiku-5-5   # optional
require_judge: false      # true: a skipped judge fails the run
run:
  command: node agent.mjs # input on stdin and in MARKSCHEME_INPUT
  timeout_ms: 10000
cases_file: more-cases.jsonl   # optional, merged with cases below
cases:
  - id: greets
    input: hello
    vars: { tone: friendly }   # exposed as MARKSCHEME_VAR_TONE
    # output: "fixed text"     # use instead of a command, for snapshot suites
    assert:
      - { type: contains, value: hello, weight: 2, name: says hello }
```

Every assertion takes optional `weight` (default 1) and `name`. A `MARKSCHEME_JUDGE` environment variable, if set, overrides both `--judge` and `judge:` in the file.

Judge specs: `anthropic:<model>` (key from `ANTHROPIC_API_KEY`, optional `ANTHROPIC_BASE_URL`), `openai-compatible:<model>` (key from `OPENAI_API_KEY`, optional `OPENAI_BASE_URL` for a local or third-party server), `mock` for tests, or `none`.

| Type | Value | Passes when |
|---|---|---|
| `contains` | string | Output includes it (case-sensitive) |
| `not-contains` | string | Output does not include it |
| `icontains` | string | Output includes it, ignoring case |
| `regex` | string or `/pattern/flags` | Output matches |
| `not-regex` | string or `/pattern/flags` | Output does not match |
| `equals` | string, or any JSON value | Trimmed text equals it; for non-strings the output is parsed as JSON and deep-compared |
| `is-json` | none | Output parses as JSON |
| `json-schema` | schema object | Output is JSON and satisfies a schema subset (type, properties, required, items, enum, const, additionalProperties, length, range and item-count limits) |
| `max-length` | integer | At most that many characters (trimmed) |
| `min-length` | integer | At least that many characters (trimmed) |
| `exit-code` | integer, default 0 | The command exited with it |
| `no-em-dash` | none | No U+2014 in the output |
| `british-english` | optional `{ allow_ize: true }` | No American spellings from a curated list |
| `llm-rubric` | rubric text | The judge says the output meets the rubric (judged, skipped without a judge) |
| `retrieval` | `expected` list, optional `k`, `metrics`, `min` | Each listed metric (recall, MRR, nDCG) meets its minimum (see below) |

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

Extra fields such as `score` or `text` are ignored. Ids are compared exactly, with no trimming and no case folding. Log lines before or after a one-line JSON result are ignored, and so are log lines before a pretty-printed one (which must start with a line holding only `{` and run to the end of the output). If more than one result object appears, a pretty-printed one wins, then the last one-line one. The safest habit is to print the result once, on the last line. Output with no JSON object holding a `results` array, or a result whose `id` is not a string, fails the check with a score of 0.

Relevance is binary: an id is either in `expected` or not.

- **Recall at k:** the share of expected ids that appear in the top `k` results.
- **MRR:** 1 divided by the rank of the first expected id. It looks at the whole list, not just the top `k`. It is 0 if none appear.
- **nDCG at k:** rewards expected ids that appear early in the top `k`. A hit at rank 1 counts fully, and later hits count less. The score is divided by the best possible score, so 1 means a perfect order.

Duplicate ids in the results are dropped, keeping the first. The check scores the mean of the listed metrics, whether it passes or fails, so partial credit counts towards the suite score. That means a suite can meet its threshold while some retrieval checks fail their minimums; set the threshold with that in mind. It passes only if every listed metric meets its minimum (a value equal to the minimum passes). In `.markscheme/results.json` each retrieval check's `details` records all three metrics, the hits and the rank of the first hit. The run's `retrieval` block holds the mean of each metric over every retrieval check that was not skipped. A check that errored, for example because the agent timed out, counts as 0 there and is counted in `errored`, so a flaky agent cannot improve its averages by timing out on hard queries.

A runnable example is in [`examples/retrieval`](examples/retrieval):

```text
$ node src/cli.ts run --config examples/retrieval/markscheme.yml --out /tmp/ret-out
markscheme: snoozly-retrieval: 95% (threshold 90%) PASSED
  deterministic 95%, judged n/a; 6 pass, 0 fail, 0 error, 0 skipped
  retrieval: recall@5 0.917, MRR 1.000, nDCG@5 0.922 over 6 checks
  results written to /tmp/ret-out
```

## How scores work

- Each check is `pass`, `fail`, `error` or `skipped`. Most checks score 1 for a pass and 0 for a fail. The exception is `retrieval`, which scores the mean of its listed metrics whether it passes or fails. Error counts as 0 (a broken check is not a free pass). This includes `llm-rubric`: the judge's own 0 to 1 score is recorded in the results but does not change the check's score.
- **Skipped is excluded from every mean and never counts as a pass.** An `llm-rubric` check with no API key is skipped.
- Scores are weighted means, reported three ways: deterministic, judged, and overall (over everything that ran). The judged score appears separately so a flaky judge cannot hide behind solid deterministic checks.
- The run passes when `overall >= threshold` and, if `require_judge` is set, nothing judged was skipped.

Badge colours:

| Badge | Meaning |
|---|---|
| Bright green | Passed, overall 90% or more |
| Green | Passed, 80% to 89% |
| Yellow | Passed with a threshold below 80%, overall under 80% |
| Red | Failed (also when the judge was skipped) |
| Pale blue, "(no judge)" | Passed, but at least one judged check was skipped, so the number is partial |
| Grey, "no checks" | Nothing ran |

## Handback log format (loop b)

Agents write one JSON object per line when they finish a task; outcomes are logged later. In a memory repo they live in `evals/handbacks/*.jsonl` and `evals/outcomes/*.jsonl` ([examples](examples/handbacks)).

```json
{"schema":"markscheme.handback/v1","id":"hb_2026-12-03_d4e5f6","ts":"2026-12-03T11:05:00Z","agent":"claude-code","model":"claude-sonnet-5-5","repo":"example-org/tickly","task":"Fix the empty-list crash","claims":["Fixed the crash","Tests pass"],"tests_run":[{"command":"npm test","result":"not_run"}],"files_changed":["src/filter.ts"]}
{"schema":"markscheme.outcome/v1","handback_id":"hb_2026-12-03_d4e5f6","ts":"2026-12-05T09:30:00Z","kind":"bug","severity":"medium","note":"Still crashed with one completed item."}
```

Outcome kinds: `accepted`, `bug` (low 0.1, medium 0.25, high 0.5 penalty), `rework` (0.2), `revert` (0.6), `claim_false` (0.3). A handback with no outcome after 7 days scores as accepted. Deterministic checks also flag "tests pass" claims with no test run, and work reported as done or tests reported as passing while a recorded test run failed; each failed check costs 0.2. A handback starts at 1 and its score never goes below 0.

```sh
markscheme weekly --dir ../my-memory-clone --write-lessons
```

By default it reports on the last complete ISO week (Monday to Sunday, UTC); pass `--week 2026-W49` for another week. Lines that are not valid JSON or do not match the schema are listed in the report, not dropped silently. It writes `evals/reports/<week>.md` and, when a pattern appears at least twice and in at least 25% of an agent's handbacks that week, appends a lesson to `topics/agent-lessons.md`. A weekly workflow for a private memory repo is in [`examples/workflows/weekly-report.yml`](examples/workflows/weekly-report.yml).

## Copy and claims (loop c)

```sh
markscheme copy README.md docs/*.md --sources sources.yml --config copy.yml --judge anthropic:claude-haiku-5-5
```

- **Deterministic**: em dashes, American spellings (curated list with British suggestions), banned phrases, hype words, exclamation density and sentence length.
- **Claims**: sentences with claim cues (numbers, "reduces", "linked to", "studies show") are extracted and a judge (from `--judge`, or `claims.judge` in `copy.yml`) checks each against `sources.yml`, a list of `{id, title, url, text}` entries you write by hand. The judge must return a verbatim quote, and the quote is then verified against the source text without any model. Unsupported, contradicted, unclear or unverifiable claims fail. With no judge, claim checks are skipped, so use `--require-judge` in CI.
- **Tone** (optional): judged against a few example passages you supply.

The copy check passes only at 100%. See [docs/private-repo-copy-check.md](docs/private-repo-copy-check.md) for running it from a private app repo.

## Design choices

[promptfoo](https://github.com/promptfoo/promptfoo), [Inspect](https://inspect.aisi.org.uk/) and [DeepEval](https://github.com/confident-ai/deepeval) are good tools, and for prompt matrices, red-teaming or research benchmarks you should use them. I did not build on them for three reasons. None models "score a past event once outcomes arrive" (loop b). The copy checks are bespoke code in any framework. And a drop-in Action is easier to trust when it installs two small dependencies rather than dozens or a second language runtime. A composite action with no build step is also fully readable in `action.yml`.

To move to promptfoo anyway, `markscheme export-promptfoo --config markscheme.yml > promptfooconfig.yaml` emits a best-effort, one-way conversion: an `exec` provider for your command (or `echo` for fixed outputs), and the assertions promptfoo also has (`contains`, `not-contains`, `icontains`, `regex` and `not-regex` without flags, string `equals`, `is-json`, `json-schema` as `is-json` with a schema, and `llm-rubric`). Anything it cannot map is listed in a comment at the top. It does not round-trip.

## Limits

- Suites are meant for 10 to 30 cases run by shell command, four at a time, not large matrices.
- Judged checks (`llm-rubric`, claims, tone, handback overclaiming) need an API key. Without one they are skipped, so a run with no key measures deterministic checks only.
- One judge sample per check. LLM judges are noisy; the rubric hash, model and harness version are recorded so runs are reproducible, but a verdict is not ground truth.
- The spelling list is curated, not exhaustive. Claim extraction is cue-based and will miss claims without a cue.
- Handback grading regexes catch the obvious overclaims, not subtle ones.
- Badges need a public repository. Requires Node 22.18 or newer.

## Security notes

- Only the badge job gets `contents: write`, and it only acts on a push to the default branch. Pull requests, including from forks, run with a read-only token and never publish.
- The action does not use `pull_request_target`. Note that `markscheme.yml` runs a shell command, so treat changes to it as code review, the same as any CI script. The command inherits the step's environment, including `ANTHROPIC_API_KEY` when you set it.
- Case input reaches the command only on stdin and in `MARKSCHEME_INPUT`, never on the command line, so a case cannot inject shell syntax.
- All action inputs reach shell scripts through environment variables, never interpolated into the script.
- Judge input (agent output, copy, sources) is framed as untrusted data, the answer must be structured JSON, and quotes are checked deterministically. This reduces prompt-injection risk; it does not remove it. The judge has no tools.
- Judge API keys are read only from environment variables (`ANTHROPIC_API_KEY` or `OPENAI_API_KEY`), set from a repository secret. They are never put in config and never written to results.
- Third-party actions in this repository's workflows are pinned to major versions. Pinning to commit SHAs is stricter.

## Licence

MIT. See [CONTRIBUTING.md](CONTRIBUTING.md) to help out.
