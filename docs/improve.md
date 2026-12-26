# Evals written for you, and automatic improvement

## write-evals

```
markscheme write-evals --target <repo folder | skill folder | file> [--goal "..."] --out evals \
  [--count 20] [--holdout 0.4] [--seed 1] [--agent claude:sonnet] [--runner claude:haiku] [--judge <spec>] [--repeat 2]
```

An agent with read-only tools studies a copy of the target and writes cases. Each case is validated with the suite loader and dropped if it uses a check that would execute something, has a pattern that could run away, passes on an empty or echoed answer, or nearly repeats another.

Each case is then tried on the target as it is and on broken versions: no instructions, instructions with the directive lines cut, and a fixed lazy answer. A case stays when some broken version does worse than a good answer, where a good answer is the target's own or the writer's example. Otherwise it goes to `flagged.yml`, which is not scored, with the reason in `manifest.json`. A case the current target fails is reported: it is a bad case or a real weakness, and only you can say which.

Written to `--out`: `dev.yml`, `heldout.yml` (both ordinary v2 suites), `flagged.yml` if any, and `manifest.json` with each file's sha256, the seed and who wrote the cases.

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

1. If the held-out set is too small for anything to pass, it says so and runs nothing. At alpha 0.05 the first look needs at least 6 held-out cases, the second 7.
2. The current target runs on dev. The proposer gets the target, the dev failures and any of your failures that are not held-out cases and do not quote one. It runs in an empty folder with no tools.
3. A candidate is refused untested if it copies a dev case into the target, grows it past the limit, drops the front matter or loses a safety rule. These checks are simple text rules: read the patch.
4. It must first beat the current version on dev, then on held-out, run in turns with the current version, by a paired sign-flip test at alpha divided by the number of looks ever taken at this held-out set (`looks.jsonl` beside the suite). A case that always passed and now always fails rejects it.
5. The verdict is **keep**, **reject** or **not enough evidence**, with the difference, a 95% bootstrap interval and the smallest difference that many cases could have shown.
6. The loop governor decides whether another round is allowed. When rounds fail alike, the next proposal must come with a diagnosis, or the loop stops.

Only `--apply` writes to the target, only on keep, after a backup. Otherwise you get `report.md`, `report.json` and `candidate.patch`.

A keep means the candidate passes more of these checks, no more than that. Keyword checks can be met by saying the keyword; the report lists check wording the candidate picked up. Editing `heldout.yml` starts the count of looks again, so do not edit it to get another go.

## Example

`examples/improve/` is an invented lending shed desk skill with three gaps (it does not say to ask for a member number, who may waive a fee, or to withhold power tool instructions), a suite and labelled failures:

```
markscheme improve --target examples/improve/SKILL.md --suite examples/improve/suite --failures examples/improve/labels.jsonl
```

One live run on 26 December 2026 (proposer sonnet, runner haiku, 2 tries, run on a copy): dev went from 0% to 100%, held-out from 0 of 9 cases to 9 of 9 (p 0.0039), verdict keep. The checks are single keywords and the candidate was told to use two of them, so this shows the machinery works, not that the skill is now good.
