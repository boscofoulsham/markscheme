# Comparisons: `bench` and `choose`

`bench` runs the same cases through several arms. An arm is an app, a model, an effort level and an optional skill. It reports quality, time and tokens with honest uncertainty. `choose` reads the result and names one arm for one kind of job.

```
markscheme bench --suite <markscheme.yml or its folder> --arms <arms.yml> [--kinds kinds.yml] [--repeat k] [--out .markscheme/bench]
                 [--concurrency 2] [--seed 1] [--timeout 600] [--judge <spec>] [--json]
markscheme choose --bench <bench.json> --kind <job kind> [--prefer quality|speed|tokens] [--min-quality 0.8]
                  [--available claude,codex] [--not-lab <lab>] [--json]
```

Exit codes: `bench` 0, or 1 when no arm could be measured. `choose` 0 with a choice, 1 when the answer is "none". Both exit 2 for a usage or config error.

`bench` uses your own sign-ins and spends real usage: cases x arms x repeats agent runs.

## Inputs

**Suite.** An ordinary v2 suite. Each case's `input` goes to the agent and its answer is scored by the case's own checks. `run.command` is ignored (the format still requires it). Cases with a fixed `output` or with trajectory checks are refused. `llm-rubric` checks use the suite's judge, or `--judge`; with `--judge none` or no judge they are left out for every arm, and `choose` will not pick on such a run. `MARKSCHEME_JUDGE`, when set, outranks both, `--judge none` included.

**Workspace.** A case may set `vars.workspace` to a folder inside the suite's folder. Each attempt gets its own temporary copy (from where the folder leads if it is a link; links inside it are left out), which the agent may read, run and edit. Without one the agent may only answer. Only the answer is scored, not the files. A workspace that holds the suite file or the output folder is refused, as it would hand over the answers. So is one with no files in it. If git ignores files in a workspace, `bench` names them once at the start, because a clone would not have them.

**A copy is not a sandbox.** An agent with a shell can read and write anywhere you can, the original folder and the expected answers included. Agents do go looking unasked when something seems to be missing.

- The prompt says that everything needed is in the current folder and to stay inside it. Variables that name the project's folder are removed.
- An answer that names a path in the suite's folder, its git repository, the output folder or another attempt's folder is a problem, so `choose` will not pick that arm for that kind. Those hold the originals and the expected answers.
- Any other path outside is only a note in the report, "named a path outside its folder". An answer may well suggest `/var/backups` without having looked there.
- Variables that change how git, a shell or a language runtime starts (`GIT_*`, `NODE_OPTIONS` and others) are removed, as are `PATH` entries inside the project or the current folder. The judge gets the same.
- That flag reads the answer only, because adapters do not report tool calls. It misses an agent that looked elsewhere and did not say so, relative paths such as `../`, and paths with spaces. It flags a path in the project that an answer only suggests.
- For results that matter, run `bench` where the suite's folder is hidden from the agent, such as a container.

**Kinds.** `kinds.yml` beside the suite maps case id to job kind (`debug-till: debug`). Cases not listed are `unspecified`. A kind cannot be called `all`.

**Arms.**

```yaml
arms:
  - id: haiku                      # unique
    adapter: claude                # claude | codex | gemini | antigravity | generic | fake
    model: claude-haiku-5-5        # optional; the app's default otherwise
    effort: low                    # optional
    skill: skills/check-the-answer # optional: a SKILL.md or its folder, relative to this file
    token_weight: 1                # optional: your own relative usage per token
```

A skill's `SKILL.md` text is put in the prompt between stated markers, so it works with any app. Other files in the skill's folder are not provided, and this measures what the skill's text does, not whether an app would have picked the skill up by itself.

## How it runs

- Every arm tries a case before the next case starts; case order and arm order are shuffled by `--seed`.
- Each attempt is written to `<out>/attempts/` as it lands, with anything a `privacy-leak` check finds masked, also in error messages and notes.
- An arm with no `model`, or with an alias such as `opus`, runs what the app picks. Answers from two models are a problem (below).
- An effort level the app is known not to have is refused before anything is spent: any but `low`, `medium`, `high`, `xhigh` and `max` for `claude`, and any at all for `gemini`. So is a `model` or `effort` for a generic command with no `{model}` or `{effort}`. If Claude's CLI warns that it ignored a setting, that is a problem (below). `codex` and `antigravity` levels are **not checked**.
- `CLAUDE_CODE_EFFORT_LEVEL` is never passed on.
- An arm that is not installed or signed in is `skipped`: no score, no rank.
- An adapter error (including a time-out) counts as quality 0 for that attempt. An arm whose every attempt errored is `failed` and never ranked.
- Each answer is stored before it is judged, so an interrupted run loses no answer.
- A case's own `repeat` is not used, and `bench` says so. Every case gets `--repeat` attempts.
- If the judge fails, the answer is kept and the attempt has no score, not 0. The report says how many checks were not judged.

## Running the same command again

The same command with the same `--out` picks up where the last run stopped. It only fills gaps:

