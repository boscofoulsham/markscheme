# Evals written for you, and automatic improvement

## write-evals

```
markscheme write-evals --target <repo folder | skill folder | file> [--goal "..."] --out evals \
  [--count 30] [--holdout 0.4] [--seed 1] [--agent claude:sonnet] [--runner claude:haiku] [--judge <spec>] [--repeat 2] [--force]
```

An agent with read-only tools studies a copy of the target and writes cases. Each case is validated with the suite loader. A check that would execute something or has a pattern that could run away is dropped. The case itself is dropped only if no check is left, it passes on an empty or echoed answer, or it nearly repeats another. The writer is told the pattern rules, has `max-words` and `min-words` for length, and gets one chance to mend what was refused.

Each case is then tried on the target with its instructions, with no instructions, with the directive lines cut, and on a fixed lazy answer. It stays only if the target does **worse without its instructions or with them cut** than with the full ones, and the lazy answer does worse than a good one. A check that most cases share, such as a sign-off or a length limit, is set aside for this comparison when a case also has checks of its own. If it were not, a shared sign-off would make every case look as if it told good from bad. A case that does not stay goes to `flagged.yml`, which is not scored, with the reason ("the instructions make no difference here") and the pass rates in `manifest.json`. A lost try counts against the full version and in favour of a broken one, after one retry, so a time-out never keeps a case.

This is strict in one way to know about: a case the target **never** passes is flagged too, because removing the instructions cannot make it worse. The flag says it could be a real weakness. Read `flagged.yml` for these, and give the real ones to `improve` as labelled failures. A case it sometimes passes is kept and reported.

Nothing is written unless there is at least one usable case for each of dev and held-out. A file in `--out` with a name write-evals uses is never overwritten without `--force`, and `--force` replaces only files write-evals wrote.

Written to `--out`:

- `dev.yml` and `heldout.yml`, both ordinary v2 suites, and `flagged.yml` if any case was flagged.
- `sidecar.json`: what a good answer to each case must do, and how a bad one fails.
- `manifest.json`: each file's sha256, the seed and who wrote the cases.

Do not show `sidecar.json` to anything that edits the target either.

**Do not show `heldout.yml` to anything that edits the target.** markscheme never copies a folder holding one into an agent's workspace, but it cannot stop you pasting it into a chat.

Limits:
- With `--goal` and no target, there are no instructions to remove: the only broken version is the lazy answer, so the discrimination test is weak.
- With few tries (`--repeat 2`) a case can pass or be flagged by luck. The rates are in the manifest; raise `--repeat` if it matters.
- A skill folder or repo is copied for each run and the runner may read it. A lone file is given as text only.
- **What the agents can read.** With Claude Code, an agent given read tools is held to its working folder, which is a copy. Codex's read-only sandbox stops writing, not reading: it can read any file you can. Gemini and Antigravity rely on their own rules, not tried live here. So a hostile target could try to have your files quoted into a case. Each written case is scanned for secrets and personal data (addresses at example domains are allowed) and left out if any is found. The scan only knows recognisable shapes: read the cases before you share them.
- A repo target's instructions are `AGENTS.md`, `CLAUDE.md` and `GEMINI.md`, or else `README.md`.
- `llm-rubric` checks are skipped by `markscheme run` unless you give it a judge.
- The suites' `run.command` holds absolute paths. If your sign-in is a token in an environment variable, `markscheme run` hides it from commands; name it in `run.env_passthrough`.

## improve

```
markscheme improve --target SKILL.md --suite evals [--failures labels.jsonl | results.json] \
  [--proposer <spec>] [--runner <spec>] [--judge <spec>] [--repeat 3] [--rounds 3] [--alpha 0.05] [--max-growth 1.5] [--force] [--apply]
```

Passing the checks is not enough to be kept. A candidate must also be preferred by a judge that does not know the checks or which version is which.

