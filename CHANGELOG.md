# Changelog

Versions follow semantic versioning. The action is used as `boscofoulsham/markscheme@v2`. Its tags `v1` and `v2` stay where they are, so a workflow that names them does not change. Version 3.0.0 adds commands to the CLI and changes nothing in the action's inputs or outputs.

## 3.0.0 (27 December 2026)

For agents that say "done" when it isn't. v1 and v2 configs, commands and results formats do not change, with one change in behaviour:

- **The `claude-cli` judge no longer uses an API key unless you allow it.**
  - `ANTHROPIC_API_KEY`, gateways, and Bedrock, Vertex and Foundry settings used to reach the CLI and could bill by use.
  - If you relied on that, judged checks are now skipped with a message that names the variable. Set `allow_api_keys: true` in `~/.markscheme/config.yml` or `MARKSCHEME_ALLOW_API_KEYS=1` to go back.
  - It no longer gets `GIT_*`, `NODE_OPTIONS` and the like, or `PATH` entries inside the project.
  - See [docs/judges.md](docs/judges.md#claude-cli).

New in this version:

- **Done check** (`markscheme verify`, see [docs/done-check.md](docs/done-check.md))
  - An independent checker tries to prove or refute each claim in a handback, and markscheme replays its proofs.
  - Adapters for Claude Code, Codex, Antigravity, Gemini CLI and a command of your own. No API key: keys are removed unless `MARKSCHEME_ALLOW_API_KEYS=1`.
  - Run live with Claude only. Codex, Antigravity and Gemini are **not run live**.
  - `markscheme setup`, an MCP server (`markscheme mcp`) and a stop hook.
  - Verdicts are posted to run state, in local files or a commonplace server (`markscheme runs`). The server store is tested against commonplace's own stand-in server, not a deployed one.
  - A check cannot push or deploy: on Linux its commands run behind a wall, see only their own programs and cannot reach Docker. The Mac wall is **not run live**.
  - A benchmark of seeded false and true handbacks in `evals/done-check`.
- **Loop governor** (`markscheme loop`, `loop_check`, see [docs/loop-governor.md](docs/loop-governor.md))
  - Answers continue, diagnose, redesign or stop, and refuses further rounds until a diagnosis is recorded.
- **Evals written for you** (`markscheme write-evals`, see [docs/improve.md](docs/improve.md))
  - Writes realistic cases with a held-out set for a repo, a skill or a goal. Sorts them into weaknesses and guards, and sets aside cases that do not tell good from bad.
- **Automatic improvement** (`markscheme improve`)
  - Proposes a change from real failures. Keeps it only when the checks pass a bar that rises with each look, a blind judge agrees at 0.05, and no refusal answer, judged on its own, got worse or went unjudged. A broken dev refusal rejects before the held-out look. `write-evals` always holds a refusal out. `--failures` text is masked for secrets and personal data. The proposer is told what a good answer to each failing dev case must do. A repo or skill is run as write-evals ran it. A usage limit while judging can be resumed. `improve --apply <report folder>` applies it in a separate step.
- **Comparisons** (`markscheme bench` and `choose`, see [docs/bench.md](docs/bench.md))
  - Compares apps, models, effort levels and skills on quality, time and tokens, with a live run over six Claude setups in `examples/bench/results`.
  - `choose` never picks an arm with doubtful attempts, such as missing or unjudged ones, or ones by another model.
  - The first outcome of an attempt is final. Running the same command again only fills in attempts that never started or were cut off, and counts second starts. An attempt stopped by a usage limit is not made, never a 0.
  - Says why attempts failed, with counts, and when that looks like the network or the service.
  - One `--out` folder holds one comparison: `bench` stops when the suite, an arm, a limit or an app version has changed.
- **Usage limits and lost sign-ins** are believed only in the app's structured status or its own words. A generic command that exits with an error has failed.
- **Live judge runs**: `calibrate` has been run through a signed-in Claude CLI (see `examples/calibration/live`).

## 2.1.1

Fixes found by repeated independent reviews. No config or results format changes; a few rules are stricter, as noted.

- **rejudge**
  - Takes the lower of the stored and recomputed result for every check, and refuses results that do not match the suite file.
  - Works out usage again from the trace files.
  - Reads a case's own `traces:` paths again from the suite file, including paths outside the suite folder and under `~`.
  - Needs `--repeat` when the run had one.
  - Removes `score.json`, `summary.md` and `report.html` from `--out` before anything else.
  - Honest outputs with `***` or `****` in them keep their scores.
- **compare**
  - Under `--fail-on-regression significant` or `any`, the gate now fails when the candidate skipped judged checks the baseline judged (use `--allow-skipped` to accept that).
  - It also fails when a case the baseline scored has no score in the candidate, for example because its checks now have weight 0 (use `--allow-missing`).
  - `any` judges only the cases both runs share, so added cases cannot hide a drop.
- **Traces**
  - Reads Claude Code subagent transcripts, session folders and continued sessions.
  - Reads Vercel AI SDK, OpenInference and OpenLLMetry spans and the Python SDK's span JSON.
  - Reads the AI SDK 7 `@ai-sdk/otel` integration's own `agent_step`, `rerank`, `decide` and `extract` operations. A `decide` or `extract` span with a model response or token counts is a model call, and the root span over it is an agent span.
  - Keeps span times to within a microsecond, so spans less than a millisecond apart (a mocked model call) stay in order for `no-error-unhandled` and `tool-order`. Spans whose start times are the same whole millisecond (AI SDK tool calls run in parallel) still go by line order in the file. Where a source gives some times in whole milliseconds, as the AI SDK does for start times, `no-error-unhandled` compares in whole milliseconds and uses the trace order for a tie.
  - Treats arguments that were not recorded or were cut off as unknown, so a check that depends on them gives an error rather than a result.
  - Budgets that cannot count every LLM call are errors, unless the counted calls already break them.
  - A tool call the model asked for must match a tool that ran, in every format. OpenAI Agents SDK handoffs count as calls to their `transfer_to_<agent>` tool.
  - Calls repeated in input messages (seeded conversation history) are never counted and never make a check an error.
  - A folder in `traces:` is read with its subfolders, skipping only Claude Code's data folders.
  - `no-error-unhandled` fails a run whose agent span failed, or that ended on a Claude Code API error.
  - `no-error-unhandled` does not count a model call inside a tool or agent span that started before the error ended, such as a sub-agent run as a parallel tool or a second agent run in parallel.
- **Secrets**
  - One rule set decides what the agent does not see and what is redacted.
  - Many more credential names, token formats and value shapes are caught.
  - Placeholders, settings, code and ordinary prose are left alone.
  - A secret in a JSON field, an XML element such as `<password>`, or a quoted string set by a secret name is redacted whole, whatever its shape.
  - Lower-case password keys (`db_password`, `dbPassword`, `pwd`) are redacted too, while list settings such as `AUTH_PASSWORD_VALIDATORS` and joined words such as `next_page_cursor` are left alone.
  - The judge sees the redacted output in `run` too.
  - A stderr line names the variables kept from the agent.
- **Judges**
  - A calibration made with a `mock` judge needs `allow_recorded`, like recorded verdicts.
  - A run a mock judge answered says "(mock judge)" in its headline, summary, report and badge.
  - `badge: pass_hat_k` shows pass^k, and the `pass-hat-k` output is set, only when every case repeats.
  - The calibration gate refuses a judge with no fixed model (`claude-cli` with none, an alias, or `-latest`).
- **Checks**
  - `json-schema` and `tool-args` check JSON Schema draft 2020-12 keywords in full; a schema with a keyword they do not check is refused when the suite loads.
  - `compare` scores a case the same way in both runs when only one run used `repeat`.
  - Rejudge refuses stored attempts on a case the suite runs once.
  - Rejudge never reads trace files that `results.json` adds to a fixed-output case, and publishes the suite's output for it.
  - Rejudge publishes a negative or non-finite stored duration as 0.
  - Nested LLM spans that record one call (a framework and the provider SDK) count once.
  - `no-error-unhandled` passes an error that the call around it recovered from.
- **Runner**
  - A command that leaves a background process running is no longer reported as timed out.
  - Background processes are stopped when the command exits.
- **Action and templates**
  - The artefact carries the agent's trace files to the judge job.
  - Rejudge gets the run's `repeat`.
  - A comparison is not run, and no badge is published, after a refused rejudge.
  - CI runs the template's eval and judge jobs (with `repeat: 2`) and tests Node 22.18.0.
- **CLI**
  - In `run` and `rejudge`, a judge that starts but then skips judged checks (a `claude-cli` judge that is not signed in) says why on stderr.
  - `copy` writes to `.markscheme/copy` by default, so it no longer overwrites a run's `results.json` in `.markscheme`. A script that reads the copy check's `results.json` from `.markscheme` should pass `--out .markscheme` or read `.markscheme/copy`.
  - Clearer messages: `DEFERRED` for deferred runs, the first error under the headline, "did you mean" for a mistyped assertion type, and the key to set for a judge that cannot run.

## 2.1.0

Pages report publishing, judge escalation, repeated cases in compare, and the self-eval suite. See the README.

## 2.0.0

Calibrated judges with a CI gate, trajectory checks on real traces, reliability over repeated runs, regression comparison, and the three-job action template.

## Releasing

1. Merge the release branch into `main` once CI is green.
2. Create the release `vX.Y.Z` on GitHub from `main`.
3. Move `v2` to the same commit: delete the `v2` release and tag, then create them again at the new commit. Never move `v1`, and never move a `vX.Y.Z` tag.
