# Comparisons: `bench` and `choose`

`bench` runs the same cases through several arms. An arm is an app, a model, an effort level and an optional skill. It reports quality, time and tokens with honest uncertainty. `choose` reads the result and names one arm for one kind of job.

```
markscheme bench --suite <markscheme.yml> --arms <arms.yml> [--kinds kinds.yml] [--repeat k] [--out .markscheme/bench]
                 [--concurrency 2] [--seed 1] [--timeout 600] [--judge <spec>] [--retry-errors] [--json]
markscheme choose --bench <bench.json> --kind <job kind> [--prefer quality|speed|tokens] [--min-quality 0.8]
                  [--available claude,codex] [--not-lab <lab>] [--json]
```

Exit codes: `bench` 0, or 1 when no arm could be measured. `choose` 0 with a choice, 1 when the answer is "none". Both exit 2 for a usage or config error.

`bench` uses your own sign-ins and spends real usage: cases x arms x repeats agent runs.

## Inputs

**Suite.** An ordinary v2 suite. Each case's `input` goes to the agent and its answer is scored by the case's own checks. `run.command` is ignored (the format still requires it). Cases with a fixed `output` or with trajectory checks are refused. `llm-rubric` checks use the suite's judge, or `--judge`; with no judge they are skipped and not counted.

**Workspace.** A case may set `vars.workspace` to a folder inside the suite's folder. Each attempt gets its own temporary copy (symbolic links left out), which the agent may read, run and edit. Without one the agent may only answer. Only the answer is scored, not the files.

**Kinds.** `kinds.yml` beside the suite maps case id to job kind (`debug-till: debug`). Cases not listed are `unspecified`.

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
- Each attempt is written to `<out>/attempts/` as it lands. Run the same command again to resume. A change to an arm, a case, its checks, its workspace or the judge reruns what it affects.
- An arm that is not installed or signed in is `skipped`: no score, no rank.
- An arm that hits a usage limit part way is `incomplete`. Only the cases it shares with another arm are compared. Resume later to finish it.
- An adapter error (including a time-out) counts as quality 0 for that attempt and is kept; `--retry-errors` runs those again. An arm whose every attempt errored is `failed` and never ranked.

## Reading the figures

- The unit is the case. Repeats are averaged within a case first, so repeats reduce noise but do not add cases.
- Intervals are 95%, from resampling whole cases.
- Pairs of arms are compared on shared cases with the paired sign-flip test, Holm-corrected over the pairs for each measure (over all cases, and within each kind). "No clear difference" does not mean equal.
- "Could have shown" is roughly the difference the cases had an 80% chance of detecting (normal approximation on the observed spread). With too few cases nothing can be shown: one pair needs at least 6 cases that differ; the example's 8 arms make 28 pairs, which need 11.
- Input tokens include cached ones; the cached part is shown apart. **Token counts are not comparable between labs**, and no test is made between them. Within one lab they compare counts, not price.
- Times include the app's start-up and depend on load and `--concurrency`.

## What `choose` does

1. Candidates: arms that were measured, allowed by `--available` and `--not-lab`, with 3 or more cases of the kind.
2. All candidates are judged on the cases they all have. Fewer than 3 gives "none".
3. Arms below `--min-quality` are dropped. None left gives "none".
4. With `--prefer quality`, an arm clearly better than every other wins (`clear`).
5. Otherwise, among arms not clearly worse on quality, it takes the preferred one and says it is a tie. "Cheaper" means token count x `token_weight` when every such arm has a weight; otherwise the faster. `--prefer speed` uses time. `--prefer tokens` uses tokens within one lab and falls back to time across labs.
6. `clear` for speed or tokens only when that difference is itself clear. Otherwise `weak`.

With the example suite (4 cases per kind) no answer within a kind can be `clear`. Add cases for a kind you care about.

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
  "alternatives": [
    { "arm": "sonnet", "adapter": "claude", "model": "claude-sonnet-5-6", "effort": null, "quality": 1, "ms": 5200, "reason": "not clearly worse on quality, but not the one preferred" }
  ]
}
```

(The values above are invented.)

| field | type | meaning |
| --- | --- | --- |
| `confidence` | `"clear"`, `"weak"`, `"none"` | `none`: too little evidence; keep your default. |
| `arm`, `adapter` | string or null | null exactly when `confidence` is `none`. |
| `model` | string or null | The id to pass to the app. null: use the app's default. |
| `effort` | string or null | null: the app's default. |
| `skill` | string or null | Skill path as written in the arms file, relative to it. |
| `alternatives[].quality`, `.ms` | number or null | null for arms left out before scoring. |

longrun as it stands (`src/backends`, `src/contract/schema.ts`) runs Claude only, through `--backend cli|sdk`, with `--model <id>` or the contract's `models.planner|worker|evaluator` and `workers[].model`. So:

- call with `--available claude` until longrun has other backends;
- when `confidence` is not `none` and `model` is not null, pass `model` as `--model` or set it in the contract, one `choose` call per role, using the role as the kind if your suite's kinds are named that way;
- longrun has no effort or skill setting. A pick with a non-null `effort` or `skill` was measured with it, so either apply it or leave that arm out of the arms file;
- `--not-lab <builder's lab>` gives an evaluator from another lab, once longrun can run one.

## bench.json

Schema `markscheme.bench/v1`, defined and validated in `src/bench/schema.ts`. Top level: `suite`, `seed`, `repeat`, `judge`, `cases` (id and kind), `arms` (status, reason, summaries as `{mean, lo, hi, n}`, per-kind summaries and per-case values) and `comparisons` (scope, metric, pair, difference, interval, `p`, `pAdjusted`, verdict, `detectable`, `minChangedCases`). `bench.md` shows the same figures.