1. Before any model call it checks that both tests could pass. At alpha 0.05 the first look needs at least 7 held-out cases moving the same way, the second 8 and the third 9. Every held-out case needs a statement in `sidecar.json` of what a good answer must do. A judge must be signed in.
2. The current target runs on dev. The proposer gets the target, and for each failure the case, the answer and why it was wrong in plain words: your label's critique, or the case's note from the sidecar. It is never given a check, a pattern, a rubric or a check message, and check wording it could not already see is blanked from the notes. Held-out cases, and failures that quote one, are left out. It runs in an empty folder with no tools.
3. A candidate is refused untested if it **teaches to the test**: it contains check wording that neither the old target nor a dev input had. So is one that copies a dev case into the target, grows past the limit, drops the front matter or loses a safety rule. These are simple text rules: read the patch.
4. It must beat the current version on dev, then take two held-out tests on the same runs, current and candidate in turns:
   - **checks**: a paired sign-flip test on per-case pass rates. A case that always passed and now always fails rejects it.
   - **blind judge**: for each case, a fresh session with no tools sees the case, the plain statement and the two answers as A and B, in seeded random order, swapped on each repeat. A two-sided sign test over cases; ties count for neither. It is from a different lab than the runner when one is signed in, else `--judge` or the first signed in.
5. **keep** needs both. Look k at a held-out set (`looks.jsonl` beside the suite) is tested at alpha / (k (k + 1)), which sums to less than alpha however many looks are taken. If they disagree the verdict is **not enough evidence** and the report lists the cases where they differ. If neither passes it is **reject** or **not enough evidence**. If the judge cannot run, nothing is kept and the report says so.
6. **Lost tries.** A run that errors or cannot be scored is tried once more. Still lost, it is a failed try for the candidate. If the current version loses any held-out try, that would flatter the candidate, so there is no verdict. A candidate that had to be asked twice in more than a tenth more of the tries than the current version is not kept. A comparison the judge loses twice never counts for the candidate, and past one in ten there is no verdict. `report.md` and `report.json` give lost and repeated tries for each version. If no run of the current target gives a result, the command says why and exits 3.
7. The loop governor decides whether another round is allowed. When rounds fail alike, the next proposal must come with a diagnosis, or the loop stops.

Only `--apply` writes to the target, only on keep, after a backup. A linked target (say `CLAUDE.md` pointing at `AGENTS.md`) stays a link and the real file is written, with its mode. Otherwise you get `report.md`, `report.json` and `candidate.patch`; files of those names that `improve` did not write are never overwritten, and its own only with `--force`.

A `SKILL.md` target with other files beside it is run like a skill: the runner gets a copy of the folder to read, without the suite, reports, backups or the `--failures` file.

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

One live run on 26 December 2026 under the present rules, on a copy (runner haiku, proposer and judge sonnet, 2 tries, 3 rounds, one run). No try or comparison was lost.

| Round | Dev | Held-out, checks | Held-out, blind judge | Verdict |
|---|---|---|---|---|
| 1 | 19% to 81% | +36 points, p 0.13 (needed 0.025); one case that always passed now always fails | 8 for, 3 against, 3 tied, p 0.23 | reject |
| 2 | 19% to 81% | +43 points, p 0.070 (needed 0.0083); the same case broken | 10 for, 1 against, 3 tied, p 0.012 | reject |
| 3 | 19% to 88% | +39 points, p 0.031 (needed 0.0042) | 10 for, 1 against, 3 tied, p 0.012 | not enough evidence |

**Nothing was kept.** The candidates scored higher, but 14 held-out cases could not show a real gain at these thresholds, and the judge's p never passed either. This is the price of the stricter schedule: with a small held-out set only a large, clean gain on an early look gets through. Write more held-out cases rather than asking for more rounds. An earlier run under looser rules kept its second candidate at p 0.016, which would not pass now. Its control, a rewording that changes nothing, scored 14 points higher on the checks by luck and was not kept. The control was not run again.
