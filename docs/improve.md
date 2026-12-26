# Evals written for you, and automatic improvement

## write-evals

```
markscheme write-evals --target <repo folder | skill folder | file> [--goal "..."] --out evals \
  [--count 20] [--holdout 0.4] [--seed 1] [--agent claude:sonnet] [--runner claude:haiku] [--judge <spec>] [--repeat 2]
```

An agent with read-only tools studies a copy of the target and writes cases. Each case is validated with the suite loader and dropped if it uses a check that would execute something, has a pattern that could run away, passes on an empty or echoed answer, or nearly repeats another.

Each case is then tried on the target as it is and on broken versions: no instructions, instructions with the directive lines cut, and a fixed lazy answer. A case stays when some broken version does worse than a good answer, where a good answer is the target's own or the writer's example. Otherwise it goes to `flagged.yml`, which is not scored, with the reason in `manifest.json`. A case the current target fails is reported: it is a bad case or a real weakness, and only you can say which.

Written to `--out`: `dev.yml`, `heldout.yml` (both ordinary v2 suites), `flagged.yml` if any, `sidecar.json` with plain-words notes on each case (what a good answer must do, how a bad one fails), and `manifest.json` with each file's sha256, the seed and who wrote the cases. Do not show `sidecar.json` to anything that edits the target either.

**Do not show `heldout.yml` to anything that edits the target.** markscheme never copies a folder holding one into an agent's workspace, but it cannot stop you pasting it into a chat.

Limits:
- With `--goal` and no target, the only broken version is the lazy answer, so the discrimination test is weak.
- A repo target's instructions are `AGENTS.md`, `CLAUDE.md` and `GEMINI.md`, or else `README.md`.
- `llm-rubric` checks are skipped by `markscheme run` unless you give it a judge.
- The suites' `run.command` holds absolute paths. If your sign-in is a token in an environment variable, `markscheme run` hides it from commands; name it in `run.env_passthrough`.

## improve

```
markscheme improve --target SKILL.md --suite evals [--failures labels.jsonl | results.json] \
  [--proposer <spec>] [--runner <spec>] [--judge <spec>] [--repeat 3] [--rounds 3] [--alpha 0.05] [--max-growth 1.5] [--apply]
```

Passing the checks is not enough to be kept. A candidate must also be preferred by a judge that does not know the checks or which version is which.

1. Before any model call it checks that both tests could pass: at alpha 0.05 the first look needs at least 6 held-out cases moving the same way, the second 7, and every held-out case needs a statement in `sidecar.json` of what a good answer must do. A judge must be signed in.
2. The current target runs on dev. The proposer gets the target, and for each failure the case, the answer and why it was wrong in plain words: your label's critique, or the case's note from the sidecar. It is never given a check, a pattern, a rubric or a check message, and check wording it could not already see is blanked from the notes. Held-out cases, and failures that quote one, are left out. It runs in an empty folder with no tools.
3. A candidate is refused untested if it **teaches to the test** (contains check wording that neither the old target nor a dev input had), copies a dev case into the target, grows past the limit, drops the front matter or loses a safety rule. These are simple text rules: read the patch.
4. It must beat the current version on dev, then take two held-out tests on the same runs, current and candidate in turns:
   - **checks**: a paired sign-flip test on per-case pass rates. A case that always passed and now always fails rejects it.
   - **blind judge**: for each case, a fresh session with no tools sees the case, the plain statement and the two answers as A and B, in seeded random order, swapped on each repeat. A two-sided sign test over cases; ties count for neither. It is from a different lab than the runner when one is signed in, else `--judge` or the first signed in.
5. **keep** needs both, each at alpha divided by the number of looks ever taken at this held-out set (`looks.jsonl` beside the suite). If they disagree the verdict is **not enough evidence** and the report lists the cases where they differ. If neither passes it is **reject** or **not enough evidence**. If the judge cannot run, nothing is kept and the report says so.
6. The loop governor decides whether another round is allowed. When rounds fail alike, the next proposal must come with a diagnosis, or the loop stops.

Only `--apply` writes to the target, only on keep, after a backup. Otherwise you get `report.md`, `report.json` and `candidate.patch`.

What a keep does not tell you:
- The plain statements and the checks usually have the same author, so the two tests are independent in how they judge, not in what they think is right.
- A judge from the runner's own lab may share its blind spots.
- Each round looks at the held-out set again. The stricter threshold accounts for that in the test, but the more rounds, the less a narrow pass is worth.
- Editing `heldout.yml` starts the count of looks again, so do not edit it to get another go.

## Example

`examples/improve/` is an invented tool library's message triage skill. It lists the queues, urgencies and whether to ask for a member number, but gives no rules for choosing: which queue a faulty tool with a fee question goes to, what counts as today. The suite has 8 dev and 14 held-out cases, each checking all three fields, with labelled failures.

```
markscheme improve --target examples/improve/SKILL.md --suite examples/improve/suite --failures examples/improve/labels.jsonl
```

Live runs on 26 December 2026, on a copy (runner haiku, proposer and judge sonnet, 2 tries, one run each):

| Run | Held-out, checks | Held-out, blind judge | Verdict |
|---|---|---|---|
| Candidate, round 1 | +11 points, p 0.59 | 7 for, 2 against, 5 tied, p 0.18 | not enough evidence |
| Candidate, round 2 (second look) | +32 points, p 0.016 (needed 0.025) | 8 for, 0 against, 6 tied, p 0.0078 | keep |
| Control: a rewording that changes nothing | +14 points, p 0.25 | 4 for, 2 against, 8 tied, p 0.69 | not kept |

The control shows how noisy the runner is: the same instructions in other words scored 14 points higher on the checks by luck. The keep passed on the second round, narrowly on the checks, against a judge from the runner's own lab.