- **The first outcome of an attempt is final.** An answer, an error, a time-out and an answer by another model all stand. Running failures again until they go away would hide how often an arm fails.
- It starts attempts that never started, and those that were cut off by Ctrl-C, a usage limit or a lost sign-in. Each start is written down before it happens.
- **A cut-off attempt gets one more start.** If that is cut off too, it is an error and scores 0.
- That does not hold for a usage limit or a lost sign-in that the app itself reports. The attempt then counts as not made, which is a problem and never a 0. Wait until the limit resets, then run the same command again.
- Each verdict of the judge is stored as it arrives and stands. A judge that failed is asked again, only about the checks it gave no verdict on. Another judge that you name with `--judge` is asked about all of them.
- Second starts, and second tries by the same judge, are counted for each arm and kind: in the report, in `bench.json` (`rerun`) and in the reason `choose` gives. Its confidence is then at most `weak`.

A usage limit stops the arm for that run. `bench` believes it only when the app reports it in its own structured way or in its known words. A generic command that fails has failed, whatever it says.

**One folder holds one comparison.** `comparison.json` records what is compared:

- the suite, its cases and workspaces;
- the arms with their skills;
- `--repeat`, `--timeout`, `--concurrency` and `--seed`;
- the version of each app, or the generic command with its program and the files it names by an absolute path.

If anything differs later, `bench` stops before it spends anything, says what changed and asks for a new `--out`. This includes an app that has updated itself. It also refuses a folder with results but no such record.

- **Free to change:** `kinds.yml` and `token_weight`. The stored results are grouped again at no cost. An app whose arms have made no attempt yet may also be installed or updated.
- A named file that changes while an attempt runs, or that was not there at first, is taken for the agent's own, such as a log. It is left out of this, and the report says so.
- **Not noticed:** a change in what those files import, in a folder the command names, or behind a relative path.
- Do not run `bench` twice at once with one `--out`.

## Problems

`bench` lists what makes an arm's results for a kind doubtful, in `bench.json` and in the report. `choose` picks only among arms with no problems. The problems are:

- attempts that were not made, for example after a usage limit;
- answers with a check that was not run or not judged;
- a model other than the one asked for. A full id must be the one that answered, give or take a date. An alias must be part of the name (`haiku` and `claude-haiku-5-5`);
- an arm with no `model`, or an alias, whose answers came from more than one model;
- a model or effort setting that the app said it did not use;
- an answer that names a path in the suite's, the project's or another attempt's folder;
- an app whose version changed during the run;
- every attempt ending in an error.

An attempt that errored or timed out is not doubtful. It is a failure and scores 0. The report and `bench.json` (`errorReasons`) say why, with counts, and `choose` says how many errors an arm it did not pick had. When all of an arm's errors look like the network or the service, the report says so. You may then want to run the comparison again with a new `--out`.

## Reading the figures

- The report starts with what differed, what did not, and how large a gap could have been missed. It lists only clear differences; every pair is in `bench.json`.
- The unit is the case. Repeats are averaged within a case first, so repeats reduce noise but do not add cases.
- Intervals are 95% and need at least 6 cases. Quality uses Wilson's interval, time and tokens a bootstrap-t over whole cases. Paired differences use a t interval, or Bonett and Price's for quality. They are not adjusted for looking at many pairs.
- Pairs of arms are compared on shared cases with the paired sign-flip test. Holm's correction covers the pairs for each measure, over all cases and within each kind. "No clear difference" does not mean equal.
- The gap that "had an 80% chance of showing" is for quality only. It comes from simulating that same test, with one arm failing at random cases the other passed, at the strictest Holm level. "none: too few cases" means that not even losing every case would show.
- One pair needs at least 6 cases that differ. The 6 arms measured in the example make 15 pairs, which need 10.
- A time-out counts at its elapsed time, so the mean says "at least". Other errors have no time. Time and tokens are compared only on cases that both arms answered, so read the errors column beside them.
- Input tokens include cached ones; the cached part is shown apart. **Token counts are not comparable between labs**, and no test is made between them. Within one lab they compare counts, not price.
- Times include the app's start-up and depend on load and `--concurrency`.

## What the saved run shows

`examples/bench/results/` holds one run of the example suite: six Claude arms, 36 cases, one attempt each. Codex and Gemini were not installed, so they were skipped.

- **Quality: no clear difference between any two arms**, over all cases or within a kind. Scores run from 0.94 to 1.00, because the cases are easy.
- **That is weak evidence.** Over all 36 cases, an arm would have to fail about 14 that another passes (a gap of 0.39) to have an 80% chance of showing. A gap of 0.15 would nearly always have been missed. Within one kind of 12 cases it takes a gap of 0.88.
- **Time and tokens do differ.** Sonnet at low effort was clearly faster than Sonnet at high effort and both Haiku arms. Opus used clearly fewer tokens than every other arm. These are counts, not price.
- `choose` gives Sonnet at low effort for `extract`, Opus for `rewrite` and Haiku with the skill for `debug`. All three are `weak`: ties on quality, settled by the highest score and then by speed.

The first saved run was at fault: git had ignored the three log files of `debug-outage`, so that case ran without them, and at least two agents found the original folder and answered from there. That case was run again for all six arms, with `debug-limiter` for `haiku`, which had worked in a folder of its own under `/tmp`; the repository was hidden from the agent and no answer named it.

No Claude arm has a problem. The other 209 attempts are from the first run, before the prompt told agents to stay in their folder. No other answer names a path outside it.

## What `choose` does

1. Candidates are arms with no problems on that kind, allowed by `--available` and `--not-lab`. Every other arm is listed with its problems. With `--not-lab`, a generic command whose config names no `lab` is left out too. A kind with fewer than 3 cases gives "none", and an unknown kind lists the ones there are.
2. Arms below `--min-quality` over the kind's cases are dropped. None left gives "none".
3. An arm clearly worse on quality on this kind than another arm still in the running is never picked. The result over all cases counts too, but only for a winner that scored at least as high on this kind, and only between arms with no problems on any kind. The reason names which cases showed it.
4. If one arm is clearly better than every other, it wins (`clear`).
5. Otherwise quality is a tie. `--prefer quality` takes the highest score, then the cheaper or faster arm, and says it is `weak`. "Cheaper" means token count x `token_weight`, when every such arm has a weight.
6. `--prefer speed` takes the fastest of the tied arms. `--prefer tokens` takes the lowest count within one lab, and falls back to time across labs. Both look only at cases that all the tied arms answered. When there is no such case, no arm is called the fastest: the score decides, then fewer errors.
7. The answer has two levels of confidence. For time or tokens, `confidenceCost` is `clear` only when that difference is itself clear and the arm had no more errors than the ones it beat. For quality, `confidenceQuality` is `clear` only as in step 4. The lower of the two is `confidence`, so a tie on quality is always `weak`. Both a second start and a second try by the judge, on any arm still in the running, make it `weak` too.

The example suite has 12 cases per kind. With 6 arms, `clear` on quality within a kind needs one arm to win at least 10 of the 12.

## For longrun

Run `markscheme choose ... --json`. Standard output is one JSON object:

```json
{
  "schema": "markscheme.choice/v1",
  "kind": "debug",
  "arm": "haiku",
  "adapter": "claude",
  "model": "claude-haiku-5-5",
  "effort": null,
  "skill": null,
  "reason": "Quality is a tie between ...",
  "confidence": "weak",
  "confidenceQuality": "weak",
  "confidenceCost": "clear",
  "judge": null,
  "alternatives": [
    { "arm": "sonnet", "adapter": "claude", "model": "claude-sonnet-5-6", "effort": null, "skill": null, "quality": 1, "ms": 5200, "reason": "not clearly worse on quality, but not the one preferred" }
  ]
}
```

(The values above are invented.)

| field | type | meaning |
| --- | --- | --- |
| `confidence` | `"clear"`, `"weak"`, `"none"` | `none`: too little evidence; keep your default. |
| `confidenceQuality` | as `confidence` | How sure it is that the arm is best on quality. |
| `confidenceCost` | as `confidence`, or null | How sure it is that the arm is the fastest, or lowest in tokens, of the tied arms. null: that did not decide. |
| `arm`, `adapter` | string or null | null exactly when `confidence` is `none`. |
| `model` | string or null | The id to pass to the app. null: use the app's default; `bench` could not tell which model that was. |
| `effort` | string or null | null: the app's default. |
| `skill` | string or null | Skill path as written in the arms file, relative to it. |
| `judge` | string or null | The judge whose verdicts were used. null: no check needed one. |
| `alternatives[].skill` | string or null | As `skill`. |
| `alternatives[].quality`, `.ms` | number or null | null for arms left out before scoring. |

longrun as it stands (`src/backends`, `src/contract/schema.ts`) runs Claude only, through `--backend cli|sdk`, with `--model <id>` or the contract's `models.planner|worker|evaluator` and `workers[].model`. So:

- call with `--available claude` until longrun has other backends;
- when `confidence` is not `none` and `model` is not null, pass `model` as `--model` or set it in the contract, one `choose` call per role, using the role as the kind if your suite's kinds are named that way;
- longrun has no effort or skill setting. A pick with a non-null `effort` or `skill` was measured with it, so either apply it or leave that arm out of the arms file;
- `--not-lab <builder's lab>` gives an evaluator from another lab, once longrun can run one.

## bench.json

Schema `markscheme.bench/v1`, defined and validated in `src/bench/schema.ts`. Top level: `suite`, `seed`, `repeat`, `judge`, `cases` (id and kind), `arms` (status, reason, summaries as `{mean, lo, hi, n}`, per-kind summaries and per-case values) and `comparisons` (scope, metric, pair, difference, interval, `p`, `pAdjusted`, verdict, `detectable`, `minChangedCases`). `detectable` is null for time and tokens. Arms and cases also count `errors`, `timeouts` and `unjudged` checks; arms count `outside`, the attempts that named a path in the original folders. `arms[].kinds[<kind>].problems` is the list `choose` goes by. A file from before that list existed is refused: run `bench` again.
